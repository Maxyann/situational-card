(() => {
  'use strict';

  const clean = text => String(text ?? '').replace(/\s+/g, ' ').trim();
  const decode = text => text.replace(/&(amp|lt|gt|quot|apos|nbsp|#\d+|#x[\da-f]+);/gi, (whole, key) => {
    const named = {amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' '};
    if (key[0] !== '#') return named[key.toLowerCase()] ?? whole;
    const code = key[1].toLowerCase() === 'x' ? parseInt(key.slice(2), 16) : Number(key.slice(1));
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
  const clock = value => {
    if (!/^\d+(?::\d{2}){1,2}(?:[.,]\d+)?$/.test(value)) return NaN;
    return value.replace(',', '.').split(':').reduce((seconds, part) => seconds * 60 + Number(part), 0);
  };

  function normalize(rows) {
    const sorted = rows.filter(row => Number.isFinite(row.start) && row.start >= 0 && row.text)
      .sort((a, b) => a.start - b.start);
    const cues = [];
    for (const row of sorted) {
      const prior = cues[cues.length - 1];
      if (prior && row.start === prior.start) {
        if (row.text !== prior.text) {
          prior.text += ' ' + row.text;
          delete prior.timings;
        }
        prior.end = Math.max(prior.end || 0, row.end || 0);
      } else cues.push({...row});
    }
    return cues.map((cue, i) => {
      const next = cues[i + 1]?.start;
      const end = Number.isFinite(cue.end) && cue.end > cue.start ? cue.end : (next ?? cue.start + 4);
      return {...cue, end};
    });
  }

  // JSON3 segment offsets address the untrimmed stream. Record each timed
  // segment's first character in the same whitespace-normalized text we render.
  function jsonCue(event) {
    const start = Number(event.tStartMs) / 1000;
    const end = start + Number(event.dDurationMs) / 1000;
    const timings = [];
    let text = '';
    let space = false;
    for (const seg of event.segs) {
      const chunk = String(seg.utf8 ?? '').replace(/\s+/g, ' ');
      if (!chunk) continue;
      const part = chunk.trim();
      if (part) {
        if (text && (space || chunk.startsWith(' '))) text += ' ';
        const ms = seg.tOffsetMs;
        const time = ms == null && !text ? start : start + Number(ms ?? NaN) / 1000;
        if (Number.isFinite(time) && time >= start && (!Number.isFinite(end) || time < end) &&
            (!timings.length || time > timings[timings.length - 1].time)) {
          timings.push({offset:text.length, time});
        }
        text += part;
      }
      space = chunk.endsWith(' ');
    }
    return timings.length > 1 ? {start, end, text, timings} : {start, end, text};
  }

  function parseTimedText(body) {
    const src = body.trim();
    if (!src) return [];
    if (src.startsWith('{')) {
      const {events = []} = JSON.parse(src);
      return normalize(events.filter(event => Array.isArray(event.segs)).map(jsonCue));
    }
    if (src.startsWith('WEBVTT')) {
      const rows = [];
      for (const block of src.replace(/\r/g, '').split(/\n[ \t]*\n/)) {
        const lines = block.split('\n');
        const i = lines.findIndex(line => line.includes('-->'));
        if (i < 0) continue;
        const [from, to] = lines[i].split(/\s+-->\s+/);
        if (!to) continue;
        rows.push({start: clock(from.trim()), end: clock(to.split(/\s/)[0]),
          text: clean(decode(lines.slice(i + 1).join(' ').replace(/<[^>]*>/g, '')))});
      }
      return normalize(rows);
    }
    if (!src.startsWith('<')) return [];
    const xml = new DOMParser().parseFromString(src, 'application/xml');
    if (!['timedtext', 'transcript'].includes(xml.documentElement.localName)) return [];
    for (const br of xml.querySelectorAll('br')) br.replaceWith(' ');
    return normalize(Array.from(xml.querySelectorAll('text[start], body p[t]'), el => {
      const ms = el.hasAttribute('t');
      const start = Number(el.getAttribute(ms ? 't' : 'start')) / (ms ? 1000 : 1);
      const end = start + Number(el.getAttribute(ms ? 'd' : 'dur')) / (ms ? 1000 : 1);
      return {start, end, text: clean(decode(el.textContent))};
    }));
  }

  function readPlayer(videoId) {
    let data = {};
    function receive(event) {
      try { data = JSON.parse(event.detail); } catch {}
    }
    document.addEventListener('yt-lyrics:player-data', receive);
    document.dispatchEvent(new CustomEvent('yt-lyrics:read-player', {detail: videoId}));
    document.removeEventListener('yt-lyrics:player-data', receive);
    return data;
  }

  function safeUrl(value, videoId) {
    try {
      const u = new URL(value);
      if (u.origin === location.origin && u.pathname === '/api/timedtext' &&
          (!u.searchParams.has('v') || u.searchParams.get('v') === videoId)) return u;
    } catch {}
    return null;
  }

  function trackKey(url) {
    return ['lang', 'kind', 'name', 'tlang'].map(key => url.searchParams.get(key) || '').join('|');
  }

  function trackList(meta, videoId, video) {
    const tracks = [], byKey = new Map();
    for (const item of meta.tracks || []) {
      const url = safeUrl(item.url, videoId);
      if (!url) continue;
      const track = {...item, url, observed: []};
      byKey.set(trackKey(url), track);
      tracks.push(track);
    }
    for (const value of meta.observed || []) {
      const url = safeUrl(value, videoId);
      if (!url || url.searchParams.has('sq') || url.searchParams.has('seq')) continue;
      const key = trackKey(url);
      let track = byKey.get(key);
      if (!track) {
        const language = url.searchParams.get('tlang') || url.searchParams.get('lang');
        if (!language) continue;
        track = {id: 'player:' + key, language, label: language, observed: []};
        byKey.set(key, track);
        tracks.push(track);
      }
      track.observed.unshift(url.href);
    }
    for (const [i, native] of Array.from(video.textTracks || []).entries()) {
      if (!['captions', 'subtitles'].includes(native.kind) || native.mode === 'disabled') continue;
      let entry = tracks.find(t => t.language && t.language === native.language && !t.native);
      if (!entry) {
        entry = {id: 'native:' + i, label: native.label || native.language || 'CC', language: native.language, observed: []};
        tracks.push(entry);
      }
      entry.native = native;
    }
    return tracks;
  }

  function readNative(track) {
    return normalize(Array.from(track?.cues || [], cue => ({
      start: cue.startTime, end: cue.endTime,
      text: clean(cue.getCueAsHTML?.().textContent ?? cue.text)
    })));
  }

  function readTranscript(videoId) {
    const owner = document.querySelector(':is(ytd-watch-flexy, ytd-watch-grid)[video-id="' + CSS.escape(videoId) + '"]');
    if (!owner) return [];
    const rows = owner.querySelectorAll('ytd-transcript-segment-renderer, transcript-segment-view-model, yt-transcript-segment-view-model');
    return normalize(Array.from(rows).filter(row => !row.closest('[visibility="ENGAGEMENT_PANEL_VISIBILITY_HIDDEN"], [hidden]')).map(row => {
      const stamp = row.querySelector('.segment-timestamp, [class*="timestamp" i]');
      const text = row.querySelector('.segment-text, [class*="segmentText"], [class*="segment-text" i], [class*="segmentSnippet"], [role="text"]');
      return {start: clock(clean(stamp?.textContent)), end: NaN, text: clean(text?.textContent)};
    }));
  }

  function create({video, videoId, onUpdate}) {
    const player = video.closest('#movie_player') || video.parentElement;
    let closed = false, selected = '', forced = '', tracks = [], nativeOn = false, nativeAvailable = false;
    let nativeLanguage = '';
    let full = null, activeLive = null, liveRows = [], visible = '', skipText = '', previousTime = video.currentTime;
    let stateKey = '', version = 0, lastFullNativeCount = -1, playerMatches = true;
    let lastTranscriptScan = 0, request = null, frame = 0;
    let transcriptRequest = '', transcriptPending = false, transcriptTimeout = 0, transcriptTries = 0;
    let started = Date.now();
    const transcriptId = 'yt-lyrics:transcript';
    let savedTranscript = null;
    const tried = new Set();
    function publish(status, reason = null) {
      const source = full?.source ?? (status === 'live' || liveRows.length ? 'live' : null);
      const choices = tracks.map(({id, label, language}) => ({id, label, language}));
      if (savedTranscript) choices.unshift({id: transcriptId, label: 'YouTube 文字稿', language: savedTranscript.language || ''});
      const data = {
        status, reason, source,
        // Native TextTrack cues and visible transcript DOM can fill in during playback.
        // Only transport-level complete tracks qualify for automatic model requests.
        autoReviewReady: source === 'timedtext' || (source === 'transcript' && full.complete === true && !request),
        nativeLanguage, nativeCaptionsEnabled: nativeOn, canEnableNativeCaptions: nativeAvailable,
        tracks: choices,
        selectedTrackId: source === 'transcript' ? transcriptId : selected,
        language: source === 'transcript' ? (full.language || '') : (tracks.find(t => t.id === selected)?.language || '')
      };
      const key = JSON.stringify(data) + ':' + version;
      if (!closed && stateKey !== key) {
        stateKey = key;
        onUpdate({...data, cues: full?.cues ?? (liveRows.length ? normalize(liveRows) : [])});
      }
    }
    function state() {
      if (full) return publish('ready');
      if (liveRows.length) return publish('live');
      if (request || transcriptPending || Date.now() - started < 3200) return publish('loading');
      if (nativeOn && nativeAvailable && (!forced || matchesNative)) return publish('live');
      if (!nativeOn && nativeAvailable && !forced) return publish('unavailable', 'enable-cc');
      return publish('unavailable', tracks.length || nativeAvailable ? 'track-unavailable' : 'no-captions');
    }
    function reset() {
      request?.abort();
      transcriptRequest = '';
      transcriptTries = 0;
      transcriptPending = false;
      clearTimeout(transcriptTimeout);
      request = full = activeLive = null;
      liveRows = [];
      visible = skipText = '';
      lastFullNativeCount = -1;
      lastTranscriptScan = 0;
      tried.clear();
      started = Date.now();
      version++;
    }
    function requestTranscript() {
      transcriptTries++;
      transcriptRequest = crypto.randomUUID();
      transcriptPending = true;
      transcriptTimeout = setTimeout(() => { transcriptPending = false; state(); }, 7000);
      document.dispatchEvent(new CustomEvent('yt-lyrics:request-transcript', {
        detail: JSON.stringify({videoId, requestId: transcriptRequest})
      }));
    }
    function receiveTranscript(event) {
      let message;
      try { message = JSON.parse(event.detail); } catch { return; }
      if (closed || !message?.requestId || message.requestId !== transcriptRequest) return;
      clearTimeout(transcriptTimeout);
      transcriptPending = false;
      if (!forced && (!full || full.source !== 'timedtext') && Array.isArray(message.cues)) {
        const cues = normalize(message.cues.map(cue => ({start: Number(cue.start), end: Number(cue.end), text: clean(cue.text)})));
        if (cues.length) { savedTranscript = full = {source: 'transcript', language: message.language, complete:message.complete === true, cues}; version++; }
      }
      state();
    }
    function readUrl(url) {
      tried.add(url);
      const controller = new AbortController();
      request = controller;
      const timeout = setTimeout(() => controller.abort(), 6500);
      (async () => {
        try {
          const response = await fetch(url, {credentials: 'same-origin', redirect: 'error', signal: controller.signal});
          if (!response.ok) return;
          const cues = parseTimedText(await response.text());
          if (cues.length && request === controller && !closed) {
            full = {source: 'timedtext', cues};
            version++;
          }
        } catch {} finally {
          clearTimeout(timeout);
          if (request === controller && !closed) {
            request = null;
            state();
          }
        }
      })();
    }
    function finishLive(time) {
      if (activeLive) {
        activeLive.end = Math.max(activeLive.start + 0.03, time);
        activeLive = null;
        version++;
      }
    }
    function capture() {
      if (closed || full || forced && !matchesNative || !playerMatches || video.seeking || ad()) return;
      const windows = player?.querySelectorAll('.ytp-caption-window-container .caption-window');
      const parts = [];
      for (const win of windows || []) {
        let lines = Array.from(win.querySelectorAll('.caption-visual-line'));
        if (win.classList.contains('ytp-caption-window-rollup')) lines = lines.slice(-1);
        parts.push(...(lines.length ? lines.map(line => line.textContent) : [win.textContent]));
      }
      const text = clean(parts.join(' '));
      if (skipText && text === skipText) return;
      skipText = '';
      if (text === visible) return;
      visible = text;
      const time = video.currentTime;
      if (!Number.isFinite(time)) return;
      if (text && activeLive && text.startsWith(activeLive.text) && time - activeLive.start < 12) {
        activeLive.text = text;
        version++;
      } else {
        finishLive(time);
        if (text) {
          activeLive = liveRows.find(cue => cue.text === text && Math.abs(cue.start - time) < 0.3);
          if (!activeLive) {
            activeLive = {start: time, text, end: Number.MAX_SAFE_INTEGER};
            liveRows.push(activeLive);
          } else activeLive.end = Number.MAX_SAFE_INTEGER;
          if (liveRows.length > 4000) liveRows.shift();
          version++;
        }
      }
      state();
    }
    const ad = () => player?.classList.contains('ad-showing') || player?.classList.contains('ad-interrupting');
    function seek() {
      skipText = visible;
      visible = '';
      finishLive(previousTime);
      state();
    }
    function timeUpdate() {
      if (!video.seeking && !ad()) previousTime = video.currentTime;
    }
    let matchesNative = false;
    function refresh() {
      if (closed || new URL(location.href).searchParams.get('v') !== videoId) return;
      const meta = readPlayer(videoId);
      playerMatches = meta.isPlayerCurrent !== false;
      if (!playerMatches || ad()) return;
      const cc = player?.querySelector('.ytp-subtitles-button');
      nativeOn = cc?.getAttribute('aria-pressed') === 'true';
      nativeAvailable = !!cc && !cc.disabled && cc.getAttribute('aria-disabled') !== 'true' && getComputedStyle(cc).display !== 'none';
      tracks = trackList(meta, videoId, video);
      const nativeTrack = (meta.translated ? tracks.find(t => t.url?.searchParams.get('tlang') === meta.activeLanguage ||
        t.observed.some(raw => new URL(raw).searchParams.get('tlang') === meta.activeLanguage)) :
        tracks.find(t => t.id === meta.activeId)) || tracks.find(t => t.language === meta.activeLanguage) ||
        tracks.find(t => t.native?.mode === 'showing');
      nativeLanguage = meta.activeLanguage || nativeTrack?.language || '';
      const target = tracks.find(t => t.id === forced) || nativeTrack || tracks.find(t => t.id === meta.defaultId) || tracks[0];
      matchesNative = !!target && target.id === nativeTrack?.id;
      if ((target?.id || '') !== selected) {
        selected = target?.id || '';
        reset();
      }
      if (forced === transcriptId && savedTranscript) {
        full = savedTranscript;
        return state();
      }
      if (full?.source === 'timedtext') return state();
      const count = target?.native?.cues?.length || 0;
      if ((!full || full.fromDom || full.source === 'texttrack') && count && count !== lastFullNativeCount) {
        lastFullNativeCount = count;
        const cues = readNative(target.native);
        if (cues.length) { full = {source: 'texttrack', cues}; version++; }
      }
      const partial = !full || full.fromDom || full.source === 'texttrack';
      if (!request && target) {
        // A player-issued CC request can supply finer timings than the transcript fallback.
        const options = target.observed.slice();
        if (partial && target.url) {
          const url = new URL(target.url);
          url.searchParams.set('fmt', 'json3');
          options.push(url.href);
        }
        const next = options.find(url => !tried.has(url));
        if (next) readUrl(next);
      }
      const retryAfter = [900, 8000, 20000][transcriptTries];
      if (!forced && partial && !request && !transcriptPending && Date.now() - started >= retryAfter) requestTranscript();
      if (!forced && !full && Date.now() - lastTranscriptScan > 2500) {
        lastTranscriptScan = Date.now();
        const cues = readTranscript(videoId);
        if (cues.length) { savedTranscript = full = {source: 'transcript', fromDom: true, cues}; version++; }
      }
      capture();
      state();
    }
    function onMutation(records) {
      if (closed || full || frame) return;
      if (!records.some(r => (r.target.nodeType === 1 ? r.target : r.target.parentElement)?.closest('.ytp-caption-window-container') ||
          Array.from(r.addedNodes).some(n => n.nodeType === 1 && n.matches('.ytp-caption-window-container')))) return;
      frame = requestAnimationFrame(() => { frame = 0; capture(); });
    }
    const observer = new MutationObserver(onMutation);
    if (player) observer.observe(player, {childList: true, characterData: true, subtree: true});
    document.addEventListener('yt-lyrics:transcript', receiveTranscript);
    video.addEventListener('seeking', seek);
    video.addEventListener('timeupdate', timeUpdate);
    const timer = setInterval(refresh, 1000);
    queueMicrotask(refresh);
    return {
      selectTrack(id) {
        if (closed || !(id === transcriptId && savedTranscript) && !tracks.some(t => t.id === id)) return;
        forced = id;
        reset();
        refresh();
      },
      retry() { if (!closed) { reset(); refresh(); } },
      destroy() {
        closed = true;
        clearInterval(timer);
        clearTimeout(transcriptTimeout);
        document.removeEventListener('yt-lyrics:transcript', receiveTranscript);
        cancelAnimationFrame(frame);
        request?.abort();
        observer.disconnect();
        video.removeEventListener('seeking', seek);
        video.removeEventListener('timeupdate', timeUpdate);
      }
    };
  }
  globalThis.YTLyricsCaptions = Object.freeze({create});
})();
