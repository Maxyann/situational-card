(() => {
  "use strict";

  const occurrences = new Map();
  function words(value) {
    return String(value || "").normalize("NFKC").toLowerCase().replace(/[’‘]/g, "'")
      .match(/[\p{L}\p{N}]+(?:'[\p{L}\p{N}]+)*/gu)?.join(" ") || "";
  }

  function contains(text, part) {
    return part && (" " + text + " ").includes(" " + part + " ");
  }

  // Saved marks identify a term by cue and time; two uses within that same cue
  // cannot share an automatically inferred meaning without a word-level anchor.
  function repeated(term, cue) {
    const needle = " " + words(term) + " ";
    const text = " " + words(cue) + " ";
    const at = text.indexOf(needle);
    return at >= 0 && text.indexOf(needle, at + 1) >= 0;
  }

  function location(term, snapshot) {
    if (!snapshot || !/^[\w-]{11}$/.test(snapshot.videoId) ||
        !Number.isSafeInteger(snapshot.startMs) || snapshot.startMs < 0 ||
        !/^(?:en(?:[-_].*)?|english|und|auto|unknown)$/i.test(snapshot.language || "und")) return null;
    const cue = words(snapshot.cue);
    const key = words(term);
    if (!contains(cue, key)) return null;
    return {key:snapshot.videoId + "/" + key, cue, start:snapshot.startMs, end:snapshot.endMs};
  }

  const priority = {translation:1, curated:2, lesson:3};

  function remember(term, snapshot, gloss, source) {
    const at = location(term, snapshot);
    if (!at || (source === "translation" && repeated(term, snapshot.cue)) || !Object.hasOwn(priority, source) || typeof gloss !== "string" || !gloss.trim()) return;
    if (!occurrences.has(at.key)) occurrences.set(at.key, []);
    const places = occurrences.get(at.key);
    const prior = places.find(item => item.start === at.start && item.cue === at.cue);
    if (prior) {
      if (priority[source] >= priority[prior.source]) Object.assign(prior, {gloss, source});
    } else places.push({...at, gloss, source});
  }

  function entry(term, snapshot) {
    const at = location(term, snapshot);
    if (!at) return null;
    const candidates = (occurrences.get(at.key) || []).filter(item => {
      // YouTube's captions can differ by a millisecond across player surfaces.
      const sameStart = Math.abs(at.start - item.start) <= 1;
      const observed = snapshot.precision === "observed" && at.start >= item.start && at.start < item.end;
      if (item.source === "translation" && repeated(term, snapshot.cue)) return false;
      return (sameStart || observed) && (contains(at.cue, item.cue) || contains(item.cue, at.cue));
    });
    return candidates.reduce((best, item) => !best || priority[item.source] > priority[best.source] ? item : best, null);
  }

  // Read the packaged data in the extension worker so its captions do not need to
  // be declared web-accessible to scripts on the YouTube page.
  const ready = chrome.runtime.sendMessage({type:"yt-lyrics-contexts"}).then(rows => {
    if (Array.isArray(rows)) for (const row of rows) remember(row.term, row, row.gloss, "curated");
  }).catch(() => {});
  globalThis.YTLyricsContext = Object.freeze({
    ready, remember, repeated,
    lookup: (term, snapshot) => entry(term, snapshot)?.gloss || "",
    source: (term, snapshot) => entry(term, snapshot)?.source || ""
  });
})();
