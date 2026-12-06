(() => {
  "use strict";

  const statusText = {
    loading: "正在读取字幕…",
    empty: "这个视频暂无可用字幕。",
    error: "暂时无法读取字幕。",
    live: "等待下一句字幕…",
  };

  function node(tag, className, text) {
    const element = document.createElement(tag);
    element.className = "ytls-" + className;
    if (text) element.textContent = text;
    return element;
  }

  function button(className, text, label) {
    const element = node("button", className, text);
    element.type = "button";
    if (label) {
      element.title = label;
      element.setAttribute("aria-label", label);
    }
    return element;
  }

  function timestamp(seconds) {
    const time = Math.max(0, Math.floor(seconds));
    const hours = Math.floor(time / 3600);
    const minutes = Math.floor(time / 60) % 60;
    const remainder = String(time % 60).padStart(2, "0");
    return hours
      ? hours + ":" + String(minutes).padStart(2, "0") + ":" + remainder
      : minutes + ":" + remainder;
  }

  function create({ onSeek, onClose, onTrackChange, onRetry, onExplain, onReplay, onLessonClose, onMark, savedWords, captureMark, getSentence, getReplayRange, getTranslationContext, playExcerpt, getLanguage = () => "en" } = {}) {
    const element = node("section", "panel");
    element.setAttribute("aria-label", "滚动字幕");
    element.lang = "zh-CN";

    const header = node("div", "header");
    const title = node("h2", "title", "滚动字幕");
    const tracks = node("select", "tracks");
    tracks.setAttribute("aria-label", "字幕语言");
    tracks.title = "字幕语言";
    tracks.hidden = true;
    const close = button("close", "", "收起滚动字幕");
    close.hidden = !onClose;
    header.append(title, tracks, close);

    const statusBox = node("div", "status");
    const statusMessage = node("p", "message");
    statusMessage.setAttribute("role", "status");
    const retry = button("retry", "重新读取");
    statusBox.append(statusMessage, retry);

    const list = node("ol", "list");
    list.setAttribute("aria-label", "按时间排列的字幕");
    const liveInfo = node("div", "live-info");
    const follow = button("follow", "回到当前字幕");
    const lessonView = onExplain && globalThis.YTLyricsLessonView?.create({
      onExplain, onReplay, onClose: onLessonClose, onMark, savedWords
    });
    const translation = globalThis.YTLyricsSidebarTranslation.create({
      panel:element, list, getRows: () => rows, getLanguage, getSentence, getReplayRange, getTranslationContext, playExcerpt, captureMark, onMark, savedWords, onExplain
    });
    element.append(header, statusBox, list, liveInfo, follow);
    if (lessonView) element.append(lessonView.element);

    let rows = [];
    let lessonIndex = -1;
    let active = -1;
    let manual = false;
    let status = "loading";
    let message = "";
    let actionLabel = "";
    let frame = 0;
    let destroyed = false;
    let held = false;
    let wordHeld = false;
    let selectionHeld = false;
    let dragLine = null;
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

    function refreshView() {
      const showRows = rows.length > 0 && (status === "ready" || status === "live");
      list.hidden = !showRows;
      if (!showRows) translation.clear();
      statusBox.hidden = showRows;
      statusMessage.textContent = message || statusText[status] || statusText.empty;
      const offerAction = Boolean(onRetry && (actionLabel || status === "error" || status === "empty"));
      retry.hidden = !offerAction;
      retry.textContent = actionLabel || "重新读取";
      if (showRows && offerAction) {
        if (retry.parentElement !== element) element.insertBefore(retry, follow);
      } else if (retry.parentElement !== statusBox) statusBox.append(retry);
      liveInfo.hidden = !(status === "live" && showRows && message);
      liveInfo.textContent = liveInfo.hidden ? "" : message;
      follow.hidden = !manual || !showRows || active < 0;
    }

    function scrollToActive(instant) {
      cancelAnimationFrame(frame);
      if (destroyed || held || manual || active < 0 || list.hidden || document.hidden) return;
      const initial = list.scrollTop;
      const started = performance.now();
      function step(now) {
        if (!element.isConnected || manual || held || !list.clientHeight || !rows[active]) return;
        const rect = rows[active].button.parentElement.getBoundingClientRect();
        const offset = rect.top - list.getBoundingClientRect().top;
        const inset = Math.max(8, (list.clientHeight - rect.height) / 2);
        const target = Math.max(0, Math.min(list.scrollHeight - list.clientHeight, list.scrollTop + offset - inset));
        const t = instant || reducedMotion.matches ? 1 : Math.min(1, (now - started) / 430);
        list.scrollTop = initial + (target - initial) * (1 - (1 - t) ** 3);
        if (t < 1 && !document.hidden) frame = requestAnimationFrame(step);
      }
      frame = requestAnimationFrame(step);
    }

    function holdFollow(value) {
      wordHeld = value;
      syncHold();
    }

    function syncHold() {
      const value = wordHeld || selectionHeld;
      if (held === value || destroyed) return;
      held = value;
      if (value) cancelAnimationFrame(frame);
      else scrollToActive(false);
    }

    function setActive(index, { instant = false, force = false } = {}) {
      index = Number.isInteger(index) && rows[index] ? index : -1;
      if (force) manual = false;
      if (index === active && !force) return;
      if (rows[active]) rows[active].button.removeAttribute("aria-current");
      if (rows[0]) rows[active < 0 ? 0 : active].button.tabIndex = -1;
      active = index;
      if (rows[active]) rows[active].button.setAttribute("aria-current", "true");
      if (rows[0]) rows[active < 0 ? 0 : active].button.tabIndex = 0;
      follow.hidden = !manual || active < 0 || list.hidden;
      scrollToActive(instant);
    }

    function setCues(items) {
      let common = 0;
      while (common < items.length && common < rows.length &&
             items[common].start === rows[common].start && items[common].text === rows[common].text) {
        common++;
      }
      const oldActive = active;
      if (active >= common) active = -1;
      for (let i = common; i < rows.length; i++) rows[i].button.parentElement.remove();
      rows.length = common;
      const fragment = document.createDocumentFragment();
      for (let i = common; i < items.length; i++) {
        const { start, text } = items[i];
        const item = node("li", "item");
        const row = button("cue");
        row.dataset.index = String(i);
        row.tabIndex = -1;
        const time = node("span", "time", timestamp(start));
        time.title = "跳到 " + timestamp(start);
        const line = node("span", "line", text);
        line.dir = "auto";
        row.append(time, line);
        item.append(row);
        const actions = node("div", "cue-actions");
        actions.append(button("translate-cue", "翻译", "查看整句译文 · " + timestamp(start)));
        if (lessonView) actions.append(button("explain", "讲讲这句", "讲讲这句 · " + timestamp(start)));
        item.append(actions);
        fragment.append(item);
        rows.push({ button: row, line, start, text });
      }
      list.append(fragment);
      translation.validate();
      if (!rows.length) manual = false;
      if (status !== "live") {
        status = rows.length ? "ready" : "empty";
        message = "";
        actionLabel = "";
      }
      refreshView();
      if (oldActive >= common && oldActive < rows.length) setActive(oldActive, { instant: true });
      else if (rows.length && active < 0) rows[0].button.tabIndex = 0;
    }

    function markManual() {
      if (manual || list.scrollHeight <= list.clientHeight) return;
      manual = true;
      cancelAnimationFrame(frame);
      list.scrollTo({ top: list.scrollTop, behavior: "instant" });
      follow.hidden = active < 0;
    }

    tracks.addEventListener("change", () => onTrackChange?.(tracks.value));
    close.addEventListener("click", () => onClose?.());
    retry.addEventListener("click", () => onRetry?.());
    follow.addEventListener("click", () => {
      setActive(active, { force: true });
      rows[active]?.button.focus({ preventScroll: true });
    });
    list.addEventListener("wheel", (event) => {
      if (event.deltaY) markManual();
    }, { passive: true });
    list.addEventListener("touchmove", markManual, { passive: true });
    list.addEventListener("pointerdown", (event) => {
      if (event.target === list && event.clientX >= list.getBoundingClientRect().right - 14) markManual();
    });
    // Keep a selected expression intact when its adjacent explain button takes the click.
    list.addEventListener("mousedown", event => {
      if (event.target.closest(".ytls-cue-actions")) event.preventDefault();
    });
    // Freeze the scrolling geometry before the drag starts. Showing the manual-follow
    // control here would resize the list and move the selected words under the pointer.
    function releaseSelection(allowLookup = false) {
      if (!dragLine && !list.hidden && !element.hidden && !element.hasAttribute("data-lesson-open")) translation.sync(allowLookup === true);
      if (!selectionHeld || dragLine) return;
      const range = window.getSelection();
      if (range && !range.isCollapsed && list.contains(range.anchorNode) && list.contains(range.focusNode)) return;
      selectionHeld = false;
      syncHold();
    }
    function endDrag(event) {
      if (!dragLine) return;
      dragLine = null;
      releaseSelection(event.isTrusted && event.type === "pointerup");
    }
    list.addEventListener("pointerdown", event => {
      if (event.isTrusted && event.button === 0 && (dragLine = event.target.closest(".ytls-line"))) {
        selectionHeld = true;
        syncHold();
      }
    });
    document.addEventListener("pointerup", endDrag, true);
    document.addEventListener("pointercancel", endDrag, true);
    function keyboardSelection(event) {
      if (event.isTrusted && event.shiftKey && /^(Arrow(Left|Right|Up|Down)|Home|End|PageUp|PageDown)$/.test(event.key)) {
        releaseSelection(true);
      }
    }
    document.addEventListener("keyup", keyboardSelection);
    document.addEventListener("selectionchange", releaseSelection);
    list.addEventListener("click", (event) => {
      const action = event.target.closest(".ytls-cue-actions button");
      if (action) {
        if (!event.isTrusted) return;
        const index = Number(action.closest(".ytls-item").querySelector(".ytls-cue").dataset.index);
        if (action.classList.contains("ytls-translate-cue")) translation.showRow(index, event.detail === 0);
        else onExplain?.(index, globalThis.YTLyricsLessonView.selectedWithin(rows[index].line));
        return;
      }
      const row = event.target.closest(".ytls-cue");
      if (!row) return;
      const index = Number(row.dataset.index);
      if (globalThis.YTLyricsSidebarTranslation.readSelection(list, rows)) return;
      translation.clear();
      setActive(index, { instant: true, force: true });
      onSeek?.(rows[index].start);
    });
    list.addEventListener("keydown", (event) => {
      const row = event.target.closest(".ytls-cue");
      if (!row) return;
      const index = Number(row.dataset.index);
      const targets = { ArrowUp: index - 1, ArrowDown: index + 1, Home: 0, End: rows.length - 1 };
      if (event.key === "PageUp" || event.key === "PageDown") markManual();
      if (!Object.hasOwn(targets, event.key)) return;
      event.preventDefault();
      markManual();
      const target = rows[Math.min(rows.length - 1, Math.max(0, targets[event.key]))].button;
      target.focus({ preventScroll: true });
      const top = target.getBoundingClientRect().top - list.getBoundingClientRect().top;
      if (top < 0 || top + target.offsetHeight > list.clientHeight) list.scrollTop += top - list.clientHeight / 2;
    });

    function escapeTranslation(event) {
      if (event.key === "Escape" && !translation.element.hidden) translation.closeResult(true);
    }
    document.addEventListener("keydown", escapeTranslation);
    const observer = new ResizeObserver(() => {
      if (!list.clientHeight) return;
      list.style.setProperty("--ytls-edge-space", Math.max(0, list.clientHeight / 2 - 28) + "px");
      scrollToActive(true);
    });
    function onMotionPreference() {
      scrollToActive(true);
    }
    function onVisibility() {
      if (document.hidden) cancelAnimationFrame(frame);
      else scrollToActive(true);
    }
    reducedMotion.addEventListener("change", onMotionPreference);
    document.addEventListener("visibilitychange", onVisibility);
    observer.observe(list);
    refreshView();

    return {
      element, setCues, setActive, holdFollow, clearTranslation:translation.closeResult,
      showLesson(state) {
        if (!lessonView) return;
        lessonIndex = state.index;
        const selection = window.getSelection();
        if (!selection?.isCollapsed && list.contains(selection?.anchorNode)) selection.removeAllRanges();
        translation.clear();
        cancelAnimationFrame(frame);
        element.setAttribute("data-lesson-open", "");
        const start = state.start ?? rows[state.index]?.start;
        lessonView.show(state, Number.isFinite(start) ? timestamp(start) : "");
      },
      closeLesson() {
        if (!lessonView || lessonView.element.hidden) return;
        const trigger = rows[lessonIndex]?.button.parentElement.querySelector(".ytls-explain");
        lessonView.close();
        element.removeAttribute("data-lesson-open");
        lessonIndex = -1;
        if (element.isConnected && !element.hidden) {
          const target = trigger && getComputedStyle(trigger).visibility === "visible" ? trigger : rows[active]?.button;
          target?.focus({preventScroll:true});
          scrollToActive(true);
        }
      },
      setStatus(kind, text = "", action = "") {
        status = kind;
        message = text;
        actionLabel = action;
        if (kind === "loading") manual = false;
        refreshView();
      },
      setTracks(items, selectedId) {
        tracks.replaceChildren();
        for (const { id, label } of items) {
          const option = document.createElement("option");
          option.value = id;
          option.textContent = label;
          tracks.append(option);
        }
        if (selectedId != null) tracks.value = selectedId;
        tracks.hidden = !items.length;
        tracks.disabled = !onTrackChange || items.length === 1;
      },
      setHeight(px) {
        if (Number.isFinite(px) && px > 0) element.style.setProperty("--ytls-height", px + "px");
        else element.style.removeProperty("--ytls-height");
      },
      destroy() {
        destroyed = true;
        translation.destroy();
        document.removeEventListener("keydown", escapeTranslation);
        observer.disconnect();
        document.removeEventListener("pointerup", endDrag, true);
        document.removeEventListener("pointercancel", endDrag, true);
        document.removeEventListener("selectionchange", releaseSelection);
        document.removeEventListener("keyup", keyboardSelection);
        lessonView?.destroy();
        reducedMotion.removeEventListener("change", onMotionPreference);
        document.removeEventListener("visibilitychange", onVisibility);
        cancelAnimationFrame(frame);
        element.remove();
        rows = [];
      },
    };
  }

  globalThis.YTLyricsPanel = { create };
})();
