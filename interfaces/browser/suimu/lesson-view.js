(() => {
  "use strict";

  function node(tag, name, text = "") {
    const el = document.createElement(tag);
    el.className = "ytls-lesson-" + name;
    el.textContent = text;
    return el;
  }

  function control(name, text) {
    const el = node("button", name, text);
    el.type = "button";
    return el;
  }

  function selectedWithin(el) {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || !selection.rangeCount) return "";
    const range = selection.getRangeAt(0);
    if (!el.contains(range.startContainer) || !el.contains(range.endContainer)) return "";
    const selected = range.toString().trim();
    return selected && el.textContent.includes(selected) ? selected : "";
  }

  function create({onExplain, onReplay, onClose, onMark, savedWords}) {
    const element = document.createElement("section");
    element.className = "ytls-lesson";
    element.setAttribute("aria-label", "字幕讲解");
    element.hidden = true;
    const nav = node("div", "nav");
    const back = control("back", "返回字幕");
    const time = node("span", "time");
    nav.append(back, time);

    const body = node("div", "body");
    const heading = node("h3", "heading", "这句的意思");
    const meaning = node("p", "meaning");
    meaning.setAttribute("role", "status");
    const retry = control("retry", "重新讲解");
    const quote = node("blockquote", "quote");
    quote.dir = "auto";
    const focusHint = node("span", "focus-hint", onMark ? "划选原句中的表达，可讲解或加入词库。" : "划选原句中的表达，可单独讲解。");
    const focus = control("focus", "讲选中的表达");
    const selectionBox = node("div", "selection");
    selectionBox.append(focusHint, focus);
    const savePhrase = onMark && globalThis.YTLyricsMarkControl?.create("ytls-lesson-save", onMark, savedWords);
    if (savePhrase) selectionBox.append(savePhrase.element);

    const details = node("details", "details");
    const summary = node("summary", "summary", "表达拆解");
    const chunks = node("dl", "chunks");
    details.append(summary, chunks);
    const usage = node("details", "details");
    const example = node("p", "example");
    example.lang = "en";
    const translation = node("p", "translation");
    usage.append(node("summary", "summary", "换个场景怎么说"), example, translation);
    body.append(heading, meaning, retry, quote, selectionBox, details, usage);

    const actions = node("div", "actions");
    const replay = control("replay", "重听这句");
    const resume = control("continue", "继续播放");
    actions.append(replay, resume);
    element.append(nav, body, actions);

    let current = null;
    let phrase = "";
    const chunkControls = [];
    function clearChunks() {
      for (const save of chunkControls) save.set(null);
      chunkControls.length = 0;
      chunks.replaceChildren();
    }
    function refreshSelection() {
      if (element.hidden) return;
      phrase = selectedWithin(quote);
      focus.hidden = !phrase;
      focusHint.hidden = Boolean(phrase || current?.focusText);
      if (!savePhrase) return;
      const term = phrase || current?.focusText || "";
      const lesson = current?.status === "ready" ? current.lesson : null;
      const exact = lesson?.chunks?.find(part => part.phrase === term);
      const contextGloss = (term === current.focusText ? lesson?.meaning : "") || exact?.explanation || "";
      const data = {term, contextGloss, contextGlossSource:contextGloss ? "lesson" : "",
        quote:current.text, index:current.index, endIndex:current.endIndex, origin:"lesson"};
      savePhrase.set(term && current.status === "ready" ? data : null, current.snapshot);
    }
    function show(state, stamp) {
      const changed = !current || current.index !== state.index || current.text !== state.text ||
        current.focusText !== state.focusText;
      const wasClosed = element.hidden;
      current = state;
      element.hidden = false;
      element.dataset.state = state.status;
      time.textContent = stamp;
      heading.textContent = state.focusText ? "本句词义（AI 讲解）" : "这句的意思";
      if (changed) {
        const pos = state.focusText ? state.text.indexOf(state.focusText) : -1;
        if (pos < 0) quote.textContent = state.text;
        else {
          const mark = node("mark", "mark", state.focusText);
          quote.replaceChildren(document.createTextNode(state.text.slice(0, pos)), mark,
            document.createTextNode(state.text.slice(pos + state.focusText.length)));
        }
        details.open = false;
        usage.open = false;
        body.scrollTop = 0;
      }
      refreshSelection();
      if (state.status === "loading") {
        meaning.textContent = "正在结合前后字幕解读…";
      } else if (state.status === "error") {
        meaning.textContent = state.error || "这次讲解没有完成，可以再试一次。";
      } else {
        meaning.textContent = state.lesson?.meaning || "";
      }
      retry.hidden = state.status !== "error";
      const lesson = state.status === "ready" ? state.lesson : null;
      clearChunks();
      for (const part of lesson?.chunks || []) {
        const term = node("dt", "phrase", part.phrase);
        if (onMark && globalThis.YTLyricsMarkControl?.isMarkable(part.phrase) && state.text.includes(part.phrase)) {
          const save = globalThis.YTLyricsMarkControl.create("ytls-lesson-save-chunk", onMark, savedWords);
          chunkControls.push(save);
          save.set({term:part.phrase, contextGloss:part.explanation, contextGlossSource:"lesson", quote:state.text,
            index:state.index, endIndex:state.endIndex, origin:"lesson"}, state.snapshot);
          term.append(save.element);
        }
        chunks.append(term, node("dd", "explanation", part.explanation));
      }
      details.hidden = !chunks.childElementCount;
      example.textContent = lesson?.example?.english || "";
      translation.textContent = lesson?.example?.chinese || "";
      usage.hidden = !example.textContent;
      if (wasClosed) back.focus({preventScroll:true});
    }

    function close() {
      element.hidden = true;
      current = null;
      phrase = "";
      savePhrase?.set(null);
      clearChunks();
    }

    document.addEventListener("selectionchange", refreshSelection);
    back.addEventListener("click", () => onClose(false));
    resume.addEventListener("click", () => onClose(true));
    replay.addEventListener("click", () => onReplay());
    focus.addEventListener("mousedown", event => event.preventDefault());
    focus.addEventListener("click", event => {
      if (event.isTrusted && phrase && current && current.text.includes(phrase)) {
        onExplain(current.index, phrase, current.endIndex, current.snapshot);
      }
    });
    retry.addEventListener("click", event => {
      if (event.isTrusted && current) onExplain(current.index, current.focusText || "", current.endIndex, current.snapshot);
    });
    element.addEventListener("keydown", event => {
      if (event.key === "Escape" && !window.getSelection()?.toString()) {
        event.stopPropagation();
        onClose(false);
      }
    });

    return {
      element, show, close,
      destroy() { close(); document.removeEventListener("selectionchange", refreshSelection); }
    };
  }

  globalThis.YTLyricsLessonView = {create, selectedWithin};
})();
