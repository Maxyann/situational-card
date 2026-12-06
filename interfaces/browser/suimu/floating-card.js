(() => {
  "use strict";
  let dismissCurrent = null;

  function setContent(card, actions, ...items) {
    actions.classList.add("ytls-tip-actions");
    const content = document.createElement("div");
    content.className = "ytls-tip-content";
    content.append(...items);
    card.append(actions, content);
    return content;
  }

  function place(tip, bounds, rect, besideSidebar) {
    const w = document.documentElement.clientWidth;
    const h = document.documentElement.clientHeight;
    const margin = 8;
    const dockRight = Math.min(w - margin, Math.floor(bounds.left) - 12);
    const dockWidth = dockRight - margin;
    const dockLeft = besideSidebar && dockWidth >= 264;
    if (dockLeft) tip.style.setProperty("--ytls-dock-width", dockWidth + "px");
    else tip.style.removeProperty("--ytls-dock-width");
    const card = tip.getBoundingClientRect();
    let left, top;
    if (dockLeft) {
      // Keep the edge facing the sidebar fixed as successive definitions change width.
      left = dockRight - card.width;
      top = rect.top + (rect.height - card.height) / 2;
    } else {
      const hostLeft = Math.max(margin, bounds.left + 6);
      const hostRight = Math.min(w - margin, bounds.right - 6);
      const fits = hostRight - hostLeft >= card.width;
      const leftEdge = fits ? hostLeft : margin;
      const rightEdge = fits ? hostRight : w - margin;
      left = Math.max(leftEdge, Math.min(rightEdge - card.width, rect.left + (rect.width - card.width) / 2));
      top = rect.top >= card.height + margin ? rect.top - card.height - margin : rect.bottom + margin;
      if (besideSidebar && bounds.top >= card.height + 2 * margin) top = bounds.top - card.height - margin;
      else if (besideSidebar && h - bounds.bottom >= card.height + 2 * margin) top = bounds.bottom + margin;
    }
    tip.style.left = Math.round(left) + "px";
    tip.style.top = Math.round(Math.max(margin, Math.min(h - card.height - margin, top))) + "px";
  }

  function open(dismiss) {
    if (dismissCurrent !== dismiss) dismissCurrent?.();
    dismissCurrent = dismiss;
  }

  function release(dismiss) {
    if (dismissCurrent === dismiss) dismissCurrent = null;
  }

  globalThis.YTLyricsFloatingCard = {setContent, place, open, release, get isOpen() { return !!dismissCurrent; }};
})();
