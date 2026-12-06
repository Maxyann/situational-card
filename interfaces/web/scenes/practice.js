(() => {
  const memoryDrafts = new Map();
  const flipLabels = new WeakMap();
  const endpoint = "/api/practice/answers";

  function setFace(button, back) {
    const label = "Flip " + flipLabels.get(button) + " to " + (back ? "front" : "back");
    button.setAttribute("aria-pressed", String(back));
    button.setAttribute("aria-label", label);
    button.title = label;
  }

  function makeCardActions(kind, onFlip) {
    const element = node("footer");
    element.className = "card-actions " + kind + "-actions";
    element.setAttribute("aria-label", kind === "scene" ? "Scene actions" : "Vocabulary actions");
    const root = node("div");
    root.id = kind + "-rating";
    root.className = "card-rating";
    const flip = node("button", "Flip card");
    flip.type = "button";
    flip.className = "card-flip";
    flipLabels.set(flip, (kind === "scene" ? "scene" : "vocabulary") + " card");
    setFace(flip, false);
    flip.addEventListener("click", onFlip);
    element.append(root, flip);

    const maxStars = 6;
    let keys = [];
    let rating = 0;

    function starIcon() {
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("viewBox", "0 0 24 24");
      svg.setAttribute("aria-hidden", "true");
      const path = document.createElementNS(svg.namespaceURI, "path");
      path.setAttribute("d", "m12 2.8 2.9 5.95 6.55.95-4.73 4.62 1.11 6.52L12 17.77l-5.83 3.07 1.11-6.52L2.55 9.7l6.55-.95Z");
      svg.append(path);
      return svg;
    }

    const trigger = node("button");
    trigger.type = "button";
    trigger.className = "rating-trigger";
    trigger.setAttribute("aria-controls", kind + "-rating-panel");
    trigger.setAttribute("aria-expanded", "false");
    const count = node("span");
    count.setAttribute("aria-hidden", "true");
    trigger.append(starIcon(), count);

    const panel = node("div");
    panel.id = kind + "-rating-panel";
    panel.className = "rating-panel";
    panel.setAttribute("role", "group");
    panel.setAttribute("aria-label", "Choose a rating out of six stars");
    panel.hidden = true;
    const message = node("span");
    message.className = "rating-error";
    message.setAttribute("role", "alert");
    const options = [];

    function close(focusTrigger = false) {
      panel.hidden = true;
      trigger.setAttribute("aria-expanded", "false");
      if (focusTrigger) trigger.focus({preventScroll: true});
    }

    function paint() {
      const label = rating ? `Rate ${kind}: ${rating} of ${maxStars} stars` : "Rate " + kind;
      trigger.setAttribute("aria-label", label);
      trigger.title = label;
      trigger.classList.toggle("is-rated", rating > 0);
      count.textContent = rating || "";
      count.hidden = !rating;
      options.forEach((button, index) => {
        const value = index + 1;
        button.classList.toggle("is-filled", value <= rating);
        button.setAttribute("aria-pressed", String(value === rating));
      });
    }

    function readRating() {
      rating = 0;
      try {
        for (const key of keys) {
          const stored = localStorage.getItem(key);
          if (stored !== null && /^[0-6]$/.test(stored)) {
            rating = Number(stored);
            break;
          }
        }
      } catch { /* Storage can be unavailable in private browsing. */ }
      paint();
    }

    for (let value = 1; value <= maxStars; value++) {
      const button = node("button");
      button.type = "button";
      button.className = "rating-option";
      const label = value === 1 ? "1 star" : value + " stars";
      button.setAttribute("aria-label", label);
      button.title = label;
      button.append(starIcon());
      button.addEventListener("click", () => {
        if (!keys.length) return;
        const next = rating === value ? 0 : value;
        try {
          localStorage.setItem(keys[0], String(next));
        } catch {
          message.textContent = "Could not save this rating.";
          return;
        }
        rating = next;
        paint();
        close(true);
      });
      options.push(button);
      panel.append(button);
    }
    panel.append(message);
    root.append(trigger, panel);

    trigger.addEventListener("click", () => {
      if (!panel.hidden) { close(); return; }
      message.textContent = "";
      panel.hidden = false;
      trigger.setAttribute("aria-expanded", "true");
      options[Math.max(0, rating - 1)].focus({preventScroll: true});
    });
    root.addEventListener("keydown", event => {
      if (panel.hidden) return;
      const index = options.indexOf(document.activeElement);
      if (event.key === "Escape") {
        event.preventDefault();
        close(true);
        event.stopPropagation();
      } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        event.preventDefault();
        event.stopPropagation();
        const step = event.key === "ArrowLeft" ? -1 : 1;
        options[(index + step + maxStars) % maxStars].focus({preventScroll: true});
      }
    });
    document.addEventListener("pointerdown", event => {
      if (!panel.hidden && !root.contains(event.target)) close();
    });
    root.addEventListener("focusout", event => {
      if (!panel.hidden && !root.contains(event.relatedTarget)) close();
    });
    function setRatingKeys(nextKeys) {
      close();
      keys = nextKeys;
      trigger.disabled = !keys.length;
      readRating();
    }
    window.addEventListener("storage", event => {
      if (event.key === null || keys.includes(event.key)) readRating();
    });
    return {element, flip, setRatingKeys};
  }

  function answers({kind, key, fields, clearLabel = "Clear", saveLabel = "Save"}) {
    const editor = node("section");
    editor.className = "practice-editor";
    const draftKey = "practice-back:" + kind + ":" + key;
    let draft = memoryDrafts.get(draftKey) || {};
    try { draft = JSON.parse(sessionStorage.getItem(draftKey)) || draft; } catch {}
    const inputs = new Map();
    const actions = node("div");
    actions.className = "practice-actions";
    const clear = node("button", clearLabel);
    const save = node("button", saveLabel);
    const status = node("span");
    status.setAttribute("role", "status");
    for (const btn of [clear, save]) btn.type = "button";
    const history = node("details");
    history.className = "practice-history";
    const title = node("summary", "Saved answers");
    const rows = node("ol");
    history.append(title, rows);
    let loading = 0;
    let pending = null;
    let saving = false;
    const values = () => Object.fromEntries([...inputs].map(([name, field]) => [name, field.value]));

    function changed() {
      const currentValues = values();
      memoryDrafts.set(draftKey, currentValues);
      try { sessionStorage.setItem(draftKey, JSON.stringify(currentValues)); } catch {}
      const empty = !Object.values(currentValues).some(value => value.trim());
      save.disabled = saving || empty;
      clear.disabled = saving || !Object.values(currentValues).some(Boolean);
      status.textContent = "";
    }

    for (const field of fields) {
      const input = node(field.multiline ? "textarea" : "input");
      input.setAttribute("aria-label", field.label);
      input.placeholder = field.label;
      input.name = field.name;
      input.maxLength = 16000;
      input.autocomplete = "off";
      input.setAttribute("autocapitalize", "off");
      input.spellcheck = false;
      if (field.multiline) input.rows = field.name === "dictation" ? 3 : 2;
      input.value = draft[field.name] || "";
      input.addEventListener("input", changed);
      inputs.set(field.name, input);
      editor.append(input);
    }

    const dateFormat = new Intl.DateTimeFormat(undefined, {dateStyle:"short", timeStyle:"medium"});
    function show(items) {
      history.hidden = kind === "word" && items.length === 0;
      title.textContent = "Saved answers (" + items.length + ")";
      rows.replaceChildren(...items.map(item => {
        const row = node("li");
        const time = node("time", dateFormat.format(new Date(item.time)));
        time.dateTime = item.time;
        row.append(time);
        for (const f of fields) if (item.values[f.name]) {
          const line = node("p", item.values[f.name]);
          line.setAttribute("aria-label", f.label);
          row.append(line);
        }
        return row;
      }));
      if (!items.length) rows.append(node("li","No saved answers yet."));
    }
    async function refresh() {
      const seq = ++loading;
      try {
        const response = await fetch(endpoint + "?" + new URLSearchParams({kind,key}), {cache:"no-store"});
        if (!response.ok) throw Error();
        const items = await response.json();
        if (seq === loading) show(items);
      } catch {
        if (seq === loading) {
          history.hidden = false;
          title.textContent = "Saved answers";
          rows.replaceChildren(node("li","Could not load saved answers. Reopen to retry."));
        }
      }
    }
    history.addEventListener("toggle", () => { if (history.open) refresh(); });
    clear.addEventListener("click", () => {
      for (const input of inputs.values()) input.value = "";
      pending = null;
      changed();
      inputs.values().next().value.focus();
    });
    save.addEventListener("click", async () => {
      if (saving) return;
      const payload = values();
      const fingerprint = JSON.stringify(payload);
      if (pending?.fingerprint !== fingerprint) pending = {id:crypto.randomUUID(), fingerprint};
      saving = true;
      changed();
      status.textContent = "Saving…";
      let message;
      try {
        const res = await fetch(endpoint, {method:"POST", headers:{"Content-Type":"application/json"},
          body:JSON.stringify({kind,key,id:pending.id,values:payload})});
        if (!res.ok) throw Error();
        const result = await res.json();
        pending = null;
        message = "Saved at " + dateFormat.format(new Date(result.time));
        await refresh();
      } catch {
        message = "Could not confirm the save. Try again.";
      } finally {
        saving = false;
        // A different card/editor can now own this draft.
        if (editor.isConnected) { changed(); status.textContent = message; }
      }
    });
    actions.append(clear,status,save);
    editor.append(actions,history);
    changed();
    refresh();
    return editor;
  }

  window.cardPractice = {makeCardActions, setFace, answers};
})();
