(() => {
  "use strict";

  const fold = text => String(text || "").normalize("NFKC").replace(/[’‘]/g, "'")
    .replace(/\s+/g, " ").trim().toLowerCase();

  // A snapshot can survive a tooltip closing or be copied into a lesson. A symbol
  // keeps its pixels local to this page until the learner actually saves the mark.
  const pixels = Symbol("subtitle frame");

  function inCue(atMs, cue) {
    if (!Number.isSafeInteger(atMs) || atMs < cue.startMs) return false;
    if (Number.isSafeInteger(cue.endMs)) return atMs < cue.endMs;
    return cue.precision === "observed" && atMs - cue.startMs <= 1000;
  }

  function capturePixels(video, cue) {
    if (video.readyState < 2 || video.seeking || !video.videoWidth || !video.videoHeight ||
        !inCue(Math.round(video.currentTime * 1000), cue) || typeof VideoFrame !== "function") return null;
    let decoded;
    try {
      decoded = new VideoFrame(video);
      const atMs = Math.round(decoded.timestamp / 1000);
      if (!inCue(atMs, cue)) return null;
      const canvas = document.createElement("canvas");
      const scale = Math.min(1, 840 / decoded.displayWidth, 540 / decoded.displayHeight);
      canvas.width = Math.max(1, Math.round(decoded.displayWidth * scale));
      canvas.height = Math.max(1, Math.round(decoded.displayHeight * scale));
      canvas.getContext("2d", {alpha:false}).drawImage(decoded, 0, 0, canvas.width, canvas.height);
      return {canvas, atMs};
    } catch {
      // Protected media and cross-origin pixels must remain unavailable.
      return null;
    } finally {
      decoded?.close();
    }
  }

  function jpeg(frame) {
    if (!frame) return null;
    const encode = (canvas, quality) => {
      const url = canvas.toDataURL("image/jpeg", quality);
      const prefix = "data:image/jpeg;base64,";
      if (!url.startsWith(prefix) || url.length <= prefix.length || url.length > 96_000 + prefix.length) return null;
      return {mime:"image/jpeg", data:url.slice(prefix.length), atMs:frame.atMs};
    };
    try {
      const canvas = frame.canvas;
      const full = encode(canvas, 0.76);
      if (full) return full;
      const smaller = document.createElement("canvas");
      smaller.width = Math.max(1, Math.round(canvas.width / 2));
      smaller.height = Math.max(1, Math.round(canvas.height / 2));
      smaller.getContext("2d", {alpha:false}).drawImage(canvas, 0, 0, smaller.width, smaller.height);
      return encode(smaller, 0.60);
    } catch { /* Still save the bookmark if the media cannot be encoded. */ }
    return null;
  }

  function create({id, video, player, watch, getRows, getState, activeIndex, isCurrent, getPanel, onSaved}) {
    let observed = null;
    let loaded = false;
    let activeHighlight = null;
    const byTime = new Map();
    const waiting = new Map();
    let filling = false;
    const eventLife = new AbortController();
    const highlightName = "suimu-saved-vocabulary";

    function remember(startMs, term) {
      if (!byTime.has(startMs)) byTime.set(startMs, new Set());
      byTime.get(startMs).add(term);
    }

    function paint() {
      if (!byTime.size || !globalThis.Highlight || !CSS.highlights || !isCurrent()) return;
      const highlight = new Highlight();
      const list = getPanel().querySelector(".ytls-list");
      for (const [startMs, terms] of byTime) {
        const index = activeIndex(startMs / 1000 + 0.0005);
        if (index < 0) continue;
        const textNode = i => list?.children[i]?.querySelector(".ytls-line")?.firstChild;
        const first = textNode(index);
        if (first?.nodeType !== Node.TEXT_NODE) continue;
        // A phrase can start near the end of this cue and finish in a later cue.
        const nodes = [{node:first, offset:0}];
        let text = first.data;
        const limit = text.length + Math.max(...Array.from(terms, term => term.length));
        for (let i = index + 1; text.length < limit; i++) {
          const next = textNode(i);
          if (next?.nodeType !== Node.TEXT_NODE) break;
          nodes.push({node:next, offset:text.length + 1});
          text += " " + next.data;
        }
        const line = text.toLowerCase();
        for (const term of terms) {
          const word = term.toLowerCase();
          if (!word) continue;
          let from = 0;
          while (from < first.length) {
            const at = line.indexOf(word, from);
            if (at < 0 || at >= first.length) break;
            from = at + word.length;
            if (/\p{L}/u.test(word[0]) && /[\p{L}\p{N}]/u.test(line[at - 1] || "")) continue;
            if (/\p{L}/u.test(word.at(-1)) && /[\p{L}\p{N}]/u.test(line[from] || "")) continue;
            for (const {node, offset} of nodes) {
              const start = Math.max(0, at - offset);
              const end = Math.min(node.length, from - offset);
              if (start >= end) continue;
              const range = new Range();
              range.setStart(node, start);
              range.setEnd(node, end);
              highlight.add(range);
            }
          }
        }
      }
      activeHighlight = highlight;
      CSS.highlights.set(highlightName, highlight);
    }

    async function restore() {
      if (loaded || !getRows().length) return;
      loaded = true;
      let after = 0;
      try {
        do {
          const page = await chrome.runtime.sendMessage({type:"yt-lyrics-video-marks", videoId:id, after, includeFrames:true});
          if (!isCurrent() || !page?.ok || !Array.isArray(page.marks)) return;
          for (const mark of page.marks) {
            remember(mark.startMs, mark.term);
            if (mark.missingFrame && mark.cue) queueMissing(mark);
            if (mark.contextGloss) globalThis.YTLyricsContext.remember(mark.term, {...mark, videoId:id},
              mark.contextGloss, mark.contextGlossSource);
          }
          if (!Number.isSafeInteger(page.next) || page.next <= after) break;
          after = page.next;
        } while (isCurrent());
        paint();
        backfill();
      } catch { /* Looking up existing marks must never interrupt playback. */ }
    }
    const snapshotTitle = () => {
      const heading = watch.querySelector("ytd-watch-metadata h1, #above-the-fold #title h1, h1.title");
      return (heading?.textContent.trim() || document.title.replace(/\s*[-–]\s*YouTube\s*$/, "").trim() || id).slice(0, 512);
    };

    function available() {
      const mountedId = watch.getAttribute("video-id");
      return isCurrent() && (!mountedId || mountedId === id) && video.isConnected &&
        player.contains(video) && !player.matches(".ad-showing, .ad-interrupting");
    }

    function takeFrame(cue) {
      if (!available() || !inCue(Math.round(video.currentTime * 1000), cue)) return null;
      // During SPA navigation the page URL can switch before the player does.
      // The main-world adapter confirms the actual player still owns this video.
      const confirmed = !player.dispatchEvent(new CustomEvent("yt-lyrics:verify-frame-source",
        {detail:id, bubbles:true, cancelable:true}));
      return confirmed ? capturePixels(video, cue) : null;
    }

    function queueMissing(mark) {
      const key = JSON.stringify([mark.startMs, fold(mark.term)]);
      if (waiting.has(key)) return;
      const {term, cue, language, precision, startMs, endMs} = mark;
      waiting.set(key, {mark:{term, cue, language, precision, startMs, endMs}, tries:0, retryAfter:0});
    }

    // The timeline triggers a pixel read only for an actual, previously collected
    // caption. A seek to another part of the video never moves the player back.
    async function backfill() {
      if (!waiting.size || filling || document.hidden || !available()) return;
      const atMs = Math.round(video.currentTime * 1000);
      const row = getRows()[activeIndex(video.currentTime)];
      if (!row || !fold(row.text)) return;
      const visible = fold(row.text);
      const now = Date.now();
      const matching = Array.from(waiting.entries()).filter(([, {mark, tries, retryAfter}]) => {
        if (tries >= 3 || now < retryAfter || !inCue(atMs, mark)) return false;
        const quote = fold(mark.cue);
        return quote.includes(visible) || visible.includes(quote);
      });
      if (!matching.length) return;
      filling = true;
      try {
        for (const [key, request] of matching) {
          if (!available()) break;
          const mark = request.mark;
          request.tries++;
          request.retryAfter = now + 3_000;
          const frame = jpeg(takeFrame(mark));
          if (!frame) continue;
          const result = await chrome.runtime.sendMessage({type:"yt-lyrics-mark", mark:{
            videoId:id, title:snapshotTitle(), term:mark.term,
            cue:mark.cue, language:mark.language || "und", precision:mark.precision || "cue",
            startMs:mark.startMs, endMs:mark.endMs, existingOnly:true, frame
          }});
          if (result?.frameStatus === "saved" || result?.frameStatus === "existing") waiting.delete(key);
        }
      } catch { /* Retry on another pass if the helper was temporarily unavailable. */ }
      finally { filling = false; }
    }
    for (const name of ["timeupdate", "loadeddata", "seeked"]) {
      video.addEventListener(name, backfill, {signal:eventLife.signal});
    }

    function nativeLocation(details, state) {
      const t = video.currentTime;
      if (!Number.isFinite(t) || t < 0 || video.seeking) return null;
      const line = fold(details.quote);
      const word = fold(details.term);
      const containsLine = text => {
        const candidate = fold(text);
        return candidate && candidate.includes(word) && (candidate.includes(line) || line.includes(candidate));
      };
      // Use a stable caption clock when the two caption surfaces show the same text.
      const row = getRows()[activeIndex(t)];
      const sameLanguage = !state.nativeLanguage || !state.language || state.nativeLanguage === state.language;
      if (row && sameLanguage && containsLine(row.text)) {
        return {text:row.text, start:row.start, end:row.end, precision:state.source === "live" ? "observed" : "cue"};
      }
      for (const track of Array.from(video.textTracks || [])) {
        if (track.mode !== "showing" || !["subtitles", "captions"].includes(track.kind)) continue;
        for (const cue of Array.from(track.activeCues || [])) {
          if (containsLine(cue.getCueAsHTML?.().textContent || cue.text)) {
            return {text:details.quote, start:cue.startTime, end:cue.endTime, precision:"cue"};
          }
        }
      }
      // The player can expose only visible words. Keep the position where that line
      // was observed; repeated lookups during the same displayed line share its start.
      if (!observed || observed.line !== line || t < observed.start || t - observed.last > 12) {
        observed = {line, start:t, last:t};
      }
      observed.last = t;
      return {text:details.quote, start:observed.start, end:null, precision:"observed"};
    }

    function capture(details) {
      if (!isCurrent() || player.matches(".ad-showing, .ad-interrupting") || !details?.quote || !details.term) return null;
      const state = getState();
      const native = details.origin === "native";
      let cue;
      if (native) cue = nativeLocation(details, state);
      else {
        const row = getRows()[details.index];
        const endIndex = details.endIndex ?? details.index;
        const end = getRows()[endIndex];
        const text = getRows().slice(details.index, endIndex + 1).map(row => row.text).join(" ");
        if (row && end && text === details.quote) {
          const sentence = details.sentence;
          const range = sentence && text.includes(sentence.text) ? sentence : {text, start:row.start, end:end.end};
          cue = {...range, precision:state.source === "live" ? "observed" : "cue"};
        }
      }
      if (!cue || !Number.isFinite(cue.start) || !fold(cue.text).includes(fold(details.term))) return null;
      const startMs = Math.max(0, Math.round(cue.start * 1000));
      const endMs = Number.isFinite(cue.end) && cue.end < Number.MAX_SAFE_INTEGER / 1000 &&
        cue.end > cue.start ? Math.round(cue.end * 1000) : null;
      const location = {
        videoId:id, title:snapshotTitle(), cue:cue.text, startMs, endMs:endMs > startMs ? endMs : null,
        language:(native ? state.nativeLanguage : state.language) || "und", precision:cue.precision
      };
      // Preserve the original cue and bookmark clock; adjoining rows are separate evidence.
      if (!native || !state.nativeLanguage || !state.language || state.nativeLanguage === state.language) {
        const rows = getRows();
        const index = native ? activeIndex(cue.start + 0.0005) : details.index;
        if (Number.isInteger(index) && index >= 0 && rows[index]) {
          const window = rows.slice(Math.max(0, index - 6), index + 7)
            .filter(row => Math.abs(row.start - cue.start) <= 60)
            .map(row => ({startMs:Math.round(row.start * 1000), endMs:Math.round(row.end * 1000), text:row.text}));
          if (window.length && window.every(row => Number.isSafeInteger(row.startMs) && row.startMs >= 0 &&
              Number.isSafeInteger(row.endMs) && row.endMs > row.startMs && row.text?.length <= 1500) &&
              fold(window.map(row => row.text).join(" ")).includes(fold(cue.text))) location.captionWindow = window;
        }
      }
      location[pixels] = takeFrame(location);
      return location;
    }

    async function save(details, snapshot) {
      const location = snapshot === undefined ? capture(details) : snapshot;
      if (!location || !isCurrent() || location.videoId !== id) {
        return {ok:false, error:"视频或字幕已切换，请重新选中要标记的词。"};
      }
      const term = details.term.trim();
      const frame = jpeg(location[pixels] || takeFrame(location));
      const sentence = details.lookupScope === "sentence" || Boolean(details.sentence);
      const reviewedGloss = sentence && !details.reviewIncludesAdjacent && details.reviewedGloss;
      let dictionary = details.dictionaryEntry;
      if (!sentence && !dictionary && globalThis.YTLyricsLocalDictionary) {
        try { dictionary = await globalThis.YTLyricsLocalDictionary.lookup(term, location.language); }
        catch { /* A temporary dictionary error must not prevent saving the caption. */ }
      }
      const dictionaryGloss = !sentence && dictionary?.senses?.join("\n").slice(0, 3000);
      const context = globalThis.YTLyricsContext;
      await context.ready;
      if (!isCurrent() || location.videoId !== id) {
        return {ok:false, error:"视频已切换，请回到原字幕后重新标记。"};
      }
      const contextGloss = details.contextGloss || context.lookup(term, location);
      const contextGlossSource = details.contextGlossSource || context.source(term, location) || "curated";
      try {
        const result = await chrome.runtime.sendMessage({
          type:"yt-lyrics-mark", mark:{...location, term,
            ...(reviewedGloss ? {reviewedGloss:reviewedGloss.slice(0, 3000)} : {}),
            ...(sentence && details.onlineGloss ? {onlineGloss:details.onlineGloss.slice(0, 3000)} : {}),
            ...(dictionaryGloss ? {dictionaryGloss, dictionaryHeadword:dictionary.headword || term} : {}),
            ...(contextGloss ? {contextGloss, contextGlossSource} : {}), ...(frame ? {frame} : {})}
        });
        if (result?.ok) {
          if (result.contextGloss) context.remember(term, location, result.contextGloss, result.contextGlossSource);
          remember(location.startMs, term);
          onSaved?.(term, result.headword);
          if (result.frameStatus === "pending") queueMissing({...location, term});
          else if (result.frameStatus) waiting.delete(JSON.stringify([location.startMs, fold(term)]));
          paint();
          return {ok:true, already:result.status === "replayed", updated:result.status === "updated",
            frameStatus:result.frameStatus};
        }
        return {ok:false, error:result?.error || "未写入词库，请重试。"};
      } catch {
        return {ok:false, error:"未能连接本机词库助手，请重新加载扩展并刷新视频页。"};
      }
    }

    return {
      capture, save, sync() { paint(); restore(); },
      destroy() {
        eventLife.abort();
        waiting.clear();
        if (activeHighlight && CSS.highlights?.get(highlightName) === activeHighlight) CSS.highlights.delete(highlightName);
      }
    };
  }

  globalThis.YTLyricsVocabularyMark = {create};
})();
