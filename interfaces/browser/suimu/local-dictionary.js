(() => {
  "use strict";

  const type = "suimu-local-dictionary";
  const formNames = {s:"复数", p:"过去式", d:"过去分词", i:"现在分词", "3":"第三人称单数", r:"比较级", t:"最高级"};

  function key(term, language) {
    if (typeof term !== "string" || term.length > 150 ||
        typeof language !== "string" || !/^(?:en(?:[-_][a-z0-9]+)*|und|unknown|auto)$/i.test(language)) return "";
    const text = term.normalize("NFKC").trim().toLowerCase().replace(/[’‘]/g, "'")
      .replace(/[‐‑–]/g, "-").replace(/\s+/g, " ");
    const letters = text.endsWith("s'") ? text.slice(0, -1) : text;
    return text.length <= 100 && /^[a-z]+(?:[' -][a-z]+)*$/.test(letters) && text.split(" ").length <= 12 ? text : "";
  }

  // Bundle only the starter glossary. Editors can add headwords and inflections
  // in the same JSON file without changing the browser or the native provider.
  let glossaryRequest;
  async function row(term) {
    if (!glossaryRequest) {
      glossaryRequest = fetch(chrome.runtime.getURL("local-dictionary.json"))
        .then(response => {
          if (!response.ok) throw new Error("无法读取示例词表。");
          return response.json();
        })
        .catch(error => { glossaryRequest = undefined; throw error; });
    }
    const glossary = await glossaryRequest;
    return Object.hasOwn(glossary, term) ? glossary[term] : null;
  }

  async function lookupPackaged(term) {
    let entry = await row(term);
    const possessor = !entry && /^([a-z]+(?:[-'][a-z]+)*)('s|s')$/.exec(term);
    if (possessor) {
      const plural = possessor[2] === "s'";
      const noun = plural ? term.slice(0, -1) : possessor[1];
      const base = await lookupPackaged(noun);
      if (base && base.senses.some(sense => /^(?:n|pl)\./.test(sense))) {
        return {headword:base.headword, senses:base.senses,
          form:plural ? "复数所有格" : "所有格；也可能是 is / has 的缩写"};
      }
    }
    if (!entry && term.includes(" ")) {
      // Verify both the inflection and the whole expression, e.g. came from → come from.
      const space = term.indexOf(" ");
      const verb = await row(term.slice(0, space));
      if (verb?.lemma && /[pdi3]/.test(verb.kinds)) {
        const phrase = verb.lemma + term.slice(space);
        const base = await row(phrase);
        if (Array.isArray(base)) entry = {lemma:phrase, kinds:verb.kinds};
      }
    }
    if (!entry) return null;
    if (Array.isArray(entry)) return {headword:term, senses:entry};
    // A lemma can itself be an inflection. Use its directly attested senses without following cycles.
    const base = await row(entry.lemma);
    const baseSenses = Array.isArray(base) ? base : base?.senses || [];
    if (!baseSenses.length) return entry.senses?.length ? {headword:term, senses:entry.senses} : null;
    const form = [...new Set(entry.kinds)].map(k => formNames[k]).filter(Boolean).join("、");
    if (entry.independent) {
      // An independently usable headword such as saw is also the past tense of see.
      const other = baseSenses.slice(0, 3).map(sense => entry.lemma + (form ? "（" + form + "）" : "") + " · " + sense);
      return {headword:term, senses:[...entry.senses, ...other]};
    }
    return {headword:entry.lemma, senses:[...new Set([...baseSenses, ...(entry.senses || [])])],
      ...(form ? {form} : {})};
  }

  if (typeof document === "undefined") {
    chrome.runtime.onMessage.addListener((message, sender, reply) => {
      if (message?.type !== type || !fromYouTube(sender)) return;
      const term = key(message.term, message.language);
      if (!term) { reply({ok:true, entry:null}); return; }
      lookupPackaged(term).then(entry => reply({ok:true, entry}),
        () => reply({ok:false, error:"本地词库暂时无法读取。"}));
      return true;
    });
  } else {
    globalThis.YTLyricsLocalDictionary = Object.freeze({
      async lookup(term, language = "en") {
        const text = key(term, language);
        if (!text) return null;
        const response = await chrome.runtime.sendMessage({type, term:text, language});
        if (!response?.ok) throw Error(response?.error || "本地词库暂时无法读取。");
        return response.entry;
      }
    });
  }
})();
