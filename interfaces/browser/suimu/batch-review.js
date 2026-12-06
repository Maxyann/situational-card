(() => {
  "use strict";

  const encoder = new TextEncoder();
  const clean = value => value.trim().replace(/\s+/gu, " ");

  async function fingerprint(rows) {
    const digest = await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify(rows)));
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  }

  // Reviews correspond to complete timed cues. Slice a partial cue only at
  // sentence boundaries that are present in both the source and its translation.
  function reviewedSentence(rows, reviewed, sentence) {
    if (!sentence || !Number.isInteger(sentence.index) || !Number.isInteger(sentence.endIndex) ||
        sentence.index < 0 || sentence.endIndex < sentence.index || !rows[sentence.endIndex]) return null;
    const source = [], translated = [];
    let includesAdjacent = false;
    for (let i = sentence.index; i <= sentence.endIndex; i++) {
      const text = rows[i][2], zh = reviewed[i]?.trim();
      if (!zh) return null;
      const start = i === sentence.index ? sentence.startOffset : 0;
      const end = i === sentence.endIndex ? sentence.endOffset : text.length;
      const fragment = text.slice(start, end);
      source.push(fragment);
      if (clean(fragment) === clean(text)) {
        translated.push(zh);
        continue;
      }
      const spans = globalThis.YTLyricsSentences.sentences(text);
      const first = spans.findIndex(s => s.start === start);
      const last = spans.findIndex(s => s.end === end);
      const chinese = globalThis.YTLyricsSentences.sentences(zh);
      if (first >= 0 && last >= first && chinese.length === spans.length) {
        translated.push(zh.slice(chinese[first].start, chinese[last].end));
      } else {
        // Translation can merge two sentences. Preserve that reviewed cue as
        // context; never attribute a guessed fragment to the selected sentence.
        includesAdjacent = true;
        translated.push(zh);
      }
    }
    if (clean(source.join(" ")) !== clean(sentence.text)) return null;
    const text = translated.reduce((acc, part) => acc + (/[a-z0-9]$/i.test(acc) && /^[a-z0-9]/i.test(part) ? " " : "") + part, "");
    return {text, includesAdjacent};
  }

  function create(panel, videoId, {onSeek, getTitle} = {}) {
    const box = document.createElement("div");
    box.className = "ytls-track-review";
    const progress = document.createElement("div");
    progress.className = "ytls-review-progress";
    const button = document.createElement("button");
    button.type = "button";
    const status = document.createElement("span");
    status.setAttribute("role", "status");
    progress.append(status, button);
    const glossary = document.createElement("details");
    const summary = document.createElement("summary");
    const list = document.createElement("ul");
    glossary.append(summary, list);
    box.append(progress, glossary);
    panel.querySelector(".ytls-header").after(box);
    box.hidden = true;

    let current = null;
    const active = snapshot => current === snapshot;

    function view(s) {
      if (!active(s)) return;
      const total = s.rows.length;
      const complete = s.next === total && !s.legacy.size;
      button.hidden = s.busy || complete;
      button.textContent = s.errorCode === "folder-access" ? "连接词库" : s.message ? "重试" : "开始准备";
      button.title = "使用配置的模型翻译当前字幕轨并提取词组";
      if (!s.busy && !s.message && !complete && !s.stable) button.textContent = "准备已载入字幕";
      status.textContent = s.message || (!s.busy && !s.stable && !complete ? "当前字幕可能仅覆盖部分视频" : complete ? `整片已就绪 · ${total} 行` :
        s.enriching ? `正在补充词组与基础词块 · ${s.legacy.size} 批待处理` :
        `整片预译 · ${s.next} / ${total} 行`);
      summary.textContent = `词组与基础词块（${s.termCount}）`;
      glossary.hidden = !s.termCount;
    }

    function addToGlossary(s, index, chunks) {
      if (!chunks.length) return;
      const start = s.rows[index][0];
      const seconds = Math.floor(start / 1000);
      const time = Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
      const fragment = document.createDocumentFragment();
      for (const chunk of chunks) {
        const li = document.createElement("li");
        li.dataset.index = index;
        const phrase = document.createElement("strong");
        phrase.lang = "en";
        phrase.textContent = chunk.text;
        const gloss = document.createElement("span");
        gloss.textContent = chunk.gloss;
        const category = chunk.kind === "chunk" ? "基础词块" : "词组";
        const link = document.createElement("button");
        link.type = "button";
        link.textContent = time;
        link.setAttribute("aria-label", `跳到 ${time} · ${chunk.text}`);
        const kind = document.createElement("small");
        kind.textContent = category;
        li.append(phrase, link, gloss, kind);
        fragment.append(li);
      }
      // Restoring older batches can fill earlier gaps after later entries are shown.
      const next = index < s.lastListed ? Array.from(list.children).find(el => Number(el.dataset.index) > index) : null;
      s.lastListed = Math.max(index, s.lastListed);
      list.insertBefore(fragment, next || null);
    }

    list.addEventListener("click", event => {
      if (!event.isTrusted || !event.target.closest("button")) return;
      const index = Number(event.target.closest("li")?.dataset.index);
      if (current?.rows[index]) onSeek?.(index);
    });

    function updateChunks(s, row) {
      if (!Array.isArray(row.chunks) || s.chunks[row.i]) return;
      s.chunks[row.i] = row.chunks;
      s.termCount += row.chunks.length;
      if (glossary.open) addToGlossary(s, row.i, row.chunks);
    }
    glossary.addEventListener("toggle", () => {
      list.replaceChildren();
      if (current && glossary.open) {
        current.lastListed = -1;
        current.chunks.forEach((entries, i) => addToGlossary(current, i, entries));
      }
    });

    async function request(s, action, offset, extra = {}) {
      const noReply = "随幕扩展未响应，请刷新视频页面后重试。";
      let result;
      try {
        result = await chrome.runtime.sendMessage({type:"yt-lyrics-track-review", ...s.meta, action, offset, ...extra});
      } catch {
        throw new Error(noReply);
      }
      if (!result?.ok) {
        const error = new Error(result?.error || noReply);
        error.code = result?.code;
        throw error;
      }
      return result;
    }

    function apply(s, batch, offset, enriching = false) {
      if (!active(s)) return;
      if (!Array.isArray(batch.rows) || !batch.rows.length || batch.next !== offset + batch.rows.length ||
          batch.next > s.rows.length || (enriching && batch.next !== s.legacy.get(offset))) {
        throw new Error("返回的字幕行范围不一致，请重新读取。");
      }
      for (const [j, item] of batch.rows.entries()) {
        const i = offset + j;
        const [start, end, original] = s.rows[i];
        if (item.i !== i || item.startMs !== start || item.endMs !== end || item.original !== original ||
            typeof item.correctedText !== "string" || typeof item.translation !== "string" ||
            (enriching && !Array.isArray(item.chunks)) ||
            (item.chunks !== undefined && (!Array.isArray(item.chunks) || item.chunks.some(c =>
              !c || !["phrase", "chunk"].includes(c.kind) || typeof c.text !== "string" || !c.text ||
              typeof c.gloss !== "string" || !c.gloss)))) {
          throw new Error("字幕或词块结果与当前字幕轨不符，请重新读取。");
        }
      }
      for (const item of batch.rows) {
        s.reviewed[item.i] = item.translation;
        updateChunks(s, item);
      }
      if (enriching) s.legacy.delete(offset);
      else {
        s.next = batch.next;
        if (batch.rows.some(item => item.chunks === undefined)) s.legacy.set(offset, batch.next);
      }
      for (const notify of s.readers) notify();
      view(s);
    }

    async function stage(s) {
      let begin = 0;
      while (active(s) && begin < s.rows.length) {
        let end = begin, bytes = 0;
        while (end < s.rows.length && end - begin < 100) {
          const rowBytes = encoder.encode(JSON.stringify(s.rows[end])).length;
          if (end > begin && bytes + rowBytes > 130000) break;
          bytes += rowBytes;
          end++;
        }
        await request(s, "stage", begin, {rows:s.rows.slice(begin, end), interactive:begin === 0});
        begin = end;
      }
      s.staged = true;
    }

    async function restore(s) {
      while (active(s) && s.next < s.rows.length) {
        const batch = await request(s, "read", s.next);
        if (!active(s) || !batch.rows?.length) return;
        apply(s, batch, s.next);
      }
    }

    async function prepareBatch(s, action, offset) {
      const title = getTitle?.() || "";
      // Adjacent tabs can restore from the same native cache. Serialize their
      // expensive requests per track while allowing every tab to read directly.
      const run = async () => {
        if (!active(s)) return;
        try {
          return await request(s, action, offset, {title});
        } catch (error) {
          if (error.code !== "track-busy" || !active(s)) throw error;
          const saved = await request(s, "read", offset);
          if (!saved.rows?.length || saved.rows.some(row => !Array.isArray(row.chunks))) throw error;
          return saved;
        }
      };
      return globalThis.navigator?.locks ?
        navigator.locks.request("suimu-track-" + s.meta.inputHash, {signal:s.life.signal}, run) : run();
    }

    function failed(s, error) {
      s.errorCode = error.code;
      s.message = error.code === "folder-access" ? "需连接项目词库才能预译。" :
        error.message || "暂时无法准备字幕，可重试。";
    }

    async function process(s) {
      s.busy = true;
      s.message = "";
      view(s);
      try {
        if (!s.staged || s.errorCode === "folder-access") await stage(s);
        s.errorCode = "";
        if (active(s)) await restore(s);
        while (active(s) && (s.legacy.size || s.next < s.rows.length)) {
          s.enriching = s.legacy.size > 0;
          const offset = s.enriching ? s.legacy.keys().next().value : s.next;
          view(s);
          const batch = await prepareBatch(s, s.enriching ? "enrich" : "run", offset);
          if (active(s)) apply(s, batch, offset, s.enriching);
        }
      } catch (error) {
        if (active(s)) failed(s, error);
      } finally {
        if (active(s)) {
          s.busy = false;
          s.enriching = false;
          view(s);
        }
      }
    }

    button.addEventListener("click", event => {
      if (!event.isTrusted || !current?.meta || current.busy) return;
      process(current);
    });

    function sync(state) {
      const complete = state.status === "ready" && state.source !== "live" && state.cues?.length;
      const trackId = state.selectedTrackId || state.source || "captions";
      // Preserve the language identifier used in saved track fingerprints.
      const sample = state.cues?.slice(0, 5).map(row => row.text).join(" ") || "";
      const likelyEnglish = (sample.match(/\b(the|and|that|is|we|in|you|to|of|it)\b/gi) || []).length >= 3;
      const language = state.language || (likelyEnglish ? "en" : "und");
      const stable = state.autoReviewReady ?? state.source === "timedtext";
      if (complete && current?.source === state.cues && current.trackId === trackId &&
          current.language === language && current.stable === stable) return;
      if (!complete && !current) return;
      current?.life.abort();
      current = null;
      glossary.open = false;
      list.replaceChildren();
      box.hidden = !complete;
      if (!complete) return;
      const rows = state.cues.map(({start, end, text}) => [Math.round(start * 1000), Math.round(end * 1000), text]);
      const s = {rows, trackId, language, stable, source:state.cues, reviewed:[], chunks:[], legacy:new Map(),
        readers:new Set(), termCount:0, lastListed:-1, next:0, busy:true, meta:null, life:new AbortController()};
      current = s;
      view(s);
      const semantic = [videoId, trackId, language, rows.map(([start, , text]) => [start, clean(text)])];
      s.initialRead = Promise.all([fingerprint(rows), fingerprint(semantic)]).then(async ([hash, inputHash]) => {
        if (!active(s)) return;
        s.meta = {videoId, trackId, language, fingerprint:hash, inputHash, count:rows.length};
        // Opening a video reads exact cached results using the fingerprint.
        // The explicit Prepare action stages caption text and starts the model.
        if (stable) await restore(s);
      }).catch(error => {
        if (active(s)) failed(s, error);
      });
      s.initialRead.then(() => {
        if (!active(s)) return;
        s.busy = false;
        view(s);
      });
    }

    function reader(source, sentence) {
      const s = current;
      if (!s || s.source !== source) return null;
      return async () => {
        const read = () => active(s) ? reviewedSentence(s.rows, s.reviewed, sentence) : null;
        if (!active(s) || s.reviewed[sentence.endIndex]) return read();
        // On a long cached video, return as soon as this sentence's batch is
        // restored. Waiting for every other batch delays opening the first line.
        let check;
        const ready = new Promise(resolve => {
          check = () => { if (s.reviewed[sentence.endIndex]) resolve(); };
          s.readers.add(check);
        });
        try {
          await Promise.race([ready, s.initialRead]);
          return read();
        } finally {
          s.readers.delete(check);
        }
      };
    }

    function termAt(term, index) {
      if (!current || !Number.isInteger(index) || !current.rows[index]) return null;
      const text = clean(term).toLowerCase();
      const matches = entry => clean(entry.text).toLowerCase() === text;
      const local = current.chunks[index]?.find(matches);
      if (local) return local;
      // A phrase beginning in the preceding cue may extend into the current one.
      const previous = current.chunks[index - 1]?.find(matches);
      if (previous && !clean(current.rows[index - 1][2]).toLowerCase().includes(text)) return previous;
      return null;
    }

    return {sync, reader, termAt, destroy() { current?.life.abort(); current = null; box.remove(); }};
  }

  globalThis.YTLyricsTrackReview = {create, reviewedSentence};
})();
