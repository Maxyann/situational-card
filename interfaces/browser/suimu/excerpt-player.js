(() => {
  "use strict";

  function create({video, seekPlayback, isAvailable}) {
    const events = new AbortController();
    let active = null;
    let timer = 0;

    function cancel() {
      clearTimeout(timer);
      active = null;
    }

    function tick() {
      if (!active) return;
      clearTimeout(timer);
      if (!isAvailable()) return cancel();
      if (video.seeking || video.paused) return;
      if (active.awaitingSeek) {
        // The YouTube seek bridge can return before the media clock moves.
        if (Math.abs(video.currentTime - active.start) > 0.35) {
          if (performance.now() - active.requested > 3500) return cancel();
          timer = setTimeout(tick, 60);
          return;
        }
        active.awaitingSeek = false;
      }
      const left = active.end - video.currentTime;
      if (left <= 0.015) {
        const end = active.end;
        cancel();
        video.pause();
        if (Math.abs(video.currentTime - end) > 0.04) video.currentTime = end;
        return;
      }
      timer = setTimeout(tick, Math.max(12, Math.min(650, left * 1000 / Math.max(0.1, video.playbackRate))));
    }

    // A card can release its own playback limit without cancelling a later replay.
    function play({start, end}) {
      cancel();
      if (Number.isFinite(video.duration)) end = Math.min(end, video.duration);
      if (!isAvailable() || !Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) return null;
      const needsSeek = video.seeking || Math.abs(video.currentTime - start) > 0.015;
      const request = {start, end, requested:performance.now(), awaitingSeek:needsSeek, unhandledSeek:needsSeek};
      active = request;
      const release = () => {
        if (active !== request) return false;
        cancel();
        return true;
      };
      try {
        if (needsSeek) seekPlayback(start);
        video.play()?.catch(release);
        tick();
      } catch { release(); }
      return release;
    }

    const listen = (name, fn) => video.addEventListener(name, fn, {signal:events.signal});
    for (const name of ["play", "playing", "timeupdate", "ratechange"]) listen(name, tick);
    listen("seeking", () => {
      if (!active) return;
      if (!active.unhandledSeek || Math.abs(video.currentTime - active.start) > 0.35) cancel();
      else active.unhandledSeek = false;
    });
    listen("seeked", () => {
      if (active) active.unhandledSeek = false;
      tick();
    });
    listen("pause", () => { if (video.paused) cancel(); });
    listen("ended", cancel);
    listen("emptied", cancel);
    return {play, cancel, destroy() { cancel(); events.abort(); }};
  }

  globalThis.YTLyricsExcerptPlayer = {create};
})();
