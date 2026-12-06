(() => {
  'use strict';

  function isEnglish(language) {
    return !language || /^(?:en(?:[-_].*)?|english|und|auto|unknown)$/i.test(language);
  }

  function phraseAt(text, offset, savedWords) {
    const tokens = Array.from(text.matchAll(/[\p{L}\p{M}\p{N}]+(?:['’‘ʼ‐‑-][\p{L}\p{M}\p{N}]+)*/gu));
    const focus = tokens.findIndex(token => token.index === offset);
    if (focus < 0) return null;

    // Only compare uninterrupted caption text with expressions the viewer saved.
    // A repeated “as … as” construction can also be selected from its wording.
    let saved = null, comparison = null;
    for (let i = focus; i >= 0; i--) {
      const start = tokens[i].index;
      if (offset - start > 240) break;
      if (i < focus && !/^\s+$/u.test(text.slice(start + tokens[i][0].length, tokens[i + 1].index))) break;
      for (let j = Math.max(focus, i + 1); j < tokens.length; j++) {
        const end = tokens[j].index + tokens[j][0].length;
        if (end - start > 240) break;
        if (!/^\s+$/u.test(text.slice(tokens[j - 1].index + tokens[j - 1][0].length, tokens[j].index))) break;
        const term = text.slice(start, end).replace(/\s+/gu, ' ');
        if ((!saved || term.length > saved.term.length) && savedWords?.has(term)) {
          saved = {term, start, end};
        }
        if (j === i + 2 && /^as$/i.test(tokens[i][0]) && /^as$/i.test(tokens[j][0])) {
          comparison = {term, start, end};
        }
      }
    }
    return saved || comparison;
  }

  const completed = new Map();
  const inflight = new Map();
  const clean = text => typeof text === 'string' ? text.replace(/\s+/gu, ' ').trim() : '';

  function translationPayload(text, context = {}) {
    const term = clean(text);
    if (!term || term.length > 3200) throw new Error('请选择 1 至 3200 个字符。');
    let quote = clean(context.quote) || term;
    const folded = quote.toLowerCase();
    const pos = Number.isInteger(context.offset) &&
      folded.slice(context.offset, context.offset + term.length) === term.toLowerCase()
      ? context.offset : folded.indexOf(term.toLowerCase());
    if (pos < 0) throw new Error('字幕已经切换，请重新选中要翻译的原文。');
    const before = [...(context.before || [])], after = [...(context.after || [])];
    let focus = quote.slice(pos, pos + term.length);
    // An entire sentence may start or end halfway through a timestamped row.
    // Separate the exact target from context, including around repeated words.
    if (context.sentence || quote.length > 3200 || folded.indexOf(term.toLowerCase(), pos + term.length) >= 0 ||
        folded.indexOf(term.toLowerCase()) !== pos) {
      if (quote.slice(0, pos).trim()) before.push(quote.slice(0, pos));
      if (quote.slice(pos + term.length).trim()) after.unshift(quote.slice(pos + term.length));
      quote = focus;
    }
    return {type:'translate', target:quote, focus:context.sentence ? '' : focus,
      before:before.map(clean).filter(Boolean).slice(-2).map(t => t.slice(-1000)),
      after:after.map(clean).filter(Boolean).slice(0, 2).map(t => t.slice(0, 1000)), language:'zh-CN'};
  }

  function modelRequest(payload, signal) {
    return new Promise((resolve, reject) => {
      let port, finished = false;
      function finish(value, error) {
        if (finished) return;
        finished = true;
        signal.removeEventListener('abort', abort);
        port?.disconnect();
        if (error) reject(error);
        else resolve(value);
      }
      const abort = () => finish(null, new DOMException('翻译已取消', 'AbortError'));
      if (signal.aborted) return abort();
      signal.addEventListener('abort', abort, {once:true});
      try {
        port = chrome.runtime.connect({name:'suimu-translation'});
        port.onMessage.addListener(result => {
          const gloss = clean(result?.translation);
          if (result?.ok && gloss) finish({gloss, rawTranslation:result.translation, model:result.model || null});
          else finish(null, new Error(result?.error || 'AI 语境翻译暂时不可用，请重试。'));
        });
        port.onDisconnect.addListener(() => {
          void chrome.runtime.lastError;
          finish(null, new Error('AI 翻译连接中断，请重新加载扩展并刷新视频页后重试。'));
        });
        port.postMessage(payload);
      } catch {
        finish(null, new Error('无法连接 AI 翻译助手，请重新加载扩展并刷新视频页。'));
      }
    });
  }

  async function translate(text, language = 'en', onStatus, context = {}, signal) {
    signal?.throwIfAborted();
    const payload = translationPayload(text, context);
    const key = JSON.stringify([context.videoId || '', context.startMs ?? null, language, payload]);
    const previous = completed.get(key);
    if (previous) {
      completed.delete(key);
      completed.set(key, previous);
      return {...previous, cached:true};
    }
    onStatus?.('正在用 AI 结合字幕语境翻译…');
    let job = inflight.get(key);
    if (!job || job.controller.signal.aborted) {
      const controller = new AbortController();
      job = {controller, consumers:0};
      job.promise = modelRequest(payload, controller.signal).then(({gloss, rawTranslation, model}) => {
        const result = {gloss, rawTranslation, model, source:'model'};
        completed.set(key, result);
        if (completed.size > 128) completed.delete(completed.keys().next().value);
        return result;
      }).finally(() => { if (inflight.get(key) === job) inflight.delete(key); });
      inflight.set(key, job);
    }
    job.consumers++;
    return new Promise((resolve, reject) => {
      let released = false;
      function release() {
        if (released) return;
        released = true;
        signal?.removeEventListener('abort', abort);
        if (--job.consumers === 0 && inflight.get(key) === job) job.controller.abort();
      }
      const abort = () => { release(); reject(new DOMException('翻译已取消', 'AbortError')); };
      signal?.addEventListener('abort', abort, {once:true});
      job.promise.then(result => { release(); resolve(result); }, error => { release(); reject(error); });
    });
  }

  globalThis.YTLyricsTranslation = Object.freeze({translate, translationPayload, isEnglish, phraseAt});
})();
