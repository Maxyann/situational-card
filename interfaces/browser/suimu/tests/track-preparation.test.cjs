const {test} = require("node:test");
const assert = require("node:assert/strict");
require("../sentence-boundaries.js");
require("../batch-review.js");

const cues = [
  {start:0, end:2, text:"It's just common"},
  {start:2, end:4, text:"sense to check the result."}
];
const term = {text:"common sense", gloss:"常识", kind:"chunk"};
const output = cues.map((cue, i) => ({
  i, startMs:1000 * cue.start, endMs:1000 * cue.end, original:cue.text,
  translation:i ? "结果。" : "检查一下是常识，", correctedText:cue.text, chunks:i ? [] : [term]
}));
const state = {status:"ready", source:"timedtext", language:"en", selectedTrackId:".en", cues};
const id = "ccccccccccc";

function element(tag) {
  return {
    tag, children:[], listeners:{}, dataset:{}, attrs:{},
    setAttribute(name, value) { this.attrs[name] = value; },
    append(...items) { this.children.push(...items); },
    replaceChildren(...items) { this.children = items; },
    insertBefore(group, next) {
      this.children.splice(next ? this.children.indexOf(next) : this.children.length, 0, ...group.children);
    },
    addEventListener(name, cb) { this.listeners[name] = cb; },
    remove() {}
  };
}

function setup(request, options) {
  const nodes = {};
  const create = tag => { const el = element(tag); (nodes[tag] ||= []).push(el); return el; };
  global.document = {createElement:create, createDocumentFragment:() => element("fragment")};
  global.chrome = {runtime:{sendMessage:request}};
  const panel = {querySelector:() => ({after() {}})};
  const api = global.YTLyricsTrackReview.create(panel, id, options);
  return {api, nodes};
}

async function until(check) {
  for (let i = 0; i < 100; ++i) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 1));
  }
  assert.fail("Timed out waiting for track review");
}

async function prepare(nodes) {
  await until(() => nodes.button[0].hidden === false);
  nodes.button[0].listeners.click({isTrusted:true});
}

test("a full English track waits for Prepare, exposes anchored chunks, and reopens from cache", async () => {
  const calls = [];
  let provided = false, selected = -1;
  const request = async m => {
    calls.push(m);
    if (m.action === "read" && !provided) return {ok:true, rows:[], next:0};
    if (m.action === "stage") return {ok:true};
    if (m.action === "run") provided = true;
    return {ok:true, rows:output, next:2};
  };
  const {api, nodes} = setup(request, {getTitle:() => "Test video", onSeek:i => { selected = i; }});
  api.sync(state);
  await until(() => nodes.button[0].hidden === false);
  nodes.button[0].listeners.click({isTrusted:false});
  assert.deepEqual(calls.map(m => m.action), ["read"]);
  await prepare(nodes);
  await until(() => nodes.span[0].textContent === "整片已就绪 · 2 行");
  assert.deepEqual(calls.map(m => m.action), ["read", "stage", "read", "run"]);
  assert.equal(calls[1].interactive, true);
  assert.equal(calls[3].title, "Test video");
  assert.deepEqual(api.termAt("common sense", 0), term);
  assert.deepEqual(api.termAt("Common Sense", 1), term);
  assert.equal(api.termAt("common sense", 25), null);
  const [details] = nodes.details, [list] = nodes.ul;
  details.open = true;
  details.listeners.toggle();
  assert.equal(list.children[0].children[0].textContent, term.text);
  assert.equal(list.children[0].children[2].textContent, term.gloss);
  list.listeners.click({isTrusted:true, target:{closest:tag => tag === "li" ? list.children[0] : {}}});
  assert.equal(selected, 0);
  api.destroy();
  const again = setup(request);
  again.api.sync(state);
  await until(() => again.nodes.span[0].textContent === "整片已就绪 · 2 行");
  assert.deepEqual(calls.slice(4).map(m => m.action), ["read"]);
  again.api.destroy();
});

test("an absent background reply identifies the extension and offers a page refresh", async () => {
  for (const request of [async () => undefined, async () => { throw Error("Receiving end does not exist."); }]) {
    const {api, nodes} = setup(request);
    api.sync(state);
    await until(() => nodes.span[0].textContent === "随幕扩展未响应，请刷新视频页面后重试。");
    api.destroy();
  }
});

test("legacy translations are available before chunk-only enrichment finishes", async () => {
  const calls = [];
  let finish;
  const legacy = output.map(({chunks, ...row}) => row);
  const {api, nodes} = setup(async m => {
    calls.push(m.action);
    if (m.action === "read") return {ok:true, rows:legacy, next:2};
    if (m.action === "stage") return {ok:true};
    assert.equal(m.action, "enrich");
    return new Promise(r => { finish = r; });
  });
  api.sync(state);
  await prepare(nodes);
  await until(() => finish);
  const sentence = global.YTLyricsSentences.forCue(cues, 1);
  const tr = await api.reader(cues, sentence)();
  assert.equal(tr.text, output[0].translation + output[1].translation);
  finish({ok:true, rows:output, next:2});
  await until(() => nodes.span[0].textContent === "整片已就绪 · 2 行");
  assert.deepEqual(calls, ["read", "stage", "enrich"]);
  api.destroy();
});

test("background preparation never requests folder access interactively, while retry can", async () => {
  let access = false;
  const calls = [];
  const {api, nodes} = setup(async m => {
    calls.push(m);
    if (m.action === "stage" && m.interactive) access = true;
    if (!access) return {ok:false, code:"folder-access", error:"no grant"};
    if (m.action === "stage") return {ok:true};
    if (m.action === "read") return {ok:true, rows:[], next:0};
    return {ok:true, rows:output, next:2};
  });
  api.sync(state);
  await until(() => nodes.button[0].textContent === "连接词库");
  assert.equal(calls.length, 1);
  nodes.button[0].listeners.click({isTrusted:true});
  await until(() => nodes.span[0].textContent === "整片已就绪 · 2 行");
  assert.equal(calls[1].interactive, true);
  api.destroy();
});

test("live tracks do not start and full foreign tracks retain manual preparation", async () => {
  const calls = [];
  const {api, nodes} = setup(async m => {
    calls.push(m.action);
    return {ok:true, rows:[], next:0};
  });
  api.sync({...state, status:"live", source:"live"});
  assert.deepEqual(calls, []);
  api.sync({...state, language:"es"});
  await until(() => nodes.button[0].hidden === false);
  assert.deepEqual(calls, ["read"]);
  api.destroy();
});

test("earlier cached translations open while a later cached batch is still loading", async () => {
  let finish;
  const {api} = setup(async m => {
    assert.equal(m.action, "read");
    if (!m.offset) return {ok:true, next:1, rows:[output[0]]};
    return new Promise(r => { finish = r; });
  });
  api.sync(state);
  const first = {index:0, endIndex:0, startOffset:0, endOffset:cues[0].text.length, text:cues[0].text};
  const reading = api.reader(cues, first)();
  await until(() => finish);
  assert.equal((await reading).text, output[0].translation);
  finish({ok:true, next:2, rows:[output[1]]});
  api.destroy();
});

test("switching tracks during preparation discards stale chunks and never schedules the next batch", async () => {
  let finish;
  const calls = [];
  const {api, nodes} = setup(async m => {
    calls.push(m.action);
    if (m.action === "run") return new Promise(r => { finish = r; });
    return {ok:true, rows:[], next:0};
  });
  api.sync(state);
  api.sync({...state});
  await prepare(nodes);
  await until(() => finish);
  api.sync({...state, status:"loading", cues:[]});
  finish({ok:true, next:1, rows:[output[0]]});
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ["read", "stage", "read", "run"]);
  assert.equal(api.termAt(term.text, 0), null);
  api.destroy();
});

test("a tab can read a batch finished by another worker after a busy reply", async () => {
  const calls = [];
  const {api, nodes} = setup(async m => {
    calls.push(m.action);
    if (m.action === "run") return {ok:false, code:"track-busy", error:"已在另一处准备"};
    if (m.action === "read" && calls.includes("run")) return {ok:true, rows:output, next:2};
    return {ok:true, rows:[], next:0};
  });
  api.sync(state);
  await prepare(nodes);
  await until(() => nodes.span[0].textContent === "整片已就绪 · 2 行");
  assert.deepEqual(calls, ["read", "stage", "read", "run", "read"]);
  api.destroy();
});

test("growing TextTracks and visible transcript fragments wait for a complete transport before processing", async () => {
  const calls = [];
  const {api, nodes} = setup(async m => {
    calls.push(m.action);
    if (m.action === "run") return {ok:true, rows:output, next:2};
    return {ok:true, rows:[], next:0};
  });
  api.sync({...state, source:"texttrack", cues:cues.slice(0, 1), autoReviewReady:false});
  await until(() => nodes.button[0].hidden === false);
  api.sync({...state, source:"texttrack", autoReviewReady:false});
  api.sync({...state, source:"transcript", autoReviewReady:false});
  await until(() => nodes.button[0].hidden === false);
  assert.deepEqual(calls, []);
  assert.equal(nodes.button[0].textContent, "准备已载入字幕");
  api.sync({...state, source:"transcript", autoReviewReady:true});
  await prepare(nodes);
  await until(() => nodes.span[0].textContent === "整片已就绪 · 2 行");
  assert.deepEqual(calls, ["read", "stage", "read", "run"]);
  api.destroy();
});

test("a transcript API page with a continuation is never advertised as the whole track", async () => {
  require("../native-transcript.js");
  global.location = {pathname:"/watch", search:"?v=" + id};
  global.ytcfg = {get:() => ({client:{}})};
  global.document = {querySelector:() => ({data:{
    currentVideoEndpoint:{watchEndpoint:{videoId:id}},
    contents:{commandMetadata:{webCommandMetadata:{apiUrl:"/youtubei/v1/get_transcript"}},
      getTranscriptEndpoint:{params:"captions"}}
  }})};
  const actions = [{transcriptSegmentRenderer:{startMs:"0", endMs:"2000", snippet:{simpleText:"Use common sense."}}}];
  global.fetch = async () => ({ok:true, json:async () => ({actions})});
  assert.equal((await global.YTLyricsNativeTranscript.load(id)).complete, true);
  actions.push({continuationItemRenderer:{continuationEndpoint:{continuationCommand:{token:"next"}}}});
  const partial = await global.YTLyricsNativeTranscript.load(id);
  assert.equal(partial.complete, false);
  assert.equal(partial.cues[0].text, "Use common sense.");
});
