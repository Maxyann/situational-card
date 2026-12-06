(() => {
  "use strict";
  let current = null;
  let opened = true;
  let pending = 0;

  function watchId() {
    return location.pathname === "/watch" ? new URLSearchParams(location.search).get("v") : null;
  }

  const {activeCue, target: captionTarget} = globalThis.YTLyricsCaptionKeys;

  function findWatch(id) {
    for (const watch of document.querySelectorAll("ytd-watch-flexy, ytd-watch-grid")) {
      if (watch.hidden || (watch.getAttribute("video-id") && watch.getAttribute("video-id") !== id)) continue;
      const player = watch.querySelector("#movie_player");
      const video = player?.querySelector("video.html5-main-video, video");
      if (video) return {watch, player, video};
    }
    return null;
  }

  function makeButton() {
    const button = document.createElement("button");
    button.id = "yt-lyrics-toggle";
    button.className = "ytp-button";
    button.type = "button";
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    const outline = document.createElementNS(svg.namespaceURI, "path");
    outline.setAttribute("d", "M3 5.5h18v13H3z M13.5 6v12 M16 9h3 M16 12h3 M16 15h2");
    outline.setAttribute("fill", "none");
    outline.setAttribute("stroke", "currentColor");
    outline.setAttribute("stroke-width", "1.6");
    outline.setAttribute("stroke-linejoin", "round");
    svg.append(outline);
    button.append(svg);
    button.addEventListener("click", event => {
      event.stopPropagation();
      setOpened(!opened);
    });
    return button;
  }

  function mount(id, {watch, player, video}) {
    const life = new AbortController();
    const listen = (el, name, fn) => el.addEventListener(name, fn, {signal: life.signal});
    let lessons;
    let state = {status: "loading", cues: [], tracks: []};
    let rows = [];
    let lastTracks = "";
    let lastEnds = [];
    let pendingCaptionSeek = null;
    let active = -1;
    let raf = 0;
    let visible = false;
    let split = null;
    let videoSlot = null;
    let ad = player.matches(".ad-showing, .ad-interrupting");
    const excerpt = globalThis.YTLyricsExcerptPlayer.create({
      video, seekPlayback, isAvailable: () => !ad && !life.signal.aborted && watchId() === id
    });
    const nativeWords = globalThis.YTLyricsNativeSavedWords.mount(player, life.signal);
    const marks = globalThis.YTLyricsVocabularyMark.create({
      onSaved: nativeWords.remember,
      id, video, player, watch, getRows: () => rows, getState: () => state, getPanel: () => panel.element,
      activeIndex: seconds => activeCue(rows, lastEnds, seconds),
      isCurrent: () => !life.signal.aborted && watchId() === id
    });
    const button = makeButton();
    const panel = globalThis.YTLyricsPanel.create({
      onMark: marks.save, savedWords: nativeWords, captureMark: marks.capture,
      getSentence, getReplayRange, getTranslationContext, playExcerpt: excerpt.play,
      getLanguage: () => state.language || "en",
      onExplain: (...args) => lessons.explain(...args),
      onReplay: () => lessons.replay(),
      onLessonClose: resume => lessons.close(resume),
      onClose: () => { setOpened(false); button.focus({preventScroll:true}); },
      onSeek: seconds => {
        if (ad || !Number.isFinite(seconds)) return;
        seekPlayback(seconds);
        updateTime(true);
      },
      onRetry: () => {
        if (state.reason === "enable-cc") {
          const cc = player.querySelector(".ytp-subtitles-button");
          if (cc && cc.getAttribute("aria-pressed") !== "true" && !cc.disabled) cc.click();
        }
        source?.retry();
      },
      onTrackChange: track => { excerpt.cancel(); lessons.close(); panel.clearTranslation(); source?.selectTrack(track); }
    });
    const host = panel.element;
    const trackReview = globalThis.YTLyricsTrackReview?.create(host, id, {
      getTitle: () => watch.querySelector("ytd-watch-metadata h1, #above-the-fold #title h1, h1.title")?.textContent.trim().slice(0, 512),
      onSeek: index => {
        if (ad || !rows[index]) return;
        excerpt.cancel();
        seekPlayback(rows[index].start);
        panel.setActive(index, {instant:true, force:true});
      }
    });
    function preparedTerm(term, index) {
      if (!Number.isInteger(index)) {
        if (state.nativeLanguage && state.language && state.nativeLanguage !== state.language) return null;
        index = activeCue(rows, lastEnds, video.currentTime);
      }
      return trackReview?.termAt(term, index);
    }
    const preparedTerms = {get:preparedTerm, has:(term, index) => Boolean(preparedTerm(term, index))};
    host.id = "yt-lyrics-sidebar";
    const wordHover = globalThis.YTLyricsWordHover.mount(host, {
      onMark: marks.save, savedWords: nativeWords, captureMark: marks.capture, getTranslationContext,
      getRows: () => rows, preparedTerms, onHoldChange: held => panel.holdFollow(held)
    });

    const nativeHover = globalThis.YTLyricsWordHover.mount(player, {
      nativeCaptions: true, preparedTerms, onMark: marks.save, savedWords: nativeWords, captureMark: marks.capture, getTranslationContext
    });

    const nativeSelection = globalThis.YTLyricsNativeSelection.create({
      player, video, onWordClick:nativeHover.lookupAt, getLanguage: () => state.nativeLanguage || "en",
      captureMark: marks.capture, onMark: marks.save, savedWords: nativeWords, getReplayRange: nativeReplayRange, playExcerpt: excerpt.play,
      dismissHover: () => { wordHover.dismiss(); nativeHover.dismiss(); }, getTranslationContext
    });

    function getTranslationContext(details, snapshot, matchSelectedSentence = true) {
      let index = details.index, end = details.endIndex ?? index;
      let quote = details.quote, offset = details.startOffset;
      if (index == null && snapshot && (!state.nativeLanguage || !state.language || state.nativeLanguage === state.language)) {
        const at = activeCue(rows, lastEnds, snapshot.startMs / 1000 + 0.0005);
        if (at >= 0) {
          // The player can render the tail of one timed row and the start of another.
          const visibleQuote = quote.toLowerCase();
          for (const [first, last] of [[at, at], [at, at + 1], [at - 1, at], [at - 1, at + 1]]) {
            if (!rows[first] || !rows[last]) continue;
            const original = rows.slice(first, last + 1).map(row => row.text).join(" ");
            const folded = original.toLowerCase();
            const pos = folded.indexOf(visibleQuote);
            if (pos < 0 || pos !== folded.lastIndexOf(visibleQuote)) continue;
            index = first;
            end = last;
            quote = original;
            if (Number.isInteger(offset) && offset >= 0) offset += pos;
            break;
          }
        }
      }
      const matches = Number.isInteger(index) && index >= 0 && rows[end] &&
        rows.slice(index, end + 1).map(row => row.text).join(" ") === quote;
      const enclosing = matchSelectedSentence && matches && !details.sentence &&
        globalThis.YTLyricsSentences.forSelection(rows, index, end, quote, offset, details.term);
      const sentence = matches && (details.sentence || enclosing || {
        index, endIndex:end, startOffset:0, endOffset:rows[end].text.length, text:quote
      });
      const wholeSentence = !!details.sentence || (matchSelectedSentence &&
        globalThis.YTLyricsSentences.isCompleteSelection(sentence?.text || quote, details.term));
      let selectedIndex = index;
      if (matches && Number.isInteger(offset)) {
        let pos = offset;
        while (selectedIndex < end && pos > rows[selectedIndex].text.length) {
          pos -= rows[selectedIndex++].text.length + 1;
        }
      }
      return {videoId:id,
        preparedGloss:matches && !wholeSentence ? trackReview?.termAt(details.term, selectedIndex)?.gloss : null,
        readReviewed:wholeSentence && sentence ? trackReview?.reader(rows, sentence) : null,
        startMs:snapshot?.startMs ?? (matches ? Math.round(rows[index].start * 1000) : null),
        quote, offset, sentence:wholeSentence,
        before:matches ? rows.slice(Math.max(0, index - 2), index).map(row => row.text) : [],
        after:matches ? rows.slice(end + 1, end + 3).map(row => row.text) : []};
    }

    lessons = globalThis.YTLyricsLessonSession.create({
      video, panel, playExcerpt: excerpt.play, getRows: () => rows,
      isAvailable: () => visible && !ad && !life.signal.aborted && watchId() === id,
      dismissHover: () => { wordHover.dismiss(); nativeHover.dismiss(); nativeSelection.dismiss(); }
    });

    function getSentence(index, focusOffset) {
      return globalThis.YTLyricsSentences.forCue(rows, index, video.currentTime, focusOffset);
    }

    function boundedRange(start, end) {
      if (end === Number.MAX_SAFE_INTEGER) end = video.currentTime;
      return Number.isFinite(start) && Number.isFinite(end) && end > start ? {start, end} : null;
    }

    function getReplayRange(item) {
      if (item.sentence) return boundedRange(item.sentence.start, item.sentence.end);
      const first = getSentence(item.index, item.startOffset);
      const last = getSentence(item.endIndex, Math.max(0, item.endOffset - 1));
      return boundedRange(first?.start, last?.end);
    }

    function nativeReplayRange(details, snapshot) {
      if (!snapshot) return null;
      const index = activeCue(rows, lastEnds, video.currentTime);
      const text = rows[index]?.text;
      const comparable = !state.language || !state.nativeLanguage || state.language === state.nativeLanguage;
      if (text && comparable && (text.includes(details.quote) || details.quote.includes(text))) {
        const offset = text.includes(details.quote)
          ? text.indexOf(details.quote) + details.startOffset : details.startOffset - details.quote.indexOf(text);
        if (text.slice(offset, offset + details.term.length) === details.term) {
          return getReplayRange({index, endIndex:index, startOffset:offset, endOffset:offset + details.term.length});
        }
      }
      return snapshot.endMs == null ? null : boundedRange(snapshot.startMs / 1000, snapshot.endMs / 1000);
    }

    function seekPlayback(seconds) {
      pendingCaptionSeek = null;
      if (!Number.isFinite(seconds) || seconds < 0 || ad || watchId() !== id) return;
      const handled = !document.dispatchEvent(new CustomEvent("yt-lyrics:seek", {
        cancelable: true, detail: JSON.stringify({videoId: id, seconds})
      }));
      if (!handled) video.currentTime = seconds;
    }

    function stepCaption(direction) {
      if (ad || !video.isConnected || watchId() !== id) return;
      const now = performance.now();
      // A second key can arrive before YouTube updates the media clock.
      const time = pendingCaptionSeek && now < pendingCaptionSeek.until
        ? pendingCaptionSeek.start : video.currentTime;
      const start = captionTarget(rows, lastEnds, time, direction);
      if (start === null) return;
      excerpt.cancel();
      seekPlayback(start);
      pendingCaptionSeek = {start, until: now + 1500};
    }

    function updateTime(jump = false) {
      const next = visible && !ad ? activeCue(rows, lastEnds, video.currentTime) : -1;
      if (next !== active || jump) {
        active = next;
        panel.setActive(next, {instant: jump, force: jump});
      }
    }

    function animate() {
      raf = 0;
      if (life.signal.aborted) return;
      updateTime();
      if (visible && !ad && !document.hidden && !video.paused && !video.ended && rows.length) {
        raf = requestAnimationFrame(animate);
      }
    }

    function refreshClock(jump = false) {
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      updateTime(jump);
      if (visible && !ad && !document.hidden && !video.paused && !video.ended && rows.length) {
        raf = requestAnimationFrame(animate);
      }
    }

    function render() {
      wordHover.setLanguage(state.language || "");
      nativeHover.setLanguage(state.nativeLanguage || "");
      if (ad) { excerpt.cancel(); wordHover.dismiss(); nativeHover.dismiss(); nativeSelection.dismiss(); }
      if (rows !== state.cues) {
        rows = state.cues || [];
        lastEnds = [];
        let max = 0;
        for (const cue of rows) { max = Math.max(max, cue.end); lastEnds.push(max); }
        panel.setCues(rows);
        marks.sync();
        active = -2;
      }
      trackReview?.sync(state);
      lessons.sync(rows);
      const tracks = state.tracks || [];
      const trackKey = JSON.stringify([state.selectedTrackId, tracks.map(({id, label}) => [id, label])]);
      if (lastTracks !== trackKey) {
        lastTracks = trackKey;
        panel.setTracks(tracks, state.selectedTrackId);
      }
      if (ad) panel.setStatus("loading", "广告结束后，字幕会继续同步。");
      else if (state.status === "ready") panel.setStatus("ready");
      else if (state.status === "live") panel.setStatus("live", rows.length ? "正在跟读，已播放的字幕会保留在这里。" : "等待播放器显示下一句字幕…");
      else if (state.status === "loading") panel.setStatus("loading", "正在读取视频字幕…");
      else if (state.reason === "enable-cc") {
        panel.setStatus("empty", "开启播放器的 CC 字幕，即可从当前这句开始跟读。", "开启 CC 字幕");
      } else if (state.reason === "no-captions") {
        panel.setStatus("empty", "这个视频没有提供可用字幕。");
      } else {
        panel.setStatus("error", "字幕暂时未能载入。你也可以在 YouTube 的视频简介里打开文字稿。");
      }
      refreshClock();
    }

    // YouTube caches the video rectangle and control widths until the next resize.
    function resizePlayer() {
      requestAnimationFrame(() => window.dispatchEvent(new Event("resize")));
    }

    function clearSplit() {
      split?.removeAttribute("data-yt-lyrics-split");
      videoSlot?.removeAttribute("data-yt-lyrics-video-slot");
      split = videoSlot = null;
    }

    function position() {
      const full = !!(document.fullscreenElement || watch.hasAttribute("fullscreen") || player.classList.contains("ytp-fullscreen"));
      const theater = player.closest("#full-bleed-container");
      const secondary = watch.querySelector("#secondary");
      const primary = watch.querySelector("#primary");
      const sr = secondary?.getBoundingClientRect();
      const pr = primary?.getBoundingClientRect();
      const useColumn = !theater && sr?.width >= 150 && pr?.width > 0 && sr.left >= pr.right - 4;
      let target = null;
      let slot = null;
      if (opened && !full) {
        if (useColumn) {
          target = secondary.querySelector("#secondary-inner") || secondary;
        } else {
          target = theater || player.closest("#player-container-outer");
          if (target) {
            slot = Array.from(target.children).find(child => child.contains(player));
            if (!slot) target = null;
          }
        }
      }
      const wasVisible = visible;
      visible = !!target;
      if (split !== (slot ? target : null) || videoSlot !== slot) {
        clearSplit();
        if (slot) {
          split = target;
          videoSlot = slot;
          target.setAttribute("data-yt-lyrics-split", "");
          slot.setAttribute("data-yt-lyrics-video-slot", "");
        }
        resizePlayer();
      }
      if (wasVisible && !visible) { wordHover.dismiss(); panel.clearTranslation(); lessons.close(); }
      host.hidden = !visible;
      host.toggleAttribute("data-yt-lyrics-column", visible && !slot);
      if (target && host.parentNode !== target) {
        if (slot) target.append(host);
        else target.prepend(host);
      }
      const controls = player.querySelector(".ytp-right-controls-right") || player.querySelector(".ytp-right-controls");
      if (controls && button.parentNode !== controls) controls.prepend(button);
      const label = opened ? "收起右侧字幕栏" : "打开右侧字幕栏";
      button.title = label;
      button.setAttribute("aria-label", label);
      button.setAttribute("aria-pressed", String(opened));
      button.setAttribute("aria-controls", host.id);
      button.hidden = full;
      if (visible) {
        const height = Math.round(player.getBoundingClientRect().height);
        if (height > 0) panel.setHeight(height);
      }
      if (visible !== wasVisible) refreshClock(true);
    }

    const resize = new ResizeObserver(() => queue());
    resize.observe(player);
    const mode = new MutationObserver(() => {
      const nextAd = player.matches(".ad-showing, .ad-interrupting");
      if (nextAd !== ad) { pendingCaptionSeek = null; ad = nextAd; render(); }
      queue();
    });
    mode.observe(watch, {attributes:true, attributeFilter:["theater","fullscreen","is-two-columns_","video-id","hidden"]});
    mode.observe(player, {attributes:true, attributeFilter:["class"]});
    for (const name of ["timeupdate", "play", "playing", "pause", "ended", "ratechange", "loadedmetadata"]) {
      listen(video, name, () => refreshClock());
    }
    for (const name of ["seeking", "seeked"]) listen(video, name, () => refreshClock(true));
    listen(video, "seeked", () => {
      if (pendingCaptionSeek && Math.abs(video.currentTime - pendingCaptionSeek.start) < 0.1) pendingCaptionSeek = null;
    });
    listen(player, "pointerdown", () => { pendingCaptionSeek = null; });
    listen(document, "visibilitychange", () => refreshClock());
    const source = globalThis.YTLyricsCaptions.create({
      video, videoId: id,
      onUpdate: snapshot => {
        if (life.signal.aborted) return;
        if (snapshot.selectedTrackId !== state.selectedTrackId) pendingCaptionSeek = null;
        state = snapshot;
        render();
      }
    });
    globalThis.YTLyricsCaptionKeys.bind({id, player, step: stepCaption}, life.signal);
    return {
      id, watch, video, player, host, button, position,
      get visible() { return visible; },
      destroy() {
        life.abort();
        source?.destroy();
        resize.disconnect();
        mode.disconnect();
        cancelAnimationFrame(raf);
        lessons.destroy();
        excerpt.destroy();
        marks.destroy();
        wordHover.destroy();
        nativeHover.destroy();
        nativeSelection.destroy();
        if (split) resizePlayer();
        clearSplit();
        button.remove();
        trackReview?.destroy();
        panel.destroy();
        host.remove();
      }
    };
  }

  function reconcile() {
    pending = 0;
    const id = watchId();
    const target = id && findWatch(id);
    if (current && (current.id !== id || current.video !== target?.video || current.player !== target?.player || current.watch !== target?.watch)) {
      current.destroy();
      current = null;
    }
    if (!current && target) current = mount(id, target);
    current?.position();
  }

  function queue() {
    if (!pending) pending = setTimeout(reconcile, 80);
  }

  function setOpened(value) {
    opened = value;
    current?.position();
  }

  chrome.runtime.onMessage.addListener(message => {
    if (message?.type === "yt-lyrics-toggle" && watchId()) setOpened(!opened);
  });
  for (const ev of ["yt-navigate-finish", "yt-page-data-updated", "yt-player-updated", "fullscreenchange"]) {
    document.addEventListener(ev, queue);
  }
  window.addEventListener("resize", queue);
  window.addEventListener("popstate", queue);
  const page = new MutationObserver(changes => {
    if (!watchId() && !current) return;
    if (!current || !current.video.isConnected || (current.visible && !current.host.isConnected) || !current.button.isConnected) {
      queue();
      return;
    }
    const mounts = "#columns, #primary, #secondary, #secondary-inner, #player-container-outer, #full-bleed-container, #movie_player, video, .ytp-right-controls";
    for (const change of changes) {
      if (change.target.closest?.("#yt-lyrics-sidebar, .ytp-caption-window-container")) continue;
      for (const node of change.addedNodes) {
        if (node.nodeType === 1 && node.matches(mounts)) { queue(); return; }
      }
    }
  });
  page.observe(document.documentElement, {childList:true, subtree:true});
  reconcile();
})();
