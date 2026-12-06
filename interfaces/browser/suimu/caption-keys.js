(() => {
  "use strict";
  let current = null;

  function firstStartAfter(rows, time) {
    let low = 0, high = rows.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (rows[mid].start <= time) low = mid + 1;
      else high = mid;
    }
    return low;
  }

  // When cues overlap, the sidebar highlights the latest one still audible.
  function activeCue(rows, lastEnds, time, after = firstStartAfter(rows, time)) {
    for (let i = after - 1; i >= 0 && lastEnds[i] > time; i--) {
      if (rows[i].end > time) return i;
    }
    return -1;
  }

  function target(rows, lastEnds, time, direction) {
    if (!Number.isFinite(time)) return null;
    const after = firstStartAfter(rows, time);
    if (direction > 0) return rows[after]?.start ?? null;
    const active = activeCue(rows, lastEnds, time, after);
    return rows[(active < 0 ? after : active) - 1]?.start ?? null;
  }

  function handle(event) {
    if ((event.key !== "ArrowLeft" && event.key !== "ArrowRight") || event.isComposing ||
        event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || location.pathname !== "/watch") return;
    const id = new URLSearchParams(location.search).get("v");
    if (!id) return;
    const session = current?.id === id && current.player.isConnected ? current : null;
    // The player can accept keys before the sidebar controller finishes mounting.
    const player = session?.player || document.querySelector("#movie_player");
    if (!player || player.matches(".ad-showing, .ad-interrupting")) return;
    const focus = event.composedPath().find(node => node instanceof Element);
    if (!focus || focus.isContentEditable ||
        focus.closest('input, textarea, select, [role="textbox"], [role="combobox"], [role="menu"], [role="listbox"], [role="dialog"], .ytp-popup')) return;
    if (focus.closest('[role="slider"]') && !focus.closest(".ytp-progress-bar")) return;
    if (focus !== document.body && focus !== document.documentElement &&
        !player.contains(focus) && !focus.closest("#yt-lyrics-sidebar")) return;

    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.type === "keydown" && !event.repeat) session?.step(event.key === "ArrowLeft" ? -1 : 1);
  }

  // Capture before YouTube installs its own player and page shortcuts.
  window.addEventListener("keydown", handle, true);
  window.addEventListener("keyup", handle, true);
  globalThis.YTLyricsCaptionKeys = {
    activeCue, target,
    bind(session, signal) {
      current = session;
      signal.addEventListener("abort", () => { if (current === session) current = null; }, {once:true});
    }
  };
})();
