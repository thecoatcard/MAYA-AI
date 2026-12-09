// Measured layout check in a real (headless) Chrome. Usage:
//   1. start the app:   pnpm --filter ./apps/desktop dev:vite     (default http://localhost:1420)
//   2. run:             node apps/desktop/scripts/check-layout.mjs [baseUrl] [chromePath]
// Checks (CDP over WebSocket, Node built-ins only):
//   - activity bar: .ab-item rows are 40-48px, equal, centred, evenly spaced; the active item is marked by CSS (no glide pill since Stage 3)
//   - no horizontal page overflow on every page; sibling controls on the secondary pages have even heights
//   - panes (activity bar, side bar, editor, right panel, bottom panel) never overlap at 1200x800, 1000x640, 760x600 and 700x600
//   - sashes: role/aria attributes, 8px hit area, drag changes the size, persists across reload, snaps to collapsed, restores,
//     keyboard resize (arrows, Shift, Home, End, Enter), double-click reset, clamp at small windows without overwriting stored sizes
//   - narrow (<760px): the side bar is an overlay drawer
//   - side bar views (Stage 2): every activity renders its view, rows are one consistent height (28-32px), nothing overflows at the side bar
//     minimum (200px) and maximum, keyboard navigation (arrows / Home / End / Enter), context menu stays inside the viewport and is keyboard
//     operable, Chat stays mounted (draft + scroll survive an activity switch, hidden pane is inert + aria-hidden)
//   - editor never below 420px with the right panel open; the Composer textarea stays >= 220px wide
//   - Stage 3: status bar (24px, items never overflow, roving tabindex, menus/popovers), bottom panel (tabs + Glide, badges, resize / maximise / close persist),
//     toasts (max 3, aria-live, hover pause, actions), Terminal / Jobs / Problems / Output / Plan / Task / Preview / Undo panels fed by the mock
//     "panels demo" scenario, auto-open rules (setting, narrow, focus, dismissal), right panel min 280 / editor min 420
//   - page content column: equal left/right gaps and one width token on every page at 1200x800, 1600x900, 1920x1080 (700x600: no overflow)
//   - Settings page sections (one at a time, one section list), Connections deep link, dialogs and popovers portalled to the document root (centred, full-window backdrop)
//   - Stage A0: vertical space budget (chat message area keeps its minimum with the panel auto-opened, chips, thumbnails and the right panel at 1280x800, 1440x900, 900x600) and error boundaries (a crashing page / panel tab shows a recovery card, the window survives)
//   Env: A0_ONLY=1 runs just the Stage A0 checks.  NEW_ONLY=1 runs just the Settings / dialog checks.  COLS_ONLY=1 runs just the page column checks.  ONLY=760x600 runs a single window size (used to hunt flakes); REPEAT is not needed, run the script again.
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = process.argv[2] ?? "http://localhost:1420";
const chrome = process.argv[3] ?? process.env.CHROME_PATH ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";
const port = 9600 + Math.floor(Math.random() * 300);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const LAYOUT_KEY = "coatcard.layout.v1";

const proc = spawn(chrome, ["--headless=new", "--disable-gpu", "--no-first-run", `--remote-debugging-port=${port}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), "layout-"))}`, "about:blank"], { stdio: "ignore" });
let ws, id = 0; const pend = new Map(); const consoleErrors = [];
async function connect() {
  for (let i = 0; i < 60; i++) {
    try {
      const l = await (await fetch(`http://127.0.0.1:${port}/json`)).json(); const t = l.find((x) => x.type === "page");
      if (t) {
        ws = new WebSocket(t.webSocketDebuggerUrl); await new Promise((r) => (ws.onopen = r));
        ws.onmessage = (e) => {
          const m = JSON.parse(e.data);
          if (m.id) pend.get(m.id)?.(m);
          else if (m.method === "Runtime.exceptionThrown") consoleErrors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
          else if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") consoleErrors.push(m.params.args.map((a) => a.value ?? a.description).join(" ").slice(0, 200));
        };
        return;
      }
    } catch { /* retry */ }
    await sleep(250);
  }
  throw new Error("Chrome did not start");
}
const send = (method, params = {}) => new Promise((r) => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const run = async (expr) => { const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }); if (r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails.exception?.description ?? r.result.exceptionDetails)); return r.result.result.value; };
const json = async (expr) => JSON.parse(await run(`JSON.stringify(${expr})`));
const mouse = (type, x, y, extra = {}) => send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1, ...extra });
async function drag(x0, y0, x1, y1) {
  await mouse("mouseMoved", x0, y0, { clickCount: 0 }); await mouse("mousePressed", x0, y0);
  for (let i = 1; i <= 8; i++) { await mouse("mouseMoved", x0 + ((x1 - x0) * i) / 8, y0 + ((y1 - y0) * i) / 8, { buttons: 1, clickCount: 0 }); await sleep(16); }
  await mouse("mouseReleased", x1, y1);
}
async function dblclick(x, y) { await mouse("mouseMoved", x, y, { clickCount: 0 }); await mouse("mousePressed", x, y); await mouse("mouseReleased", x, y); await mouse("mousePressed", x, y, { clickCount: 2 }); await mouse("mouseReleased", x, y, { clickCount: 2 }); }
async function key(k, code, vk, modifiers = 0) { for (const type of ["keyDown", "keyUp"]) await send("Input.dispatchKeyEvent", { type, key: k, code, windowsVirtualKeyCode: vk, modifiers }); }
const CTRL = 2, ALT = 1, SHIFT = 8;
const viewport = (w, h) => send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: false });
async function load(w, h, { clear = true, storage } = {}) {
  await viewport(w, h);
  await open();
  if (clear) { await run(`localStorage.clear(); localStorage.setItem('coatcard.motion','off'); ${storage ? `localStorage.setItem('${LAYOUT_KEY}', ${JSON.stringify(storage)});` : ""} 0`); await open(); }
  await stable(); await sleep(300);
}
const go = async (idx) => { await run(`(()=>{const e=document.querySelectorAll('.ab-item')[${idx}]; if(!e.classList.contains('active')) e.click()})()`); await sleep(500); };
const sashPos = (sel = ".side-bar + .sash") => json(`(()=>{const r=document.querySelector('${sel}').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2,w:r.width,h:r.height}})()`);
const sideW = () => run(`Math.round(document.querySelector('.side-bar').getBoundingClientRect().width)`);
const sideCollapsed = () => run(`document.querySelector('.side-bar').getBoundingClientRect().width < 2`);
/** Poll until fn() is truthy (or time runs out); returns the last value. Used instead of fixed sleeps. */
async function until(fn, ms = 3000, step = 40) { const t = Date.now(); for (;;) { let v; try { v = await fn(); } catch { v = false; /* execution context gone while navigating */ } if (v || Date.now() - t > ms) return v; await sleep(step); } }
/** (Re)load the app and wait for the NEW document: the old one is marked stale first, so a poll can never succeed against it. */
async function open() {
  // A cold dev server (first transform of ~150 modules) or a busy machine can make one load slow: retry the navigation once before failing.
  for (let attempt = 1; attempt <= 2; attempt++) {
    await run(`window.__stale = true`).catch(() => {}); await send("Page.navigate", { url: `${base}/?mock=1` });
    if (await until(() => run(`!window.__stale && !!document.querySelector('.ab-item')`), 25000)) return;
    console.log(`note: the app did not render within 25 s (attempt ${attempt}); readyState=${await run("document.readyState").catch(() => "?")}`);
  }
  throw new Error("the app did not render within two 25 s attempts");
}
/** Layout settled: the pane rects stayed identical for 3 consecutive reads (covers rAF writes, ResizeObserver, React commits and tweens). */
async function stable(ms = 3000) {
  let last = "", n = 0; const t = Date.now();
  while (Date.now() - t < ms) {
    const v = await run(`[...document.querySelectorAll('.activity-bar,.side-bar,.editor,.right-panel,.bottom-panel')].map(e=>{const r=e.getBoundingClientRect();return Math.round(r.left)+','+Math.round(r.width*10)+','+Math.round(r.height*10)}).join('|')`);
    if (v === last) { if (++n >= 3) return; } else { n = 0; last = v; }
    await sleep(50);
  }
}
/** The store is written 300 ms after the last change: wait until the persisted blob satisfies `pred` instead of guessing a delay. */
const stored = async (pred = () => true) => { const get = () => json(`JSON.parse(localStorage.getItem('${LAYOUT_KEY}') || 'null')`); let v = null; await until(async () => { v = await get(); return v && pred(v); }, 3000, 80); return v; };

const failures = [];
const check = (ok, msg) => { if (!ok) failures.push(msg); console.log(`${ok ? "ok  " : "FAIL"} ${msg}`); };
const near = (a, b, tol = 2) => Math.abs(a - b) <= tol;

/** Pairwise overlap of the visible panes (rects intersect by more than 1px in both axes). */
const paneOverlaps = () => json(`(()=>{const ps=[...document.querySelectorAll('.activity-bar,.side-bar,.editor,.right-panel,.bottom-panel')].map(e=>({n:e.className.split(' ')[0],r:e.getBoundingClientRect()})).filter(p=>p.r.width>1&&p.r.height>1);const bad=[];for(let i=0;i<ps.length;i++)for(let j=i+1;j<ps.length;j++){const a=ps[i].r,b=ps[j].r;const ox=Math.min(a.right,b.right)-Math.max(a.left,b.left),oy=Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top);if(ox>1&&oy>1)bad.push(ps[i].n+'/'+ps[j].n)}return {bad,panes:ps.map(p=>p.n),editorW:Math.round(ps.find(p=>p.n==='editor')?.r.width??0)}})()`);

// ---------------------------------------------------------------------------------------------------------------
// Stage 2: side bar views, context menu, keep-mounted chat
// ---------------------------------------------------------------------------------------------------------------
const VIEW_IDS = ["chat", "tasks", "artifacts", "memory", "extensions", "activity", "settings"];
const drawerOpen = () => run(`document.querySelector('.side-bar').getBoundingClientRect().width > 100`);
async function showView(i, narrow) {
  await go(i);
  if (narrow && !(await drawerOpen())) { await key("b", "KeyB", 66, CTRL); await stable(); }
  await until(() => run(`!!document.querySelector('.sb-view[data-view="${VIEW_IDS[i]}"]')`), 5000);
  await stable();
}
/** One measurement of a side bar view: row heights, title row, overflow against the side bar edge. */
const measureView = (id) => json(`(()=>{
  const v = document.querySelector('.sb-view[data-view="${id}"]'); if (!v) return null;
  const z = document.querySelector('.side-bar').getBoundingClientRect();
  const rows = [...v.querySelectorAll('.vrow, .sb-section')].map((e) => Math.round(e.getBoundingClientRect().height * 10) / 10);
  const over = [...v.querySelectorAll('*')].filter((e) => { if (e.closest('.sb-loadbar')) return false; const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.right > z.right + 1; })
    .map((e) => (typeof e.className === 'string' && e.className) || e.tagName).slice(0, 3);
  return { title: (v.querySelector('.sb-title') || {}).textContent, rows, over, sw: v.scrollWidth, cw: v.clientWidth, head: Math.round(v.querySelector('.sb-head').getBoundingClientRect().height), zw: Math.round(z.width) };
})()`);
const textareaValue = () => run(`document.querySelector('.composer textarea').value`);
const setTextarea = (text) => run(`(() => { const t = document.querySelector('.composer textarea'); t.focus(); const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; set.call(t, ${JSON.stringify(text)}); t.dispatchEvent(new Event('input', { bubbles: true })); })()`);
const activeKey = () => run(`document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.key : null`);

async function viewChecks(tag, w, h, narrow) {
  const t = `${tag}${narrow ? " drawer" : ""}`;

  // 1. every activity has a side bar view with a title row; rows share one height; nothing overflows (default width, min 200, max)
  for (const wd of narrow ? [null] : [null, "min", "max"]) {
    if (wd) {
      await go(0); await until(() => run(`!!document.querySelector('.side-bar + .sash')`));
      await run(`document.querySelector('.side-bar + .sash').focus()`);
      await key(wd === "min" ? "Home" : "End", wd === "min" ? "Home" : "End", wd === "min" ? 36 : 35); await stable();
    }
    const tagw = wd ? ` at ${wd} width (${await sideW()}px)` : "";
    for (let i = 0; i < 7; i++) {
      await showView(i, narrow);
      const m = await measureView(VIEW_IDS[i]);
      check(!!m && !!m.title, `${t} ${VIEW_IDS[i]}: side bar view renders with a title row${tagw}`);
      if (!m) continue;
      check(m.head >= 28 && m.head <= 44, `${t} ${VIEW_IDS[i]}: title row is ${m.head}px${tagw}`);
      check(m.rows.length === 0 || (new Set(m.rows).size === 1 && m.rows[0] >= 28 && m.rows[0] <= 32), `${t} ${VIEW_IDS[i]}: ${m.rows.length} rows all ${[...new Set(m.rows)].join("/") || "-"}px (28-32)${tagw}`);
      check(m.over.length === 0 && m.sw <= m.cw + 1, `${t} ${VIEW_IDS[i]}: no horizontal overflow${tagw}${m.over.length ? " " + JSON.stringify(m.over) : ""}`);
    }
  }
  await go(0); await stable();
  if (narrow) await showView(0, true);
  else { await run(`document.querySelector('.side-bar + .sash').focus()`); await key("Home", "Home", 36); await stable(); } // keep the narrowest side bar for the rest

  // 2. keyboard navigation in the conversation list
  const rowsN = await run(`document.querySelectorAll('.sb-view[data-view="chat"] .vrow[role="option"]').length`);
  check(rowsN >= 2, `${t} chat: the mock has conversations to navigate (${rowsN})`);
  await run(`document.querySelector('.sb-view[data-view="chat"] .vrow[role="option"]').focus()`);
  const k0 = await activeKey();
  await key("ArrowDown", "ArrowDown", 40); await sleep(80);
  const k1 = await activeKey();
  check(!!k0 && !!k1 && k0 !== k1 && /^s:/.test(k1), `${t} keyboard: ArrowDown moves to the next conversation (${k0} -> ${k1}), skipping group headers`);
  await key("ArrowUp", "ArrowUp", 38); await sleep(80);
  check((await activeKey()) === k0, `${t} keyboard: ArrowUp returns`);
  await key("End", "End", 35); await sleep(80);
  const kEnd = await activeKey();
  await key("Home", "Home", 36); await sleep(80);
  const kHome = await activeKey();
  check(kEnd !== kHome && /^s:/.test(kEnd) && /^s:/.test(kHome), `${t} keyboard: Home / End jump to the first / last conversation`);
  await key("Enter", "Enter", 13);
  const selectedKey = () => run(`(document.querySelector('.sb-view[data-view="chat"] .vrow[aria-selected="true"]') || {dataset: {}}).dataset.key || null`);
  await until(async () => (await selectedKey()) === kHome, 3000);
  check((await selectedKey()) === kHome, `${t} keyboard: Enter opens the focused conversation (active row highlighted)`);
  if (narrow) await showView(0, true);

  // 3. UI-003: the sidebar is an index; create in the page toolbar and manage a row from its context menu.
  const indexOnly = await json(`(()=>({workspace:!!document.querySelector('.sb-view[data-view="chat"] .ws-btn'),search:!!document.querySelector('.sb-view[data-view="chat"] [role="searchbox"]'),headerActions:document.querySelectorAll('.sb-view[data-view="chat"] .sb-actions').length,rowActions:document.querySelectorAll('.sb-view[data-view="chat"] .row-actions').length,sidebarNew:[...document.querySelectorAll('.sb-view[data-view="chat"] button')].filter((b)=>b.textContent.includes('New conversation')).length,toolbarActions:[...document.querySelectorAll('.editor-chat .page-toolbar button')].filter((b)=>b.textContent.includes('New conversation')).length}))()`);
  check(indexOnly.workspace && indexOnly.search && indexOnly.headerActions === 0 && indexOnly.rowActions === 0 && indexOnly.sidebarNew === 0, `${t} chat sidebar has no creation button or hover actions (${JSON.stringify(indexOnly)})`);
  check(indexOnly.toolbarActions === 1, `${t} one New conversation action is in the chat page toolbar (${indexOnly.toolbarActions})`);
  await run(`document.querySelector('.sb-view[data-view="chat"] .vrow[role="option"]').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:120,clientY:120}))`);
  const managementMenu = await until(() => json(`(()=>{const m=document.querySelector('.ui-menu');return m?[...m.querySelectorAll('[role="menuitem"]')].map(x=>x.textContent.trim()):null})()`), 1500);
  check(Array.isArray(managementMenu) && managementMenu.some((x) => x.startsWith('Rename')) && managementMenu.some((x) => x.startsWith('Delete')), `${t} conversation context menu offers Rename and Delete (${JSON.stringify(managementMenu)})`);
  await key("Escape", "Escape", 27); await until(() => run(`!document.querySelector('.ui-menu')`), 1500);

  // 4. Chat stays mounted: a typed draft survives a trip through another activity; the hidden pane is inert + aria-hidden
  await go(0); if (narrow) { if (await drawerOpen()) { await key("Escape", "Escape", 27); } } await stable();
  const DRAFT = "draft kept across activities 123";
  await setTextarea(DRAFT); await sleep(150);
  check((await textareaValue()) === DRAFT, `${t} chat: draft typed`);
  await go(1); await sleep(300);
  const hid = await json(`(() => { const p = document.querySelector('[data-keep-mounted]'); const ta = document.querySelector('.composer textarea'); return { state: p.dataset.keepMounted, display: getComputedStyle(p).display, inert: p.inert, aria: p.getAttribute('aria-hidden'), has: !!ta, val: ta && ta.value, tasks: !!document.querySelector('.page[aria-label="Tasks"]') }; })()`);
  check(hid.state === "hidden" && hid.display === "none" && hid.inert && hid.aria === "true", `${t} chat: hidden pane is display:none + inert + aria-hidden (${JSON.stringify(hid)})`);
  check(hid.has && hid.val === DRAFT && hid.tasks, `${t} chat: the composer stays mounted with its draft while Tasks is shown`);
  await go(0); await sleep(300);
  const back = await json(`(() => { const p = document.querySelector('[data-keep-mounted]'); return { state: p.dataset.keepMounted, inert: p.inert, val: document.querySelector('.composer textarea').value, focus: document.activeElement === document.querySelector('.composer textarea') }; })()`);
  check(back.state === "active" && !back.inert && back.val === DRAFT, `${t} chat: back on Chat the draft is still there and the pane is active again`);
  check(back.focus, `${t} chat: focus returns to the composer`);
  await setTextarea("");

  // 5. the thread's scroll position survives too (a short window makes the open conversation scrollable)
  await viewport(w, Math.min(h, 340)); await stable(); // Stage 1: 13px UI text made the mock thread shorter; 340 keeps scrollTop 40 well clear of the near-bottom follow zone
  const sc = await json(`(() => { const row = document.querySelector('.chat [data-row]'); if (!row) return { ok: false }; let e = row.parentElement; while (e && !(getComputedStyle(e).overflowY === 'auto' && e.scrollHeight > e.clientHeight + 30)) e = e.parentElement; if (!e) return { ok: false }; e.scrollTop = 40; e.dataset.scrollProbe = '1'; return { ok: true, top: e.scrollTop }; })()`);
  if (sc.ok) {
    await sleep(150); await go(1); await sleep(250); await go(0); await sleep(300);
    const top = await run(`document.querySelector('[data-scroll-probe]').scrollTop`);
    check(Math.abs(top - sc.top) <= 2, `${t} chat: thread scroll position preserved across activities (${sc.top} -> ${top})`);
  } else console.log(`note ${t}: the open conversation is not tall enough to scroll, thread scroll check skipped`);
  await viewport(w, h); await stable();

  // 6. the chat editor keeps >= 420px next to the right panel and the Composer text box stays >= 220px
  if (!narrow) {
    await go(0); await key("b", "KeyB", 66, CTRL | ALT); await stable();
    const c = await json(`(() => { const e = document.querySelector('.editor').getBoundingClientRect(); const ta = document.querySelector('.composer textarea').getBoundingClientRect(); const rp = document.querySelector('.right-panel').getBoundingClientRect(); const comp = document.querySelector('.composer'); const bar = [...comp.children].filter((c) => c.getBoundingClientRect().width > 0).map((c) => c.getBoundingClientRect()); return { ew: Math.round(e.width), tw: Math.round(ta.width), rw: Math.round(rp.width), over: comp.scrollWidth > comp.clientWidth + 1, offR: bar.some((r) => r.right > comp.getBoundingClientRect().right + 1) }; })()`);
    check(c.ew >= 419, `${t} right panel open: the editor is ${c.ew}px (>= 420), right panel ${c.rw}px`);
    check(c.tw >= 220, `${t} right panel open: the Composer text box is ${c.tw}px wide (>= 220)`);
    check(!c.over && !c.offR, `${t} right panel open: Composer controls wrap inside the composer`);
    await key("b", "KeyB", 66, CTRL | ALT); await stable();
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Stage 3: bottom panel, right panel, status bar, toasts (inserted into check-layout.mjs)
// ---------------------------------------------------------------------------------------------------------------
const q = (sel) => run(`document.querySelectorAll(${JSON.stringify(sel)}).length`);
const rect = (sel) => json(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)return null;const r=e.getBoundingClientRect();return {x:r.left,y:r.top,w:r.width,h:r.height,r:r.right,b:r.bottom}})()`);
const clickSel = (sel) => run(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)return false;e.click();return true})()`);
const clickText = (sel, text) => run(`(()=>{const e=[...document.querySelectorAll(${JSON.stringify(sel)})].find(x=>x.textContent.includes(${JSON.stringify(text)}));if(!e)return false;e.click();return true})()`);
const setInput = (sel, v) => run(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});const proto=e.tagName==='SELECT'?HTMLSelectElement.prototype:HTMLInputElement.prototype;Object.getOwnPropertyDescriptor(proto,'value').set.call(e,${JSON.stringify(v)});e.dispatchEvent(new Event(e.tagName==='SELECT'?'change':'input',{bubbles:true}))})()`);
const zoneState = async (zone, pred = () => true) => (await stored((v) => pred(v.zones[zone]))).zones[zone];
const sendChat = async (text) => { await go(0); await setTextarea(text); await key("Enter", "Enter", 13); };
const panelVisible = (cls) => run(`document.querySelector('.${cls}').getBoundingClientRect().height > 20 && document.querySelector('.${cls}').getBoundingClientRect().width > 20`);
const openApp = async (w, h, storage) => { await load(w, h, storage ? { storage } : {}); };

async function statusBarChecks(tag, w) {
  await go(0); await sleep(600);
  const sb = await json(`(()=>{const bar=document.querySelector('.status-bar');const row=bar.querySelector('.sb-row');const b=bar.getBoundingClientRect();
    const vis=[...row.querySelectorAll('.sb-item:not([data-hidden])')];const hid=[...row.querySelectorAll('.sb-item[data-hidden]')].map(e=>e.dataset.sid);
    const over=vis.filter(e=>{const r=e.getBoundingClientRect();return r.width>0&&(r.right>b.right+1||r.left<b.left-1)}).map(e=>e.dataset.sid);
    const btns=[...row.querySelectorAll('.sb-item:not([data-hidden]) button:not(:disabled)')];
    return {h:Math.round(b.height),sw:row.scrollWidth,cw:row.clientWidth,vis:vis.map(e=>e.dataset.sid),hid,over,noLabel:btns.filter(x=>!x.getAttribute('aria-label')||!x.title).length,stops:btns.filter(x=>x.tabIndex===0).length,n:btns.length,pw:document.documentElement.scrollWidth,iw:innerWidth,bottom:Math.round(window.innerHeight-b.bottom)}})()`);
  check(sb.h >= 23 && sb.h <= 25, `${tag} status bar is 24px high (${sb.h}px)`);
  check(sb.sw <= sb.cw + 1 && sb.over.length === 0 && sb.pw <= sb.iw + 1, `${tag} status bar items do not overflow (scroll ${sb.sw} / client ${sb.cw}, outside: ${sb.over.join(",") || "none"})`);
  check(["problems", "backend", "bell"].every((id) => sb.vis.includes(id)), `${tag} status bar keeps the high-priority items (visible: ${sb.vis.join(",")}; hidden: ${sb.hid.join(",") || "none"})`);
  if (w >= 1200) check(["workspace", "branch", "tasks", "mode", "voice", "theme", "layout"].every((id) => sb.vis.includes(id)), `${tag} status bar shows every item at ${w}px (hidden: ${sb.hid.join(",") || "none"})`);
  if (w <= 700) check(sb.hid.length > 0, `${tag} status bar hides low-priority items when narrow (hidden: ${sb.hid.join(",")})`);
  check(sb.noLabel === 0, `${tag} every status bar control has an aria-label and a tooltip`);
  check(sb.stops === 1, `${tag} status bar has one tab stop (roving tabindex), got ${sb.stops}`);
  await run(`document.querySelector('.sb-item:not([data-hidden]) button[tabindex="0"]').focus()`);
  const f0 = await run(`document.activeElement.getAttribute('aria-label')`);
  await key("ArrowRight", "ArrowRight", 39);
  const f1 = await run(`document.activeElement.getAttribute('aria-label')`);
  check(f0 && f1 && f0 !== f1 && (await run(`document.activeElement.tabIndex === 0 && !!document.activeElement.closest('.status-bar')`)), `${tag} status bar: ArrowRight moves focus ("${f0}" -> "${f1}")`);
  await key("Home", "Home", 36); const f2 = await run(`document.activeElement.getAttribute('aria-label')`);
  check(f2 === f0, `${tag} status bar: Home focuses the first control`);
  await run(`document.activeElement.blur()`);

  // popovers (context menus + the bell list) stay inside the viewport and close with Escape
  for (const [what, sel, min] of [["mode", ".sb-mode", 4], ["theme", "[aria-label^='Color theme']", 7], ["working folder", "[aria-label^='Working folder']", 2]]) {
    await clickSel(`.status-bar ${sel}`);
    const ok = await until(() => run(`!!document.querySelector('.ui-menu')`), 2000);
    const m = await json(`(()=>{const e=document.querySelector('.ui-menu');if(!e)return null;const r=e.getBoundingClientRect();return {n:e.querySelectorAll('[role=menuitem]').length,inside:r.left>=0&&r.top>=0&&r.right<=innerWidth&&r.bottom<=innerHeight}})()`);
    check(ok && m && m.n >= min && m.inside, `${tag} status bar ${what} menu: ${m?.n} items, inside the window`);
    await key("Escape", "Escape", 27); await sleep(200);
    check(!(await run(`!!document.querySelector('.ui-menu')`)), `${tag} status bar ${what} menu closes with Escape`);
  }
  await clickSel(`.status-bar [aria-label^='Notifications']`);
  const pop = await until(() => run(`!!document.querySelector('.ui-status-pop')`), 2000);
  const pr = await rect(".ui-status-pop");
  check(pop && pr && pr.x >= 0 && pr.r <= w && pr.b <= (await run("innerHeight")), `${tag} notifications popover opens inside the window`);
  await key("Escape", "Escape", 27); await sleep(200);
  check(!(await run(`!!document.querySelector('.ui-status-pop')`)), `${tag} notifications popover closes with Escape`);
}

async function bottomPanelChecks(tag, w) {
  await go(0);
  await key("j", "KeyJ", 74, CTRL); await sleep(500); await stable();
  const tabs = await json(`[...document.querySelectorAll('.bottom-panel [role=tab]')].map(t=>({id:t.dataset.tab,txt:t.textContent.trim()}))`);
  check(tabs.map((t) => t.id).join() === "terminal,jobs,problems,output", `${tag} bottom panel tabs: ${tabs.map((t) => t.txt).join(" | ")}`);
  check(await run(`document.querySelector('.bottom-panel [role=tablist]').getAttribute('aria-label')==='Panel views' && !!document.querySelector('.bottom-panel [role=tabpanel]')`), `${tag} bottom panel: tablist + tabpanel roles`);
  for (const id of ["jobs", "problems", "output", "terminal"]) {
    await clickSel(`.bottom-panel [data-tab="${id}"]`); await sleep(350);
    const g = await json(`(()=>{const a=document.querySelector('.bottom-panel .ui-tab.is-on'), pc=getComputedStyle(a,'::after');return {id:a.dataset.tab,sel:a.getAttribute('aria-selected'),bar:pc.height,bg:pc.backgroundColor}})()`);
    check(g.id === id && g.sel === "true" && g.bar === "2px", `${tag} bottom tab ${id}: active + 2px underline indicator (bar=${g.bar})`);
    const st = await zoneState("bottomPanel", (z) => z.active === id);
    check(st.active === id, `${tag} bottom tab ${id} is remembered in the layout store`);
  }
  await run(`document.querySelector('.bottom-panel [data-tab="terminal"]').focus()`);
  await key("ArrowRight", "ArrowRight", 39); await sleep(250);
  check(await run(`document.querySelector('.bottom-panel .ui-tab.is-on').dataset.tab`) === "jobs" && await run(`document.activeElement.dataset.tab`) === "jobs", `${tag} bottom tabs: ArrowRight selects and focuses the next tab`);
  await key("End", "End", 35); await sleep(250);
  check(await run(`document.querySelector('.bottom-panel .ui-tab.is-on').dataset.tab`) === "output", `${tag} bottom tabs: End -> last tab`);
  await clickSel(`.bottom-panel [data-tab="problems"]`);

  // height + tab persist across a reload
  const sash = await rect(".editor + .sash");
  const bh0 = Math.round((await rect(".bottom-panel")).h);
  await drag(sash.x + sash.w / 2, sash.y + sash.h / 2, sash.x + sash.w / 2, sash.y + sash.h / 2 - 50); await stable();
  const bh1 = Math.round((await rect(".bottom-panel")).h);
  // the vertical budget caps the panel so the editor keeps max(300px, 45% of the column)
  const col1 = await run(`Math.round(document.querySelector('.wb-center').getBoundingClientRect().height)`);
  const cap1 = col1 - Math.max(340, Math.round(col1 * 0.45));
  check(near(bh1, Math.min(bh0 + 50, Math.max(cap1, bh0)), 3), `${tag} bottom panel resize: ${bh0} -> ${bh1}px (budget cap ${cap1}px)`);
  await zoneState("bottomPanel", (z) => z.size === bh1);
  await open(); await stable(); await sleep(300);
  check(near(Math.round((await rect(".bottom-panel")).h), bh1, 2) && await run(`document.querySelector('.bottom-panel .ui-tab.is-on').dataset.tab`) === "problems", `${tag} bottom panel: height (${bh1}px) and active tab survive a reload`);

  // maximise
  check(await run(`document.querySelector('.bottom-panel [aria-label="Maximize panel"]').getAttribute('aria-pressed')`) === "false", `${tag} maximise button starts unpressed`);
  await clickSel(`.bottom-panel [aria-label="Maximize panel"]`); await sleep(400); await stable();
  const body = await rect(".wb-body"), bp = await rect(".bottom-panel");
  check(near(bp.h, body.h, 3) && await run(`document.querySelector('.editor').inert === true`), `${tag} maximised: the panel fills the column (${Math.round(bp.h)} of ${Math.round(body.h)}px) and the editor is inert`);
  check(await run(`!document.querySelector('.editor + .sash')`), `${tag} maximised: no sash`);
  let st = await zoneState("bottomPanel", (z) => z.maximized === true);
  check(st.maximized === true, `${tag} maximise persists in the store`);
  await open(); await stable(); await sleep(300);
  check(near((await rect(".bottom-panel")).h, (await rect(".wb-body")).h, 3), `${tag} maximised state survives a reload`);
  await clickSel(`.bottom-panel [aria-label="Restore panel size"]`); await sleep(400); await stable();
  check(near((await rect(".bottom-panel")).h, bh1, 3) && await run(`document.querySelector('.editor').inert === false`), `${tag} restore: back to ${bh1}px, editor interactive again`);

  // close
  await clickSel(`.bottom-panel [aria-label="Close Panel"]`); await sleep(500); await stable();
  st = await zoneState("bottomPanel", (z) => z.visible === false);
  check(st.visible === false && !(await panelVisible("bottom-panel")), `${tag} close button hides the panel and the store remembers it`);
  await key("j", "KeyJ", 74, CTRL); await sleep(500);
  check(await panelVisible("bottom-panel") && (await rect(".bottom-panel")).h > bh1 - 4, `${tag} reopening restores the last height`);
  await key("j", "KeyJ", 74, CTRL); await sleep(400);
}

async function toastChecks(tag, w) {
  await go(0);
  await run(`(()=>{const n=window.__wb.notify; for(let i=1;i<=5;i++) n.push({text:'Toast '+i, tone:i===5?'error':'info', ms:60000}); })()`);
  await sleep(500);
  const t = await json(`(()=>{const c=document.querySelector('.ui-toasts');const ts=[...c.querySelectorAll('.ui-toast')];const sb=document.querySelector('.status-bar').getBoundingClientRect();const r=c.getBoundingClientRect();return {n:ts.length,live:ts.every(e=>e.getAttribute('role')==='status'||e.getAttribute('role')==='alert')?'polite':'none',above:r.bottom<=sb.top+1,right:Math.round(innerWidth-r.right),texts:ts.map(e=>e.textContent.slice(0,8))}})()`);
  check(t.n === 3 && t.live === "polite", `${tag} toasts: at most 3 visible (${t.n}), aria-live=${t.live}`);
  check(t.above && t.right >= 8 && t.right <= 20, `${tag} toasts sit bottom right above the status bar (right gap ${t.right}px)`);
  await clickSel(`.ui-toast [aria-label="Dismiss notification"]`); await sleep(400);
  check(await q(".ui-toast") === 3, `${tag} dismissing one promotes the next waiting toast (still ${await q(".ui-toast")} visible)`);
  await run(`document.querySelectorAll('.ui-toast [aria-label="Dismiss notification"]').forEach(b=>b.click())`); await sleep(400); await run(`document.querySelectorAll('.ui-toast [aria-label="Dismiss notification"]').forEach(b=>b.click())`); await sleep(400); await run(`document.querySelectorAll('.ui-toast [aria-label="Dismiss notification"]').forEach(b=>b.click())`); await sleep(400);
  check(await q(".ui-toast") === 0, `${tag} all toasts can be dismissed`);
  // action button, auto dismiss, hover pause
  await run(`window.__acted=false; window.__wb.notify.push({text:'Undone', tone:'ok', ms:60000, action:{label:'Undo', run:()=>{window.__acted=true}}})`); await sleep(300);
  check(await q(".ui-toast .ui-btn--link") === 1, `${tag} a toast can carry an action button`);
  await clickSel(".ui-toast .ui-btn--link"); await sleep(400);
  check(await run(`window.__acted===true`) && await q(".ui-toast") === 0, `${tag} the action runs and closes the toast`);
  await run(`window.__wb.notify.push({text:'Short lived', tone:'info', ms:900})`); await sleep(300);
  const tr = await rect(".ui-toast");
  await mouse("mouseMoved", tr.x + 40, tr.y + tr.h / 2, { clickCount: 0 }); await sleep(1600);
  check(await q(".ui-toast") === 1, `${tag} hovering a toast pauses its timer`);
  await mouse("mouseMoved", 5, 5, { clickCount: 0 });
  check(await until(async () => (await q(".ui-toast")) === 0, 3500), `${tag} a toast auto-dismisses after the pointer leaves`);
  // the bell keeps them
  await clickSel(`.status-bar [aria-label^='Notifications']`); await sleep(300);
  const n = await q(".np-item");
  check(n >= 6, `${tag} the bell lists the recent notices (${n})`);
  await clickText(".ui-status-pop .btn", "Clear"); await sleep(250);
  check(await q(".np-item") === 0 && await run(`document.querySelector('.status-bar [aria-label^="Notifications"]').getAttribute('aria-label')==='Notifications'`), `${tag} Clear empties the list and the unread count`);
  await key("Escape", "Escape", 27);
}

async function demoChecks(tag, w, h, narrow, full) {
  await openApp(w, h);
  check(!(await panelVisible("bottom-panel")), `${tag} the bottom panel is closed by default`);
  await sendChat("panels demo");
  // Stage A0: below a 560px column (window height 644) nothing opens by itself (vertical budget); the user can still open it by hand below
  const roomy = h - 78 >= 560;
  if (!narrow && !roomy) { await sleep(2500); check(!((await stored())?.zones.bottomPanel.visible), `${tag} a short window (${h}px) does not auto-open the panel`); }
  if (!narrow && roomy) {
    const opened = await until(async () => (await stored()).zones.bottomPanel.visible === true, 8000, 100);
    const st = await stored();
    check(opened && st.zones.bottomPanel.active === "terminal", `${tag} a bash command auto-opens the panel on the Terminal tab`);
    check(await run(`document.activeElement && document.activeElement.tagName==='TEXTAREA' && !document.activeElement.closest('.bottom-panel')`), `${tag} auto-open does not steal focus (active: ${await run("document.activeElement && (document.activeElement.tagName + '.' + document.activeElement.className)")})`);
  }
  await until(() => run(`document.body.innerText.includes('The build passes, but one test fails')`), 20000, 150);
  await sleep(1500);
  if (narrow) check(!(await panelVisible("bottom-panel")) && !((await stored())?.zones.bottomPanel.visible), `${tag} narrow window: the panel never auto-opens`);
  if (!(await panelVisible("bottom-panel"))) { await key("j", "KeyJ", 74, CTRL); await sleep(500); }
  await stable();

  // ---- Terminal ----
  await clickSel(`.bottom-panel [data-tab="terminal"]`); await sleep(300);
  const tm = await json(`(()=>{const cs=[...document.querySelectorAll('.pn-cmd')];const o=cs.map(c=>c.querySelector('.pn-out')?.textContent||'');const l=document.querySelector('.pn-term-list');return {n:cs.length,st:cs.map(c=>c.dataset.status),cmd:cs.map(c=>c.querySelector('.pn-cmd-text').textContent.trim()),o,ansi:o.some(t=>/\\u001b|\\[32m|\\[0m/.test(t)),atEnd:l.scrollHeight-l.scrollTop-l.clientHeight<=24,meta:cs.map(c=>c.querySelector('.pn-cmd-meta').textContent),mono:getComputedStyle(cs[0].querySelector('.pn-out')).fontFamily}})()`);
  check(tm.n === 2 && tm.st.join() === "done,error", `${tag} terminal: 2 commands grouped with status (${tm.st.join(",")})`);
  check(tm.cmd[0].includes("npm run build") && tm.cmd[1].includes("npm test"), `${tag} terminal: command headers (${tm.cmd.join(" | ")})`);
  check(!tm.ansi && tm.o[0].includes("built in 3.21s"), `${tag} terminal: ANSI codes are stripped from the output`);
  check(/mono|Cascadia|Consolas|Menlo/i.test(tm.mono), `${tag} terminal: output is monospace (${tm.mono.slice(0, 40)})`);
  check(tm.atEnd, `${tag} terminal: the list is scrolled to the newest output`);
  check(/failed|done/.test(tm.meta.join()) && /\d+(\.\d)? s|m /.test(tm.meta[0]), `${tag} terminal: elapsed time shown (${tm.meta[0]})`);
  await clickSel(".pn-cmd .pn-cmd-toggle"); await sleep(150);
  check(await q(".pn-out") === 1, `${tag} terminal: a command collapses on its own`);
  await clickSel(".pn-cmd .pn-cmd-toggle"); await sleep(150);
  await run(`document.querySelector('.pn-term').focus()`);
  await key("f", "KeyF", 70, CTRL); await sleep(250);
  check(await q(".pn-search input") === 1 && await run(`document.activeElement===document.querySelector('.pn-search input')`), `${tag} terminal: Ctrl+F opens a search box inside the panel`);
  await setInput(".pn-search input", "built"); await sleep(250);
  const hits = await json(`({marks:document.querySelectorAll('mark.pn-hit').length,cur:document.querySelectorAll('mark.pn-hit.cur').length,count:document.querySelector('.pn-count').textContent})`);
  check(hits.marks >= 1 && hits.cur === 1 && /1\/\d/.test(hits.count), `${tag} terminal: search highlights matches (${hits.marks}, ${hits.count})`);
  await key("Escape", "Escape", 27); await sleep(200);
  check(await q(".pn-search") === 0 && await q("mark.pn-hit") === 0, `${tag} terminal: Escape closes the search`);
  await clickSel(`[aria-label^="Copy output of npm test"]`); await sleep(300);
  check(await q(".ui-toast") >= 1, `${tag} terminal: copy output confirms with a toast`);
  await run(`document.querySelectorAll('.ui-toast [aria-label="Dismiss notification"]').forEach(b=>b.click())`);

  // ---- Jobs ----
  await clickSel(`.bottom-panel [data-tab="jobs"]`); await sleep(300);
  const jb = await json(`(()=>{const j=[...document.querySelectorAll('.pn .job')];return {n:j.length,running:j.filter(x=>x.classList.contains('running')).length,stop:!!document.querySelector('.pn .job.running [aria-label^="Stop"]'),tail:!!document.querySelector('.pn .job.running .job-tail'),badge:document.querySelector('.bottom-panel [data-tab="jobs"] .panel-badge')?.textContent}})()`);
  check(jb.n >= 1 && jb.running >= 1 && jb.stop, `${tag} jobs panel: ${jb.n} job(s), ${jb.running} running, Stop button present`);
  check(jb.tail && jb.badge === String(jb.running), `${tag} jobs: running job shows its tail and the tab badge counts it (${jb.badge})`);
  await clickSel(`.pn .job.running [aria-label^="Stop"]`);
  check(await until(async () => (await q(".pn .job.running")) === 0, 3000), `${tag} jobs: Stop ends the job`);
  await clickSel(`.bottom-panel [data-tab="terminal"]`);
  await go(0);
  const pill = await clickText(".mode-bar .tool-pill", "Jobs");
  await sleep(500);
  const jst = await stored();
  check(pill && jst.zones.bottomPanel.active === "jobs" && await run(`!!document.activeElement.closest('.bottom-panel')`) && !(await q(".ui-popover")), `${tag} the composer Jobs button opens the Jobs tab in the panel (no popover)`);

  // ---- Problems ----
  await clickSel(`.bottom-panel [data-tab="problems"]`);
  await until(async () => (await q(".pb-row")) >= 6, 8000, 150);
  const pb = await json(`(()=>{const r=[...document.querySelectorAll('.pb-row')];return {n:r.length,err:r.filter(x=>x.classList.contains('error')).length,warn:r.filter(x=>x.classList.contains('warning')).length,keys:r.map(x=>x.dataset.problem.split(':')[0]),bar:document.querySelector('.status-bar [aria-label^="Problems:"]').getAttribute('aria-label'),badge:document.querySelector('.bottom-panel [data-tab="problems"] .panel-badge.bad')?.textContent,icons:r.every(x=>!!x.querySelector('.pb-ic svg'))}})()`);
  check(pb.n === 6 && pb.err === 4 && pb.warn === 2, `${tag} problems: 4 errors + 2 warnings aggregated (${pb.err}/${pb.warn}; keys ${pb.keys.join(",")})`);
  check(["mcp", "task", "tstep", "step", "notice"].every((k) => pb.keys.includes(k)), `${tag} problems: sources are tool errors, denied permission, notice, mcp, task`);
  check(/4 errors, 2 warnings/.test(pb.bar) && pb.badge === "4" && pb.icons, `${tag} problems: status bar + tab badge counts ("${pb.bar}")`);
  await clickText(".pn-chip", "Errors"); await sleep(150);
  check(await q(".pb-row") === 4 && await q(".pb-row.warning") === 0, `${tag} problems: the Errors filter shows only errors`);
  await clickText(".pn-chip", "All");
  await clickSel(`.pb-row[data-problem^="notice:"] .pb-main`);
  check(await until(() => run(`!!document.querySelector('.editor-chat .jump-target')`), 3000, 50), `${tag} problems: clicking a notice jumps to and flashes it in the chat`);
  await clickSel(`.pb-row[data-problem^="mcp:"] .pb-main`); await sleep(500);
  check(await run(`document.querySelectorAll('.ab-item')[4].classList.contains('active')`), `${tag} problems: an MCP error opens the Extensions page`);
  await go(0);
  await clickSel(`.status-bar [aria-label^="Problems:"]`); await sleep(400);
  check((await stored()).zones.bottomPanel.active === "problems" && await run(`!!document.activeElement.closest('.bottom-panel')`), `${tag} the status bar problems count opens the Problems tab`);
  await clickSel(`.pb-row[data-problem^="notice:"] [aria-label^="Dismiss"]`); await sleep(200);
  check(await q(".pb-row") === 5, `${tag} problems: one entry can be dismissed`);

  // ---- Output ----
  await clickSel(`.bottom-panel [data-tab="output"]`); await sleep(300);
  const ol = await json(`({groups:document.querySelectorAll('.ol-group').length,steps:document.querySelectorAll('.ol-steps .step').length,heads:[...document.querySelectorAll('.ol-head')].map(e=>e.textContent.slice(0,12))})`);
  check(ol.groups >= 2 && ol.steps >= 5, `${tag} output: ${ol.steps} steps in ${ol.groups} groups (${ol.heads.join(" | ")})`);
  await setInput(".pn-select", "task"); await sleep(250);
  check(await run(`[...document.querySelectorAll('.ol-head')].every(e=>e.textContent.startsWith('Task:')) && document.querySelectorAll('.ol-head').length>=1`), `${tag} output: filter by task`);
  await setInput(".pn-select", "chat"); await sleep(250);
  check(await run(`[...document.querySelectorAll('.ol-head')].every(e=>e.textContent.startsWith('Turn'))`), `${tag} output: filter by chat turn`);
  await clickSel(`.bottom-panel [data-tab="problems"]`); await sleep(200);
  await clickSel(`[aria-label="Clear all problems"]`); await sleep(200);
  check(await q(".pb-row") === 0 && /No problems/.test(await run(`document.querySelector('.status-bar [aria-label^="Problems:"]').getAttribute('aria-label')`)), `${tag} problems: Clear all empties the list and the status bar count`);
  await clickSel(`.bottom-panel [data-tab="terminal"]`); await sleep(200);
  await clickSel(`[aria-label="Clear finished commands"]`); await sleep(200);
  check(await q(".pn-cmd") === 0 && await q(".pn-empty") === 1, `${tag} terminal: Clear removes finished commands`);

  if (narrow) { await openApp(w, h); return; }

  // ---- Right panel ----
  if (w < 1200) { await go(0); await key("b", "KeyB", 66, CTRL); await sleep(500); } // free room: 280 + 420 + 340 does not fit below ~1100px
  await key("b", "KeyB", 66, CTRL | ALT); await sleep(600); await stable();
  const rtabs = await json(`[...document.querySelectorAll('.right-panel [role=tab]')].map(t=>t.dataset.tab)`);
  check(rtabs.join() === "plan,task,preview,checkpoints", `${tag} right panel tabs: ${rtabs.join(",")}`);
  const rw = Math.round((await rect(".right-panel")).w), ew = Math.round((await rect(".editor")).w);
  check(rw >= 280 && ew >= 419, `${tag} right panel ${rw}px (min 280), editor ${ew}px (min 420)`);
  if (w >= 1200) check(rw === 340, `${tag} right panel default width is 340px (${rw})`);
  await clickSel(`.right-panel [data-tab="plan"]`); await sleep(300);
  const pl = await json(`({h:[...document.querySelectorAll('.right-panel .pn-h')].map(e=>e.textContent.trim().slice(0,12)),todos:document.querySelectorAll('.right-panel .todos li').length,badge:document.querySelector('.right-panel [data-tab="plan"] .panel-badge')?.textContent})`);
  check(pl.todos === 3 && /Progress/.test(pl.h.join()) && !!pl.badge, `${tag} right > Plan: the to-do list (${pl.todos} items, badge ${pl.badge})`);
  await clickSel(`.right-panel [data-tab="preview"]`); await sleep(200);
  check(/Nothing to preview/.test(await run(`document.querySelector('.right-panel .pn-empty')?.textContent||''`)), `${tag} right > Preview: empty state`);
  await run(`window.__wb.openPreview('notes/summary.md')`); await sleep(600);
  check(await run(`!!document.querySelector('.right-panel .drawer-md') && document.querySelector('.right-panel .drawer-md').textContent.includes('Q3 summary')`), `${tag} right > Preview: Markdown file`);
  await run(`window.__wb.openPreview('out/chart.png')`); await sleep(600);
  check(await run(`!!document.querySelector('.right-panel img.drawer-img')`), `${tag} right > Preview: image file`);
  await run(`window.__wb.openPreview('src/signup.ts')`); await sleep(600);
  check(await run(`!!document.querySelector('.right-panel pre.drawer-pre')`), `${tag} right > Preview: text file`);
  await clickSel(`.right-panel [data-tab="task"]`); await sleep(300);
  const opt = await run(`[...document.querySelectorAll('.pn-task option')].find(o=>o.textContent.includes('Fail on purpose'))?.value`);
  await setInput(".pn-task select", opt); await sleep(800);
  check(opt && await run(`document.querySelector('.right-panel .task-detail .td-title')?.textContent.includes('Fail on purpose')`) && await q(".right-panel .tstep") >= 1, `${tag} right > Task: the selected task's detail (steps ${await q(".right-panel .tstep")})`);
  check(await run(`document.querySelector('.right-panel [data-tab="task"]') !== null`), `${tag} right > Task tab present`);
  await clickSel(`.right-panel [data-tab="checkpoints"]`); await sleep(400);
  check(await q(".right-panel .cp") >= 1, `${tag} right > Undo: ${await q(".right-panel .cp")} checkpoint(s) listed`);
  await clickSel(`.right-panel .cp .btn`); await sleep(300);
  const dlg = await json(`(()=>{const d=document.querySelector('.ui-dialog');if(!d)return null;const s=document.querySelector('.ui-scrim').getBoundingClientRect();return {inPanel:!!d.closest('.right-panel'),w:Math.round(s.width),h:Math.round(s.height)}})()`);
  check(dlg && !dlg.inPanel && dlg.w >= w - 2 && dlg.h >= h - 2, `${tag} right > Undo: Restore opens a confirm dialog over the whole window (${dlg?.w}x${dlg?.h})`);
  await clickSel(".ui-dialog .ui-btn--danger"); await sleep(600);
  check(await run(`[...document.querySelectorAll('.ui-toast')].some(t=>t.textContent.includes('Restored'))`), `${tag} right > Undo: restoring raises a toast`);
  await run(`document.querySelectorAll('.ui-toast [aria-label="Dismiss notification"]').forEach(b=>b.click())`);
  // entry points
  await key("b", "KeyB", 66, CTRL | ALT); await sleep(500);
  await go(0);
  check(!(await panelVisible("right-panel")), `${tag} right panel closed again (it never opens by itself)`);
  const undo = await clickText(".mode-bar .tool-pill", "Undo"); await sleep(600);
  const ust = await stored();
  check(undo && ust.zones.rightPanel.visible && ust.zones.rightPanel.active === "checkpoints" && !(await q(".ui-popover")), `${tag} the composer Undo button opens the Undo tab in the right panel (no popover)`);
  // plan card -> panel
  await key("b", "KeyB", 66, CTRL | ALT); await sleep(400);
  await sendChat("make a plan for the refactor");
  check(await until(() => run(`!!document.querySelector('.plan-card')`), 15000, 150), `${tag} a plan request shows the plan card in the chat`);
  check(!(await panelVisible("right-panel")), `${tag} a plan does not auto-open the right panel`);
  await clickSel(".plan-card .plan-open"); await sleep(600);
  check((await stored()).zones.rightPanel.active === "plan" && await q(".right-panel .pl-plan.pending") === 1, `${tag} plan card "Open in panel" shows the pending plan with approve actions`);
  await clickSel(".right-panel .pl-actions .plan-reject"); await sleep(800);
  check(await q(".plan-card") === 0, `${tag} rejecting the plan in the panel resolves it in the chat`);
  // size limits + persistence
  const sashes = await json(`[...document.querySelectorAll('.sash-v')].map(s=>({label:s.getAttribute('aria-label'),min:s.getAttribute('aria-valuemin'),max:s.getAttribute('aria-valuemax'),now:s.getAttribute('aria-valuenow')}))`);
  const rs = sashes.find((s) => /right panel/i.test(s.label ?? ""));
  check(rs && Number(rs.min) === 280, `${tag} right panel sash minimum is 280 (${JSON.stringify(rs)})`);
  await key("b", "KeyB", 66, CTRL | ALT); await sleep(300);

  if (!full) { await openApp(w, h); return; }

  // ---- Settings: Auto-open panel ----
  await go(6); await sleep(800);
  const autoOpenSwitch = `document.querySelector('.ui-switch[aria-labelledby]') && [...document.querySelectorAll('.ui-switch[aria-labelledby]')].find((s) => document.getElementById(s.getAttribute('aria-labelledby'))?.textContent === 'Auto-open panel')`;
  check(await run(`${autoOpenSwitch}?.getAttribute('aria-checked') === 'true'`), `${tag} Settings > General > Auto-open panel is on by default`);
  await run(`${autoOpenSwitch}?.click()`); await sleep(200);
  check(await run(`JSON.parse(localStorage.getItem('coatcard.workbench.prefs')).autoOpenPanel === false`), `${tag} Auto-open panel off is persisted`);
  await go(0);
  if (await panelVisible("bottom-panel")) { await key("j", "KeyJ", 74, CTRL); await sleep(400); }
  await sendChat("panels demo"); await until(() => run(`document.body.innerText.includes('The build passes, but one test fails')`), 20000, 150); await sleep(1200);
  check(!(await panelVisible("bottom-panel")), `${tag} with Auto-open off a command does not open the panel`);
  await go(6); await sleep(600); await run(`${autoOpenSwitch}?.click()`); await go(0);
  // dismissing an automatic open stops further automatic opens until the user opens it by hand
  await key("j", "KeyJ", 74, CTRL); await sleep(400); await key("j", "KeyJ", 74, CTRL); await sleep(400); // opening it by hand clears an earlier dismissal
  await sendChat("panels demo");
  await until(async () => (await stored()).zones.bottomPanel.visible === true, 8000, 100);
  check((await stored()).zones.bottomPanel.visible === true, `${tag} Auto-open back on: the panel opens again`);
  await clickSel(`.bottom-panel [aria-label="Close Panel"]`); await sleep(400);
  await until(() => run(`document.body.innerText.includes('The build passes, but one test fails')`), 25000, 200); await sleep(1500);
  await sendChat("panels demo"); await sleep(4500);
  check(!(await panelVisible("bottom-panel")), `${tag} closing an automatically opened panel stops further automatic opens`);
  await key("j", "KeyJ", 74, CTRL); await sleep(300); await key("j", "KeyJ", 74, CTRL); await sleep(300);
  await openApp(w, h);
}

async function panelChecks(tag, w, h, narrow, full) {
  await statusBarChecks(tag, w);
  await bottomPanelChecks(tag, w);
  await toastChecks(tag, w);
  await demoChecks(tag, w, h, narrow, full);
  await load(w, h);
}

/** Page content column: the same width token and centred (equal gaps) on every page. */
async function columnChecks(w, h) {
  const tag = `${w}x${h}`;
  await load(w, h);
  const names = { 1: "tasks", 2: "artifacts", 3: "memory", 4: "extensions", 5: "activity", 6: "settings" };
  const cols = [];
  for (const [idx, name] of Object.entries(names)) {
    await go(Number(idx)); await sleep(w >= 1600 ? 900 : 700);
    if (w < 760 && !(await run(`document.querySelector('.page-body') !== null`))) { await key("b", "KeyB", 66, CTRL); }
    const c = await json(`(()=>{const b=document.querySelector('.page-body');if(!b)return null;const br=b.getBoundingClientRect();const kids=[...b.children].filter(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0});
      const l=Math.min(...kids.map(e=>e.getBoundingClientRect().left)),r=Math.max(...kids.map(e=>e.getBoundingClientRect().right));const h1=document.querySelector('.page .page-toolbar h1').getBoundingClientRect();const cs=getComputedStyle(document.documentElement);
      return {gl:Math.round(l-br.left),gr:Math.round(br.left+b.clientWidth-r),w:Math.round(r-l),hl:Math.round(h1.left-br.left),ew:Math.round(document.querySelector('.editor').getBoundingClientRect().width),wide:document.querySelector('.page').classList.contains('page-wide'),max:cs.getPropertyValue('--page-max-w').trim(),maxw:cs.getPropertyValue('--page-max-w-wide').trim(),ov:document.documentElement.scrollWidth>innerWidth+1}})()`);
    if (!c) { check(false, `${tag} ${name}: page body not found`); continue; }
    cols.push({ name, ...c });
    if (w >= 760) check(Math.abs(c.gl - c.gr) <= 2, `${tag} ${name}: content column is centred (left gap ${c.gl}px, right gap ${c.gr}px, width ${c.w}px${c.wide ? ", wide" : ""})`);
    check(!c.ov, `${tag} ${name}: no horizontal page overflow`);
    if (w >= 1600) check(c.w <= (c.wide ? 1280 : 1100) + 1 && c.w >= 600, `${tag} ${name}: column width ${c.w}px stays within the page token (${c.wide ? "wide 1280" : "1100"})`);
    if (w >= 760) check(Math.abs(c.hl - c.gl) <= 10, `${tag} ${name}: page title lines up with the column (title ${c.hl}px, column ${c.gl}px)`);
  }
  if (w >= 1600) {
    const widths = new Set(cols.filter((c) => !c.wide).map((c) => c.w));
    check(widths.size === 0 || Math.max(...widths) - Math.min(...widths) <= 12, `${tag} every standard page shares one column width (${[...widths].join(",")}px; differences are scrollbars)`);
    const wides = new Set(cols.filter((c) => c.wide).map((c) => c.w));
    check(wides.size === 0 || Math.max(...wides) - Math.min(...wides) <= 12, `${tag} every wide page shares one column width (${[...wides].join(",")}px; differences are scrollbars)`);
  }
}

/**
 * Settings page (one section at a time, exactly one section list), the Connections deep link, and dialogs / popovers that must be
 * portalled to the document root: centred in the WINDOW with a full-window backdrop, never clipped or restyled by the side bar.
 */
const SECTIONS = ["general", "appearance", "connections", "files", "agents", "data", "privacy", "shortcuts", "about"];
async function settingsAndDialogChecks(w, h) {
  const tag = `${w}x${h}`;
  const narrow = w < 760;
  await load(w, h);
  // Connections is no longer an activity
  check(await run(`!document.querySelector('.ab-item[data-activity="connections"]') && document.querySelectorAll('.ab-item').length === 7`), `${tag} the Connections activity is gone from the activity bar`);
  await go(6); await sleep(700);
  const navCount = () => run(`document.querySelectorAll('.set-nav').length + (document.querySelector('.sb-view[data-view="settings"]') && document.querySelector('.side-bar').getBoundingClientRect().width > 100 ? 1 : 0)`);
  check(await navCount() === 1, `${tag} Settings: exactly one section list is visible (${narrow ? "in the page, the drawer is closed" : "the side bar"})`);
  const clickSection = async (id) => {
    if (await run(`!!document.querySelector('.set-nav')`)) await run(`document.querySelector('.set-nav [data-section="${id}"]').click()`);
    else await run(`document.querySelector('.sb-view[data-view="settings"] [data-key="${id}"]').click()`);
    await sleep(450);
  };
  for (const id of SECTIONS) {
    await clickSection(id);
    const m = await json(`(()=>{const b=document.querySelector('[data-section-body]');const pb=document.querySelector('.page-body');const over=[...document.querySelectorAll('.set-body *')].filter(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.right>document.querySelector('.editor').getBoundingClientRect().right+1}).slice(0,3).map(e=>e.className||e.tagName);return {body:b&&b.dataset.sectionBody,h:b?Math.round(b.getBoundingClientRect().height):0,hs:pb.scrollWidth<=pb.clientWidth+1,over,title:document.querySelector('#set-title')?.textContent}})()`);
    check(m.body === id && m.h > 40 && !!m.title, `${tag} Settings > ${m.title}: renders (${m.h}px)`);
    check(m.hs && m.over.length === 0, `${tag} Settings > ${id}: no horizontal overflow${m.over.length ? " " + JSON.stringify(m.over) : ""}`);
  }
  // Connections: cards, badges, read-only note for .env
  await clickSection("connections");
  const cc = await json(`(()=>{const cards=[...document.querySelectorAll('.set-conn')];return {n:cards.length,badges:cards.map(c=>c.querySelector('.set-badge')?.textContent),envNote:[...document.querySelectorAll('.ui-banner')].some(e=>e.textContent.includes('Loaded from your .env file')&&e.textContent.includes('read-only here')),pw:[...document.querySelectorAll('.set-conn input[type=password]')].length}})()`);
  check(cc.n === 4 && cc.badges.every(Boolean), `${tag} Connections: four cards with status badges (${cc.badges.join(", ")})`);
  check(cc.envNote, `${tag} Connections: a .env source shows the read-only note`);
  check(cc.pw >= 3, `${tag} Connections: secret fields are password inputs (${cc.pw})`);
  // in-page list appears exactly when the side bar is hidden (not in drawer mode)
  if (!narrow) {
    await key("b", "KeyB", 66, CTRL); await sleep(500);
    check(await run(`document.querySelectorAll('.set-nav').length === 1 && document.querySelector('.side-bar').getBoundingClientRect().width < 2`), `${tag} Settings: with the side bar hidden the page shows its own section list`);
    await run(`document.querySelector('.set-nav [data-section="privacy"]').click()`); await sleep(400);
    check(await run(`document.querySelector('[data-section-body]').dataset.sectionBody === 'privacy'`), `${tag} Settings: the in-page list switches sections`);
    await run(`document.querySelector('.set-nav [data-section="privacy"]').focus()`);
    await key("ArrowDown", "ArrowDown", 40); await sleep(250);
    check(await run(`document.querySelector('[data-section-body]').dataset.sectionBody === 'shortcuts' && document.activeElement.dataset.section === 'shortcuts'`), `${tag} Settings: arrow keys move through the in-page list`);
    const sw = await json(`(()=>{const n=document.querySelector('.set-nav').getBoundingClientRect(),c=document.querySelector('.set-content').getBoundingClientRect();return {nav:[Math.round(n.left),Math.round(n.width)],c:[Math.round(c.left),Math.round(c.width)]}})()`);
    check(sw.nav[1] >= 150 && sw.c[1] >= 300 && sw.c[0] >= sw.nav[0] + sw.nav[1], `${tag} Settings: in-page list and content sit side by side (${JSON.stringify(sw)})`);
    await key("b", "KeyB", 66, CTRL); await sleep(500);
    check(await run(`document.querySelectorAll('.set-nav').length === 0`), `${tag} Settings: showing the side bar again removes the in-page list (no duplicate)`);
  } else {
    const strip = await json(`(()=>{const n=document.querySelector('.set-nav').getBoundingClientRect(),c=document.querySelector('.set-content').getBoundingClientRect();return {nTop:Math.round(n.top),cTop:Math.round(c.top),nw:Math.round(n.width),ew:Math.round(document.querySelector('.editor').getBoundingClientRect().width)}})()`);
    check(strip.cTop >= strip.nTop + 20 && strip.nw <= strip.ew, `${tag} Settings: narrow window shows the section list as a strip above the content (${JSON.stringify(strip)})`);
  }
  // deep link: the status bar "Gemini: N keys" item opens Settings > Connections
  await go(0); await sleep(300);
  if (await run(`!!document.querySelector('.status-bar [aria-label^="Model:"]')`)) {
    await run(`document.querySelector('.status-bar [aria-label^="Model:"]').click()`); await sleep(700);
    check(await run(`document.querySelector('.ab-item.active').dataset.activity === 'settings' && document.querySelector('[data-section-body]')?.dataset.sectionBody === 'connections'`), `${tag} status bar "Gemini" item opens Settings > Connections`);
  } else check(false, `${tag} status bar has the Gemini item`);

  // The Delete key on a conversation row opens a confirm dialog (never deletes directly); Escape cancels it.
  await go(0); await sleep(300);
  if (narrow) { await key("b", "KeyB", 66, CTRL); await sleep(500); }
  await run(`(()=>{const r=[...document.querySelectorAll('.sb-view[data-view="chat"] [data-key]')].find((e)=>!e.dataset.key.startsWith('h:'));r?.focus()})()`);
  await key("Delete", "Delete", 46); await sleep(150);
  check(await run(`!!document.querySelector('.ui-dialog')`), `${tag} Delete on a conversation row opens a confirm dialog (does not delete directly)`);
  await key("Escape", "Escape", 27); await sleep(150);
  // popover (permission mode menu) is portalled too and stays in the window
  await go(0); await sleep(300);
  if (narrow) { await key("Escape", "Escape", 27); }
  await run(`document.querySelector('.mode-pill').click()`); await sleep(350);
  const p = await json(`(()=>{const e=document.querySelector('.ui-popover');if(!e)return null;const r=e.getBoundingClientRect();return {parent:e.parentElement.tagName,pos:getComputedStyle(e).position,in:r.left>=0&&r.top>=0&&r.right<=innerWidth&&r.bottom<=innerHeight}})()`);
  check(p && p.parent === "BODY" && p.pos === "fixed" && p.in, `${tag} popovers are portalled, fixed and inside the window (${JSON.stringify(p)})`);
  await key("Escape", "Escape", 27); await sleep(200);
}

// ---------------------------------------------------------------------------------------------------------------
// Stage A0: vertical space budget (UI-001) and error boundaries (UI-002)
// ---------------------------------------------------------------------------------------------------------------
const threadH = () => run(`Math.round((document.querySelector('.editor-chat .thread')||{getBoundingClientRect:()=>({height:-1})}).getBoundingClientRect().height)`);
/** Chat message area (the scrolling thread) keeps its minimum with the panel auto-opened, chips + thumbnails composed and the right panel open. */
async function verticalBudgetChecks(w, h, minThread) {
  const tag = `[budget ${w}x${h}]`;
  await openApp(w, h);
  await sendChat("panels demo");
  await until(() => run(`document.body.innerText.includes('The build passes, but one test fails')`), 20000, 150);
  await sleep(1500); await stable();
  const st = (await stored()) ?? { zones: { bottomPanel: { visible: false } } }; // nothing persisted = nothing opened
  const bodyH = await run(`Math.round(document.querySelector('.wb-center').getBoundingClientRect().height)`);
  const auto = st.zones.bottomPanel.visible === true;
  check(bodyH >= 560 ? auto : !auto, `${tag} auto-open follows the height rule (column ${bodyH}px, panel ${auto ? "opened" : "refused"})`);
  if (!auto) { await key("j", "KeyJ", 74, CTRL); await sleep(500); } // the user may still open it by hand: the budget must hold as well
  await key("b", "KeyB", 66, CTRL | ALT); await sleep(500); // right panel on
  // composer extras: three mention chips and two image thumbnails
  await setTextarea("check @src/signup.ts and @.env and @nope.txt please"); await sleep(300);
  await run(`window.__mk = async (w, h, type = 'image/png', name = 'image.png') => { const c = document.createElement('canvas'); c.width = w; c.height = h; const x = c.getContext('2d'); x.fillStyle = '#888'; x.fillRect(0, 0, w, h); const b = await new Promise((r) => c.toBlob(r, type, 0.9)); return new File([b], name, { type }); };
    window.__paste = (files) => { const ta = document.querySelector('.composer textarea'); ta.focus(); const dt = new DataTransfer(); for (const f of files) dt.items.add(f); const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }); ta.dispatchEvent(ev); return ev.defaultPrevented; }; 0`);
  await run(`(async () => { window.__paste([await window.__mk(300, 200, 'image/png', 'a.png'), await window.__mk(300, 200, 'image/png', 'b.png')]); })()`);
  await until(() => run(`document.querySelectorAll('.composer-wrap .img-chip').length >= 2`), 4000, 100);
  await stable(); await sleep(300);
  const m = await json(`(()=>{const r=(s)=>{const e=document.querySelector(s);return e?Math.round(e.getBoundingClientRect().height):-1};return {thread:r('.editor-chat .thread'),dock:r('.dock'),chat:r('.chat'),editor:r('.editor'),panel:r('.bottom-panel'),chips:document.querySelectorAll('.mention-chips .mchip').length,thumbs:document.querySelectorAll('.composer-wrap .img-chip').length,rp:r('.right-panel'),docOverflow:document.documentElement.scrollHeight>innerHeight+1}})()`);
  check(m.chips >= 3 && m.thumbs >= 2, `${tag} composer extras present (${m.chips} chips, ${m.thumbs} thumbnails)`);
  check(m.thread >= minThread, `${tag} chat message area ${m.thread}px >= ${minThread}px with panel (${m.panel}px), right panel (${m.rp}px) and extras (dock ${m.dock}px of chat ${m.chat}px)`);
  check(m.dock <= Math.round(m.chat * 0.42) + 2, `${tag} the dock stays within 42% of the chat area (${m.dock}px of ${m.chat}px)`);
  check(!m.docOverflow, `${tag} no page-level vertical overflow`);
  const cv = await json(`(()=>{const t=document.querySelector('.composer textarea').getBoundingClientRect(),e=document.querySelector('.editor-chat').getBoundingClientRect(),s=document.querySelector('.composer .send').getBoundingClientRect();return {top:Math.round(t.top-e.top),bottom:Math.round(e.bottom-s.bottom),inside:t.top>=e.top&&s.bottom<=e.bottom+1}})()`);
  check(cv.inside, `${tag} the composer (text box and send button) stays fully visible inside the chat area (${JSON.stringify(cv)})`);
  const eMin = Math.max(340, Math.round(bodyH * 0.45));
  check(m.editor >= Math.min(eMin, bodyH) - 2, `${tag} the editor keeps max(340px, 45%) = ${eMin}px (${m.editor}px)`);
  // a huge stored panel size is clamped, not honoured
  if (w >= 1280) {
    if (!(await panelVisible("bottom-panel"))) { await key("j", "KeyJ", 74, CTRL); await sleep(400); }
    const sh = await sashPos(".editor + .sash"); await drag(sh.x, sh.y, sh.x, 0); await stable();
    const t2 = await threadH(); const e2 = await run(`Math.round(document.querySelector('.editor').getBoundingClientRect().height)`);
    check(e2 >= eMin - 2 && t2 >= 160, `${tag} dragging the panel sash to the top keeps the editor at its minimum and the thread at >= 160px (editor ${e2}px, thread ${t2}px)`);
  }
}

/** Error boundaries: a thrown render error in one page does not blank the window, the activity bar or the status bar. */
async function crashChecks(w, h) {
  const tag = `[crash ${w}x${h}]`;
  await viewport(w, h);
  await run(`window.__stale = true`).catch(() => {});
  await send("Page.navigate", { url: `${base}/?mock=1&crash=tasks` });
  await until(() => run(`!window.__stale && !!document.querySelector('.ab-item')`), 25000);
  await sleep(500);
  const shell = () => json(`({ab:document.querySelectorAll('.ab-item').length,status:!!document.querySelector('[data-pane=status-bar]'),title:!!document.querySelector('[data-pane=titlebar]'),chat:!!document.querySelector('.editor-chat .composer')})`);
  const before = await shell();
  check(before.ab >= 6 && before.chat, `${tag} the window renders with a crash requested for the Tasks page (${JSON.stringify(before)})`);
  await go(1); // Tasks
  const card = await until(() => run(`!!document.querySelector('.editor [data-crash="Tasks"]')`), 8000, 100);
  check(card, `${tag} a render error in the Tasks page shows the recovery card inside the editor`);
  const c = await json(`(()=>{const e=document.querySelector('.editor [data-crash="Tasks"]');if(!e)return null;return {title:e.querySelector('.crash-title')?.textContent,msg:e.querySelector('.crash-msg')?.textContent,btns:[...e.querySelectorAll('button')].map(b=>b.textContent.trim()),text:e.innerText}})()`);
  check(c && /Tasks could not be shown/.test(c.title) && c.btns.includes("Try again") && c.btns.some((b) => /Copy details/.test(b)), `${tag} card: title, Try again, Copy details (${JSON.stringify(c?.btns)})`);
  check(c && !/\n\s+at |stack|Test crash requested/i.test(c.text), `${tag} card shows no stack or raw error text`);
  const after = await shell();
  check(after.ab === before.ab && after.status === before.status && after.title === before.title && after.status, `${tag} activity bar, title bar and status bar stay alive (${JSON.stringify(after)})`);
  await go(0); await sleep(300);
  check(await run(`!!document.querySelector('.editor-chat .composer') && !document.querySelector('.editor-chat').hidden`), `${tag} other pages keep working: Chat is usable after the crash`);
  // back on Tasks the trigger is spent: the page renders; no card
  await go(1); await sleep(800);
  check(await run(`!document.querySelector('.editor [data-crash="Tasks"]') && document.querySelectorAll('.editor *').length > 20`), `${tag} the page renders when opened again (the trigger fired once)`);
  // Try again remounts: crash a second page on every visit of a fresh load
  await viewport(w, h); await run(`window.__stale = true`).catch(() => {});
  await send("Page.navigate", { url: `${base}/?mock=1&crash=memory` });
  await until(() => run(`!window.__stale && !!document.querySelector('.ab-item')`), 25000); await sleep(400);
  await go(3);
  check(await until(() => run(`!!document.querySelector('.editor [data-crash="Memory"]')`), 6000, 100), `${tag} Memory page crash shows its card (${(await run(`document.querySelector('.editor').innerText.slice(0,80).split(String.fromCharCode(10)).join(' ')+' | url='+location.search+' | active='+document.querySelector('.ab-item.active')?.getAttribute('aria-label')`))})`);
  await clickText(".editor [data-crash] button", "Try again"); await sleep(800);
  check(await run(`!document.querySelector('.editor [data-crash]') && document.querySelectorAll('.editor *').length > 20`), `${tag} Try again remounts the page`);
  await viewport(w, h); await run(`window.__stale = true`).catch(() => {});
  await send("Page.navigate", { url: `${base}/?mock=1&crash=terminal-panel` });
  await until(() => run(`!window.__stale && !!document.querySelector('.ab-item')`), 25000); await sleep(400);
  // a panel tab crashes alone
  if (!(await panelVisible("bottom-panel"))) { await key("j", "KeyJ", 74, CTRL); await sleep(600); }
  await clickSel(`.bottom-panel [data-tab="terminal"]`); await sleep(500);
  check(await run(`!!document.querySelector('.bottom-panel [data-crash="Terminal panel"]')`), `${tag} a crashing panel tab shows its own card in the panel`);
  const tabs = await run(`document.querySelectorAll('.bottom-panel .ui-tab').length`);
  check(tabs >= 4 && (await shell()).status && (await shell()).chat, `${tag} the other panel tabs, the editor and the status bar survive (${tabs} tabs)`);
  await clickSel(`.bottom-panel [data-tab="problems"]`); await sleep(500);
  const probs = await run(`document.querySelector('.bottom-panel .panel-body').innerText`);
  check(/Tasks crashed|crashed/.test(probs), `${tag} the crash is logged in the Problems feed (${probs.slice(0, 90).split(String.fromCharCode(10)).join(' ')})`);
  for (let i = consoleErrors.length - 1; i >= 0; i--) if (/Test crash requested|error during concurrent rendering/.test(consoleErrors[i])) consoleErrors.splice(i, 1); // React logs every caught render error: expected here
}

try {
  await connect();
  await send("Page.enable"); await send("Runtime.enable");

  for (const [w, h] of [[1200, 800], [1000, 640], [760, 600], [700, 600]].filter(([w, h]) => !process.env.A0_ONLY && !process.env.COLS_ONLY && !process.env.NEW_ONLY && (!process.env.ONLY || process.env.ONLY === `${w}x${h}`))) {
    const tag = `${w}x${h}`;
    await load(w, h);
    const narrow = w < 760;
    // ---- Activity bar ----
    for (let i = 0; i < 7; i++) {
      await go(i);
      const m = await json(`(()=>{const items=[...document.querySelectorAll('.ab-item')];const bar=document.querySelector('.activity-bar').getBoundingClientRect();const hs=items.map(e=>Math.round(e.getBoundingClientRect().height*10)/10);const a=document.querySelector('.ab-item.active').getBoundingClientRect();const cx=items.map(e=>{const s=e.querySelector('svg').getBoundingClientRect();return Math.round(((s.left+s.width/2)-(bar.left+bar.width/2))*10)/10});const ys=items.slice(0,6).map(e=>e.getBoundingClientRect().top);const gaps=ys.slice(1).map((y,k)=>Math.round((y-ys[k])*10)/10);return {hs,cx,gaps,count:items.length,bar:getComputedStyle(document.querySelector('.ab-item.active'),'::before').width,ic:[...new Set(items.map(e=>Math.round(e.querySelector('svg').getBoundingClientRect().width)))]}})()`);
      check(m.bar === "2px" && m.ic.length === 1 && m.ic[0] === 20, `${tag} item ${i}: 20px icons, active item has the 2px accent bar (bar=${m.bar}, icons=${m.ic})`);
      check(m.count === 7, `${tag} activity bar has 7 items (Connections moved into Settings)`);
      check(new Set(m.hs).size === 1 && m.hs[0] >= 40 && m.hs[0] <= 48, `${tag} item ${i}: all rows ${m.hs[0]}px high (40-48)`);
      check(m.cx.every((c) => Math.abs(c) <= 1), `${tag} item ${i}: icons centred in the rail (${Math.max(...m.cx.map(Math.abs))}px off)`);
      check(new Set(m.gaps).size === 1, `${tag} item ${i}: even spacing (${m.gaps[0]}px)`);
    }
    // ---- Pages: no overflow, even sibling controls ----
    const pages = { tasks: 1, artifacts: 2, memory: 3, extensions: 4, settings: 6 };
    for (const [name, idx] of Object.entries(pages)) {
      await go(idx); await sleep(700);
      const bad = await json(`[...document.querySelectorAll('.task-actions,.tc-bar,.art-toolbar,.ext-card-head,.ext-run-bar,.drawer-foot,.mem-add-bar,.editor-bar,.page-actions,.card-row')].map(row=>{const hs=[...row.querySelectorAll(':scope > .btn:not(.ghost), :scope > .icon-btn, :scope > input, :scope > select')].map(e=>Math.round(e.getBoundingClientRect().height));return {c:row.className,hs}}).filter(r=>r.hs.length>1&&Math.max(...r.hs)-Math.min(...r.hs)>8)`);
      check(bad.length === 0, `${tag} ${name}: sibling controls are within 8px of each other${bad.length ? " " + JSON.stringify(bad) : ""}`);
      check(await run(`document.documentElement.scrollWidth <= window.innerWidth + 1`), `${tag} ${name}: no horizontal page overflow`);
    }
    await go(0);
    // ---- Panes never overlap (default, then every zone shown) ----
    let o = await paneOverlaps();
    check(o.bad.length === 0, `${tag} default layout: panes do not overlap (${o.panes.join(",")})`);
    await key("j", "KeyJ", 74, CTRL); await key("b", "KeyB", 66, CTRL | ALT); await sleep(600);
    o = await paneOverlaps();
    check(o.bad.length === 0, `${tag} bottom + right panels shown: panes do not overlap (${o.panes.join(",")}${o.bad.length ? " | " + o.bad : ""})`);
    if (!narrow) check(o.editorW >= 419, `${tag} editor keeps its minimum width (${o.editorW}px, min 420)`);
    check(await run(`document.documentElement.scrollWidth <= window.innerWidth + 1 && document.documentElement.scrollHeight <= window.innerHeight + 1`), `${tag} panels shown: no page overflow`);
    await key("j", "KeyJ", 74, CTRL); await key("b", "KeyB", 66, CTRL | ALT); await sleep(500);

    // ---- Stage 3: status bar, bottom panel, toasts, content panels, auto-open ----
    await panelChecks(tag, w, h, narrow, w === 1200);

    if (narrow) {
      // ---- Narrow: the side bar is an overlay drawer ----
      check(await sideCollapsed(), `${tag} narrow: side bar starts closed`);
      await key("b", "KeyB", 66, CTRL); await sleep(500);
      const d = await json(`(()=>{const s=document.querySelector('.side-bar'),e=document.querySelector('.editor');const a=s.getBoundingClientRect(),b=e.getBoundingClientRect();return {over:getComputedStyle(s).position==='absolute',w:Math.round(a.width),ew:Math.round(b.width),scrim:!!document.querySelector('.scrim')}})()`);
      check(d.over && d.w >= 200 && d.scrim, `${tag} narrow: Ctrl+B opens an overlay drawer (${d.w}px) with a scrim`);
      check(d.ew >= w - 50, `${tag} narrow: the editor keeps the full width under the drawer (${d.ew}px)`);
      await key("Escape", "Escape", 27); await sleep(500);
      check(await sideCollapsed(), `${tag} narrow: Escape closes the drawer`);
      await viewChecks(tag, w, h, true);
      continue;
    }

    // ---- Sash ----
    const attrs = await json(`(()=>{const s=document.querySelector('.side-bar + .sash');return {role:s.getAttribute('role'),o:s.getAttribute('aria-orientation'),now:s.getAttribute('aria-valuenow'),min:s.getAttribute('aria-valuemin'),max:s.getAttribute('aria-valuemax'),tab:s.tabIndex,label:s.getAttribute('aria-label')}})()`);
    check(attrs.role === "separator" && attrs.o === "vertical" && attrs.tab === 0 && !!attrs.label, `${tag} sash: role=separator, vertical, focusable, labelled`);
    check(Number(attrs.now) === 280 && Number(attrs.min) === 200 && Number(attrs.max) >= Math.min(300, w - 48 - 420), `${tag} sash: aria-valuenow/min/max = ${attrs.now}/${attrs.min}/${attrs.max}`);
    const want = Math.min(340, Number(attrs.max)); // 280 + 60 dragged, limited by what fits next to a 420px editor
    let p = await sashPos();
    check(p.w >= 8 && p.h > 300, `${tag} sash hit area is ${p.w}x${Math.round(p.h)}px (>= 8px wide)`);
    check(await run(`document.elementFromPoint(${p.x}, ${p.y}).classList.contains('sash')`), `${tag} sash is the element under the pointer at its centre`);
    check(await run(`document.elementFromPoint(${p.x - 3}, ${p.y}).classList.contains('sash') && document.elementFromPoint(${p.x + 3}, ${p.y}).classList.contains('sash')`), `${tag} sash hit slop covers +-3px`);
    check(await sideW() === 280, `${tag} side bar default width is 280px`);

    await drag(p.x, p.y, p.x + 60, p.y); await stable();
    check(near(await sideW(), want), `${tag} drag +60px: side bar ${await sideW()}px (expected ${want})`);
    const aria1 = await run(`document.querySelector('.side-bar + .sash').getAttribute('aria-valuenow')`);
    check(near(Number(aria1), want), `${tag} aria-valuenow follows the size (${aria1})`);
    check(await run(`!document.querySelector('.side-bar + .sash').hasAttribute('data-active') && !document.body.classList.contains('wb-dragging')`), `${tag} drag state is cleaned up on release`);
    let st = await stored((v) => near(v.zones.sideBar.size, want));
    check(st && near(st.zones.sideBar.size, want) && st.zones.sideBar.visible === true, `${tag} drag persisted to ${LAYOUT_KEY} (${st?.zones.sideBar.size})`);
    await open(); await until(() => run(`!!document.querySelector('.side-bar + .sash')`), 8000); await stable();
    check(near(await sideW(), want), `${tag} reload restores the side bar width (${await sideW()}px)`);

    // snap to collapsed + restore to the last size
    p = await sashPos();
    await drag(p.x, p.y, 60, p.y); await stable();
    check(await sideCollapsed(), `${tag} dragging far below the minimum snaps the side bar to collapsed`);
    st = await stored((v) => v.zones.sideBar.visible === false);
    check(st && st.zones.sideBar.visible === false && near(st.zones.sideBar.size, want), `${tag} collapse keeps the last size (${st?.zones.sideBar.size}) for restore`);
    await key("b", "KeyB", 66, CTRL); await stable();
    check(near(await sideW(), want), `${tag} Ctrl+B restores the last size (${await sideW()}px)`);

    // drag clamps at min / max
    p = await sashPos(); await drag(p.x, p.y, p.x - 110, p.y); await stable();
    check(near(await sideW(), 230, 3) || await sideW() >= 200, `${tag} drag left within range: ${await sideW()}px`);
    p = await sashPos(); await drag(p.x, p.y, 1100, p.y); await stable();
    const wmax = await sideW();
    check(wmax <= 520 && near(wmax, Number(attrs.max), 3), `${tag} drag far right clamps at the maximum (${wmax}px)`);

    // keyboard
    await run(`document.querySelector('.side-bar + .sash').focus()`);
    await key("Home", "Home", 36); await sleep(150);
    check(await sideW() === 200, `${tag} Home -> minimum (${await sideW()}px)`);
    await key("ArrowRight", "ArrowRight", 39); await sleep(150);
    check(await sideW() === 216, `${tag} ArrowRight +16 (${await sideW()}px)`);
    await key("ArrowRight", "ArrowRight", 39, SHIFT); await sleep(150);
    check(await sideW() === 280, `${tag} Shift+ArrowRight +64 (${await sideW()}px)`);
    await key("ArrowLeft", "ArrowLeft", 37); await sleep(150);
    check(await sideW() === 264, `${tag} ArrowLeft -16 (${await sideW()}px)`);
    await key("End", "End", 35); await sleep(150);
    const wend = await sideW();
    check(wend <= 520 && near(wend, Number(attrs.max), 3), `${tag} End -> maximum that fits (${wend}px)`);
    await key("Enter", "Enter", 13); await sleep(500);
    check(await sideCollapsed(), `${tag} Enter on the sash collapses the side bar`);
    await key("b", "KeyB", 66, CTRL); await sleep(500);
    await run(`document.querySelector('.side-bar + .sash').focus()`);

    // double click resets
    p = await sashPos(); await dblclick(p.x, p.y); await sleep(500);
    check(await sideW() === 280, `${tag} double-click resets to 280px (${await sideW()}px)`);

    // clamp on window resize without rewriting the stored size
    await run(`document.querySelector('.side-bar + .sash').focus()`);
    await key("End", "End", 35); await sleep(300);
    const big = (await stored()).zones.sideBar.size;
    await key("b", "KeyB", 66, CTRL | ALT); await sleep(500); // right panel on
    await viewport(900, 600); await sleep(700);
    const small = await json(`(()=>{const e=document.querySelector('.editor').getBoundingClientRect();return {ew:Math.round(e.width),sw:Math.round(document.querySelector('.side-bar').getBoundingClientRect().width),rw:Math.round(document.querySelector('.right-panel').getBoundingClientRect().width)}})()`);
    check(small.ew >= 419, `${tag} window shrunk to 900px: the editor keeps >= 420px (${small.ew}px; side ${small.sw}, right ${small.rw})`);
    check(small.sw >= 200, `${tag} window shrunk: side bar stays >= its minimum (${small.sw}px)`);
    const ov = await paneOverlaps();
    check(ov.bad.length === 0, `${tag} window shrunk: panes do not overlap`);
    st = await stored();
    check(st.zones.sideBar.size === big, `${tag} window shrink does not overwrite the stored size (${st.zones.sideBar.size} == ${big})`);
    await viewport(w, h); await sleep(700);
    check(await sideW() >= small.sw, `${tag} window grown again: the side bar is restored (${await sideW()}px)`);
    await key("b", "KeyB", 66, CTRL | ALT); await sleep(400);

    // bottom panel sash (vertical axis)
    await key("j", "KeyJ", 74, CTRL); await sleep(600);
    const bp = await sashPos(".editor + .sash");
    check(bp.h >= 8 && bp.w > 300, `${tag} bottom sash hit area is ${Math.round(bp.w)}x${bp.h}px`);
    const bh0 = await run(`Math.round(document.querySelector('.bottom-panel').getBoundingClientRect().height)`);
    await drag(bp.x, bp.y, bp.x, bp.y - 60); await stable();
    const bh1 = await run(`Math.round(document.querySelector('.bottom-panel').getBoundingClientRect().height)`);
    const col2 = await run(`Math.round(document.querySelector('.wb-center').getBoundingClientRect().height)`);
    const cap2 = col2 - Math.max(340, Math.round(col2 * 0.45));
    check(near(bh1, Math.min(bh0 + 60, Math.max(cap2, bh0))), `${tag} bottom panel drag up +60px, capped by the vertical budget (${bh0} -> ${bh1}, cap ${cap2})`);
    await key("j", "KeyJ", 74, CTRL); await sleep(400);

    // reset layout command (Settings > Appearance)
    await go(6); await sleep(800);
    await run(`document.querySelector('.sb-view[data-view="settings"] [data-key="appearance"]').click()`); await sleep(500);
    await run(`[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Reset layout').click()`); await sleep(700);
    st = await stored();
    check(st.zones.sideBar.size === 280 && st.zones.sideBar.visible && !st.zones.bottomPanel.visible, `${tag} Settings > Reset layout restores the defaults`);
    await viewChecks(tag, w, h, false);
  }
  // ---- page content column: one width token, centred, same on every page ----
  if (!process.env.A0_ONLY && !process.env.NEW_ONLY && (!process.env.ONLY || process.env.COLS_ONLY)) for (const [w, h] of [[1200, 800], [1600, 900], [1920, 1080], [700, 600]]) await columnChecks(w, h);
  if (!process.env.A0_ONLY && (!process.env.ONLY || process.env.COLS_ONLY || process.env.NEW_ONLY)) for (const [w, h] of [[1200, 800], [760, 600], [700, 600]]) await settingsAndDialogChecks(w, h);
  // Stage A0: vertical budget + error boundaries (A0_ONLY=1 runs just these)
  if (!process.env.ONLY && !process.env.COLS_ONLY && !process.env.NEW_ONLY) {
    for (const [w, h, min] of [[1280, 800, 200], [1440, 900, 240], [900, 600, 160]]) await verticalBudgetChecks(w, h, min);
    for (const [w, h] of [[1280, 800], [900, 600]]) await crashChecks(w, h);
  }
  check(consoleErrors.length === 0, `no console errors${consoleErrors.length ? ": " + consoleErrors.slice(0, 3).join(" | ") : ""}`);
} catch (e) { // a script / page error: say what the page looked like instead of dying with a bare stack
  failures.push(`script error: ${String(e.message).slice(0, 160)}`);
  console.error(`FAIL script error: ${e.message}`);
  console.error(`console errors: ${JSON.stringify(consoleErrors.slice(0, 5))}`);
  try { console.error(`page text: ${JSON.stringify(await run("document.body.innerText.slice(0, 200) + \" | ab-items=\" + document.querySelectorAll('.ab-item').length + \" | url=\" + location.href"))}`); } catch { /* page gone */ }
} finally { try { ws?.close(); } catch { /* ignore */ } proc.kill(); }
if (failures.length) { console.error(`\n${failures.length} layout check(s) failed`); process.exit(1); }
console.log("\nAll layout checks passed");
