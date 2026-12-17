// Local-only spatial UX check: node scripts/check-spatial-ui.mjs [screenshot-directory]
import assert from "node:assert/strict";
import { join } from "node:path";
import { findChrome, launchChrome, makeApp, startVite } from "./lib/cdp.mjs";

const vite = await startVite();
let cdp;
try {
  cdp = await launchChrome(findChrome());
  const app = makeApp(cdp, vite.url);
  // Frame controls are fixture-only: include their space at narrow widths without touching real windows.
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: [
    "window.coatcard={win:{isMaximized:async()=>false,onMaximizeChange:()=>()=>{},minimize:()=>{},toggleMaximize:()=>{},close:()=>{}}};",
  ].join("") });
  const run = (fn, ...args) => cdp.run("(" + fn.toString() + ")(..." + JSON.stringify(args) + ")");
  const wait = async (expr, label) => assert.ok(await cdp.until(() => cdp.run(expr), 5000), label);
  const click = (selector) => run((sel) => {
    const el = document.querySelector(sel);
    if (!el) throw new Error("No match for " + sel);
    el.focus(); el.click();
  }, selector);
  const shot = (name) => process.argv[2] && cdp.screenshot(join(process.argv[2], name + ".png"));

  const getSpatial = () => {
    const paint = (selector) => getComputedStyle(document.querySelector(selector)).backgroundColor;
    const contrast = (selector, bg) => {
      const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
      const luminance = (color) => {
        ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1);
        const [r, g, b] = [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3).map((x) => {
          x /= 255;
          return x <= .04045 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4;
        });
        return .2126 * r + .7152 * g + .0722 * b;
      };
      const both = [luminance(getComputedStyle(document.querySelector(selector)).color), luminance(paint(bg))].sort((a,b) => b-a);
      return (both[0] + .05) / (both[1] + .05);
    };
    const geometry = (sel) => {
      const el = document.querySelector(sel);
      const rect = el?.getBoundingClientRect();
      return { width: rect?.width, right: rect?.right, viewport: innerWidth, overflow: el ? el.scrollWidth - el.clientWidth : Infinity };
    };
    return {
      mock: new URL(location.href).searchParams.get("mock"),
      surfaces: [paint(".editor"), paint(".titlebar"), paint(".composer")],
      header: geometry(".titlebar"), compose: geometry(".composer"),
      nativeControls: geometry(".win-controls"), searchGlyph: geometry(".wb-header-search svg"),
      roles: [...document.querySelectorAll(".spatial-composer-group")].map((el) => el.getAttribute("aria-label")),
      titleContrast: contrast(".chat .page-toolbar h1", ".editor"),
      toolContrast: contrast(".wb-header-search", ".wb-header-search"),
      transition: getComputedStyle(document.querySelector(".wb-header-search")).transitionDuration,
    };
  };
  for (const [width, height, theme] of [[1280, 900, "coatcard-dark"], [1024, 800, "coatcard-light"], [360, 740, "coatcard-dark"], [360, 740, "coatcard-light"]]) {
    const narrow = width < 760;
    await app.configure({ width, height, theme, reducedMotion: narrow });
    await app.open();
    await wait("!!document.querySelector('.composer .mode-pill')", "mock app and composer rendered");
    const info = await run(getSpatial);
    assert.equal(info.mock, "1");
    assert.equal(new Set(info.surfaces).size, 3, "canvas, frame, foreground are visually distinct");
    assert.ok(info.titleContrast >= 4.5 && info.toolContrast >= 4.5, JSON.stringify(info));
    assert.ok(info.compose.overflow <= 1 && info.header.overflow <= 1, JSON.stringify(info));
    assert.ok(info.searchGlyph.width > 0 && info.nativeControls.right <= width, "Search and native controls stay visible");
    assert.deepEqual(info.roles, ["Permissions and jobs", "Response tools"]);
    if (narrow) {
      assert.ok(info.transition.split(",").every((v) => Number.parseFloat(v) === 0), "reduced motion");
      await click("[data-sidebar-toggle]");
      await wait("!!document.querySelector('[aria-label=\"Side navigation\"][aria-modal=true]') && !!document.activeElement?.matches('[data-close-drawer]')", "narrow drawer focuses its close target");
      await shot(theme + "-drawer-" + width);
      await cdp.key("Escape", "Escape", 27);
      await wait("!!document.activeElement?.matches('[data-sidebar-toggle][aria-expanded=false]')", "drawer Escape restores trigger focus");
    } else {
      await click(".sb-view[data-view=chat] .vrow[role=option]");
      await wait("!!document.querySelector('.sb-view[data-view=chat] .vrow.on[aria-selected=true]')", "selected conversation retains persistent landmark");
      await wait("getComputedStyle(document.querySelector('.sb-view[data-view=chat] .vrow.on'), '::before').content !== 'none'", "active landmark has a visible accent marker");
      await click(".ws-anchor .ws-btn");
      await wait("!!document.querySelector('.ui-menu.pop-compat.wide')", "workspace menu opens without changing layout");
      await shot(theme + "-workspace");
      await cdp.key("Escape", "Escape", 27);
      await wait("!document.querySelector('.ui-menu.pop-compat.wide')", "workspace menu dismisses via Escape");
    }
    await run(() => document.querySelector('[aria-label="Attach a file or image"]').focus());
    await cdp.key("Tab", "Tab", 9);
    await wait("document.activeElement?.matches('.composer textarea') && getComputedStyle(document.querySelector('.composer')).outlineStyle !== 'none'", "keyboard focus is visible on composer");
    await cdp.key("Tab", "Tab", 9);
    await wait("document.activeElement?.getAttribute('aria-label') === 'Start voice'", "voice follows prompt in keyboard order");
    await shot(theme + "-canvas-" + width);
    console.log("Spatial surfaces, contrast, landmarks, keyboard and fit passed at", width, theme);
  }
  const logs = cdp.takeLogs();
  assert.deepEqual(logs.consoleErrors, []);
  assert.deepEqual(logs.failedRequests, []);
} finally {
  await cdp?.close();
  vite.stop();
}
