"use strict";
const $ = id => document.getElementById(id);
const audio = $("audio");
const contextAudio = $("context-audio");
const vocabularyDialog = $("vocabulary-card");
const sortControl = $("browse-sort");
const sortSummary = sortControl.querySelector("summary");
const sortOptions = [...sortControl.querySelectorAll("button[data-order]")];
let deck, index = 0, activeMark = null, activeExpression = null, vocabularyTrigger = null;
let expressionTab = null;
let allScenes = [], mode = "video", order = "newest", selectedVideo = null;
const videos = new Map();
const current = () => deck.scenes[index];
const sceneWords = scene => [...scene.marks, ...(scene.components?.additionalWords || [])];
const sceneExpressions = scene => scene.components?.expressions || [];
const videoTitle = scene => scene.videoTitle || "Untitled video";
const activeNoteKey = () => (activeMark || activeExpression)?.wordKey;
const formatTime = ms => {
  const secs = Math.floor(ms / 1000);
  return Math.floor(secs / 60) + ":" + String(secs % 60).padStart(2, "0");
};
function node(tag, text) {
  const element = document.createElement(tag);
  if (text != null) element.textContent = text;
  return element;
}
function learningText(tag, text) {
  const element = node(tag, text);
  if (/\p{Script=Han}/u.test(text || "")) element.lang = "zh-CN";
  return element;
}
function routeParams(params, scene) {
  params.set("mode", mode);
  params.set("sort", order);
  params.delete("stars");
  const video = scene?.videoId || selectedVideo;
  if (mode === "video" && video) params.set("video", video);
  else params.delete("video");
  if (scene) params.set("scene", scene.id);
  else params.delete("scene");
  return params;
}
function persistLocation() {
  const url = new URL(location.href);
  url.searchParams.delete("mark");
  routeParams(url.searchParams, current());
  if (activeMark) url.searchParams.set("word", activeMark.term);
  else url.searchParams.delete("word");
  if (activeMark && activeExpression) url.searchParams.set("wordId", activeMark.id);
  else url.searchParams.delete("wordId");
  if (activeExpression) url.searchParams.set("phrase", activeExpression.text);
  else url.searchParams.delete("phrase");
  if (activeExpression && sceneExpressions(current()).filter(item => item.text === activeExpression.text).length > 1) {
    url.searchParams.set("phraseId", activeExpression.id);
  } else url.searchParams.delete("phraseId");
  history.replaceState(null, "", url);
}
function lexicalRows(container, rows, fallback) {
  container.replaceChildren();
  if (!rows.length) {
    container.append(node("dd", fallback));
    return;
  }
  for (const row of rows) {
    const group = node("div");
    group.className = "lex-row";
    const dt = node("dt"), head = row.control || node("strong", row.word);
    head.lang = "en";
    dt.append(head);
    if (row.label) dt.append(learningText("span", row.label));
    group.append(dt, learningText("dd", row.meaning));
    container.append(group);
  }
}
function renderTranslation(scene, selectedMark) {
  const paragraph = $("translation");
  const sentence = scene.translation;
  paragraph.lang = sentence ? "zh-CN" : "en";
  if (!sentence) {
    paragraph.textContent = "No verified translation yet.";
    return;
  }
  const ranges = [];
  for (const mark of selectedMark ? [selectedMark] : scene.marks) {
    const phrase = mark.translationHighlight;
    if (!phrase) continue;
    const start = sentence.indexOf(phrase);
    if (start >= 0 && start === sentence.lastIndexOf(phrase)) {
      ranges.push({start, end:start + phrase.length});
    }
  }
  ranges.sort((a, b) => a.start - b.start || b.end - a.end);
  paragraph.replaceChildren();
  let offset = 0;
  for (const {start, end} of ranges) {
    if (start < offset) continue;
    paragraph.append(sentence.slice(offset, start), node("strong", sentence.slice(start, end)));
    offset = end;
  }
  paragraph.append(sentence.slice(offset));
}
function setHintsRevealed(revealed) {
  $("hints").classList.toggle("hints-obscured", !revealed);
  $("hint-body").inert = !revealed;
  const button = $("hints-visibility");
  button.setAttribute("aria-expanded", String(revealed));
  button.setAttribute("aria-label", revealed ? "Hide translation and breakdown" : "Show translation and breakdown");
}
$("hints-visibility").addEventListener("click", event => {
  setHintsRevealed(event.currentTarget.getAttribute("aria-expanded") !== "true");
});
$("hints").addEventListener("click", event => {
  if ($("hints-visibility").hidden || event.target.closest("button, a, .reading-section") || window.getSelection()?.toString()) return;
  setHintsRevealed(false);
});
function renderSceneReading(scene) {
  const reading = scene.reading;
  const expressionParts = reading?.translatedParts?.length ? reading.translatedParts : reading?.parts || [];
  const hasReading = Boolean(scene.translation || expressionParts.length);
  $("hints-visibility").hidden = !hasReading;
  setHintsRevealed(false);
  const analysis = $("scene-analysis");
  analysis.hidden = !expressionParts.length;
  const parts = $("expression-parts");
  parts.replaceChildren();
  for (const part of expressionParts) {
    const row = node("div"), phrase = node("dt", part.text);
    phrase.lang = "en";
    row.append(phrase, learningText("dd", part.translation || part.explanation));
    parts.append(row);
  }
  analysis.scrollTop = 0;
}
function expressionWordButton(mark, expression, label) {
  const button = node("button", label);
  button.type = "button";
  button.className = "mark";
  button.dataset.word = mark.id;
  button.title = "Open vocabulary card for " + mark.term;
  button.addEventListener("click", () => {
    expressionTab = vocabTabs.find(tab => tab.getAttribute("aria-selected") === "true");
    selectCard({mark, expression, trigger:vocabularyTrigger});
  });
  return button;
}
function expressionWords(scene, expression) {
  const byId = new Map(sceneWords(scene).map(word => [word.id, word]));
  const quote = expression.text;
  const words = [];
  for (const {wordId, start, end} of expression.parts || []) {
    const word = byId.get(wordId);
    if (word) words.push({word, start, end, label:quote.slice(start, end)});
  }
  return words;
}
function renderExpressionHeading(expression, words) {
  const heading = $("term");
  heading.replaceChildren();
  let cursor = 0;
  for (const {word, start, end, label} of words) {
    if (start < cursor) continue;
    heading.append(expression.text.slice(cursor, start), expressionWordButton(word, expression, label));
    cursor = end;
  }
  heading.append(expression.text.slice(cursor));
}
function renderLinks(container, sources) {
  container.replaceChildren();
  for (const source of sources || []) {
    if (!source.url?.startsWith("https://")) continue;
    const link = learningText("a", source.label);
    link.href = source.url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    container.append(link);
  }
}
function renderSenses(lex) {
  const headword = $("sense-headword");
  headword.hidden = !lex.headword;
  headword.textContent = lex.headword ? ["Headword", lex.headword, lex.headwordIpa].filter(Boolean).join(" ") : "";
  const senses = lex.senses || [];
  const list = $("sense-list");
  list.replaceChildren();
  const senseHeading = label => label === "词典释义" ? "Dictionary definition" : label;
  for (const {label, meaning, register, phrase} of senses) {
    const row = node("div"), heading = node("dt"), body = learningText("dd", meaning);
    heading.append(learningText("span", senseHeading(label)));
    if (register) heading.append(learningText("small", register));
    if (phrase) {
      const collocation = node("span", phrase);
      collocation.lang = "en";
      body.append(collocation);
    }
    row.append(heading, body);
    list.append(row);
  }
  const reference = $("dictionary-detail");
  const rows = lex.dictionarySenses || [];
  reference.hidden = !rows.length;
  reference.open = false;
  $("dictionary-list").replaceChildren(...rows.map(({label, meaning}) => {
    const group = node("div");
    group.append(learningText("dt", senseHeading(label)), learningText("dd", meaning));
    return group;
  }));
  $("missing-senses").hidden = senses.length > 0;
  renderLinks($("sense-sources"), lex.senseSources?.length ? lex.senseSources : lex.sources);
}
function contextSense(sense) {
  if (!sense) return node("h3", "No verified meaning for this scene yet.");
  const heading = node("h3");
  const button = node("button");
  const answer = learningText("span", sense);
  button.type = "button";
  button.className = "context-sense";
  button.append(answer);
  heading.append(button);
  const setRevealed = revealed => {
    button.setAttribute("aria-expanded", String(revealed));
    answer.setAttribute("aria-hidden", String(!revealed));
    if (revealed) button.removeAttribute("aria-label");
    else button.setAttribute("aria-label", "Show meaning in this scene");
  };
  setRevealed(false);
  button.addEventListener("click", () => setRevealed(button.getAttribute("aria-expanded") !== "true"));
  return heading;
}
let contextAudioButton = null;
function syncContextAudio() {
  if (!contextAudioButton) return;
  const playing = !contextAudio.paused && !contextAudio.ended;
  contextAudioButton.setAttribute("aria-pressed", String(playing));
  contextAudioButton.title = playing ? "Pause original audio" : "Play original audio";
}
function resetContextAudio() {
  if (!contextAudioButton) return;
  contextAudio.pause();
  syncContextAudio();
  contextAudioButton = null;
  contextAudio.removeAttribute("src");
  contextAudio.load();
}
async function toggleContextAudio(scene, button) {
  const feedback = $("word-media-feedback");
  feedback.textContent = "";
  if (contextAudioButton !== button) {
    resetContextAudio();
    contextAudioButton = button;
    contextAudio.src = scene.audio;
  } else if (!contextAudio.paused && !contextAudio.ended) {
    contextAudio.pause();
    return;
  }
  audio.pause();
  try {
    if (contextAudio.ended) contextAudio.currentTime = 0;
    await contextAudio.play();
  } catch (err) {
    if (contextAudioButton === button && err.name !== "AbortError") {
      feedback.textContent = "Could not play the original audio. Try again.";
    }
  }
}
for (const event of ["playing", "pause", "ended"]) contextAudio.addEventListener(event, syncContextAudio);
function renderContexts(selected, isExpression) {
  const container = $("word-contexts");
  container.replaceChildren();
  $("word-media-feedback").textContent = "";
  const occurrences = [{scene:current(), mark:selected}];
  for (const scene of allScenes) {
    if (scene === current()) continue;
    const candidates = isExpression ? sceneExpressions(scene) : sceneWords(scene);
    const match = candidates.find(item => selected.contextKey
      ? item.contextKey === selected.contextKey
      : item.wordKey === selected.wordKey);
    if (match) occurrences.push({scene, mark:match});
  }
  for (const {scene, mark} of occurrences) {
    const section = node("section"), source = node("header");
    source.append(node("cite", videoTitle(scene)));
    if (scene !== current()) {
      const cardLink = node("a", "View scene");
      cardLink.className = "context-scene-link";
      cardLink.href = "?" + routeParams(new URLSearchParams(), scene);
      source.append(cardLink);
    }
    const quote = node("blockquote");
    quote.lang = "en";
    const text = node("span");
    text.className = "context-quote-text";
    const span = mark.span;
    if (span && scene.quote.slice(span.start, span.end) === span.text) {
      text.append(scene.quote.slice(0, span.start), node("mark", span.text), scene.quote.slice(span.end));
    } else {
      text.textContent = scene.quote;
    }
    if (scene.audio) {
      const play = node("button"), icon = node("span");
      play.type = "button";
      play.className = "context-quote-play";
      play.title = "Play original audio";
      play.setAttribute("aria-label", "Play original audio: " + scene.quote);
      play.setAttribute("aria-pressed", "false");
      icon.className = "context-audio-icon";
      icon.setAttribute("aria-hidden", "true");
      play.append(text, icon);
      play.addEventListener("click", () => toggleContextAudio(scene, play));
      quote.append(play);
    } else {
      quote.title = "No original audio for this scene";
      quote.append(text);
    }
    const sense = mark.sceneSense || mark.gloss || mark.contextGloss || mark.meaning;
    section.append(source, quote, contextSense(sense));
    container.append(section);
  }
  $("tab-context").textContent = occurrences.length > 1
    ? `Context · ${occurrences.length}` : "Context";
}
const vocabTabs = [...document.querySelectorAll(".vocab-tabs [role=tab]")];
function showVocabTab(tab) {
  if (tab.id !== "tab-context") resetContextAudio();
  for (const item of vocabTabs) {
    const active = item === tab;
    item.setAttribute("aria-selected", String(active));
    item.tabIndex = active ? 0 : -1;
    $(item.getAttribute("aria-controls")).hidden = !active;
  }
  const key = activeNoteKey();
  if (tab.id === "tab-notes" && key) loadNote(key);
}
for (const [at, tab] of vocabTabs.entries()) {
  tab.addEventListener("click", () => showVocabTab(tab));
  tab.addEventListener("keydown", event => {
    const next = {ArrowLeft:(at + vocabTabs.length - 1) % vocabTabs.length,
                  ArrowRight:(at + 1) % vocabTabs.length, Home:0, End:vocabTabs.length - 1}[event.key];
    if (next == null) return;
    event.preventDefault();
    vocabTabs[next].focus();
    showVocabTab(vocabTabs[next]);
  });
}
function selectCard({mark = null, expression = null, trigger = null, tab = vocabTabs[0]} = {}, updateUrl = true) {
  resetContextAudio();
  activeMark = mark;
  activeExpression = expression;
  vocabularyTrigger = trigger;
  for (const button of $("quote").querySelectorAll(".mark")) {
    const selected = button.dataset.mark === (expression || mark)?.id;
    button.setAttribute("aria-pressed", String(selected));
    button.setAttribute("aria-expanded", String(selected));
    const kind = button.dataset.expression ? "expression" : "vocabulary";
    button.title = `${selected ? "Close" : "Open"} ${kind} card for ${button.textContent}`;
  }
  const savedExpression = expression?.sourceMarkId && current().marks.find(source => source.id === expression.sourceMarkId);
  renderTranslation(current(), mark || savedExpression);
  const item = mark || expression;
  const showExpression = Boolean(expression && !mark);
  $("vocab-tabs").hidden = !item;
  $("back-to-expression").hidden = !(expression && mark);
  $("tab-family").textContent = showExpression ? "Components" : "Family";
  $("word-note").setAttribute("aria-label", showExpression ? "Expression notes" : "Word notes");
  $("word-forms").hidden = showExpression;
  const cardLabel = showExpression ? "Expression card" : "Vocabulary card";
  const closeLabel = "Close " + cardLabel.toLowerCase();
  vocabularyDialog.setAttribute("aria-label", cardLabel);
  $("hide-word").setAttribute("aria-label", closeLabel);
  $("hide-word").title = closeLabel;
  if (item) {
    audio.pause();
    $("ipa").textContent = mark?.ipa || "";
    const lex = showExpression
      ? {...expression, senses:expression.senses || (expression.meaning ? [{label:"Usage in this scene", meaning:expression.meaning}] : [])}
      : (mark.lexicon || {});
    let family = lex.family || [];
    if (showExpression) {
      const words = expressionWords(current(), expression);
      renderExpressionHeading(expression, words);
      family = words.map(({word, label}) => ({
        control:expressionWordButton(word, expression, label),
        meaning:word.sceneSense || word.contextGloss || word.gloss || word.lexicon?.senses?.[0]?.label || ""
      }));
    } else {
      $("term").textContent = mark.term;
      lexicalRows($("forms"), lex.forms || [], "No verified word forms yet.");
      $("word-forms").open = true;
    }
    renderSenses(lex);
    renderContexts(item, showExpression);
    lexicalRows($("family"), family, showExpression ? "No component words available." : "No verified word family entries yet.");
    const note = $("lex-note");
    note.textContent = lex.note || "";
    note.hidden = !lex.note;
    note.lang = /\p{Script=Han}/u.test(note.textContent) ? "zh-CN" : "en";
    renderLinks($("family-sources"), lex.sources);
    showVocabTab(tab);
    if (!vocabularyDialog.open) vocabularyDialog.showModal();
    vocabularyDialog.dispatchEvent(new Event("cardchange"));
    tab.focus({preventScroll:true});
    $(tab.getAttribute("aria-controls")).scrollTop = 0;
  } else if (vocabularyDialog.open) {
    expressionTab = null;
    vocabularyDialog.close();
    vocabularyDialog.dispatchEvent(new Event("cardchange"));
  }
  if (updateUrl) persistLocation();
}
function markButton(item, label, isExpression = false) {
  const button = node("button", label);
  button.type = "button";
  button.className = "mark";
  button.dataset.mark = item.id;
  if (isExpression) button.dataset.expression = "true";
  button.setAttribute("oai-annotatable", isExpression ? item.text : item.term);
  button.setAttribute("aria-controls", "vocabulary-card");
  button.setAttribute("aria-haspopup", "dialog");
  button.addEventListener("click", () => {
    if (isExpression) selectCard({expression:item, trigger:button});
    else selectCard({mark:item, trigger:button});
  });
  return button;
}
function renderQuote(scene) {
  const quote = $("quote");
  quote.replaceChildren();
  let cursor = 0;
  const separate = [];
  const expressions = sceneExpressions(scene);
  const nestedIds = new Set(expressions.flatMap(expression => [
    expression.sourceMarkId, ...(expression.parts || []).map(part => part.wordId)
  ]));
  const marks = scene.marks.filter(mark => !nestedIds.has(mark.id));
  const items = [...expressions.map(item => ({item, isExpression:true})), ...marks.map(item => ({item, isExpression:false}))];
  items.sort((a, b) => (a.item.span?.start ?? Infinity) - (b.item.span?.start ?? Infinity));
  for (const {item, isExpression} of items) {
    const span = item.span;
    if (!span || span.start < cursor || scene.quote.slice(span.start, span.end) !== span.text) {
      separate.push(markButton(item, isExpression ? item.text : item.term, isExpression));
      continue;
    }
    quote.append(scene.quote.slice(cursor, span.start), markButton(item, span.text, isExpression));
    cursor = span.end;
  }
  quote.append(scene.quote.slice(cursor));
  if (separate.length) {
    quote.append(node("br"));
    for (const button of separate) quote.append(button, " ");
  }
}
function playbackState() {
  const playing = !audio.paused && !audio.ended;
  const label = !current().audio ? "No original audio for this scene" : playing ? "Pause original audio" : "Play original audio";
  const picture = $("picture");
  picture.setAttribute("aria-pressed", String(playing));
  picture.setAttribute("aria-label", label);
  picture.title = current().audio ? label + " (Space)" : label;
}
function renderPreview(preview, scene) {
  preview.hidden = !scene;
  if (!scene) return;
  const frame = preview.querySelector(".preview-frame");
  frame.hidden = !scene.image;
  if (scene.image) frame.src = scene.image;
  else frame.removeAttribute("src");
  const terms = scene.marks.map(mark => mark.term).join(" · ");
  preview.setAttribute("aria-label", terms ? preview.title + ": " + terms : preview.title);
}
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
let cardAnimation;
function stopCardMotion() {
  cardAnimation?.cancel();
  cardAnimation = null;
}
reducedMotion.addEventListener("change", stopCardMotion);
function animateCardChange(direction) {
  if (reducedMotion.matches) return;
  const offset = direction * Math.min(12, window.innerWidth * .01);
  cardAnimation = $("scene-card").animate([
    {transform: `translateX(${offset}px)`, opacity: .90},
    {transform: "translateX(0)", opacity: 1},
  ], {duration: 140, easing: "cubic-bezier(.2,.8,.25,1)"});
}
function canonicalCardId(scene, id) {
  if (!id) return id;
  const colon = id.indexOf(":");
  if (colon < 0 || !scene.aliases?.includes(id.slice(0, colon))) return id;
  return scene.id + id.slice(colon);
}
function resumeCard(scene, requested) {
  if (!requested) return {};
  const term = requested.get("word");
  const wordId = canonicalCardId(scene, requested.get("wordId"));
  const phrase = requested.get("phrase");
  const phraseId = canonicalCardId(scene, requested.get("phraseId"));
  const expressions = sceneExpressions(scene);
  const expression = (phraseId && expressions.find(item => item.id === phraseId)) ||
    (phrase && expressions.find(item => item.text === phrase));
  if (expression) {
    const words = expressionWords(scene, expression);
    const child = words.find(item => item.word.id === wordId) || words.find(item => item.word.term === term) ||
      (term && words.find(item => item.word.originalTerm === term));
    return {expression, mark:child?.word};
  }
  const previousExpression = term && expressions.find(item => item.originalTerm === term);
  if (previousExpression) return {expression:previousExpression};
  const words = sceneWords(scene);
  const mark = words.find(item => item.id === wordId) || words.find(item => item.term === term) ||
    (term && words.find(item => item.originalTerm === term));
  const containing = mark && expressions.find(item => item.parts?.some(part => part.wordId === mark.id));
  return {mark, expression:containing || null};
}
function renderScene(at, requested) {
  const direction = Math.sign(at - index);
  stopCardMotion();
  audio.pause();
  index = at;
  const scene = current();
  $("title").lang = "en";
  $("title").textContent = videoTitle(scene);
  $("media-feedback").textContent = "";
  if (scene.audio) audio.src = scene.audio;
  else audio.removeAttribute("src");
  audio.load();
  $("picture").disabled = !scene.audio;
  $("picture").hidden = !scene.image;
  $("quote").tabIndex = scene.audio && !scene.image ? 0 : -1;
  if (scene.image) $("frame").src = scene.image;
  $("time").textContent = "Watch on YouTube · " + formatTime(scene.startMs);
  $("time").href = "https://www.youtube.com/watch?v=" + encodeURIComponent(scene.videoId) + "&t=" + Math.floor(scene.startMs / 1000) + "s";
  renderNavigation();
  renderQuote(scene);
  renderSceneReading(scene);
  selectCard(resumeCard(scene, requested), false);
  playbackState();
  $("scene-card").dispatchEvent(new Event("scenechange"));
  persistLocation();
  if (direction && !$("study").hidden) animateCardChange(direction);
}
function renderNavigation() {
  $("position").textContent = (index + 1) + " / " + deck.scenes.length;
  renderPreview($("prev-preview"), deck.scenes[index - 1]);
  renderPreview($("next-preview"), deck.scenes[index + 1]);
  for (const button of $("entries").children) {
    button.setAttribute("aria-current", String(button.dataset.scene === current().id));
  }
}
async function playSound() {
  const scene = current();
  const feedback = $("media-feedback");
  if (!scene.audio) {
    feedback.textContent = "No original audio for this scene.";
    return;
  }
  feedback.textContent = "";
  try {
    if (audio.ended) audio.currentTime = 0;
    await audio.play();
  } catch (err) {
    if (current() === scene && err.name !== "AbortError") {
      feedback.textContent = err.name === "NotAllowedError" ? "Click the image or subtitle to play audio." : "Could not play the original audio. Try again.";
    }
  }
}
function toggleSound() {
  if (!audio.paused && !audio.ended) audio.pause();
  else playSound();
}
function buildDirectory() {
  $("entries").replaceChildren();
  deck.scenes.forEach((scene, i) => {
    const button = node("button");
    button.className = "entry";
    button.dataset.scene = scene.id;
    button.append(node("time", formatTime(scene.startMs)), node("strong", scene.marks.map(m => m.term).join(" · ")));
    if (mode !== "video") button.append(node("small", videoTitle(scene)));
    button.addEventListener("click", () => { $("directory").close(); renderScene(i); });
    $("entries").append(button);
  });
}
// Keep each word or expression draft when switching cards.
const noteEdits = new Map();
function draftKey(key) { return "scene-lab:draft:" + key; }
function rememberDraft(key, edit) {
  try {
    if (edit.text === edit.base) sessionStorage.removeItem(draftKey(key));
    else sessionStorage.setItem(draftKey(key), JSON.stringify({base:edit.base, text:edit.text, conflict:edit.conflict}));
  } catch { /* The open card still retains its draft in memory. */ }
}
function paintNote(key, edit) {
  if (activeNoteKey() !== key || $("panel-notes").hidden) return;
  const field = $("word-note");
  if (field.value !== edit.text) field.value = edit.text;
  field.disabled = edit.loading || edit.base == null;
  $("save-note").disabled = field.disabled || edit.saving || edit.text === edit.base;
  $("retry-note").hidden = !edit.readError;
  $("note-status").textContent = edit.message;
  $("note-conflict").hidden = !edit.conflict;
  $("note-other").textContent = edit.conflict ? edit.base || "(Empty)" : "";
}
async function loadNote(key) {
  let edit = noteEdits.get(key);
  if (edit && (edit.loading || edit.saving || (edit.base != null && edit.text !== edit.base))) {
    paintNote(key, edit);
    return;
  }
  if (!edit) {
    edit = {base:null, text:""};
    noteEdits.set(key, edit);
  }
  Object.assign(edit, {loading:true, readError:false, message:"Loading note…"});
  paintNote(key, edit);
  try {
    const res = await fetch("/api/word-note?key=" + encodeURIComponent(key));
    if (!res.ok) throw new Error();
    const {text} = await res.json();
    let draft;
    try { draft = JSON.parse(sessionStorage.getItem(draftKey(key))); } catch {}
    const hasDraft = typeof draft?.text === "string" && typeof draft.base === "string" && draft.text !== text;
    edit.text = hasDraft ? draft.text : text;
    edit.base = text;
    edit.conflict = hasDraft && (draft.conflict || draft.base !== text);
    edit.message = edit.conflict ? "This note changed elsewhere. Review both versions before saving." : hasDraft ? "Unsaved" : text ? "Saved locally" : "";
    if (!hasDraft) rememberDraft(key, edit);
  } catch {
    edit.readError = true;
    edit.message = "Could not load the note.";
    edit.base = null;
  } finally {
    edit.loading = false;
    paintNote(key, edit);
  }
}
$("word-note").addEventListener("input", event => {
  const key = activeNoteKey(), edit = noteEdits.get(key);
  if (!edit) return;
  edit.text = event.target.value;
  edit.message = edit.text === edit.base ? "Matches the saved version" : "Unsaved";
  rememberDraft(key, edit);
  paintNote(key, edit);
});
$("retry-note").addEventListener("click", () => {
  const key = activeNoteKey();
  if (key) loadNote(key);
});
$("use-other").addEventListener("click", () => {
  const key = activeNoteKey(), edit = noteEdits.get(key);
  if (!edit) return;
  Object.assign(edit, {text:edit.base, conflict:false, message:"Loaded the saved version"});
  rememberDraft(key, edit);
  paintNote(key, edit);
});
$("note-form").addEventListener("submit", async event => {
  event.preventDefault();
  const key = activeNoteKey(), edit = noteEdits.get(key);
  if (!edit || edit.saving || edit.base == null || edit.text === edit.base) return;
  const text = edit.text;
  Object.assign(edit, {saving:true, message:"Saving…"});
  paintNote(key, edit);
  try {
    const res = await fetch("/api/word-note", {method:"POST", headers:{"Content-Type":"application/json"},
      body:JSON.stringify({key, base:edit.base, text})});
    if (!res.ok && res.status !== 409) throw new Error();
    const stored = await res.json();
    edit.base = stored.text;
    edit.conflict = res.status === 409;
    edit.message = edit.conflict ? "This note changed elsewhere. Review both versions before saving." :
                   edit.text === edit.base ? "Saved locally" : "Unsaved changes";
    rememberDraft(key, edit);
  } catch { edit.message = "Could not save. Your draft is still here."; }
  finally { edit.saving = false; paintNote(key, edit); }
});
function stepScene(step) {
  const at = index + step;
  if (!deck?.scenes[at]) return false;
  renderScene(at);
  return true;
}
document.addEventListener("keydown", event => {
  const space = event.key === " " || event.code === "Space";
  if (!space && event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
  if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  if (document.hidden || $("study").hidden || sortControl.open || document.querySelector("dialog[open]")) return;
  if (event.target.isContentEditable || event.target.closest?.("input, textarea, select, [role='textbox']")) return;
  if (space && event.target.closest?.("button, summary, a[href]") &&
      !event.target.closest?.(".screen, .stepper, .scene-preview")) return;
  event.preventDefault();
  if (event.repeat) return;
  if (space) toggleSound();
  else if (stepScene(event.key === "ArrowRight" ? 1 : -1)) playSound();
});
for (const preview of document.querySelectorAll(".scene-preview")) {
  const step = Number(preview.dataset.step);
  preview.addEventListener("click", () => {
    if (stepScene(step) && preview.hidden) $(step > 0 ? "prev-preview" : "next-preview").focus({preventScroll:true});
  });
  const frame = preview.querySelector(".preview-frame");
  frame.addEventListener("error", () => { frame.hidden = true; });
}
const stage = $("scene-stage");
const sceneScreen = stage.querySelector(".screen");
const previewSize = new ResizeObserver(() => {
  const bounds = stage.getBoundingClientRect();
  stage.style.setProperty("--preview-card-width", sceneScreen.clientWidth + "px");
  stage.style.setProperty("--frame-height", sceneScreen.offsetHeight + "px");
  stage.style.setProperty("--peek-left", Math.max(0, bounds.left) + "px");
  stage.style.setProperty("--peek-right", Math.max(0, document.documentElement.clientWidth - bounds.right) + "px");
});
previewSize.observe(stage);
previewSize.observe(sceneScreen);
previewSize.observe(document.documentElement);
function closeVocabulary() {
  const trigger = vocabularyTrigger || $("quote").querySelector('.mark[aria-pressed="true"]');
  selectCard();
  trigger?.focus({preventScroll:true});
}
function returnToExpression() {
  const wordId = activeMark.id;
  selectCard({expression:activeExpression, trigger:vocabularyTrigger, tab:expressionTab || vocabTabs[0]});
  [...$("term").children].find(button => button.dataset.word === wordId)?.focus({preventScroll:true});
}
$("back-to-expression").addEventListener("click", returnToExpression);
$("hide-word").addEventListener("click", closeVocabulary);
vocabularyDialog.addEventListener("cancel", event => {
  event.preventDefault();
  if (activeExpression && activeMark) returnToExpression();
  else closeVocabulary();
});
function isVocabularyBackdrop(event) {
  if (event.target !== vocabularyDialog) return false;
  const box = vocabularyDialog.getBoundingClientRect();
  return event.clientX < box.left || event.clientX >= box.right ||
         event.clientY < box.top || event.clientY >= box.bottom;
}
let pressedOnBackdrop = false;
vocabularyDialog.addEventListener("pointerdown", event => {
  pressedOnBackdrop = event.button === 0 && isVocabularyBackdrop(event);
});
vocabularyDialog.addEventListener("click", event => {
  const dismiss = pressedOnBackdrop && isVocabularyBackdrop(event);
  pressedOnBackdrop = false;
  if (!dismiss) return;
  const previous = activeExpression || activeMark;
  closeVocabulary();
  // A visible subtitle mark is the only background control that a dismissing click can activate.
  const markButton = document.elementFromPoint(event.clientX, event.clientY)?.closest("#quote .mark");
  if (!markButton || markButton.dataset.mark === previous?.id) return;
  const matchTrigger = item => item.id === markButton.dataset.mark;
  const expression = sceneExpressions(current()).find(matchTrigger);
  const mark = current().marks.find(matchTrigger);
  if (expression || mark) selectCard({mark, expression, trigger:markButton});
});
$("list-open").addEventListener("click", () => $("directory").showModal());
$("list-close").addEventListener("click", () => $("directory").close());
$("picture").addEventListener("click", toggleSound);
$("quote").addEventListener("click", event => {
  if (!event.target.closest("button") && !window.getSelection()?.toString()) toggleSound();
});
$("quote").addEventListener("keydown", event => {
  if (event.target === event.currentTarget && event.key === "Enter") {
    event.preventDefault();
    if (!event.repeat) toggleSound();
  }
});
for (const event of ["play","pause","ended"]) audio.addEventListener(event, () => { if (deck?.scenes.length) playbackState(); });
function pausePlayers() {
  audio.pause();
  contextAudio.pause();
}
document.addEventListener("visibilitychange", () => { if (document.hidden) pausePlayers(); });
window.addEventListener("pagehide", pausePlayers);
function collectionTime(value) {
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}
function byTime(first, second, oldest) {
  if (first === second) return 0;
  if (first === null) return 1;
  if (second === null) return -1;
  return oldest ? first - second : second - first;
}
function indexVideos() {
  for (const scene of allScenes) {
    if (!videos.has(scene.videoId)) {
      videos.set(scene.videoId, {id:scene.videoId, scenes:[], newest:null, oldest:null});
    }
    const group = videos.get(scene.videoId);
    group.scenes.push(scene);
    const savedTimes = [scene.savedAt, ...scene.marks.flatMap(mark => mark.sources.map(ref => ref.savedAt))];
    for (const savedAt of savedTimes) {
      const time = collectionTime(savedAt);
      if (time === null) continue;
      if (group.newest === null || time > group.newest) group.newest = time;
      if (group.oldest === null || time < group.oldest) group.oldest = time;
    }
  }
}
function videoDirectory() { return mode === "video" && !selectedVideo; }
function countLabel(count, noun) { return `${count} ${noun}${count === 1 ? "" : "s"}`; }
function renderVideoLibrary() {
  document.title = "Video Library · Situational Card";
  $("title").lang = "en";
  $("title").textContent = "Video Library";
  $("summary").textContent = countLabel(videos.size, "video") + " · " + countLabel(allScenes.length, "scene card");
  const library = $("video-library");
  const groups = [...videos.values()].sort((a, b) => {
    if (order === "count" && a.scenes.length !== b.scenes.length) return b.scenes.length - a.scenes.length;
    return order === "oldest" ? byTime(a.oldest, b.oldest, true) : byTime(a.newest, b.newest, false);
  });
  library.replaceChildren();
  for (const {id, scenes} of groups) {
    const row = node("li"), link = node("a");
    link.className = "video-entry";
    link.href = "?" + new URLSearchParams({mode, sort:order, video:id});
    const thumbnail = scenes.find(scene => scene.image)?.image;
    const image = node(thumbnail ? "img" : "span");
    image.className = "video-thumbnail";
    if (thumbnail) {
      image.src = thumbnail;
      image.alt = "";
      image.loading = "lazy";
    }
    const description = node("span");
    description.className = "video-description";
    description.append(node("strong", videoTitle(scenes[0])), node("small", countLabel(scenes.length, "scene card")));
    link.append(image, description);
    row.append(link);
    library.append(row);
  }
  library.hidden = !groups.length;
  if (!groups.length) $("notice").textContent = "No saved scene cards yet.";
}
function filteredScenes() {
  if (mode === "video") return videos.get(selectedVideo)?.scenes || [];
  return [...allScenes].sort((a, b) => byTime(collectionTime(a.savedAt), collectionTime(b.savedAt), order === "oldest"));
}
function renderBrowseControls() {
  for (const name of ["video", "time"]) {
    const link = $("browse-" + name);
    if (name === mode) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  $("browse-video").href = "?" + new URLSearchParams({mode:"video", sort: mode === "video" ? order : "newest"});
  $("summary").hidden = !videoDirectory();
  $("browse-controls").hidden = mode === "video" && !videoDirectory();
  $("count-option").hidden = !videoDirectory();
  sortControl.dataset.order = order;
  for (const option of sortOptions) option.setAttribute("aria-pressed", String(option.dataset.order === order));
  $("list-open").hidden = !deck.scenes.length;
}
function renderDirectoryHeading() {
  const name = mode === "time" ? "By Collection Date" : "This Video";
  $("directory-heading").textContent = name;
  $("directory-sort").textContent = mode === "video" || order !== "oldest" ? "Newest saved first" : "Oldest saved first";
  document.title = name + " · Situational Card";
}
function showScope(preferred = null, requested = null) {
  deck.scenes = filteredScenes();
  renderBrowseControls();
  $("notice").textContent = "";
  $("video-library").hidden = true;
  if (deck.scenes.length) {
    renderDirectoryHeading();
    buildDirectory();
    const at = deck.scenes.indexOf(preferred);
    renderScene(at >= 0 ? at : 0, at >= 0 ? requested : null);
    $("study").hidden = false;
    return;
  }
  $("study").hidden = true;
  audio.pause();
  resetContextAudio();
  if (vocabularyDialog.open) vocabularyDialog.close();
  if ($("directory").open) $("directory").close();
  activeMark = activeExpression = vocabularyTrigger = null;
  index = 0;
  if (videoDirectory()) {
    renderVideoLibrary();
  } else {
    renderDirectoryHeading();
    $("title").lang = "en";
    $("title").textContent = "By Collection Date";
    $("notice").textContent = "No saved scene cards yet.";
  }
  persistLocation();
}
sortControl.addEventListener("click", event => {
  const option = event.target.closest("button[data-order]");
  if (!option) return;
  sortControl.open = false;
  sortSummary.focus({preventScroll:true});
  if (order !== option.dataset.order) {
    order = option.dataset.order;
    showScope();
  }
});
sortControl.addEventListener("keydown", event => {
  if (event.key === "Escape" && sortControl.open) {
    event.preventDefault();
    sortControl.open = false;
    sortSummary.focus();
    return;
  }
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  event.preventDefault();
  const options = sortOptions.filter(option => !option.hidden);
  const direction = event.key === "ArrowDown" ? 1 : -1;
  let at = options.indexOf(event.target);
  if (at < 0) at = direction > 0 ? -1 : 0;
  sortControl.open = true;
  options[(at + direction + options.length) % options.length].focus();
});
function dismissSortOutside(event) {
  if (sortControl.open && !sortControl.contains(event.target)) sortControl.open = false;
}
document.addEventListener("pointerdown", dismissSortOutside);
document.addEventListener("focusin", dismissSortOutside);
async function start() {
  const res = await fetch("/api/scenes");
  if (!res.ok) throw new Error();
  deck = await res.json();
  allScenes = deck.scenes;
  indexVideos();
  const requested = new URLSearchParams(location.search);
  const requestedMode = requested.get("mode");
  // Keep old rating-mode links usable in the time-ordered deck.
  mode = ["time", "stars"].includes(requestedMode) ? "time" : "video";
  const sort = requested.get("sort");
  if (sort === "oldest" || sort === "count" && mode === "video") order = sort;
  const markId = requested.get("mark");
  const marked = markId && allScenes.find(s => s.marks.some(m => m.sources.some(ref => ref.id === markId)));
  const sceneId = requested.get("scene");
  const scene = marked || allScenes.find(s => s.id === sceneId || s.aliases?.includes(sceneId));
  const explicitVideo = requested.get("video");
  if (mode === "video") selectedVideo = videos.has(explicitVideo) ? explicitVideo : scene?.videoId || null;
  if (marked && !requested.has("word") && !requested.has("phrase")) {
    const mark = marked.marks.find(m => m.sources.some(ref => ref.id === markId));
    requested.set("word", mark.term);
  }
  showScope(scene, requested);
}
start().catch(() => { $("notice").textContent = "Could not load saved cards. Refresh to try again."; });
