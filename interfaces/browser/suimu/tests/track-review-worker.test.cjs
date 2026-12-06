const {test} = require("node:test");
const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const vm = require("node:vm");

const worker = readFileSync(require.resolve("../translation-worker.js"), "utf8");
const origin = "https://www.youtube.com";
const oldId = "aaaaaaaaaaa", newId = "bbbbbbbbbbb";
const watch = id => `${origin}/watch?v=${id}`;
const sender = {id:"suimu", frameId:0, origin, url:watch(oldId), tab:{id:42, url:watch(newId)}};
const message = {type:"yt-lyrics-track-review", action:"read", videoId:newId};

function dispatch(from, request = message, native = async () => ({ok:true})) {
  const listeners = [], packets = [];
  const chrome = {runtime:{id:"suimu",
    onMessage:{addListener:fn => listeners.push(fn)}, onConnect:{addListener() {}},
    sendNativeMessage(host, packet) {
      assert.equal(host, "org.situationalcard.suimu");
      packets.push(packet);
      return native(packet);
    }
  }, action:{onClicked:{addListener() {}}}};
  vm.runInNewContext(worker, {chrome, URL, importScripts() {}});
  const reply = new Promise(resolve => {
    const waiting = listeners.map(fn => fn(request, from, resolve)).includes(true);
    if (!waiting) resolve(undefined);
  });
  return {reply, packets};
}

test("track messages follow the current watch tab after in-page navigation", async () => {
  const sent = dispatch(sender);
  assert.equal((await sent.reply).ok, true);
  assert.deepEqual(sent.packets.map(p => p.videoId), [newId]);
  const direct = dispatch({...sender, url:watch(newId), tab:{id:42}});
  assert.equal((await direct.reply).ok, true);
});

test("stale and non-watch requests get a reply without sending a native request", async () => {
  for (const url of [watch(oldId), origin + "/?v=" + newId, "https://example.org/watch?v=" + newId, "invalid"]) {
    const sent = dispatch({...sender, url:watch(newId), tab:{id:42,url}});
    assert.match((await sent.reply).error, /当前视频已变更/);
    assert.equal(sent.packets.length, 0);
  }
});

test("track routing ignores other senders and reports an actual native failure separately", async () => {
  for (const change of [{id:"other"}, {frameId:1}, {origin:"https://example.org"}]) {
    const sent = dispatch({...sender, ...change});
    assert.equal(await sent.reply, undefined);
    assert.equal(sent.packets.length, 0);
  }
  const bad = dispatch(sender, {...message, action:"invalid"});
  assert.match((await bad.reply).error, /字幕请求无效/);
  assert.equal(bad.packets.length, 0);
  const disconnected = dispatch(sender, message, async () => { throw Error("native host unavailable"); });
  assert.match((await disconnected.reply).error, /未能连接支持整片校对的随幕助手/);
  assert.equal(disconnected.packets.length, 1);
});
