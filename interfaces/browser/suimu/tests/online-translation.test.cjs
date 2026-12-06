const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");
const worker = fs.readFileSync(path.join(__dirname, "../online-translation.js"), "utf8");

function channel(fetch) {
  let listener;
  vm.runInNewContext(worker, {
    URL, URLSearchParams, TextEncoder, AbortSignal, fetch,
    fromYouTube: sender => sender === "video",
    chrome:{runtime:{onMessage:{addListener(fn) { listener = fn; }}}}
  });
  return (text, language = "en", scope = "sentence") => new Promise(resolve => {
    listener({type:"suimu-online", text, language, scope}, "video", resolve);
  });
}

const success = {ok:true, json:async () => ({responseStatus:200, responseData:{translatedText:"中文"}})};

test("a word or phrase cannot trigger a web request, even through a stale content script", async () => {
  const send = channel(() => assert.fail("unexpected MyMemory request"));
  assert.equal((await send("from", "en", "selection")).ok, false);
  assert.equal((await send("as long as", "en", null)).ok, false);
});

test("shared requests are cached by source language, failed requests can retry", async () => {
  let calls = 0;
  const send = channel(async () => ++calls === 1 ? {status:429} : success);
  assert.equal((await send("chat")).ok, false);
  const pair = await Promise.all([send("chat"), send("chat")]);
  assert.ok(pair.every(result => result.translation === "中文"));
  await send("chat");
  await send("chat", "fr");
  assert.equal(calls, 3);
});

test("long Unicode captions respect the 500-byte per-query limit", async () => {
  const sent = [];
  const send = channel(async url => {
    const part = url.searchParams.get("q");
    assert.ok(Buffer.byteLength(part) <= 500);
    sent.push(part);
    return success;
  });
  const text = "a " + "b".repeat(498) + "🌐字幕".repeat(80);
  assert.equal((await send(text)).ok, true);
  assert.equal(sent.join("").replaceAll(" ", ""), text.replaceAll(" ", ""));
});
