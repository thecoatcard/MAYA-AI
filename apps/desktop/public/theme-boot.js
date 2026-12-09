/* Runs synchronously in <head> before first paint (same-origin file, so the packaged CSP `script-src 'self'` allows it).
   Applies the last resolved theme from localStorage["coatcard.theme.cache"] (written by src/lib/theme/apply.ts) so the
   window never flashes the wrong palette. No cache yet (first launch): the dark defaults in tokens.css apply. Also applies the stored layout density
   (coatcard.layout.v1 -> density) as data-density so the first paint already has the right control heights. */
(function () {
  try {
    var lay = JSON.parse(localStorage.getItem("coatcard.layout.v1") || "null");
    if (lay && lay.density === "compact") document.documentElement.setAttribute("data-density", "compact");
  } catch (e) { /* no stored layout: comfortable */ }
  try {
    var raw = localStorage.getItem("coatcard.theme.cache");
    if (!raw) return;
    var c = JSON.parse(raw);
    if (!c || c.v !== 1 || !c.vars) return;
    var root = document.documentElement;
    var type = c.type === "light" || c.type === "hc" ? c.type : "dark";
    for (var k in c.vars) {
      var v = c.vars[k];
      if (/^--[A-Za-z][A-Za-z0-9-]*$/.test(k) && typeof v === "string" && /^#[0-9a-fA-F]{3,8}$/.test(v)) root.style.setProperty(k, v);
    }
    root.setAttribute("data-theme", type);
    root.style.colorScheme = type === "light" ? "light" : "dark";
    var bg = c.vars["--t-surface-base"];
    if (bg) root.style.backgroundColor = bg;
  } catch (e) { /* storage unavailable: defaults apply */ }
})();
