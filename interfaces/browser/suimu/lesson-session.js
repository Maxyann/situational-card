(() => {
  "use strict";

  function create({video, panel, getRows, isAvailable, dismissHover, playExcerpt}) {
    const cache = new Map();
    let open = null;
    let pending = null;
    let releaseReplay = null;

    function contentFor(original, index, endIndex, focus, snapshot) {
      const rows = getRows();
      const selected = !focus || !original.includes(focus) ? "" : focus.slice(0, 500).trim();
      // Center an unusually long cue on the phrase the reader actually selected.
      const offset = selected ? Math.max(0, Math.min(original.length - 3200, original.indexOf(selected) - 800)) : 0;
      const target = original.slice(offset, offset + 3200);
      const before = index == null ? [] : rows.slice(Math.max(0, index - 2), index).map(row => row.text);
      const after = index == null ? [] : rows.slice(endIndex + 1, endIndex + 3).map(row => row.text);
      if (Number.isInteger(snapshot?.startOffset) && rows[index] && rows[endIndex]) {
        const prefix = rows[index].text.slice(0, snapshot.startOffset).trim();
        const suffix = rows[endIndex].text.slice(snapshot.endOffset).trim();
        if (prefix) before.push(prefix);
        if (suffix) after.unshift(suffix);
      }
      return {
        type: "explain",
        before: before.slice(-2).map(text => text.slice(-1000)),
        target,
        after: after.slice(0, 2).map(text => text.slice(0, 1000)),
        focus: selected
      };
    }

    function cancelRequest() {
      const port = pending;
      pending = null;
      port?.disconnect();
    }

    function stopReplay() {
      const playing = releaseReplay?.() || false;
      releaseReplay = null;
      return playing;
    }

    function replayCue() {
      if (!open || !isAvailable()) return;
      // An open-ended live cue can only replay the part already heard.
      const end = open.end < Number.MAX_SAFE_INTEGER ? open.end : open.heardUntil;
      releaseReplay = playExcerpt({start:open.start, end});
    }

    function close(resume = false) {
      if (!open) return;
      const playingExcerpt = stopReplay();
      open = null;
      cancelRequest();
      panel.closeLesson();
      if (resume && isAvailable()) video.play()?.catch(() => {});
      else if (playingExcerpt) video.pause();
    }

    function explain(index, focus = "", endIndex = index, snapshot) {
      if (!isAvailable()) return;
      const rows = getRows();
      if (!snapshot && (!rows[index] || !rows[endIndex] || endIndex < index)) return;
      const text = snapshot?.cue ?? rows.slice(index, endIndex + 1).map(row => row.text).join(" ");
      const start = snapshot ? snapshot.startMs / 1000 : rows[index].start;
      const end = snapshot ? (snapshot.endMs == null ? Number.MAX_SAFE_INTEGER : snapshot.endMs / 1000) : rows[endIndex].end;
      // Preserve the literal subtitle spelling in the native request, even when
      // visible CC and the stored cue differ only in case (Jake / jake).
      if (focus && !text.includes(focus)) {
        const offset = text.toLowerCase().indexOf(focus.toLowerCase());
        if (offset < 0) return;
        focus = text.slice(offset, offset + focus.length);
      }
      const payload = contentFor(text, index, endIndex, focus, snapshot);
      dismissHover();
      cancelRequest();
      stopReplay();
      video.pause();
      const card = {index, endIndex, snapshot, start, end, text, focusText: payload.focus,
        heardUntil: video.currentTime};
      open = card;
      const key = JSON.stringify(payload);
      const show = (status, extra = {}) => {
        if (open === card && isAvailable()) panel.showLesson({...card, status, ...extra});
      };
      if (cache.has(key)) {
        show("ready", {lesson:cache.get(key)});
        return;
      }
      show("loading");
      try {
        const port = chrome.runtime.connect({name:"suimu-lesson"});
        pending = port;
        port.onMessage.addListener(result => {
          if (pending !== port || open !== card) return;
          pending = null;
          port.disconnect();
          if (!result?.ok || !result.lesson?.meaning) {
            show("error", {error:result?.error || "暂时无法生成讲解。"});
            return;
          }
          cache.set(key, result.lesson);
          if (cache.size > 60) cache.delete(cache.keys().next().value);
          show("ready", {lesson:result.lesson});
        });
        port.onDisconnect.addListener(() => {
          void chrome.runtime.lastError;
          if (pending !== port) return;
          pending = null;
          show("error", {error:"讲解连接中断，请重试。"});
        });
        port.postMessage(payload);
      } catch {
        cancelRequest();
        show("error", {error:"扩展连接已更新，请刷新视频页再试。"});
      }
    }

    function sync(rows) {
      if (!open) return;
      if (!isAvailable()) return close();
      if (open.snapshot) return;
      const text = rows.slice(open.index, open.endIndex + 1).map(row => row.text).join(" ");
      if (rows[open.index]?.start !== open.start || text !== open.text) close();
      else open.end = rows[open.endIndex].end;
    }

    return {explain, replay:replayCue, close, sync,
      destroy() {close(); cache.clear();}
    };
  }
  globalThis.YTLyricsLessonSession = {create};
})();
