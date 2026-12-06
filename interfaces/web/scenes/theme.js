(() => {
  const key = "situational-card.appearance";
  const systemDark = matchMedia("(prefers-color-scheme: dark)");
  const preference = value => value === "dark" || value === "light" ? value : "system";
  let mode = "system";
  try { mode = preference(localStorage.getItem(key)); } catch {}

  function apply() {
    document.documentElement.dataset.theme = mode === "system"
      ? (systemDark.matches ? "dark" : "light")
      : mode;
    const control = document.getElementById("appearance");
    if (control) {
      const dark = document.documentElement.dataset.theme === "dark";
      control.setAttribute("aria-pressed", String(dark));
      control.title = dark ? "Switch to light mode" : "Switch to dark mode";
    }
  }
  apply();
  systemDark.addEventListener("change", apply);
  window.addEventListener("storage", event => {
    if (event.key !== key && event.key !== null) return;
    mode = preference(event.newValue);
    apply();
  });
  document.addEventListener("DOMContentLoaded", () => {
    apply();
    document.getElementById("appearance").addEventListener("click", () => {
      mode = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
      apply();
      try { localStorage.setItem(key, mode); } catch {}
    });
  });
})();
