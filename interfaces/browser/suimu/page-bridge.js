/* Only this small adapter reads objects in YouTube's JavaScript world. */
(() => {
  'use strict';
  const requestEvent = 'yt-lyrics:read-player';
  const responseEvent = 'yt-lyrics:player-data';
  const observed = new Map();

  function trackUrl(value) {
    try {
      const url = new URL(value, location.origin);
      if (url.origin === location.origin && url.pathname === '/api/timedtext') return url;
    } catch {}
    return null;
  }

  function record(entries) {
    for (const { name } of entries) {
      const url = trackUrl(name);
      const videoId = url?.searchParams.get('v');
      if (!videoId) continue;
      if (!observed.has(videoId)) observed.set(videoId, []);
      const urls = observed.get(videoId);
      if (!urls.includes(url.href)) urls.push(url.href);
      if (urls.length > 20) urls.shift();
      if (observed.size > 8) observed.delete(observed.keys().next().value);
    }
  }
  if (typeof PerformanceObserver === 'function') {
    try {
      new PerformanceObserver(list => record(list.getEntries())).observe({type: 'resource', buffered: true});
    } catch {}
  }

  function safeRead(fn) {
    try { return fn(); } catch { return null; }
  }

  function read(videoId) {
    const player = document.querySelector('#movie_player');
    const watch = document.querySelector(':is(ytd-watch-flexy, ytd-watch-grid)[video-id="' + CSS.escape(videoId) + '"]');
    const response = [
      safeRead(() => player?.getPlayerResponse()),
      safeRead(() => watch?.playerData),
      window.ytInitialPlayerResponse
    ].find(item => item?.videoDetails?.videoId === videoId && item?.captions);
    const renderer = response?.captions?.playerCaptionsTracklistRenderer;
    const currentId = safeRead(() => player?.getVideoData()?.video_id);
    const active = currentId === videoId ? safeRead(() => player.getOption('captions', 'track')) : null;
    const tracks = [];
    for (const [i, item] of (renderer?.captionTracks || []).entries()) {
      const url = trackUrl(item.baseUrl);
      if (!url || (url.searchParams.has('v') && url.searchParams.get('v') !== videoId)) continue;
      tracks.push({
        id: item.vssId || (item.languageCode + '-' + i),
        language: item.languageCode || '',
        label: item.name?.simpleText || item.name?.runs?.map(run => run.text).join('') || item.languageCode,
        url: url.href
      });
    }
    return {
      tracks,
      activeId: active?.vssId || '',
      activeLanguage: active?.translationLanguage?.languageCode || active?.languageCode || '',
      translated: !!active?.translationLanguage?.languageCode,
      defaultId: tracks[renderer?.audioTracks?.[renderer?.defaultAudioTrackIndex || 0]?.defaultCaptionTrackIndex]?.id || '',
      observed: observed.get(videoId) || [],
      isPlayerCurrent: !currentId || currentId === videoId
    };
  }

  document.addEventListener('yt-lyrics:verify-frame-source', event => {
    const player = event.target;
    if (player !== document.querySelector('#movie_player') || typeof event.detail !== 'string' ||
        new URL(location.href).searchParams.get('v') !== event.detail ||
        player.matches('.ad-showing, .ad-interrupting')) return;
    if (safeRead(() => player.getVideoData().video_id) === event.detail) event.preventDefault();
  });

  document.addEventListener('yt-lyrics:seek', event => {
    let request;
    try { request = JSON.parse(event.detail); } catch { return; }
    if (!request || new URL(location.href).searchParams.get('v') !== request.videoId ||
        !Number.isFinite(request.seconds) || request.seconds < 0) return;
    const player = document.querySelector('#movie_player');
    if (typeof player?.seekTo !== 'function' || player.matches('.ad-showing, .ad-interrupting') ||
        safeRead(() => player.getVideoData().video_id) !== request.videoId) return;
    try {
      player.seekTo(request.seconds, true);
      event.preventDefault();
    } catch {}
  });

  const pendingTranscripts = new Map();
  document.addEventListener('yt-lyrics:request-transcript', async event => {
    let request;
    try { request = JSON.parse(event.detail); } catch { return; }
    const {videoId, requestId} = request || {};
    if (typeof videoId !== 'string' || typeof requestId !== 'string' || requestId.length > 80 ||
        new URL(location.href).searchParams.get('v') !== videoId) return;
    let job = pendingTranscripts.get(videoId);
    if (!job) {
      job = Promise.resolve().then(() => globalThis.YTLyricsNativeTranscript?.load(videoId)).catch(() => null);
      pendingTranscripts.set(videoId, job);
    }
    const result = await job;
    if (pendingTranscripts.get(videoId) === job) pendingTranscripts.delete(videoId);
    if (new URL(location.href).searchParams.get('v') !== videoId) return;
    document.dispatchEvent(new CustomEvent('yt-lyrics:transcript', {
      detail: JSON.stringify({requestId, cues: result?.cues || [], complete:result?.complete === true, language: result?.languageCode || ''})
    }));
  });

  document.addEventListener(requestEvent, event => {
    const videoId = event.detail;
    if (typeof videoId !== 'string' || !/^[\w-]{1,64}$/.test(videoId)) return;
    if (new URL(location.href).searchParams.get('v') !== videoId) return;
    const metadata = safeRead(() => read(videoId));
    if (metadata) document.dispatchEvent(new CustomEvent(responseEvent, {detail: JSON.stringify(metadata)}));
  });
})();
