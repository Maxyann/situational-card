(() => {
  "use strict";

  const segmentSelector = ".ytp-caption-segment";
  const clean = text => text.replace(/\s+/g, " ").trim();

  function readSelection(caption) {
    const selection = window.getSelection();
    if (!selection?.rangeCount || selection.isCollapsed ||
        !caption.contains(selection.anchorNode) || !caption.contains(selection.focusNode)) return null;
    const range = selection.getRangeAt(0);
    const lines = Array.from(caption.querySelectorAll(".caption-visual-line"));
    // Adjacent visual lines need a space even if the player uses inline spans.
    function textIn(range) {
      if (!lines.length) return clean(range.toString());
      return clean(lines.filter(line => range.intersectsNode(line)).map(line => {
        const part = document.createRange();
        part.selectNodeContents(line);
        if (line.contains(range.startContainer)) part.setStart(range.startContainer, range.startOffset);
        if (line.contains(range.endContainer)) part.setEnd(range.endContainer, range.endOffset);
        return part.toString();
      }).join(" "));
    }
    const text = textIn(range);
    const quote = clean(lines.length ? lines.map(line => line.textContent).join(" ") : caption.textContent);
    if (!text || !quote) return null;
    const prefix = document.createRange();
    prefix.selectNodeContents(caption);
    prefix.setEnd(range.startContainer, range.startOffset);
    return {text, quote, startOffset:quote.indexOf(text, textIn(prefix).length), rect:range.getBoundingClientRect()};
  }

  function create({player, video, getLanguage, captureMark, onMark, savedWords, dismissHover, onWordClick, getTranslationContext, getReplayRange, playExcerpt}) {
    const events = new AbortController();
    const listen = (el, type, fn, capture = false) => el.addEventListener(type, fn, {capture, signal:events.signal});
    const tip = document.createElement("aside");
    tip.id = "ytls-native-selection";
    tip.className = "ytls-word-tooltip";
    tip.lang = "zh-CN";
    tip.hidden = true;
    tip.setAttribute("role", "group");
    tip.setAttribute("aria-label", "字幕划选翻译");
    const heading = document.createElement("div");
    heading.className = "ytls-word-heading";
    const term = document.createElement("strong");
    term.dir = "auto";
    const close = document.createElement("button");
    close.type = "button";
    close.className = "ytls-native-close";
    close.setAttribute("aria-label", "关闭翻译");
    close.textContent = "×";
    heading.append(term, close);
    const definition = document.createElement("div");
    definition.className = "ytls-word-definition";
    definition.setAttribute("role", "status");
    const actions = document.createElement("div");
    actions.className = "ytls-native-selection-actions";
    const save = globalThis.YTLyricsMarkControl.create("ytls-save-selection", onMark, savedWords);
    const retry = document.createElement("button");
    retry.type = "button";
    retry.textContent = "重试翻译";
    const replay = document.createElement("button");
    replay.type = "button";
    replay.className = "ytls-native-replay";
    replay.textContent = "听原句";
    const switchProvider = document.createElement("button");
    switchProvider.type = "button";
    actions.append(replay, save.element, switchProvider, retry);
    const content = globalThis.YTLyricsFloatingCard.setContent(tip, actions, heading, definition);
    let current = null;
    let releaseReplay = null;
    let drag = null;
    let consumeClick = false;
    player.setAttribute("data-ytls-caption-selection", "");

    function dismiss() {
      releaseReplay?.();
      releaseReplay = null;
      current?.controller.abort();
      current = null;
      tip.hidden = true;
      player.removeAttribute("data-ytls-native-selection-open");
      save.set(null);
    }

    function place() {
      if (!current) return;
      const {rect} = current;
      const card = tip.getBoundingClientRect();
      const width = document.documentElement.clientWidth;
      const height = document.documentElement.clientHeight;
      const left = Math.max(8, Math.min(width - card.width - 8, rect.left + (rect.width - card.width) / 2));
      const top = rect.top >= card.height + 12 ? rect.top - card.height - 8 : Math.min(height - card.height - 8, rect.bottom + 8);
      tip.style.left = Math.round(left) + "px";
      tip.style.top = Math.max(8, Math.round(top)) + "px";
    }

    async function translate(item, explicitProvider = false) {
      item.controller.abort();
      item.controller = new AbortController();
      const signal = item.controller.signal;
      const {mode, renderGloss} = globalThis.YTLyricsGlossView;
      const {lookup, provider, switchLabel} = mode(item.useModel, item.context.sentence);
      switchProvider.textContent = switchLabel;
      retry.textContent = provider === "local" ? "重试查词" : "重试翻译";
      await globalThis.YTLyricsContext.ready;
      if (current !== item || signal.aborted) return;
      lookup(item.details, item.snapshot, item.language, {...item.context, explicitProvider}, signal, (details, status, failed) => {
        if (current !== item || signal.aborted) return;
        item.details = details;
        save.set(details, item.snapshot);
        renderGloss(definition, details, {sentence:item.context.sentence, status, provider});
        retry.hidden = !failed;
        place();
      });
    }

    function show(caption, selection = readSelection(caption)) {
      if (!selection) return;
      const details = {term:selection.text, quote:selection.quote, index:null, startOffset:selection.startOffset, origin:"native"};
      const snapshot = captureMark?.(details);
      current?.controller.abort();
      const item = {details, snapshot, controller:new AbortController(), context:getTranslationContext(details, snapshot), replayRange:getReplayRange?.(details, snapshot), rect:selection.rect, language:getLanguage?.() || "en"};
      details.lookupScope = item.context.sentence ? "sentence" : "selection";
      dismissHover?.();
      releaseReplay?.();
      releaseReplay = null;
      current = item;
      content.scrollTop = 0;
      term.textContent = details.term;
      definition.textContent = "翻译中…";
      retry.hidden = true;
      save.set(details, snapshot);
      replay.hidden = !item.replayRange;
      const portal = document.fullscreenElement || document.body;
      if (tip.parentNode !== portal) portal.append(tip);
      tip.hidden = false;
      player.setAttribute("data-ytls-native-selection-open", "");
      translate(item);
      place();
    }

    function captionAt(target) {
      const segment = target?.closest?.(segmentSelector);
      return segment && player.contains(segment) ? segment.closest(".caption-window") || segment : null;
    }

    function finishDrag(shouldResume = true) {
      const gesture = drag;
      drag = null;
      if (shouldResume && gesture?.resume && video.isConnected && !video.ended && video.currentSrc === gesture.src) {
        video.play()?.catch(() => {});
      }
    }

    // YouTube normally moves the CC window on a drag. Let the browser select
    // the text instead and briefly hold the video so the selected cue survives.
    listen(window, "pointerdown", event => {
      if (!event.isTrusted) return;
      consumeClick = false;
      if (tip.contains(event.target)) return;
      dismiss();
      if (event.button !== 0 || !event.isPrimary || event.pointerType === "touch" || player.matches(".ad-showing,.ad-interrupting")) return;
      const caption = captionAt(event.target);
      if (!caption) return;
      finishDrag();
      const selected = window.getSelection();
      if (selected && !selected.isCollapsed && caption.contains(selected.anchorNode)) selected.removeAllRanges();
      drag = {id:event.pointerId, caption, x:event.clientX, y:event.clientY, resume:!video.paused && !video.ended, src:video.currentSrc};
      if (drag.resume) video.pause();
      dismissHover?.();
      event.stopPropagation();
    }, true);
    listen(window, "mousedown", event => { if (drag && event.button === 0) event.stopPropagation(); }, true);
    listen(window, "selectstart", event => { if (drag) event.stopPropagation(); }, true);
    listen(window, "dragstart", event => { if (drag) { event.preventDefault(); event.stopPropagation(); } }, true);
    listen(window, "pointerup", event => {
      if (!event.isTrusted || drag?.id !== event.pointerId) return;
      event.stopPropagation();
      consumeClick = true;
      try {
        const selection = readSelection(drag.caption);
        if (selection) show(drag.caption, selection);
        else if (captionAt(event.target) === drag.caption && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) <= 5) {
          onWordClick?.(event.clientX, event.clientY);
        }
      } finally { finishDrag(); }
    }, true);
    listen(window, "mouseup", event => { if (consumeClick && event.button === 0) event.stopPropagation(); }, true);
    listen(window, "click", event => {
      if (!consumeClick || !event.detail) return;
      consumeClick = false;
      event.stopPropagation();
    }, true);
    listen(window, "dblclick", event => { if (captionAt(event.target)) event.stopPropagation(); }, true);
    listen(window, "pointercancel", event => { if (drag?.id === event.pointerId) finishDrag(); }, true);
    listen(window, "blur", () => finishDrag());
    listen(document, "keydown", event => { if (event.key === "Escape") dismiss(); });
    listen(document, "keyup", event => {
      if (!event.isTrusted || !event.shiftKey || !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
      const anchor = window.getSelection()?.anchorNode;
      const caption = captionAt(anchor?.nodeType === Node.TEXT_NODE ? anchor.parentElement : anchor);
      if (caption) show(caption);
    });
    listen(document, "scroll", event => {
      if (event.target === document || event.target.contains?.(player)) dismiss();
    }, true);
    listen(document, "fullscreenchange", dismiss);
    listen(document, "visibilitychange", () => { if (document.hidden) { finishDrag(); dismiss(); } });
    listen(window, "resize", event => { if (event.isTrusted) dismiss(); });
    listen(tip, "pointerdown", event => event.stopPropagation());
    listen(tip, "click", event => event.stopPropagation());
    listen(close, "click", dismiss);
    listen(switchProvider, "click", event => {
      if (!event.isTrusted || !current) return;
      current.useModel = !current.useModel;
      translate(current, true);
    });
    listen(retry, "click", event => { if (event.isTrusted && current) translate(current, true); });
    listen(replay, "click", event => {
      if (event.isTrusted && current?.replayRange) releaseReplay = playExcerpt(current.replayRange);
    });
    const resize = new ResizeObserver(place);
    resize.observe(tip);
    return {
      dismiss,
      destroy() {
        events.abort();
        finishDrag(false);
        dismiss();
        resize.disconnect();
        tip.remove();
        player.removeAttribute("data-ytls-caption-selection");
      }
    };
  }

  globalThis.YTLyricsNativeSelection = {create};
})();
