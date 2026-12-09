// Accessibility ratchet for the mock app in headless Chrome (CDP, no extra dependencies; not a conformance claim, axe-core is not used).
//   node scripts/a11y-check.mjs [baseUrl] [--baseline] [--quick] [--out DIR] [--scenes REGEX] [--chrome PATH]
// With no baseUrl a private vite dev server is started on a free port and stopped at the end.
// Rules (finding id -> meaning):
//   no-name              interactive element (button, link, tab, menuitem, ...) with no accessible name
//   title-only-name      accessible name comes only from title= (works, but not for touch or keyboard; Stage 4 replaces it)
//   no-label             form field with no label (aria-label, aria-labelledby, <label>)
//   placeholder-only     form field whose only name is its placeholder or title
//   no-focus-visible-css no :focus-visible rule found in any stylesheet
//   no-focus-indicator   a Tab stop shows no outline and no box-shadow when focused from the keyboard
//   positive-tabindex    tabindex > 0
//   aria-invalid-role / aria-missing-target / duplicate-id / tab-outside-tablist / aria-hidden-focusable   ARIA validity
//   contrast-text        rendered text under 4.5:1 (3:1 for large text) against the composited background (gradient backgrounds are skipped and counted)
//   contrast-ui          form-field border (or fill when borderless) under 3:1 against its surroundings
//   contrast-ui-icon     icon-only button glyph under 3:1
//   target-size          visible interactive element smaller than 24x24 CSS px (inline links, checkboxes with a larger label and sashes are exempt)
//   spinner-static       with prefers-reduced-motion: reduce (and Motion = Off) a spinner neither animates nor has a text label
// Modes: normal = compare with scripts/baselines/a11y.json and FAIL only on findings that are not in the baseline (ratchet);
//        --baseline = record the current findings as the new baseline (do this only when findings went DOWN or a rename changed a key; review the diff).
// Outputs: DIR/a11y.json (default scripts/.qa-out), a readable summary on stdout, per-scene tab order in the JSON.
// Exit codes: 0 no new findings (or baseline written); 1 new findings not in the baseline; 2 runner error (Chrome / vite / baseline missing in normal mode).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { findChrome, launchChrome, makeApp, parseArgs, scriptsDir, sleep, startVite } from "./lib/cdp.mjs";

const { flags, positional } = parseArgs(process.argv.slice(2));
const outDir = resolve(flags.out && flags.out !== true ? flags.out : join(scriptsDir, ".qa-out"));
const BASELINE = join(scriptsDir, "baselines", "a11y.json");
const sceneRe = typeof flags.scenes === "string" ? new RegExp(flags.scenes, "i") : null;
const THEMES = flags.quick ? ["coatcard-dark"] : ["coatcard-dark", "coatcard-light"];

/** Runs inside the page: returns { findings: [{rule, desc, detail}], skippedGradient, tabbables }. */
const AUDIT = String.raw`(() => {
  const out = []; let skippedGradient = 0;
  const add = (rule, e, detail = '') => out.push({ rule, desc: desc(e), detail });
  const txt = (e) => (e.textContent || '').replace(/\s+/g, ' ').trim();
  const cls = (e) => (typeof e.className === 'string' ? e.className.trim().split(/\s+/)[0] : '') || '';
  function contentName(n) {
    let s = '';
    for (const c of n.childNodes) {
      if (c.nodeType === 3) s += c.textContent;
      else if (c.nodeType === 1) {
        if (c.getAttribute('aria-hidden') === 'true') continue;
        const al = c.getAttribute('aria-label'); if (al) { s += ' ' + al + ' '; continue; }
        if (c.tagName === 'IMG') { s += ' ' + (c.getAttribute('alt') || '') + ' '; continue; }
        if (c.tagName === 'svg' || c.tagName === 'SVG') { const t = c.querySelector('title'); if (t) s += ' ' + t.textContent + ' '; continue; }
        s += contentName(c);
      }
    }
    return s.replace(/\s+/g, ' ').trim();
  }
  function nameOf(e) {
    const al = e.getAttribute('aria-label'); if (al && al.trim()) return al.trim();
    const lb = e.getAttribute('aria-labelledby');
    if (lb) { const t = lb.split(/\s+/).map((i) => document.getElementById(i)).filter(Boolean).map(txt).join(' ').trim(); if (t) return t; }
    if (e.labels && e.labels.length) { const t = [...e.labels].map(txt).join(' ').trim(); if (t) return t; }
    if (e.tagName === 'INPUT' && ['button', 'submit', 'reset'].includes(e.type) && e.value) return e.value;
    if (e.tagName === 'IMG' && e.getAttribute('alt')) return e.getAttribute('alt');
    return contentName(e);
  }
  const desc = (e) => { const n = nameOf(e) || e.getAttribute('title') || e.getAttribute('placeholder') || ''; return e.tagName.toLowerCase() + (cls(e) ? '.' + cls(e) : '') + (e.getAttribute('role') ? '[' + e.getAttribute('role') + ']' : '') + (n ? ' "' + n.slice(0, 32) + '"' : ''); };
  const visible = (e) => {
    const r = e.getBoundingClientRect(); if (r.width < 1 || r.height < 1) return false;
    for (let p = e; p; p = p.parentElement) { const s = getComputedStyle(p); if (s.display === 'none' || s.visibility === 'hidden' || p.inert || +s.opacity === 0) return false; }
    return true;
  };
  const cv = document.createElement('canvas'); cv.width = cv.height = 1; const cx = cv.getContext('2d', { willReadFrequently: true });
  const cache = new Map();
  const rgba = (s) => {
    if (cache.has(s)) return cache.get(s);
    cx.clearRect(0, 0, 1, 1); cx.fillStyle = '#000'; cx.fillStyle = s; cx.fillRect(0, 0, 1, 1);
    const d = cx.getImageData(0, 0, 1, 1).data; const v = [d[0], d[1], d[2], d[3] / 255]; cache.set(s, v); return v;
  };
  const over = (top, bot) => { const a = top[3] + bot[3] * (1 - top[3]); if (a === 0) return [0, 0, 0, 0]; return [0, 1, 2].map((i) => (top[i] * top[3] + bot[i] * bot[3] * (1 - top[3])) / a).concat(a); };
  const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
  const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  /** Composited background colour seen behind element e (null when a gradient or image is involved). */
  function bgBehind(e) {
    const layers = [];
    for (let p = e; p; p = p.parentElement) {
      const s = getComputedStyle(p);
      if (s.backgroundImage && s.backgroundImage !== 'none') return null;
      const c = rgba(s.backgroundColor); if (c[3] > 0) layers.push(c); if (c[3] >= 0.99) break;
    }
    let acc = layers.length && layers[layers.length - 1][3] >= 0.99 ? layers.pop() : [255, 255, 255, 1];
    while (layers.length) acc = over(layers.pop(), acc);
    return acc;
  }
  const opacityOf = (e) => { let o = 1; for (let p = e; p; p = p.parentElement) o *= +getComputedStyle(p).opacity; return o; };

  const SEL = 'button, a[href], input:not([type=hidden]), select, textarea, summary, [role=button], [role=tab], [role=menuitem], [role=menuitemradio], [role=menuitemcheckbox], [role=switch], [role=checkbox], [role=radio], [role=option], [role=link], [role=slider], [role=combobox], [role=textbox], [tabindex]:not([tabindex="-1"])';
  const FIELD = 'input:not([type=hidden]):not([type=button]):not([type=submit]):not([type=reset]), select, textarea';
  const ROLES = new Set('alert alertdialog application article banner button cell checkbox columnheader combobox complementary contentinfo definition dialog directory document feed figure form grid gridcell group heading img link list listbox listitem log main marquee math menu menubar menuitem menuitemcheckbox menuitemradio meter navigation none note option presentation progressbar radio radiogroup region row rowgroup rowheader scrollbar search searchbox separator slider spinbutton status switch tab table tablist tabpanel term textbox timer toolbar tooltip tree treegrid treeitem generic paragraph code emphasis strong subscript superscript time caption blockquote deletion insertion mark'.split(' '));
  const els = [...document.querySelectorAll(SEL)].filter(visible);
  const seen = new Set();
  for (const e of els) {
    if (seen.has(e)) continue; seen.add(e);
    const isField = e.matches(FIELD);
    const name = nameOf(e);
    if (isField) {
      if (!name) { if (e.getAttribute('placeholder') || e.getAttribute('title')) add('placeholder-only', e); else add('no-label', e); }
    } else if (!name && !e.matches('[role=separator], [role=option][aria-hidden=true]')) {
      if (e.getAttribute('title')) add('title-only-name', e); else add('no-name', e);
    }
    if (+e.getAttribute('tabindex') > 0) add('positive-tabindex', e);
    // target size
    const r = e.getBoundingClientRect(); const s = getComputedStyle(e);
    const exempt = e.matches('[role=separator], .sash') || (s.display === 'inline' && e.tagName === 'A') ||
      (e.matches('input[type=checkbox], input[type=radio]') && e.labels && [...e.labels].some((l) => { const b = l.getBoundingClientRect(); return b.width >= 24 && b.height >= 24; })) || e.closest('.sash');
    if (!exempt && (r.width < 23.5 || r.height < 23.5)) add('target-size', e, Math.round(r.width) + 'x' + Math.round(r.height));
    // aria-hidden but focusable
    if (e.closest('[aria-hidden="true"]') && e.getAttribute('tabindex') !== '-1' && !e.disabled) add('aria-hidden-focusable', e);
  }
  // ARIA validity
  const ids = new Map();
  for (const e of document.querySelectorAll('[id]')) ids.set(e.id, (ids.get(e.id) || 0) + 1);
  for (const [id, n] of ids) if (n > 1) out.push({ rule: 'duplicate-id', desc: '#' + id, detail: n + ' elements' });
  for (const e of document.querySelectorAll('[role]')) {
    if (!visible(e)) continue;
    for (const r of e.getAttribute('role').split(/\s+/)) if (r && !ROLES.has(r)) add('aria-invalid-role', e, r);
    if (e.getAttribute('role') === 'tab' && !e.closest('[role=tablist]')) add('tab-outside-tablist', e);
  }
  for (const e of document.querySelectorAll('[aria-controls], [aria-labelledby], [aria-describedby], [aria-owns]')) {
    if (!visible(e)) continue;
    for (const a of ['aria-controls', 'aria-labelledby', 'aria-describedby', 'aria-owns']) {
      const v = e.getAttribute(a); if (!v) continue;
      if (a === 'aria-controls' && e.getAttribute('aria-expanded') === 'false') continue;
      for (const id of v.split(/\s+/)) if (!document.getElementById(id)) add('aria-missing-target', e, a + '=' + id);
    }
  }
  // focus-visible stylesheet rule
  let hasFV = false;
  for (const ss of document.styleSheets) { try { for (const r of ss.cssRules) if (r.cssText && r.cssText.includes(':focus-visible')) { hasFV = true; break; } } catch { /* cross-origin */ } if (hasFV) break; }
  if (!hasFV) out.push({ rule: 'no-focus-visible-css', desc: 'document', detail: '' });

  // rendered text contrast
  const done = new Set(); const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n; (n = walker.nextNode());) {
    const t = n.textContent.replace(/\s+/g, ' ').trim(); if (!t) continue;
    const p = n.parentElement; if (!p || done.has(p) || p.closest('script, style, noscript, option, [aria-hidden="true"], .sr-only, [hidden]')) continue;
    done.add(p); if (!visible(p)) continue;
    if (p.closest(':disabled, [aria-disabled="true"]')) continue;
    const s = getComputedStyle(p); const bg = bgBehind(p);
    if (!bg || s.webkitTextFillColor === 'rgba(0, 0, 0, 0)' || rgba(s.color)[3] === 0) { skippedGradient++; continue; }
    let fg = rgba(s.color); fg = [fg[0], fg[1], fg[2], fg[3] * opacityOf(p)];
    const f = over(fg, bg); const rt = ratio(f, bg);
    const size = parseFloat(s.fontSize), bold = parseInt(s.fontWeight, 10) >= 700;
    const need = size >= 24 || (size >= 18.66 && bold) ? 3 : 4.5;
    if (rt < need - 0.005) add('contrast-text', p, rt.toFixed(2) + ':1 (need ' + need + ') "' + t.slice(0, 24) + '"');
  }
  // UI component contrast
  for (const e of document.querySelectorAll(FIELD)) {
    if (!visible(e) || e.matches('[type=checkbox], [type=radio], [type=range], [type=color], [type=file]')) continue;
    const s = getComputedStyle(e); const parentBg = bgBehind(e.parentElement); if (!parentBg) continue;
    const bw = parseFloat(s.borderTopWidth); const own = rgba(s.backgroundColor);
    let best = 0, has = false;
    if (bw > 0 && s.borderTopStyle !== 'none') { const bc = rgba(s.borderTopColor); best = Math.max(best, ratio(over(bc, parentBg), parentBg)); has = true; }
    if (own[3] > 0) { best = Math.max(best, ratio(over(own, parentBg), parentBg)); has = true; }
    if (has && best < 3) add('contrast-ui', e, best.toFixed(2) + ':1 (need 3)');
  }
  for (const e of document.querySelectorAll('button, [role=button]')) {
    if (!visible(e) || e.disabled || e.getAttribute('aria-disabled') === 'true' || txt(e) || !e.querySelector('svg')) continue;
    const bg = bgBehind(e); if (!bg) continue; const s = getComputedStyle(e);
    let fg = rgba(s.color); fg = [fg[0], fg[1], fg[2], fg[3] * opacityOf(e)];
    const rt = ratio(over(fg, bg), bg); if (rt < 3 - 0.005) add('contrast-ui-icon', e, rt.toFixed(2) + ':1 (need 3)');
  }
  // spinners
  for (const e of document.querySelectorAll('[class*="spin"], [class*="loader"], [class*="throbber"], progress, [role=progressbar]')) {
    if (!visible(e) || e.matches('[class*="spinner-"]:not([class*="spinner"])')) continue;
    const anim = (x) => { const c = getComputedStyle(x); return c.animationName !== 'none' && parseFloat(c.animationDuration) > 0; };
    const animated = anim(e) || [...e.querySelectorAll('*')].some(anim) || (e.parentElement && anim(e.parentElement));
    const labelled = !!(e.getAttribute('aria-label') || e.getAttribute('aria-labelledby') || e.getAttribute('title') || txt(e) || (e.parentElement && txt(e.parentElement).length > 0) || e.closest('[aria-busy], [role=status]'));
    if (!animated && !labelled) add('spinner-static', e);
  }
  return { findings: out, skippedGradient };
})()`;

const TAB_STATE = String.raw`(() => { const a = document.activeElement; if (!a || a === document.body) return null; const s = getComputedStyle(a); const ringOf = (x) => { const c = getComputedStyle(x); return (c.outlineStyle !== 'none' && parseFloat(c.outlineWidth) > 0) || (c.boxShadow && c.boxShadow !== 'none'); }; let anc = false; for (let p = a.parentElement, i = 0; p && i < 4; p = p.parentElement, i++) if (p.matches(':focus-within') && ringOf(p)) anc = true; const n = (a.getAttribute('aria-label') || a.textContent || a.getAttribute('title') || a.getAttribute('placeholder') || '').replace(/\s+/g, ' ').trim().slice(0, 32);
  const cls = typeof a.className === 'string' ? a.className.trim().split(/\s+/)[0] : '';
  return { d: a.tagName.toLowerCase() + (cls ? '.' + cls : '') + (a.getAttribute('role') ? '[' + a.getAttribute('role') + ']' : '') + (n ? ' "' + n + '"' : ''), ring: !!(ringOf(a) || anc) }; })()`;

async function tabWalk(cdp, max = 40) {
  await cdp.run(`document.activeElement && document.activeElement.blur(); window.scrollTo(0, 0); 0`);
  const order = [], noRing = []; const first = new Set();
  for (let i = 0; i < max; i++) {
    await cdp.key("Tab", "Tab", 9, 0, undefined);
    const st = await cdp.json(TAB_STATE); if (!st) break;
    if (first.has(st.d + "#" + i % 1000) && order.includes(st.d) && order[0] === st.d) break;
    order.push(st.d); if (!st.ring) noRing.push(st.d);
    if (i > 2 && st.d === order[0]) break;
  }
  await cdp.run(`document.activeElement && document.activeElement.blur(); 0`);
  return { order, noRing: [...new Set(noRing)] };
}

/** Scene table: [id, async (ctx) => void, reload?, query?, tabWalk?] */
function scenes() {
  const S = []; const add = (id, fn, o = {}) => S.push({ id, fn, ...o });
  add("chat-empty", async () => sleep(400), { walk: true });
  const chat = (id, prompt, ms) => add(id, async (c) => { await c.app.sendChat(prompt); await sleep(ms); });
  chat("chat-markdown", "demo markdown", 3500); chat("chat-approval", "run the build", 2500); chat("chat-plan", "make a plan", 3000);
  chat("chat-question", "ask me", 2500); chat("chat-error", "bquotab", 2000); chat("chat-progress", "progress", 1500);
  add("panels-demo", async () => sleep(5500), { query: "demo=panels" });
  ["tasks", "artifacts", "memory", "extensions", "activity", "settings"].forEach((a, i) =>
    add(`page-${a}`, async (c) => { await c.app.go(i + 1); await sleep(600); }, { reload: i === 0, walk: true }));
  for (const t of ["skills", "mcp", "agents"]) add(`extensions-${t}`, async (c) => { await c.app.go(4); await c.cdp.run(`document.getElementById('ext-tab-${t}')?.click()`); await sleep(500); }, { reload: t === "skills" });
  ["general", "appearance", "connections", "files", "agents", "data", "privacy", "shortcuts", "about"].forEach((s, i) =>
    add(`settings-${s}`, async (c) => { if (i === 0) await c.app.go(6); await c.cdp.run(`(()=>{const e=document.querySelector('[data-section="${s}"]'); if(e) e.click()})()`); await sleep(400); }, { reload: i === 0 }));
  add("menu-theme", async (c) => { await c.app.go(0); await c.cdp.run(`document.querySelector("[aria-label^='Color theme']")?.click()`); await sleep(500); });
  return S;
}

let vite = null, cdp = null, code = 0;
try {
  const base = positional[0] ?? (vite = await startVite()).url;
  cdp = await launchChrome(findChrome(typeof flags.chrome === "string" ? flags.chrome : undefined));
  const app = makeApp(cdp, base);
  const all = []; const report = { generatedAt: new Date().toISOString(), base, scenes: [], skippedGradientText: 0, consoleErrors: [] };
  const record = (theme, scene, res, extra = {}) => {
    const themeShort = theme.replace("coatcard-", "");
    for (const f of res.findings) all.push({ key: `${themeShort}|${scene}|${f.rule}|${f.desc}`, rule: f.rule, scene, theme: themeShort, desc: f.desc, detail: f.detail });
    report.skippedGradientText += res.skippedGradient;
    report.scenes.push({ theme: themeShort, scene, findings: res.findings.length, ...extra });
  };
  for (const theme of THEMES) {
    await app.configure({ width: 1280, height: 800, theme }); cdp.takeLogs();
    let needLoad = true;
    for (const sc of scenes()) {
      if (sceneRe && !sceneRe.test(sc.id)) continue;
      try {
        if (sc.reload !== false || needLoad) { await app.open(sc.query ?? ""); needLoad = false; }
        await sc.fn({ app, cdp });
        const res = await cdp.json(AUDIT);
        const extra = {};
        if (sc.walk) { const w = await tabWalk(cdp); extra.tabOrder = w.order; for (const d of w.noRing) res.findings.push({ rule: "no-focus-indicator", desc: d, detail: "" }); }
        record(theme, sc.id, res, extra);
        const logs = cdp.takeLogs(); report.consoleErrors.push(...logs.consoleErrors.map((m) => `${theme}/${sc.id}: ${m}`));
        console.log(`${String(res.findings.length).padStart(3)} finding(s)  ${theme.replace("coatcard-", "")} ${sc.id}`);
      } catch (e) { needLoad = true; console.log(`ERR  ${theme} ${sc.id}: ${e.message}`); report.consoleErrors.push(`${theme}/${sc.id}: scene error ${e.message}`); }
    }
    // reduced motion pass: OS preference emulated, Motion = Off already set by the loader
    await app.configure({ width: 1280, height: 800, theme, reducedMotion: true });
    for (const [id, fn] of [["rm-chat-progress", async () => { await app.sendChat("progress"); await sleep(1500); }], ["rm-tasks-running", async () => { await app.go(1); await app.setTextarea("#task-prompt", "Summarise the notes in docs"); await app.clickText(".task-composer button", "^\\s*Start"); await sleep(1200); }]]) {
      if (sceneRe && !sceneRe.test(id)) continue;
      try { await app.open(""); await fn(); const res = await cdp.json(AUDIT); res.findings = res.findings.filter((f) => f.rule === "spinner-static"); record(theme, id, res); console.log(`${String(res.findings.length).padStart(3)} finding(s)  ${theme.replace("coatcard-", "")} ${id}`); } catch (e) { console.log(`ERR  ${theme} ${id}: ${e.message}`); }
    }
    cdp.takeLogs();
  }

  // dedupe by key
  const byKey = new Map();
  for (const f of all) { const e = byKey.get(f.key); if (e) e.count++; else byKey.set(f.key, { ...f, count: 1 }); }
  const findings = [...byKey.values()].sort((a, b) => a.key.localeCompare(b.key));
  const byRule = {}; for (const f of findings) byRule[f.rule] = (byRule[f.rule] ?? 0) + 1;
  report.findings = findings; report.byRule = byRule; report.total = findings.length;

  mkdirSync(outDir, { recursive: true });
  const outFile = join(outDir, "a11y.json");
  console.log("\nFindings by rule (unique scene+element):");
  for (const [r, n] of Object.entries(byRule).sort()) console.log(`  ${r.padEnd(24)} ${n}`);
  console.log(`  ${"TOTAL".padEnd(24)} ${findings.length}   (${report.skippedGradientText} text node(s) on gradient backgrounds not sampled; ${report.consoleErrors.length} console error(s) seen)`);

  if (flags.baseline) {
    mkdirSync(join(scriptsDir, "baselines"), { recursive: true });
    writeFileSync(BASELINE, JSON.stringify({ note: "Recorded by a11y-check.mjs --baseline. Findings may only go down; re-record after fixes or renames and review the diff.", generatedAt: report.generatedAt, quick: !!flags.quick, total: findings.length, byRule, findings: findings.map((f) => f.key) }, null, 1) + "\n");
    writeFileSync(outFile, JSON.stringify(report, null, 2));
    console.log(`\na11y-check: baseline written to ${BASELINE} (${findings.length} findings). Full report: ${outFile}`);
  } else {
    if (!existsSync(BASELINE)) throw new Error(`no baseline at ${BASELINE}: run with --baseline first`);
    const base0 = JSON.parse(readFileSync(BASELINE, "utf8")); const known = new Set(base0.findings);
    const fresh = findings.filter((f) => !known.has(f.key));
    // when only a subset ran (--scenes or --quick) "fixed" cannot be judged reliably
    const have = new Set(findings.map((f) => f.key)); const fixed = base0.findings.filter((k) => !have.has(k));
    report.new = fresh.map((f) => f.key); report.fixedSinceBaseline = fixed.length;
    writeFileSync(outFile, JSON.stringify(report, null, 2));
    if (fixed.length && !sceneRe && !flags.quick) console.log(`\n${fixed.length} baseline finding(s) no longer present: run --baseline to lock in the improvement.`);
    if (fresh.length) {
      console.error(`\nFAIL: ${fresh.length} new accessibility finding(s) not in the baseline:`);
      for (const f of fresh) console.error(`  [${f.rule}] ${f.theme}/${f.scene}: ${f.desc}${f.detail ? "  " + f.detail : ""}`);
      code = 1;
    } else console.log(`\na11y-check: ok, no findings beyond the baseline (${findings.length} now, ${base0.total} baselined). Report: ${outFile}`);
  }
} catch (e) {
  console.error(`a11y-check: ${e.message}`); code = 2;
} finally {
  if (cdp) await cdp.close();
  if (vite) vite.stop();
}
process.exit(code);
