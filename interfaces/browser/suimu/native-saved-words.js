(() => {
  "use strict";
  const name = "suimu-native-saved-words";
  const captions = ".ytp-caption-window-container";
  const tokenPattern = /[\p{L}\p{M}\p{N}_]+(?:['’‘ʼ‐‑-][\p{L}\p{M}\p{N}_]+)*|[^\s]/gu;

  function key(raw) {
    return raw.normalize("NFKC").toLowerCase().replace(/[’‘ʼ]/g, "'").replace(/[‐‑]/g, "-");
  }

  function indexTerms(terms) {
    const byFirst = new Map();
    function add(parts) {
      const first = parts[0];
      if (!byFirst.has(first)) byFirst.set(first, []);
      const bucket = byFirst.get(first);
      if (!bucket.some(item => item.length === parts.length && item.every((s, i) => s === parts[i]))) bucket.push(parts);
    }
    for (const term of terms) {
      // Learners sometimes include a sentence's final full stop in their selection.
      const cleaned = term.trim().replace(/^[“"‘(]+|[.!?,;:…”"’)]+$/gu, "");
      const parts = Array.from(cleaned.matchAll(tokenPattern), ([raw]) => key(raw));
      if (!parts.length) continue;
      add(parts);
      // Also recognise a regular plural at the end of a noun/phrase (e.g. binary search trees).
      const last = parts[parts.length - 1];
      if (!/^[a-z]{3,}$/.test(last) || /(?:s|ed|ing|ly)$/.test(last) ||
          ["the","for","and","off","out","you","are","was","not"].includes(last)) continue;
      const plural = /[^aeiou]y$/.test(last) ? last.slice(0, -1) + "ies" :
        /(?:sh|ch|x|z)$/.test(last) ? last + "es" : last + "s";
      add([...parts.slice(0, -1), plural]);
    }
    return byFirst;
  }

  function matches(text, index) {
    const words = Array.from(text.matchAll(tokenPattern), m => ({key:key(m[0]), from:m.index, to:m.index + m[0].length}));
    const result = [];
    for (let i = 0; i < words.length; i++) {
      const options = index.get(words[i].key);
      if (!options) continue;
      let longest = 0;
      for (const phrase of options) {
        if (phrase.length > longest && phrase.every((part, j) => part === words[i + j]?.key)) longest = phrase.length;
      }
      if (!longest) continue;
      const from = words[i].from, to = words[i + longest - 1].to;
      const last = result[result.length - 1];
      if (last && from < last.to) last.to = Math.max(last.to, to);
      else result.push({from, to});
    }
    return result;
  }

  function paintWindow(group, index, highlight) {
    const segments = group.querySelectorAll(".ytp-caption-segment");
    const nodes = [];
    let previousLine = null;
    let text = "";
    for (const segment of segments) {
      const line = segment.closest(".caption-visual-line");
      if (previousLine && previousLine !== line) text += " ";
      previousLine = line;
      const walker = document.createTreeWalker(segment, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const node = walker.currentNode;
        nodes.push({node, start:text.length});
        text += node.data;
      }
    }
    for (const {from, to} of matches(text, index)) {
      const first = nodes.find(({node, start}) => start + node.length > from);
      const last = nodes.find(({node, start}) => start + node.length >= to);
      if (!first || !last) continue;
      const range = new Range();
      range.setStart(first.node, from - first.start);
      range.setEnd(last.node, to - last.start);
      highlight.add(range);
    }
  }

  function mount(player, signal) {
    const canPaint = Boolean(globalThis.Highlight && globalThis.CSS?.highlights);
    const termKey = value => key(value).replace(/\s+/g, " ").trim();
    const listeners = new Set();
    let terms = new Set();
    let index = new Map();
    let pending = null;
    let refreshRequested = false;
    let firstReadFinished = false;
    let frame = 0;
    let published = null;

    function paint() {
      frame = 0;
      const highlight = new Highlight();
      if (index.size) {
        for (const container of player.querySelectorAll(captions)) {
          const windows = container.querySelectorAll(".caption-window");
          for (const group of windows.length ? windows : [container]) paintWindow(group, index, highlight);
        }
      }
      CSS.highlights.set(name, highlight);
      published = highlight;
    }

    function schedule() {
      if (canPaint && !signal.aborted && !frame) frame = requestAnimationFrame(paint);
    }

    function publish() {
      if (canPaint) {
        index = indexTerms(terms);
        schedule();
      }
      for (const listener of listeners) listener();
    }

    function remember(...values) {
      if (signal.aborted) return;
      let changed = false;
      for (const value of values) {
        if (typeof value !== "string" || !value.trim()) continue;
        const term = termKey(value);
        pending?.add(term);
        if (terms.has(term)) continue;
        terms.add(term);
        changed = true;
      }
      if (changed) publish();
    }

    async function load() {
      if (signal.aborted) return;
      if (pending) {
        refreshRequested = true;
        return;
      }
      pending = new Set();
      let receivedAll = false;
      try {
        let after = 0;
        while (!signal.aborted) {
          const page = await chrome.runtime.sendMessage({type:"yt-lyrics-saved-caption-terms", after});
          if (signal.aborted || !page?.ok || !Array.isArray(page.terms)) return;
          for (const value of page.terms) if (typeof value === "string" && value.trim()) pending.add(termKey(value));
          if (page.next == null) break;
          if (!Number.isSafeInteger(page.next) || page.next <= after) return;
          after = page.next;
        }
        if (!signal.aborted) {
          terms = pending;
          receivedAll = true;
        }
      } catch { /* The player still works when the local catalogue is unavailable. */ }
      finally {
        pending = null;
        const firstRead = !firstReadFinished;
        firstReadFinished = true;
        if (!signal.aborted && (receivedAll || firstRead)) publish();
        if (refreshRequested) {
          refreshRequested = false;
          load();
        }
      }
    }

    const observer = canPaint && new MutationObserver(records => {
      if (!index.size || frame) return;
      for (const record of records) {
        const element = record.target.nodeType === Node.ELEMENT_NODE ? record.target : record.target.parentElement;
        if (element?.closest(captions) || [...record.addedNodes, ...record.removedNodes].some(
          node => node.nodeType === Node.ELEMENT_NODE && (node.matches(captions) || node.querySelector(captions)))) {
          schedule();
          return;
        }
      }
    });
    if (observer) observer.observe(player, {subtree:true, childList:true, characterData:true});
    document.addEventListener("visibilitychange", () => { if (!document.hidden) load(); }, {signal});
    window.addEventListener("focus", load, {signal});
    signal.addEventListener("abort", () => {
      if (frame) cancelAnimationFrame(frame);
      if (observer) observer.disconnect();
      listeners.clear();
      if (published && CSS.highlights.get(name) === published) CSS.highlights.delete(name);
    }, {once:true});
    load();
    return {
      remember,
      get loading() { return !firstReadFinished; },
      has(term) { return terms.has(termKey(term)); },
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      }
    };
  }

  globalThis.YTLyricsNativeSavedWords = {mount, indexTerms, matches};
})();
