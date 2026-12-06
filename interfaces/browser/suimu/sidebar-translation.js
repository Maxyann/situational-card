(() => {
  "use strict";

  function lineAt(node) {
    return (node?.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement)?.closest(".ytls-line");
  }

  // Read only the subtitle lines between the two endpoints. A browser range spanning
  // multiple rows also contains timestamps and action labels.
  function readSelection(list, rows) {
    const selection = window.getSelection();
    if (!selection?.rangeCount || selection.isCollapsed) return null;
    const range = selection.getRangeAt(0);
    const first = lineAt(range.startContainer);
    const last = lineAt(range.endContainer);
    if (!first || !last || !list.contains(first) || !list.contains(last)) return null;
    let index = Number(first.closest(".ytls-cue").dataset.index);
    let endIndex = Number(last.closest(".ytls-cue").dataset.index);
    const prefix = document.createRange();
    function offsetIn(line, node, offset) {
      prefix.selectNodeContents(line);
      prefix.setEnd(node, offset);
      return prefix.toString().length;
    }
    let startOffset = offsetIn(first, range.startContainer, range.startOffset);
    let endOffset = offsetIn(last, range.endContainer, range.endOffset);
    // Dragging across a row edge can include an empty endpoint or a trailing
    // space before the next sentence. Keep playback and text on the same words.
    while (index < endIndex && !rows[index].text.slice(startOffset).trim()) { index++; startOffset = 0; }
    while (endIndex > index && !rows[endIndex].text.slice(0, endOffset).trim()) {
      endIndex--;
      endOffset = rows[endIndex].text.length;
    }
    const parts = rows.slice(index, endIndex + 1).map(row => row.text);
    const quote = parts.join(" ");
    const head = parts[0].slice(startOffset);
    startOffset += head.length - head.trimStart().length;
    const tail = parts.at(-1).slice(0, endOffset);
    endOffset = tail.trimEnd().length;
    parts[parts.length - 1] = parts.at(-1).slice(0, endOffset);
    parts[0] = parts[0].slice(startOffset);
    const term = parts.join(" ").trim();
    return term ? {term, quote, index, endIndex, startOffset, endOffset, origin:"sidebar"} : null;
  }

  function create({panel, list, getRows, getLanguage, getSentence, getReplayRange, getTranslationContext, playExcerpt, captureMark, onMark, savedWords, onExplain}) {
    const bar = document.createElement("section");
    bar.className = "ytls-selection-bar";
    bar.lang = "zh-CN";
    bar.setAttribute("aria-label", "字幕翻译");
    bar.hidden = true;
    const title = document.createElement("strong");
    title.className = "ytls-selected-text";
    title.dir = "auto";
    const meaning = document.createElement("p");
    meaning.className = "ytls-selection-meaning";
    meaning.lang = "zh-CN";
    meaning.setAttribute("role", "status");
    const actions = document.createElement("div");
    actions.className = "ytls-selection-actions";
    function button(name, label) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "ytls-selection-" + name;
      button.textContent = label;
      return button;
    }
    const close = button("close", "×");
    close.setAttribute("aria-label", "关闭翻译");
    const replay = button("replay", "听原句");
    replay.title = "从句首播放，到句尾暂停";
    const switchProvider = button("provider", "AI 语境翻译");
    const retry = button("retry", "重试翻译");
    const explain = button("explain", "问 AI：讲讲这句");
    explain.title = "结合前后字幕讲解这句话";
    const save = onMark && globalThis.YTLyricsMarkControl.create("ytls-save-selection", onMark, savedWords);
    actions.append(replay);
    if (save) actions.append(save.element);
    actions.append(switchProvider, explain, retry);
    const heading = document.createElement("div");
    heading.className = "ytls-selection-heading";
    heading.append(title, close);
    const floating = globalThis.YTLyricsFloatingCard;
    const content = floating.setContent(bar, actions, heading, meaning);
    let current = null;
    let releaseReplay = null;
    const events = new AbortController();
    const resize = new ResizeObserver(place);
    function place() {
      if (!current) return;
      const bounds = panel.getBoundingClientRect();
      bar.hidden = !bounds.width || bounds.bottom <= 0 || bounds.top >= document.documentElement.clientHeight;
      if (bar.hidden) return;
      // Pin to the chosen height on the panel while playback scrolls the rows.
      const anchor = new DOMRect(bounds.left + bounds.width / 2, bounds.top + current.heightRatio * bounds.height, 0, 0);
      floating.place(bar, bounds, anchor, true);
    }

    function heightRatio(item, mode) {
      const range = mode === "selection" && window.getSelection()?.rangeCount
        ? window.getSelection().getRangeAt(0) : null;
      const rect = range?.getBoundingClientRect() || getRows()[item.anchorIndex ?? item.index].line.getBoundingClientRect();
      const bounds = panel.getBoundingClientRect();
      const view = list.getBoundingClientRect();
      const y = Math.max(view.top, Math.min(view.bottom, rect.top + rect.height / 2));
      return (y - bounds.top) / (bounds.height || 1);
    }


    function clear() {
      releaseReplay?.();
      releaseReplay = null;
      current?.controller.abort();
      current = null;
      floating.release(clear);
      resize.disconnect();
      bar.hidden = true;
      save?.set(null);
    }

    function closeResult(restoreFocus = false) {
      const row = restoreFocus && current && bar.contains(document.activeElement) ? getRows()[current.anchorIndex ?? current.index] : null;
      const s = window.getSelection();
      if (s && list.contains(s.anchorNode)) s.removeAllRanges();
      clear();
      row?.button.parentElement?.querySelector(".ytls-translate-cue")?.focus({preventScroll:true});
    }

    function show(item, mode, force = false, useModel = false) {
      const language = getLanguage();
      if (!force && current?.term === item.term && current.index === item.index &&
          current.endIndex === item.endIndex && current.quote === item.quote && current.language === language &&
          current.startOffset === item.startOffset && current.endOffset === item.endOffset && current.mode === mode) {
        if (mode === "row") {
          current.anchorIndex = item.anchorIndex;
          current.heightRatio = heightRatio(item, mode);
          place();
        }
        return;
      }
      releaseReplay?.();
      releaseReplay = null;
      current?.controller.abort();
      const request = {...item, mode, language, useModel, controller:new AbortController(), heightRatio: force ? current.heightRatio : heightRatio(item, mode),
        sourceStart:getRows()[item.index].start, snapshot:captureMark?.(item), replayRange:getReplayRange(item)};
      const {mode:translationMode, renderGloss} = globalThis.YTLyricsGlossView;
      const context = getTranslationContext(item, request.snapshot);
      const sentence = context.sentence;
      request.details = force ? item.details : {...item, lookupScope:sentence ? "sentence" : "selection"};
      bar.dataset.mode = mode;
      floating.open(clear);
      current = request;
      content.scrollTop = 0;
      title.textContent = item.term;
      title.title = item.term;
      const {lookup, provider, switchLabel} = translationMode(useModel, sentence);
      renderGloss(meaning, request.details, {sentence, status:provider === "local" ? "正在查本地词典…" : "正在翻译…", provider});
      switchProvider.textContent = switchLabel;
      retry.textContent = provider === "local" ? "重试查词" : "重试翻译";
      retry.hidden = true;
      replay.hidden = !request.replayRange;
      explain.hidden = !item.sentence || !onExplain;
      save?.set(request.details, request.snapshot);
      const portal = document.fullscreenElement || document.body;
      if (bar.parentNode !== portal) portal.append(bar);
      place();
      resize.observe(panel);
      resize.observe(bar);
      globalThis.YTLyricsContext.ready.then(() => {
        if (current !== request) return;
        lookup(request.details, request.snapshot, language, {...context, explicitProvider:force}, request.controller.signal, (details, status, failed) => {
          if (current !== request) return;
          request.details = details;
          save?.set(details, request.snapshot);
          renderGloss(meaning, details, {sentence:context.sentence, status, provider});
          retry.hidden = !failed;
        });
      });
    }

    function sync(allowLookup) {
      const rows = getRows();
      const selection = readSelection(list, rows);
      if (selection) {
        if (allowLookup) show(selection, "selection");
        return;
      }
      const selectionOwner = window.getSelection()?.anchorNode;
      if (bar.contains(selectionOwner) || bar.contains(document.activeElement)) return;
      if (current?.mode === "selection") clear();
    }

    function validate() {
      if (!current) return;
      const quote = getRows().slice(current.index, current.endIndex + 1).map(row => row.text).join(" ");
      if (quote !== current.quote || getRows()[current.index]?.start !== current.sourceStart ||
          getLanguage() !== current.language) clear();
    }

    function showRow(index, fromKeyboard) {
      const sentence = getSentence(index);
      if (!sentence) return;
      const quote = getRows().slice(sentence.index, sentence.endIndex + 1).map(row => row.text).join(" ");
      const s = window.getSelection();
      if (s && !s.isCollapsed) s.removeAllRanges();
      show({term:sentence.text, quote, index:sentence.index, endIndex:sentence.endIndex,
        startOffset:sentence.startOffset, endOffset:sentence.endOffset, anchorIndex:index, sentence, origin:"sidebar"}, "row");
      if (fromKeyboard) close.focus({preventScroll:true});
    }

    document.addEventListener("pointerdown", event => {
      if (current && !bar.contains(event.target) && !list.contains(event.target)) clear();
    }, {capture:true, signal:events.signal});
    document.addEventListener("scroll", event => {
      if (current && (event.target === document || event.target.contains?.(panel))) place();
    }, {capture:true, passive:true, signal:events.signal});
    window.addEventListener("resize", place, {passive:true, signal:events.signal});
    bar.addEventListener("mousedown", event => {
      if (event.target.closest("button")) event.preventDefault();
    });
    close.addEventListener("click", () => closeResult(true));
    switchProvider.addEventListener("click", event => {
      if (event.isTrusted && current) show(current, current.mode, true, !current.useModel);
    });
    retry.addEventListener("click", event => {
      if (event.isTrusted && current) show(current, current.mode, true, current.useModel);
    });
    replay.addEventListener("click", event => {
      if (event.isTrusted && current?.replayRange) releaseReplay = playExcerpt(current.replayRange);
    });
    explain.addEventListener("click", event => {
      if (!event.isTrusted || !current?.sentence) return;
      const snapshot = current.snapshot && {...current.snapshot, startOffset:current.startOffset, endOffset:current.endOffset};
      onExplain?.(current.index, "", current.endIndex, snapshot);
    });

    return {element:bar, clear, closeResult, sync, validate, showRow,
      destroy() { clear(); events.abort(); bar.remove(); }
    };
  }

  globalThis.YTLyricsSidebarTranslation = {create, readSelection};
})();
