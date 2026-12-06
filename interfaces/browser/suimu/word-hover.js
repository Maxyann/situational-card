(() => {
  "use strict";

  const words = /\p{Script=Latin}[\p{Script=Latin}\p{M}]*(?:['’ʼ‐‑-]\p{Script=Latin}[\p{Script=Latin}\p{M}]*)*/gu;
  const highlightName = "ytls-hover-word";
  const inside = (r, x, y) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;

  // A caret indicates a nearby text boundary even in blank space. Require a hit
  // on a rendered word fragment as well, including for words wrapping over two lines.
  function hitInText(node, x, y, offset) {
    for (const match of node.data.matchAll(words)) {
      const start = match.index;
      const end = start + match[0].length;
      if (offset !== undefined) {
        if (start > offset) break;
        if (end < offset) continue;
      }
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, end);
      const fragment = Array.from(range.getClientRects()).findIndex(rect => inside(rect, x, y));
      if (fragment >= 0) return {node, start, range, fragment, text: match[0]};
    }
    return null;
  }

  function isMarkable(term) {
    return typeof term === "string" && term.length <= 240 && /\p{Script=Latin}/u.test(term);
  }

  function contextualDetails(details, snapshot) {
    const contextGloss = globalThis.YTLyricsContext.lookup(details.term, snapshot);
    return contextGloss ? {...details, contextGloss,
      contextGlossSource:globalThis.YTLyricsContext.source(details.term, snapshot)} : details;
  }

  function glossSections(details, {sentence = false, status = "", provider = sentence ? "mymemory" : "local"} = {}) {
    const sections = [];
    if (details.contextGloss) {
      const subject = sentence ? "本句译文" : "本句词义";
      const attribution = {lesson:"（AI 讲解）", translation:"（AI 语境翻译）"};
      sections.push({kind:"context", heading:subject + (attribution[details.contextGlossSource] || ""), text:details.contextGloss});
    }
    if (details.modelTranslation && details.modelTranslation !== details.contextGloss) {
      sections.push({kind:"context", heading:"AI 语境翻译", text:details.modelTranslation});
    }
    if (sentence && details.reviewedGloss) {
      const checked = {kind:"context", heading:details.reviewIncludesAdjacent ? "字幕校对译文（含相邻内容）" : "整句校对译文", text:details.reviewedGloss};
      if (provider === "model") sections.push(checked);
      else sections.unshift(checked);
    } else if (sentence && details.onlineGloss) {
      const web = {kind:"web", heading:"web翻译（MyMemory）", text:details.onlineGloss};
      if (provider === "model") sections.push(web);
      else sections.unshift(web);
    }
    if (!sentence && details.dictionaryEntry?.senses?.length) {
      const {headword, senses, form} = details.dictionaryEntry;
      let label = "本地词典";
      const spelling = word => word.normalize("NFKC").trim().toLowerCase().replace(/[’‘ʼ]/g, "'").replace(/[‐‑–]/g, "-").replace(/\s+/g, " ");
      if (headword && spelling(headword) !== spelling(details.term)) label += " · " + headword;
      if (form) label += "（" + form + "）";
      const section = {kind:"dictionary", heading:label, text:senses.slice(0, 5).join("\n"), extra:senses.slice(5)};
      if (provider === "model") sections.push(section);
      else sections.unshift(section);
    }
    if (status) sections.push({text:status});
    if (details.archiveStatus) sections.push({text:details.archiveStatus});
    if (!sections.length) sections.push({text:"暂无译文。"});
    return sections;
  }

  function glossText(details, options) {
    return glossSections(details, options).map(({heading, text, extra = []}) =>
      [heading, text, ...extra].filter(Boolean).join("\n")).join("\n\n");
  }

  function renderGloss(container, details, options) {
    const previous = container.querySelector?.(".ytls-more-senses");
    const reuse = previous && previous.dataset.term === details.term;
    const focusedSummary = reuse && previous.contains(document.activeElement) ? document.activeElement : null;
    const blocks = glossSections(details, options).map(({kind, heading, text, extra}) => {
      const block = document.createElement("span");
      block.className = "ytls-gloss-section";
      if (!heading) {
        block.textContent = text;
        return block;
      }
      block.dataset.glossKind = kind;
      const label = document.createElement("span");
      label.className = "ytls-gloss-label";
      label.textContent = heading;
      const body = document.createElement("span");
      body.className = "ytls-gloss-body";
      body.textContent = text;
      block.append(label, body);
      if (extra?.length) {
        const more = reuse ? previous : document.createElement("details");
        if (!reuse) {
          more.className = "ytls-more-senses";
          more.dataset.term = details.term;
          const summary = document.createElement("summary");
          summary.textContent = "其余 " + extra.length + " 项释义";
          const rest = document.createElement("span");
          rest.className = "ytls-gloss-body";
          rest.textContent = extra.join("\n");
          more.append(summary, rest);
        }
        block.append(more);
      }
      return block;
    });
    container.replaceChildren(...blocks);
    if (focusedSummary?.isConnected) focusedSummary.focus({preventScroll:true});
  }

  function lookupDetails(details, snapshot, sentence, preparedGloss) {
    const reference = contextualDetails({...details, lookupScope:sentence ? "sentence" : "selection"}, snapshot);
    if (!sentence && preparedGloss) {
      reference.modelTranslation = preparedGloss;
      if (!reference.contextGloss || reference.contextGlossSource === "translation") {
        reference.contextGloss = preparedGloss;
        reference.contextGlossSource = "translation";
      }
    }
    delete reference.translationReady;
    if (sentence) delete reference.dictionaryEntry;
    else {
      delete reference.onlineGloss;
      delete reference.reviewedGloss;
    }
    return reference;
  }

  async function restoreGlosses(details, target, context, includeModel = false) {
    const reviewed = context.sentence && await context.readReviewed?.();
    let restored = details;
    if (reviewed) {
      restored = {...details, reviewedGloss:reviewed.text, reviewIncludesAdjacent:reviewed.includesAdjacent};
      delete restored.onlineGloss;
      if (!includeModel || !reviewed.includesAdjacent) return restored;
    }
    if (target && !context.preparedGloss) {
      const archive = globalThis.YTLyricsLookupHistory;
      const {model, mymemory} = await archive.readSources(target);
      if (context.sentence && !reviewed) restored = archive.apply(restored, mymemory);
      restored = archive.apply(restored, model);
    }
    return restored;
  }

  function translateLocal(details, snapshot, language, context, signal, update) {
    let reference = lookupDetails(details, snapshot, false, context.preparedGloss);
    const archive = globalThis.YTLyricsLookupHistory;
    const target = archive?.target(details, snapshot, language, context);
    let pending = true, failed = false;
    let status = "正在查本地词典…";
    function publish() {
      if (!signal.aborted) update(pending ? {...reference, translationReady:result} : reference, status, failed);
    }
    const result = Promise.resolve().then(() => globalThis.YTLyricsLocalDictionary.lookup(details.term, language))
      .then(entry => {
        if (entry?.senses?.length) {
          reference = {...reference, dictionaryEntry:entry};
          status = "";
        } else {
          delete reference.dictionaryEntry;
          status = context.preparedGloss ? "" : "本地词典未收录，可使用 AI 语境翻译。";
        }
      }, () => {
        status = "本地词典读取失败。";
        failed = true;
      }).then(() => {
        pending = false;
        publish();
        return reference;
      });
    publish();
    if (target && !context.preparedGloss) {
      // A slow native archive must never delay reading or saving the local entry.
      archive.readSources(target).then(({model}) => {
        if (signal.aborted || !model) return;
        reference = archive.apply(reference, model);
        publish();
      });
    }
  }

  function translateCaption(details, snapshot, language, context, signal, update) {
    const translator = globalThis.YTLyricsTranslation;
    let reference = lookupDetails(details, snapshot, context.sentence, context.preparedGloss);
    const loading = "正在用 AI 结合字幕语境翻译…";
    const archive = globalThis.YTLyricsLookupHistory;
    const target = archive?.target(details, snapshot, language, context);
    const result = (async () => {
      try {
        reference = await restoreGlosses(reference, target, context, true);
        if (signal.aborted) return reference;
        if (!reference.modelTranslation && reference.contextGlossSource === "translation") {
          reference = {...reference, modelTranslation:reference.contextGloss};
        }
        if (!reference.modelTranslation && (!reference.reviewedGloss || reference.reviewIncludesAdjacent)) {
          const perform = () => translator.translate(details.term, language, null, context, signal);
          const answer = archive ? await archive.observe(target, "model",
            translator.translationPayload(details.term, context), perform) : await perform();
          reference = {...reference, modelTranslation:answer.gloss, archiveStatus:answer.archiveStatus};
          const repeated = globalThis.YTLyricsContext.repeated(details.term, snapshot?.cue || context.quote);
          if ((!reference.contextGloss || reference.contextGlossSource === "translation") && !repeated) {
            Object.assign(reference, {contextGloss:answer.gloss, contextGlossSource:"translation"});
            if (!context.sentence && isMarkable(details.term)) {
              globalThis.YTLyricsContext.remember(details.term, snapshot, answer.gloss, "translation");
            }
          }
        }
        if (!signal.aborted) update(reference);
      } catch (error) {
        if (!signal.aborted) update(reference, error?.message || "AI 语境翻译暂时不可用。", true);
      }
      return reference;
    })();
    update({...reference, translationReady:result}, loading);
  }

  function translateOnline(details, snapshot, language, context, signal, update) {
    if (!context.sentence) return translateLocal(details, snapshot, language, context, signal, update);
    let reference = lookupDetails(details, snapshot, true);
    const archive = globalThis.YTLyricsLookupHistory;
    const source = globalThis.YTLyricsTranslation.isEnglish(language) ? "en" : language.replace(/_/g, "-");
    const target = archive?.target(details, snapshot, language, context);
    async function lookup(text, target) {
      const request = {q:text, langpair:source + "|zh-CN"};
      async function perform() {
        const reply = await chrome.runtime.sendMessage({type:"suimu-online", scope:"sentence", text, language:source});
        if (!reply?.ok) throw new Error(reply?.error || "MyMemory 暂时无法连接。");
        return {gloss:reply.translation, cached:reply.cached, request:reply.request || request};
      }
      return archive ? archive.observe(target, "mymemory", request, perform) : perform();
    }
    const text = details.term.trim();
    const result = (async () => {
      reference = await restoreGlosses(reference, target, context);
      if (signal.aborted) return reference;
      const queryTerm = !(context.sentence && reference.reviewedGloss) && (context.explicitProvider || !reference.onlineGloss);
      update({...reference, translationReady:result}, queryTerm ? "正在查询 MyMemory…" : "");
      try {
        if (queryTerm) {
          const term = await lookup(text, target);
          reference.onlineGloss = term.gloss;
          reference.archiveStatus = term.archiveStatus;
          if (term.best?.provider === "model") reference = archive.apply(reference, term.best);
        }
        if (!signal.aborted) update(reference);
      } catch (error) {
        const message = error?.message || "";
        if (!signal.aborted) update(reference, message.includes("MyMemory") || message.includes("请选择")
          ? message : "web翻译连接失败，请重试。", true);
      }
      return reference;
    })();
    update({...reference, translationReady:result}, "正在读取译文…");
  }

  function mode(useModel, sentence) {
    if (useModel) return {lookup:translateCaption, provider:"model", switchLabel:sentence ? "web翻译" : "本地词典"};
    return {lookup:sentence ? translateOnline : translateLocal, provider:sentence ? "mymemory" : "local", switchLabel:"AI 语境翻译"};
  }

  // All three entry points share the same explicit save/retry interaction.
  function createMarkControl(className, onMark, savedWords) {
    const element = document.createElement("div");
    element.className = "ytls-mark-control";
    const button = document.createElement("button");
    button.type = "button";
    button.className = className;
    const status = document.createElement("span");
    status.className = "ytls-mark-message";
    status.setAttribute("role", "status");
    element.append(button, status);
    let item = null;
    let snapshot;
    let revision = 0;
    let unsubscribe;

    function showMembership() {
      if (element.dataset.state) return;
      const known = item && savedWords?.has(item.term);
      button.textContent = known ? "已加入" : item && savedWords?.loading ? "查询词库中…" : "加入词库";
      button.title = known ? "词库已有“" + item.term + "”。点击保存当前字幕出处或更新本句词义。"
        : item ? "将“" + item.term + "”和当前字幕出处加入词库" : "";
    }

    function set(data, captured) {
      element.hidden = !onMark || !isMarkable(data?.term);
      if (data && item && data.term === item.term && data.quote === item.quote &&
          data.index === item.index && data.origin === item.origin &&
          captured?.videoId === snapshot?.videoId && captured?.startMs === snapshot?.startMs &&
          captured?.language === snapshot?.language) {
        item = data;
        return;
      }
      revision++;
      item = data;
      snapshot = captured;
      button.disabled = false;
      status.textContent = "";
      delete element.dataset.state;
      unsubscribe?.();
      unsubscribe = !element.hidden ? savedWords?.subscribe(showMembership) : null;
      showMembership();
    }

    button.addEventListener("mousedown", event => event.preventDefault());
    button.addEventListener("click", async event => {
      event.stopPropagation();
      if (!event.isTrusted || !onMark || !item || element.hidden || button.disabled) return;
      const version = revision;
      button.disabled = true;
      button.textContent = "保存中…";
      element.dataset.state = "saving";
      status.textContent = "";
      try {
        const captured = snapshot;
        const details = item.translationReady ? await item.translationReady : item;
        const result = await onMark(details, captured);
        if (version !== revision) return;
        if (!result?.ok) throw new Error(result?.error || "未能保存，请重试。");
        const label = result.updated ? "已更新本句词义" : result.already ? "此处已标记" : "已加入词库";
        button.textContent = "已加入";
        button.title = label;
        element.dataset.state = "saved";
        const imageStatus = {saved:"已保存视频截图", existing:"已有视频截图", pending:"视频截图待补"};
        status.textContent = imageStatus[result.frameStatus] || label;
      } catch (error) {
        if (version !== revision) return;
        element.dataset.state = "error";
        button.textContent = "重新保存";
        button.disabled = false;
        status.textContent = error?.message || "未能保存，请重试。";
      }
    });
    set(null);
    return {element, set};
  }

  function captionContext(hit, row, getRows) {
    const parent = hit.node.parentElement;
    const line = row ? parent.closest(".ytls-line") :
      parent.closest(".caption-visual-line") ||
      parent.closest(".ytp-caption-segment");
    let elements = [line];
    if (row) {
      const index = Number(row.dataset.index);
      const cues = getRows?.();
      const cue = cues?.[index];
      // YouTube often wraps a single phrase across adjacent timestamped cues.
      if (cue && cues[index - 1] && cue.start - cues[index - 1].end <= 1.2) {
        const previous = row.parentElement.previousElementSibling?.querySelector(".ytls-line");
        if (previous) elements.unshift(previous);
      }
      if (cue && cues[index + 1] && cues[index + 1].start - cue.end <= 1.2) {
        const next = row.parentElement.nextElementSibling?.querySelector(".ytls-line");
        if (next) elements.push(next);
      }
    } else {
      const lines = parent.closest(".caption-window")?.querySelectorAll(".caption-visual-line");
      if (lines?.length && Array.from(lines).includes(line)) elements = Array.from(lines);
    }
    const prefix = document.createRange();
    prefix.selectNodeContents(line);
    prefix.setEnd(hit.node, hit.start);
    let offset = prefix.toString().length;
    let start = 0;
    const parts = elements.map(element => {
      const text = element.textContent;
      const part = {element, text, start, end:start + text.length};
      if (element === line) offset += start;
      start = part.end + 1;
      return part;
    });
    const text = parts.map(part => part.text).join(" ");
    return {parts, offset, text, quote: row ? line.textContent : text.replace(/\s+/gu, " ").trim()};
  }

  function phraseRanges(parts, match) {
    const ranges = [];
    for (const part of parts) {
      if (!part.element.isConnected || part.element.textContent !== part.text) continue;
      const walker = document.createTreeWalker(part.element, NodeFilter.SHOW_TEXT);
      let offset = part.start;
      while (walker.nextNode()) {
        const node = walker.currentNode;
        const start = Math.max(0, match.start - offset);
        const end = Math.min(node.length, match.end - offset);
        if (start < end) {
          const range = document.createRange();
          range.setStart(node, start);
          range.setEnd(node, end);
          ranges.push(range);
        }
        offset += node.length;
      }
    }
    return ranges;
  }

  function mount(host, {onHoldChange, onMark, savedWords, captureMark, getRows, getTranslationContext, preparedTerms, nativeCaptions = false} = {}) {
    const selector = nativeCaptions ? ".ytp-caption-segment" : ".ytls-line";
    const events = new AbortController();
    let enabled = false;
    let held = false;
    let current = null;
    let candidate = null;
    let press = null;
    let highlight = null;
    let wordChoice = null;
    let phraseChoice = null;
    let activeChoice = null;
    let translation = null;
    let stopWatchingPhrases;

    const tip = document.createElement("aside");
    tip.className = "ytls-word-tooltip";
    tip.id = nativeCaptions ? "ytls-native-word-tooltip" : "ytls-word-tooltip";
    tip.setAttribute("role", onMark ? "group" : "tooltip");
    if (onMark) tip.setAttribute("aria-label", "单词释义与词库");
    tip.lang = "zh-CN";
    tip.hidden = true;
    const header = document.createElement("div");
    header.className = "ytls-word-heading";
    const title = document.createElement("strong");
    title.lang = "en";
    const definition = document.createElement("div");
    definition.className = "ytls-word-definition";
    const close = document.createElement("button");
    close.className = "ytls-word-close";
    close.type = "button";
    close.textContent = "×";
    close.setAttribute("aria-label", "关闭查词");
    header.append(title, close);
    const info = document.createElement("div");
    info.id = tip.id + "-info";
    if (onMark) info.setAttribute("role", "tooltip");
    info.append(header, definition);
    const save = createMarkControl("ytls-save-word", onMark, savedWords);
    const translateWord = document.createElement("button");
    translateWord.type = "button";
    translateWord.className = "ytls-word-translate";
    translateWord.textContent = "AI 语境翻译";
    translateWord.title = "用 AI 结合附近字幕翻译选中的词或词组";
    const actions = document.createElement("div");
    actions.className = "ytls-word-actions";
    const localWord = document.createElement("button");
    localWord.type = "button";
    localWord.className = "ytls-word-translate";
    localWord.textContent = "本地词典";
    localWord.title = "查看单词或短语的词典释义";
    actions.append(save.element, localWord, translateWord);
    const choices = document.createElement("div");
    choices.className = "ytls-hover-choices";
    choices.hidden = true;
    const choiceLabel = document.createElement("span");
    const switchChoice = document.createElement("button");
    switchChoice.type = "button";
    switchChoice.className = "ytls-phrase-suggestion";
    switchChoice.lang = "en";
    choices.append(choiceLabel, switchChoice);
    const content = globalThis.YTLyricsFloatingCard.setContent(tip, actions, info, choices);

    function wordAt(x, y) {
      const caret = document.caretRangeFromPoint(x, y);
      const node = caret?.startContainer;
      const line = node?.parentElement?.closest(selector);
      if (node?.nodeType === Node.TEXT_NODE && line && host.contains(line)) {
        return hitInText(node, x, y, caret.startOffset);
      }
      if (!nativeCaptions) return null;
      // Some native CC layers ignore pointer events. Inspect only the visible
      // caption text at this point, leaving YouTube's original hit targets intact.
      const target = document.elementFromPoint(x, y);
      if (!host.contains(target) || target?.closest(".ytp-chrome-bottom, .ytp-chrome-top, .ytp-popup, .ytp-tooltip")) return null;
      for (const span of host.querySelectorAll(selector)) {
        if (!inside(span.getBoundingClientRect(), x, y)) continue;
        const walker = document.createTreeWalker(span, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
          const hit = hitInText(walker.currentNode, x, y);
          if (hit) return hit;
        }
      }
      return null;
    }

    function hold(value) {
      if (value === held) return;
      held = value;
      onHoldChange?.(value);
    }

    function hideTip() {
      translation?.abort();
      translation = null;
      stopWatchingPhrases?.();
      stopWatchingPhrases = null;
      tip.hidden = true;
      activeChoice = wordChoice = phraseChoice = null;
      choices.hidden = true;
      if (highlight && CSS.highlights?.get(highlightName) === highlight) CSS.highlights.delete(highlightName);
      highlight = null;
      const row = current?.node.parentElement?.closest(".ytls-cue");
      if (row?.getAttribute("aria-describedby") === info.id) row.removeAttribute("aria-describedby");
      save.set(null);
    }

    function dismiss() {
      candidate = null;
      hideTip();
      current = null;
      globalThis.YTLyricsFloatingCard.release(dismiss);
      hold(false);
    }

    function place(hit) {
      const rect = hit.node.isConnected && hit.range.toString() === hit.text
        ? hit.range.getClientRects()[hit.fragment] : null;
      globalThis.YTLyricsFloatingCard.place(tip, host.getBoundingClientRect(), rect || hit.anchorRect, !nativeCaptions);
    }

    function showAlternative(choice) {
      choices.hidden = !phraseChoice;
      if (phraseChoice) {
        const other = choice === wordChoice ? phraseChoice : wordChoice;
        choiceLabel.textContent = other === phraseChoice ? (phraseChoice.label || "词组") : "单词";
        switchChoice.textContent = other.details.term;
        switchChoice.setAttribute("aria-label", "查看" + choiceLabel.textContent + " " + other.details.term);
      }
    }

    function showChoice(choice) {
      content.scrollTop = 0;
      translation?.abort();
      translation = null;
      localWord.hidden = !choice.context;
      localWord.disabled = false;
      localWord.textContent = "本地词典";
      translateWord.hidden = !choice.context;
      translateWord.disabled = false;
      translateWord.textContent = "AI 语境翻译";
      activeChoice = choice;
      const {details, snapshot, ranges} = choice;
      title.textContent = details.term;
      if (choice.context) {
        translateChoice(choice, false, false);
      } else {
        renderGloss(definition, details);
        save.set(details, snapshot);
      }
      showAlternative(choice);
      if (CSS.highlights && typeof Highlight === "function") {
        highlight = new Highlight(...ranges);
        CSS.highlights.set(highlightName, highlight);
      }
    }

    async function reveal(hit) {
      hold(true);
      const row = hit.node.parentElement?.closest(".ytls-cue");
      const context = captionContext(hit, row, getRows);
      const details = {
        term: hit.text,
        quote: context.quote, startOffset:row ? context.offset - context.parts.find(part => part.element.contains(hit.node)).start : context.offset,
        index: row ? Number(row.dataset.index) : null, origin: nativeCaptions ? "native" : "sidebar"
      };
      const snapshot = onMark && captureMark?.(details);
      // Capture visible CC before playback replaces it. A saved phrase may span both displayed lines.
      const entireCaption = nativeCaptions && snapshot && !snapshot.cue?.includes(context.quote)
        ? captureMark?.({...details, term:context.quote}) : snapshot;
      const index = details.index ?? undefined;
      const clickedContext = getTranslationContext?.(details, snapshot, false);
      function findPhrase() {
        return globalThis.YTLyricsTranslation.phraseAt(context.text, context.offset, {
          has:term => savedWords?.has(term) || preparedTerms?.has(term, index)
        });
      }
      function capturePhrase(match) {
        if (!match) return null;
        const parts = context.parts.filter(part => part.start < match.end && part.end > match.start);
        const phrase = {...details, term:match.term,
          startOffset:row ? match.start - parts[0].start : match.start};
        if (row) {
          phrase.index = Number(parts[0].element.closest(".ytls-cue").dataset.index);
          phrase.endIndex = Number(parts.at(-1).element.closest(".ytls-cue").dataset.index);
          phrase.quote = parts.map(part => part.text).join(" ");
        }
        const location = nativeCaptions ? entireCaption : onMark && captureMark?.(phrase);
        const selectedPhrase = contextualDetails(phrase, location);
        const gloss = preparedTerms?.get(match.term, index);
        const translationContext = getTranslationContext?.(phrase, location, false);
        const choice = {details:selectedPhrase, snapshot:location, context:translationContext, ranges:phraseRanges(parts, match)};
        if (gloss) {
          choice.label = gloss.kind === "chunk" ? "基础词块" : "词组";
          if (translationContext) choice.context = {...translationContext, preparedGloss:gloss.gloss};
        }
        return choice;
      }
      const initialPhrase = capturePhrase(findPhrase());
      await globalThis.YTLyricsContext.ready;
      if (candidate !== hit) return;
      globalThis.YTLyricsFloatingCard.open(dismiss);
      if (current) hideTip();
      current = hit;
      candidate = null;
      const word = contextualDetails(details, snapshot);
      wordChoice = {details:word, snapshot, context:clickedContext, ranges:[hit.range]};
      phraseChoice = initialPhrase;
      showChoice(wordChoice);
      const portal = document.fullscreenElement || document.body;
      if (tip.parentElement !== portal) portal.append(tip);
      tip.hidden = false;
      place(hit);
      if (row && !row.hasAttribute("aria-describedby")) row.setAttribute("aria-describedby", info.id);
      if (savedWords?.loading) {
        stopWatchingPhrases = savedWords.subscribe(() => {
          if (savedWords.loading) return;
          stopWatchingPhrases();
          stopWatchingPhrases = null;
          if (current !== hit || activeChoice !== wordChoice || !hit.node.isConnected) return;
          phraseChoice = capturePhrase(findPhrase());
          showAlternative(wordChoice);
        });
      }
    }

    function lookupAt(x, y) {
      if (!enabled || host.hidden || !host.isConnected || host.matches(".ad-showing, .ad-interrupting")) return false;
      const hit = wordAt(x, y);
      if (!hit) return false;
      hit.anchorRect = hit.range.getClientRects()[hit.fragment];
      candidate = hit;
      reveal(hit);
      return true;
    }

    function translateChoice(choice, useModel, explicitProvider) {
      translation?.abort();
      translation = new AbortController();
      const signal = translation.signal;
      const button = useModel ? translateWord : localWord;
      const {lookup, provider} = mode(useModel, false);
      localWord.setAttribute("aria-pressed", String(!useModel));
      translateWord.setAttribute("aria-pressed", String(useModel));
      localWord.disabled = translateWord.disabled = false;
      lookup(choice.details, choice.snapshot, choice.snapshot?.language || "en",
        {...choice.context, explicitProvider}, signal, (details, status, failed) => {
          if (activeChoice !== choice || signal.aborted) return;
          choice.details = details;
          renderGloss(definition, details, {status, provider});
          save.set(details, choice.snapshot);
          button.disabled = !failed;
          button.textContent = (failed ? "重试" : "") + (useModel ? "AI 语境翻译" : "本地词典");
        });
    }

    const listen = (target, type, handler, options) => target.addEventListener(type, handler, {signal: events.signal, ...options});
    for (const button of [localWord, translateWord]) {
      listen(button, "mousedown", event => event.preventDefault());
      listen(button, "click", event => {
        event.stopPropagation();
        if (!event.isTrusted || !activeChoice?.context || button.disabled) return;
        translateChoice(activeChoice, button === translateWord, true);
      });
    }
    listen(switchChoice, "mousedown", event => event.preventDefault());
    listen(switchChoice, "click", event => {
      event.stopPropagation();
      if (!event.isTrusted || !wordChoice || !phraseChoice) return;
      showChoice(switchChoice.textContent === phraseChoice.details.term ? phraseChoice : wordChoice);
      if (current?.node.isConnected && current.range.toString() === current.text) place(current);
    });
    listen(close, "click", dismiss);
    listen(host, "pointerdown", event => {
      press = event.button === 0 && event.isPrimary ? {x:event.clientX, y:event.clientY} : null;
    }, {capture: true, passive: true});
    listen(host, "pointercancel", () => { press = null; }, {capture: true});
    listen(host, "click", event => {
      const down = press;
      press = null;
      if (!down || Math.hypot(event.clientX - down.x, event.clientY - down.y) > 5) return;
      if (!event.isTrusted || event.detail === 0 || event.button !== 0 || event.ctrlKey || event.metaKey ||
          event.shiftKey || event.altKey || tip.contains(event.target)) return;
      const target = event.target.closest(selector);
      if (!target || !host.contains(target)) return;
      const selected = window.getSelection();
      if (selected && !selected.isCollapsed && host.contains(selected.anchorNode)) return;
      if (lookupAt(event.clientX, event.clientY)) {
        event.preventDefault();
        event.stopPropagation();
      }
    }, {capture: true});
    listen(tip, "pointerdown", event => event.stopPropagation());
    listen(document, "pointerdown", event => { if (!tip.contains(event.target)) dismiss(); }, {capture: true});
    listen(document, "keydown", event => { if (event.key === "Escape") dismiss(); });
    listen(document, "scroll", event => {
      const anchor = current?.node || candidate?.node;
      if (anchor && !tip.contains(event.target) && event.target.contains?.(anchor)) dismiss();
    }, {capture: true, passive: true});
    listen(window, "resize", dismiss, {passive: true});
    listen(document, "visibilitychange", () => { if (document.hidden) dismiss(); });

    const resizeTip = new ResizeObserver(() => {
      if (!tip.hidden && current?.node.isConnected && current.range.toString() === current.text) place(current);
    });
    resizeTip.observe(tip);

    function setLanguage(language) {
      const next = globalThis.YTLyricsTranslation.isEnglish(language);
      if (next !== enabled) dismiss();
      enabled = next;
      if (!nativeCaptions) host.toggleAttribute("data-ytls-words", enabled);
    }
    setLanguage("");
    return {
      setLanguage, dismiss, lookupAt,
      destroy() {
        events.abort();
        resizeTip.disconnect();
        dismiss();
        tip.remove();
        if (!nativeCaptions) host.removeAttribute("data-ytls-words");
      },
    };
  }

  globalThis.YTLyricsMarkControl = {create: createMarkControl, isMarkable};
  globalThis.YTLyricsGlossView = {contextualDetails, glossText, renderGloss, translateCaption, translateOnline, translateLocal, mode};
  globalThis.YTLyricsWordHover = {mount};
})();
