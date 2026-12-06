(() => {
  "use strict";

  function target(details, snapshot, language, context, scope = context.sentence ? "sentence" : "selection", text = details.term) {
    const videoId = snapshot?.videoId || context.videoId;
    const startMs = snapshot?.startMs ?? context.startMs;
    const cue = snapshot?.cue || context.quote;
    if (!/^[\w-]{11}$/.test(videoId || "") || !Number.isSafeInteger(startMs) || !cue || !text) return null;
    const location = {videoId, startMs, language:snapshot?.language || language || "und", scope, text:text.trim(), cue};
    if (details.origin === "native" || details.origin === "sidebar") location.surface = details.origin;
    if (snapshot?.precision) location.precision = snapshot.precision;
    if (Number.isSafeInteger(snapshot?.endMs)) location.endMs = snapshot.endMs;
    if (scope === "selection") {
      const line = cue.toLowerCase(), term = location.text.toLowerCase();
      if (!term) return null;
      const offsets = [];
      for (let pos = line.indexOf(term); pos >= 0; pos = line.indexOf(term, pos + term.length)) offsets.push(pos);
      if (offsets.length > 1) {
        const pos = (context.quote === cue ? context.offset : details.startOffset);
        const occurrence = offsets.indexOf(pos);
        if (occurrence < 0) return null;
        location.occurrence = occurrence;
      }
    }
    return location;
  }

  async function read(location, legacy) {
    if (!location) return null;
    try {
      const response = await chrome.runtime.sendMessage({type:"translation-read", target:location});
      const best = response?.ok ? response.best : null;
      // SQLite resolves older row anchors itself. Offline IndexedDB stores exact keys.
      if (!legacy || !response?.cacheOnly || best?.provider === "model") return best;
      const fallback = await read(legacy);
      if (fallback?.provider === "model") return fallback;
      return best || fallback;
    } catch { return null; }
  }

  async function readSources(location) {
    const sources = {model:null, mymemory:null};
    if (!location) return sources;
    try {
      const reply = await chrome.runtime.sendMessage({type:"translation-read", target:location, includeSources:true});
      if (reply?.ok) {
        for (const provider of Object.keys(sources)) {
          if (provider === "mymemory" && location.scope !== "sentence") continue;
          sources[provider] = reply.sources?.[provider] || (reply.best?.provider === provider ? reply.best : null);
        }
      }
    } catch { /* An unavailable archive should not block a fresh translation. */ }
    return sources;
  }

  async function observe(location, provider, request, perform) {
    if (!location) return perform();
    const id = crypto.randomUUID(), requestedAt = new Date().toISOString();
    let value, failure;
    try { value = await perform(); } catch (error) { failure = error; }
    const event = {...location, id, requestedAt, at:new Date().toISOString(), provider,
      origin:"extension:lookup", model:value?.model || null, request:value?.request || request,
      before:request.before || [], after:request.after || [], cached:value?.cached === true,
      status:failure ? (failure.name === "AbortError" ? "cancelled" : "error") : "ok",
      translation:value?.gloss || "", error:failure?.message || "",
      ...(value?.rawTranslation ? {rawTranslation:value.rawTranslation} : {})};
    let record;
    try { record = await chrome.runtime.sendMessage({type:"translation-record", event}); } catch {}
    if (failure) throw failure;
    return {...value, best:record?.best,
      archiveStatus:record?.queued ? "记录已存在浏览器中，连接本机助手后会同步。" : record?.ok ? "" : "本次译文尚未写入翻译记录。"};
  }

  function apply(details, best) {
    if (!best?.translation) return details;
    if (best.provider === "mymemory") return {...details, onlineGloss:best.translation};
    if (best.provider !== "model") return details;
    const result = {...details, modelTranslation:best.translation};
    if ((!details.contextGloss || details.contextGlossSource === "translation") && best.occurrence == null) {
      Object.assign(result, {contextGloss:best.translation, contextGlossSource:"translation"});
    }
    return result;
  }

  globalThis.YTLyricsLookupHistory = Object.freeze({target, read, readSources, observe, apply});
})();
