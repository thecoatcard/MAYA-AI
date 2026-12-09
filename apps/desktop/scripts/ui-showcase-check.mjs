// Drives the dev-only UI showcase (/?ui=1) in headless Chrome over CDP and asserts behaviour that unit tests cannot (docs/DESIGN_SYSTEM.md 9, Stage 2).
//   node scripts/ui-showcase-check.mjs [baseUrl] [--shots=DIR] [--chrome=PATH]
// Without a base URL it starts its own Vite dev server on a free port and stops it afterwards. Checks: no console errors, keyboard flows
// (Menu, Dialog, Tabs, Segmented, Switch, Tooltip, Select, SearchInput), aria wiring, visible focus rings on every Tab stop, targets >= 24 px,
// text contrast >= 4.5 in all six built-in themes and both densities, spinner still animating under Motion Off. Exit 1 on any failure.
import { join } from "node:path";
import { findChrome, launchChrome, parseArgs, sleep, startVite } from "./lib/cdp.mjs";

const { flags, positional } = parseArgs(process.argv.slice(2));
const shots = typeof flags.shots === "string" ? flags.shots : null;
let pass = 0; const fails = [];
const ok = (cond, msg) => { if (cond) pass++; else { fails.push(msg); console.log("  FAIL", msg); } };

// name: [windowsVirtualKeyCode, key, code, text?]
const K = { Tab: [9, "Tab", "Tab"], Enter: [13, "Enter", "Enter", "\r"], Escape: [27, "Escape", "Escape"], Space: [32, " ", "Space", " "], Left: [37, "ArrowLeft", "ArrowLeft"], Up: [38, "ArrowUp", "ArrowUp"], Right: [39, "ArrowRight", "ArrowRight"], Down: [40, "ArrowDown", "ArrowDown"], Home: [36, "Home", "Home"], End: [35, "End", "End"] };
const MOD_SHIFT = 8;

// ---- in-page helpers (installed once per load) -------------------------------------------------------------------------------------------
const PAGE = String.raw`(() => {
  const parse = (s) => {
    s = String(s).trim();
    let m = /^rgba?\(([^)]+)\)$/.exec(s);
    if (m) { const p = m[1].split(/[ ,\/]+/).filter(Boolean).map(parseFloat); return { r: p[0], g: p[1], b: p[2], a: p[3] ?? 1 }; }
    m = /^color\(srgb ([^)]+)\)$/.exec(s);
    if (m) { const p = m[1].split(/[ \/]+/).filter(Boolean).map(parseFloat); return { r: p[0] * 255, g: p[1] * 255, b: p[2] * 255, a: p[3] ?? 1 }; }
    return null;
  };
  const over = (top, bot) => { const a = top.a + bot.a * (1 - top.a); return a === 0 ? { r: 0, g: 0, b: 0, a: 0 } : { r: (top.r * top.a + bot.r * bot.a * (1 - top.a)) / a, g: (top.g * top.a + bot.g * bot.a * (1 - top.a)) / a, b: (top.b * top.a + bot.b * bot.a * (1 - top.a)) / a, a }; };
  const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b); };
  const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const bgOf = (el) => { const chain = []; for (let e = el; e; e = e.parentElement) chain.push(e); let c = { r: 0, g: 0, b: 0, a: 0 }; for (let i = chain.length - 1; i >= 0; i--) { const b = parse(getComputedStyle(chain[i]).backgroundColor); if (b && b.a > 0) c = over(b, c.a ? c : { r: 255, g: 255, b: 255, a: 1 }); } return c.a ? c : { r: 255, g: 255, b: 255, a: 1 }; };
  const exempt = (el) => { for (let e = el; e; e = e.parentElement) { const cs = getComputedStyle(e); if (e.getAttribute('aria-disabled') === 'true' || e.matches(':disabled') || parseFloat(cs.opacity) < 1 || cs.visibility === 'hidden' || e.classList.contains('ui-vh') || e.classList.contains('is-disabled')) return true; } return false; };
  const label = (el) => (el.tagName.toLowerCase() + (el.className && typeof el.className === 'string' ? '.' + el.className.split(' ')[0] : '') + ':' + (el.textContent || '').trim().slice(0, 24));
  window.__chk = {
    contrast() {
      const bad = []; let n = 0;
      const w = document.createTreeWalker(document.querySelector('.sc'), NodeFilter.SHOW_TEXT);
      for (let t = w.nextNode(); t; t = w.nextNode()) {
        const el = t.parentElement; if (!el || !t.nodeValue.trim() || exempt(el)) continue;
        const r = el.getBoundingClientRect(); if (!r.width || !r.height) continue;
        const cs = getComputedStyle(el); const fg = parse(cs.color); if (!fg) continue;
        const bg = bgOf(el); const f = over(fg, bg); n++;
        const cr = ratio(f, bg); if (cr < 4.5) bad.push(label(el) + ' ' + cr.toFixed(2));
      }
      return { n, bad };
    },
    targets() {
      const bad = []; let n = 0;
      for (const el of document.querySelectorAll('.sc button, .sc [role=tab], .sc [role=switch], .sc input:not([type=hidden]), .sc select, .sc textarea, .sc a[href]')) {
        if (el.classList.contains('ui-btn--link') || el.classList.contains('ui-th__btn')) continue;
        let box = el; if (el.matches('input[type=checkbox],input[type=radio]')) box = el.closest('label') || el;
        const r = box.getBoundingClientRect(); if (!r.width && !r.height) continue; n++;
        if (r.width < 24 - 0.5 || r.height < 24 - 0.5) bad.push(label(el) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height));
      }
      return { n, bad };
    },
    focusInfo() {
      const el = document.activeElement; if (!el || el === document.body) return null;
      let t = el; if (el.matches('input[type=checkbox],input[type=radio]')) t = el.nextElementSibling || el;
      const cs = getComputedStyle(t); const w = parseFloat(cs.outlineWidth) || 0;
      return { label: label(el), ring: cs.outlineStyle !== 'none' && w >= 2, hasName: !!(el.getAttribute('aria-label') || el.getAttribute('aria-labelledby') || (el.textContent || '').trim() || (el.labels && el.labels.length) || el.closest('label')), tag: el.tagName };
    },
    active() { const e = document.activeElement; return e ? { id: e.id, role: e.getAttribute('role'), text: (e.textContent || '').trim().slice(0, 30), tag: e.tagName, expanded: e.getAttribute('aria-expanded'), checked: e.getAttribute('aria-checked'), selected: e.getAttribute('aria-selected'), tab: e.getAttribute('tabindex'), inDialog: !!e.closest('[role=dialog],[role=alertdialog]'), inMenu: !!e.closest('[role=menu]') } : null; },
  };
})()`;

async function main() {
  let vite = null, base = positional[0];
  if (!base) { vite = await startVite(); base = vite.url; }
  const chrome = await launchChrome(findChrome(flags.chrome));
  const url = (q) => `${base}/?ui=1${q}`;
  const load = async (q = "", w = 1280, h = 800) => {
    await chrome.viewport(w, h, 1);
    await chrome.send("Page.navigate", { url: url(q) });
    let up = false;
    // the first request after a cold Vite start can trigger a dependency re-optimisation and a reload: wait, and navigate again once if needed
    for (let attempt = 0; attempt < 3 && !up; attempt++) {
      up = await chrome.until(() => chrome.run("!!document.querySelector('.sc .sc-grid') && !!window.__ui"), 20000, 100);
      if (!up) await chrome.send("Page.navigate", { url: url(q) });
    }
    if (!up) throw new Error("showcase did not render: " + JSON.stringify(chrome.takeLogs()) + " " + (await chrome.run("document.title + ' | ' + document.documentElement.outerHTML.slice(0, 200)")));
    await sleep(500); await chrome.run(PAGE);
  };
  const key = (name, mod = 0) => { const [vk, k, code, text] = K[name]; return chrome.key(k, code, vk, mod, text); };
  const act = () => chrome.json("window.__chk.active()");
  const focusById = async (id) => { await chrome.run("window.dispatchEvent(new KeyboardEvent('keydown',{key:'Shift'}));"); await key("Tab"); await chrome.run(`document.getElementById(${JSON.stringify(id)}).focus()`); };
  const has = (sel) => chrome.run(`!!document.querySelector(${JSON.stringify(sel)})`);
  try {
    // ---------------------------------------------------------------- per theme and density: errors, contrast, targets, focus rings
    const themes = await (async () => { await load(); return chrome.json("window.__ui.themes"); })();
    ok(themes.length === 6, `six built-in themes (got ${themes.length})`);
    for (const density of ["comfortable", "compact"]) {
      for (const theme of themes) {
        console.log(`theme ${theme} / ${density}`);
        await load(`&theme=${theme}&density=${density}`);
        const c = await chrome.json("window.__chk.contrast()");
        ok(c.n > 100 && c.bad.length === 0, `${theme}/${density}: text contrast >= 4.5 on ${c.n} text nodes; low: ${c.bad.slice(0, 6).join(" | ")}`);
        const t = await chrome.json("window.__chk.targets()");
        ok(t.n > 50 && t.bad.length === 0, `${theme}/${density}: ${t.n} targets >= 24 px; small: ${t.bad.slice(0, 6).join(" | ")}`);
        if (density === "comfortable" || theme === "coatcard-dark") {
          // Tab through the page: every stop has a ring and a name
          const noRing = [], noName = []; let stops = 0, last = "";
          await chrome.run("document.activeElement && document.activeElement.blur(); window.scrollTo(0,0)");
          for (let i = 0; i < 220; i++) {
            await key("Tab");
            const f = await chrome.json("window.__chk.focusInfo()");
            if (!f) break;
            if (f.label === last && f.tag === "BODY") break; last = f.label; stops++;
            if (!f.ring) noRing.push(f.label); if (!f.hasName) noName.push(f.label);
            if (await chrome.run("document.querySelector('[role=tooltip]') ? (document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'})), 1) : 0")) { /* tooltip closed */ }
          }
          ok(stops > 60, `${theme}/${density}: Tab walk visited ${stops} stops`);
          ok(noRing.length === 0, `${theme}/${density}: focus ring on every stop; missing: ${[...new Set(noRing)].slice(0, 6).join(" | ")}`);
          ok(noName.length === 0, `${theme}/${density}: accessible name on every stop; missing: ${[...new Set(noName)].slice(0, 6).join(" | ")}`);
        }
        const logs = chrome.takeLogs();
        ok(logs.consoleErrors.length === 0, `${theme}/${density}: no console errors ${logs.consoleErrors.slice(0, 2).join(" | ")}`);
        if (shots && density === "compact") {
          // grow the viewport to the whole page (the showcase scrolls inside body) and cut it into 1280x800 frames
          await chrome.run("window.scrollTo(0, 0); document.body.scrollTop = 0");
          const h = Math.ceil(await chrome.run("document.querySelector('.sc').scrollHeight"));
          await chrome.viewport(1280, h, 1); await sleep(300);
          for (let i = 0, y = 0; y < h; i++, y += 800) {
            const r = await chrome.send("Page.captureScreenshot", { format: "png", clip: { x: 0, y, width: 1280, height: Math.min(800, h - y), scale: 1 } });
            const { mkdirSync, writeFileSync } = await import("node:fs"); mkdirSync(shots, { recursive: true });
            writeFileSync(join(shots, `${theme}__compact__${i}.png`), Buffer.from(r.result.data, "base64"));
          }
        }
      }
    }

    // ---------------------------------------------------------------- behaviour flows (coatcard-dark, comfortable)
    await load("&theme=coatcard-dark");
    console.log("flows");
    // Menu
    await focusById("sc-menu-trigger");
    let a = await act(); ok(a.expanded === "false", "menu trigger has aria-expanded=false");
    await key("Enter"); await sleep(250);
    a = await act(); ok(await has("[role=menu]"), "menu opens on Enter"); ok(a.role === "menuitem" && a.inMenu, "focus moves to the first item on keyboard open"); ok((await act()).text.startsWith("New file"), "first item focused: New file");
    await key("Down"); a = await act(); ok(a.text.startsWith("Rename"), "ArrowDown moves to Rename");
    await key("Down"); a = await act(); ok(!a.text.startsWith("Copy"), "disabled item skipped by arrows");
    await key("End"); a = await act(); ok(a.text.startsWith("Delete"), "End moves to the last item");
    await key("Home"); a = await act(); ok(a.text.startsWith("New file"), "Home moves to the first item");
    await chrome.key("s", "KeyS", 83, 0, "s"); await sleep(50); a = await act(); ok(a.text.startsWith("Show hidden") || a.text.startsWith("Sort by name"), `type-ahead "s" moves to an S item (got ${a.text})`);
    ok(await chrome.run("document.querySelector('[role=menu]').getBoundingClientRect().bottom <= innerHeight && document.querySelector('[role=menu]').getBoundingClientRect().right <= innerWidth"), "menu stays inside the viewport");
    await key("Escape"); await sleep(120); a = await act();
    ok(!(await has("[role=menu]")), "Escape closes the menu"); ok(a.id === "sc-menu-trigger", "focus returns to the menu trigger"); ok(a.expanded === "false", "aria-expanded back to false");
    await key("Down"); await sleep(200); ok(await has("[role=menu]"), "ArrowDown on the trigger opens the menu");
    await key("Tab"); await sleep(100); ok(!(await has("[role=menu]")), "Tab closes the menu");
    const tr = await chrome.json("(() => { const r = document.getElementById('sc-menu-trigger').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()");
    await chrome.send("Input.dispatchMouseEvent", { type: "mousePressed", x: tr.x, y: tr.y, button: "left", clickCount: 1 });
    await chrome.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: tr.x, y: tr.y, button: "left", clickCount: 1 }); await sleep(250);
    a = await act(); ok(await has("[role=menu]") && a.role !== "menuitem" && a.inMenu === true, "pointer open focuses the menu container, not an item");
    await chrome.run("document.body.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}))"); await sleep(100); ok(!(await has("[role=menu]")), "outside press closes the menu");
    // Popover
    await focusById("sc-popover-trigger"); await key("Enter"); await sleep(250);
    a = await act(); ok(await has("[role=dialog][aria-label='Mode picker']"), "popover opens (role=dialog)"); ok(a.inMenu === false && (await chrome.run("!!document.activeElement.closest('[role=dialog]')")), "popover moves focus inside");
    await key("Escape"); await sleep(120); ok((await act()).id === "sc-popover-trigger", "Escape closes the popover and returns focus");

    // Dialog
    await focusById("sc-dialog-open"); await key("Enter"); await sleep(300);
    a = await act(); ok(await has("[role=dialog][aria-modal=true]"), "dialog opens with aria-modal"); ok(a.inDialog, "focus moves into the dialog");
    ok(await chrome.run("(() => { const d = document.querySelector('[role=dialog]'); return !!document.getElementById(d.getAttribute('aria-labelledby')) && !!document.getElementById(d.getAttribute('aria-describedby')); })()"), "dialog aria-labelledby and aria-describedby resolve");
    let escaped = false; for (let i = 0; i < 8; i++) { await key("Tab"); if (!(await act()).inDialog) escaped = true; }
    ok(!escaped, "Tab is trapped inside the dialog (8 presses)");
    for (let i = 0; i < 8; i++) { await key("Tab", MOD_SHIFT); if (!(await act()).inDialog) escaped = true; }
    ok(!escaped, "Shift+Tab is trapped inside the dialog (8 presses)");
    ok(await chrome.run("document.getElementById('root').hasAttribute('inert')"), "background is inert while the dialog is open");
    ok(await chrome.run("document.body.style.overflow === 'hidden'"), "page scroll is locked");
    await key("Escape"); await sleep(150);
    ok(!(await has("[role=dialog]")), "Escape closes the dialog"); ok((await act()).id === "sc-dialog-open", "focus returns to the opener"); ok(await chrome.run("!document.getElementById('root').hasAttribute('inert') && document.body.style.overflow !== 'hidden'"), "inert and scroll lock are released");
    await focusById("sc-dialog-destructive"); await key("Enter"); await sleep(300);
    a = await act(); ok(await has("[role=alertdialog]"), "destructive dialog is role=alertdialog"); ok(a.text === "Cancel", `destructive dialog starts focus on Cancel (got ${a.text})`);
    await key("Tab"); await key("Enter"); await sleep(250);
    ok(await chrome.run("document.querySelector('[role=alertdialog]')?.getAttribute('aria-busy') === 'true'"), "confirm puts the dialog in busy state");
    await key("Escape"); await sleep(100); ok(await has("[role=alertdialog]"), "Escape is ignored while busy");
    await sleep(1600); ok(!(await has("[role=alertdialog]")), "dialog closes when the action finishes");

    // Tabs
    await focusById("sc-tabs-auto");
    await chrome.run("document.querySelector('#sc-tabs-auto [role=tab][aria-selected=true]').focus()");
    ok(await chrome.run("document.querySelectorAll('#sc-tabs-auto [role=tab][tabindex=\"0\"]').length === 1"), "tabs: one tab stop (roving tabindex)");
    ok(await chrome.run("[...document.querySelectorAll('#sc-tabs-auto [role=tab]')].every((t) => document.getElementById(t.getAttribute('aria-controls'))?.getAttribute('role') === 'tabpanel')"), "tabs: every aria-controls resolves to a tabpanel");
    await key("Right"); a = await act(); ok(a.role === "tab" && a.selected === "true" && a.text.startsWith("Activity"), "tabs: ArrowRight selects the next tab (automatic)");
    ok(await chrome.run("!document.getElementById(document.querySelector('#sc-tabs-auto [aria-selected=true]').getAttribute('aria-controls')).hidden && document.querySelectorAll('#sc-tabs-auto [role=tabpanel]:not([hidden])').length === 1"), "tabs: only the selected panel is visible");
    await key("Right"); await key("Right"); a = await act(); ok(a.text.startsWith("Overview"), `tabs: arrows skip the disabled tab and wrap (got ${a.text})`);
    await key("End"); a = await act(); ok(a.text.startsWith("Errors"), "tabs: End goes to the last enabled tab"); await key("Home"); a = await act(); ok(a.text.startsWith("Overview"), "tabs: Home goes to the first");
    await chrome.run("document.querySelector('[aria-label=\"Manual tabs\"] [role=tab]').focus()");
    await key("Right"); a = await act(); ok(a.text.startsWith("Activity") && a.selected === "false", "tabs (manual): arrow moves focus without selecting");
    await key("Enter"); a = await act(); ok(a.selected === "true", "tabs (manual): Enter selects");

    // Segmented
    await chrome.run("document.querySelector('#sc-seg-main [aria-checked=true]').focus()");
    ok(await chrome.run("document.querySelectorAll('#sc-seg-main [role=radio][tabindex=\"0\"]').length === 1 && document.getElementById('sc-seg-main').getAttribute('role') === 'radiogroup'"), "segmented: radiogroup with a single tab stop");
    await key("Right"); a = await act(); ok(a.role === "radio" && a.checked === "true" && a.text.startsWith("Grid"), "segmented: ArrowRight moves and selects");
    await key("Left"); await key("Left"); a = await act(); ok(a.text.startsWith("Table"), "segmented: ArrowLeft wraps");
    await chrome.run("document.querySelector('[aria-label=\"With disabled\"] [aria-checked=true]').focus()"); await key("Right"); a = await act(); ok(a.text.startsWith("Three"), "segmented: disabled segment skipped");
    ok(await chrome.run("document.querySelector('[aria-label=\"Pressed mode\"] [aria-pressed]') !== null"), "segmented (pressed mode) uses aria-pressed");

    // Switch
    await focusById("sc-switch");
    ok((await act()).checked === "false" && await chrome.run("document.getElementById('sc-switch').getAttribute('role') === 'switch'"), "switch: role=switch, aria-checked=false");
    await key("Space"); a = await act(); ok(a.checked === "true", "switch: Space turns it on"); await key("Space"); a = await act(); ok(a.checked === "false", "switch: Space turns it off");

    // Tooltip
    await focusById("sc-tip"); await sleep(400);
    ok(await has("[role=tooltip]"), "tooltip opens on keyboard focus");
    ok(await chrome.run("document.getElementById('sc-tip').getAttribute('aria-describedby') === document.querySelector('[role=tooltip]').id"), "tooltip is linked with aria-describedby");
    await key("Escape"); await sleep(100); ok(!(await has("[role=tooltip]")), "Escape dismisses the tooltip");
    ok(await chrome.run("!document.getElementById('sc-tip').hasAttribute('title')"), "icon button has no native title");

    // Select (native)
    await focusById("sc-select"); await key("Down"); await sleep(80);
    ok(await chrome.run("document.getElementById('sc-select').value === 'Beta'"), "select: ArrowDown changes the value");
    ok(await chrome.run("!!document.getElementById('sc-select').getAttribute('aria-label')"), "select has an accessible name");

    // SearchInput
    await focusById("sc-search"); await chrome.run("document.execCommand('insertText', false, 'hello')"); await sleep(80);
    ok(await has("[role=search] .ui-search__clear"), "search: clear button appears when non-empty");
    await key("Escape"); await sleep(80); ok(await chrome.run("document.getElementById('sc-search').value === ''"), "search: Escape clears");

    // Hover and active states change the paint
    const bg = (sel) => chrome.run(`getComputedStyle(document.querySelector(${JSON.stringify(sel)})).backgroundColor`);
    await chrome.run("document.querySelector('#sc-buttons .ui-btn--secondary').scrollIntoView({block:'center'})");
    const r = await chrome.json("(() => { const r = document.querySelector('#sc-buttons .ui-btn--secondary').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()");
    const before = await bg("#sc-buttons .ui-btn--secondary");
    await chrome.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: r.x, y: r.y }); await sleep(250);
    const hov = await bg("#sc-buttons .ui-btn--secondary"); ok(hov !== before, `button hover changes background (${before} -> ${hov})`);
    await chrome.send("Input.dispatchMouseEvent", { type: "mousePressed", x: r.x, y: r.y, button: "left", clickCount: 1 }); await sleep(250);
    const act2 = await bg("#sc-buttons .ui-btn--secondary"); ok(act2 !== hov, `button active (pressed) changes background (${hov} -> ${act2})`);
    await chrome.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: r.x, y: r.y, button: "left", clickCount: 1 });
    // disabled / loading buttons ignore clicks and stay focusable
    ok(await chrome.run("(() => { const b = document.querySelector('#sc-button-states [aria-disabled=true]'); return b.tabIndex >= 0 && !b.disabled; })()"), "disabled button is focusable (aria-disabled, not native disabled)");
    ok(await chrome.run("document.getElementById('sc-loading').getAttribute('aria-busy') === 'true'"), "loading button exposes aria-busy");
    // Spinner keeps rotating under Motion Off
    await chrome.run("window.__ui.setMotion('off')"); await sleep(300);
    ok(await chrome.run("[...document.querySelectorAll('.ui-spinner animateTransform')].length > 0 && [...document.querySelectorAll('.ui-spinner animateTransform')].every((a) => a.getAttribute('dur') === '1.6s')"), "spinner rotates (slower, 1.6 s) under Motion Off instead of stopping");
    ok(await chrome.run("(() => { const s = document.querySelector('.ui-spinner animateTransform'); return !!s && s.ownerSVGElement.getCurrentTime() >= 0; })()"), "spinner SMIL animation is running");
    await chrome.run("window.__ui.setMotion('full')");
    const logs = chrome.takeLogs();
    ok(logs.consoleErrors.length === 0, `flows: no console errors ${logs.consoleErrors.slice(0, 3).join(" | ")}`);
  } finally {
    await chrome.close();
    vite?.stop();
  }
  console.log(`\nui-showcase-check: ${pass} ok, ${fails.length} FAIL`);
  for (const f of fails) console.log("  - " + f);
  process.exit(fails.length ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(2); });
