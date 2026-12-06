const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const root = path.join(__dirname, "..");

test("the packaged glossary resolves a sample inflection without the native host", async () => {
  let receive;
  vm.runInNewContext(fs.readFileSync(path.join(root, "local-dictionary.js"), "utf8"), {
    fromYouTube: () => true,
    chrome: {runtime: {
      onMessage: {addListener: listener => { receive = listener; }},
      getURL: name => path.join(root, name)
    }},
    fetch: async url => ({
      ok: true,
      json: async () => JSON.parse(fs.readFileSync(url, "utf8"))
    })
  });
  function lookup(term) {
    return new Promise(resolve => receive({type: "suimu-local-dictionary", term, language: "en"}, {}, resolve));
  }
  const {entry} = await lookup("Criteria");
  assert.equal(entry.headword, "criterion");
  assert.equal(entry.form, "复数");
  assert.match(entry.senses[0], /标准/);
  assert.equal((await lookup("absent term")).entry, null);
});

test("curated context is limited to the public sample video and the matching cue", async () => {
  const annotations = JSON.parse(fs.readFileSync(path.join(root, "caption-contexts.json"), "utf8"));
  assert.deepEqual([...new Set(annotations.map(x => x.videoId))], ["vuBvf7ZRKTA"]);
  const scope = {chrome: {runtime: {sendMessage: async () => annotations}}};
  vm.runInNewContext(fs.readFileSync(path.join(root, "context.js"), "utf8"), scope);
  await scope.YTLyricsContext.ready;
  const cue = annotations[0];
  assert.match(scope.YTLyricsContext.lookup("criteria", cue), /标准/);
  assert.equal(scope.YTLyricsContext.lookup("criteria", {...cue, startMs: 0}), "");
});
