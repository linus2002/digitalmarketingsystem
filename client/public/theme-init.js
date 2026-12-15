// Applies the saved color theme before the page first paints, so a dark theme doesn't flash white while the app
// loads. Same storage key and values as src/lib/theme.ts (which takes over once the app runs).
(function () {
  var t = "default";
  try {
    var v = localStorage.getItem("theme");
    if (v === "light" || v === "dark" || v === "default") t = v;
  } catch (e) {
    /* storage blocked: the default */
  }
  var root = document.documentElement;
  root.setAttribute("data-theme", t);
  root.style.colorScheme = t === "dark" ? "dark" : "light";
})();
