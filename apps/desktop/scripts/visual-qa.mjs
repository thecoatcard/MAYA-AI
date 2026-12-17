// Visual QA: captures the audit scenes in the standard window configs with headless Chrome (CDP, no extra dependencies).
//   node scripts/visual-qa.mjs [baseUrl] [--out DIR] [--configs d1280,l1280,...] [--scenes REGEX] [--chrome PATH]
// With no baseUrl a private vite dev server is started on a free port and stopped at the end (always uses the ?mock=1 transport).
// Output: DIR/<config>__<scene>.png and DIR/manifest.json (scene, config, file, consoleErrors, failedRequests, note).
// Exit codes: 0 all scenes captured with no console errors; 1 console errors or a scene failed; 2 runner error (no Chrome / vite).
// Configs: d1280 (1280x800 dark), l1280 (light), d900 (900x600 dark), d700z (700x600 dark at 200% zoom = DPR 2), d1920 (1920x1080 dark).
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { findChrome, launchChrome, makeApp, parseArgs, scriptsDir, sleep, startVite } from "./lib/cdp.mjs";

const { flags, positional } = parseArgs(process.argv.slice(2));
const outDir = resolve(flags.out && flags.out !== true ? flags.out : join(scriptsDir, ".qa-out"));
const CONFIGS = {
  d1280: { width: 1280, height: 800, theme: "coatcard-dark" },
  l1280: { width: 1280, height: 800, theme: "coatcard-light" },
  d900: { width: 900, height: 600, theme: "coatcard-dark" },
  d700z: { width: 700, height: 600, dsf: 2, theme: "coatcard-dark" },
  d1920: { width: 1920, height: 1080, theme: "coatcard-dark" },
  l768: { width: 768, height: 840, theme: "coatcard-light" },
  d360: { width: 360, height: 740, theme: "coatcard-dark" },
  l360: { width: 360, height: 740, theme: "coatcard-light" },
};
const wanted = (typeof flags.configs === "string" ? flags.configs.split(",") : Object.keys(CONFIGS)).filter((c) => CONFIGS[c]);
const sceneRe = typeof flags.scenes === "string" ? new RegExp(flags.scenes, "i") : null;

const ACTIVITIES = ["chat", "tasks", "artifacts", "memory", "extensions", "activity", "settings"];
const SETTINGS = ["general", "appearance", "connections", "files", "agents", "data", "privacy", "shortcuts", "about"];
const SETTINGS_LABEL = { general: "General", appearance: "Appearance", connections: "Connections", files: "Files and working", agents: "Agents and perm", data: "Memory and data", privacy: "Privacy", shortcuts: "Shortcuts", about: "About" };

async function expectState(cdp, selector, expectedText) {
  const visible = await cdp.until(() => cdp.run(`[...document.querySelectorAll(${JSON.stringify(selector)})].some(
    (el) => el.getClientRects().length && el.textContent.includes(${JSON.stringify(expectedText)})
  )`), 5000);
  if (!visible) throw new Error(`Expected "${expectedText}" in ${selector}`);
}

async function expectRows(cdp, selector, count) {
  const actual = await cdp.until(() => cdp.run(`(() => {
    const count = document.querySelectorAll(${JSON.stringify(selector)}).length;
    return count === ${count} ? count : false;
  })()`), 5000);
  if (!actual) throw new Error(`Expected ${count} rows in ${selector}`);
  return `${actual} rows rendered`;
}

/** Scene table. `reload: false` continues in the page state left by the previous scene (same group). `fn(ctx)` sets the state; then a screenshot is taken. */
function buildScenes() {
  const S = [];
  const add = (id, fn, o = {}) => S.push({ id, fn, ...o });
  // idle: also wait (up to 20 s) until no WorkLog run is working or awaiting input. Scenes that stop on a question/approval card must not set it.
  const settle = (c) => c.cdp.until(() => c.cdp.run(`!document.querySelector('[data-run-state=working], [data-run-state=needs-input]')`), 20000, 250);
  const chat = (id, prompt, ms, o = {}) => add(id, async (c) => { await c.app.sendChat(prompt); await sleep(ms); if (o.idle) { await settle(c); await sleep(400); } }, o);

  add("chat-empty", async ({ cdp }) => {
    await sleep(500);
    const layout = await cdp.run("(() => { const composer = document.querySelector('.composer'); const dialog = document.querySelector('.chat'); const glyph = document.querySelector('.wb-header-search svg'); return { viewport: innerWidth, width: dialog?.clientWidth, cols: getComputedStyle(document.querySelector('.suggest')).gridTemplateColumns.split(' ').length, cards: document.querySelectorAll('.suggest-row').length, composerOverflow: composer.scrollWidth - composer.clientWidth, searchGlyph: (glyph?.getBoundingClientRect().width ?? 0) > 0 }; })()");
    if (layout.cards !== 4 || layout.cols !== (layout.width <= 480 ? 1 : 2)) throw new Error("Draft starters do not fit the chat width");
    if (layout.composerOverflow > 1 || !layout.searchGlyph) throw new Error("Composer overflow or hidden search icon");
    return "Draft starters, composer width and search icon verified";
  });
  chat("chat-markdown", "demo markdown", 3000, { idle: true });
  chat("chat-math", "math", 3000, { idle: true });
  chat("chat-approval", "run the build", 2500);
  add("chat-tools", async (c) => { await c.app.clickText("button", "^\\s*(allow once|allow|approve|yes|run)"); await sleep(2500); await settle(c); await sleep(400); }, { reload: false });
  chat("chat-plan", "make a plan", 3500);
  chat("chat-question", "ask me", 3000);
  chat("chat-error", "bquotab", 2500);
  chat("chat-email", "email me", 5000);
  chat("chat-progress", "progress", 2200);
  add("toasts-panels-early", async () => sleep(2200), { query: "demo=panels" });
  add("panels-demo", async () => sleep(4500), { reload: false });

  ACTIVITIES.forEach((a, i) => {
    add(`activity-${a}`, async (c) => { await c.app.go(i); await sleep(600); }, { reload: i === 0, query: "" });
    add(`activity-${a}-drawer`, async (c) => {
      if (!c.narrow) return "skipped (side bar is docked at this width)";
      await c.app.go(i);
      if (!(await c.cdp.run(`document.querySelector('.side-bar').getBoundingClientRect().width > 100`))) { await c.cdp.key("b", "KeyB", 66, 2); await sleep(500); }
    }, { reload: false, onlyNarrow: true });
  });

  SETTINGS.forEach((s, i) => add(`settings-${s}`, async (c) => {
    if (i === 0) await c.app.go(6);
    let ok = await c.cdp.run(`(()=>{const e=document.querySelector('[data-section="${s}"]'); if(e) e.click(); return !!e})()`);
    if (!ok) ok = await c.app.clickText('.sb-view[data-view="settings"] [role=option], .sb-view[data-view="settings"] button, .sb-view[data-view="settings"] .vrow', `^\\s*${SETTINGS_LABEL[s]}`);
    await sleep(450);
    if (!ok) return "section nav button not found";
  }, { reload: i === 0 }));

  add("tasks-list", async (c) => { await c.app.go(1); await sleep(500); });
  add("tasks-running", async (c) => { await c.app.setTextarea("#task-prompt", "Summarise the notes in docs into a one-page brief"); await c.app.clickText(".task-composer button", "^\\s*Start"); await sleep(1500); }, { reload: false });
  add("tasks-mixed", async (c) => { await c.app.setTextarea("#task-prompt", "This task should fail halfway"); await c.app.clickText(".task-composer button", "^\\s*Start"); await sleep(6500); }, { reload: false });
  add("artifacts-list", async (c) => { await c.app.go(2); await sleep(600); });
  add("artifacts-noresults", async (c) => {
    await c.cdp.run(`(()=>{const t=document.querySelector('input[aria-label="Search artifacts"]'); if(!t) return; t.focus(); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(t,'zzzz-nothing'); t.dispatchEvent(new Event('input',{bubbles:true}))})()`); await sleep(500);
  }, { reload: false });
  add("artifacts-preview", async (c) => {
    await c.cdp.run(`(()=>{const t=document.querySelector('input[aria-label="Search artifacts"]'); if(t){Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(t,''); t.dispatchEvent(new Event('input',{bubbles:true}))}})()`);
    await sleep(300); await c.app.clickText("button", "^\\s*Preview "); await sleep(900);
  }, { reload: false });
  add("memory-default", async (c) => { await c.app.go(3); await sleep(600); });
  for (const t of ["skills", "mcp", "agents"]) add(`extensions-${t}`, async (c) => { await c.app.go(4); const label = t === "mcp" ? "mcp servers" : t; const ok = await c.cdp.run(`(()=>{const x=[...document.querySelectorAll('[role="option"]')].find(e=>e.textContent.trim().toLowerCase().startsWith(${JSON.stringify(label)})); if(x)x.click(); return !!x})()`); await sleep(600); if (!ok) { const views = await c.cdp.run(`JSON.stringify([...document.querySelectorAll('.sb-view')].map(e=>[e.dataset.view,e.querySelectorAll('[role="option"]').length]))`); return `no ${label} navigation item (${views})`; } }, { reload: t === "skills" });
  add("extensions-add-dialog", async (c) => { await c.app.go(4); await c.cdp.run(`(()=>{const x=[...document.querySelectorAll('.vrow')].find(e=>e.textContent.trim().toLowerCase().startsWith('agents')); x?.click()})()`); await sleep(400); const ok = await c.app.clickText("button", "^\\s*New agent"); await sleep(500); if (!ok) return "no New agent button found"; }, { reload: false });

  const menu = (id, sel) => add(id, async (c) => {
    await c.app.go(0);
    const ok = await c.cdp.run(`(()=>{const e=document.querySelector(${JSON.stringify(sel)}); if(e) e.click(); return !!e})()`);
    await sleep(500); if (!ok) return `${sel} not found`;
  });
  menu("menu-theme", "[aria-label^='Color theme']");
  menu("menu-mode", ".sb-mode");
  menu("menu-workspace", "[aria-label^='Working folder']");
  add("menu-context", async (c) => {
    await c.app.go(0);
    if (c.narrow) { await c.cdp.key("b", "KeyB", 66, 2); await sleep(500); }
    const ok = await c.cdp.run(`(()=>{const r=document.querySelector('.sb-view[data-view="chat"] .vrow[role="option"]'); if(!r) return false; const b=r.getBoundingClientRect(); r.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:b.left+40,clientY:b.top+b.height/2})); return true})()`);
    await sleep(600); if (!ok) return "no conversation row";
  });
  add("dialog-confirm", async (c) => { const ok = await c.app.clickText("[role=menuitem]", "delete"); await sleep(600); if (!ok) return "no Delete item"; }, { reload: false });

  const fixture = (id, activity, verify) => add(id, async ({ app, cdp }) => {
    await app.go(ACTIVITIES.indexOf(activity));
    return verify(cdp);
  }, { query: `qaScene=${id}` });
  fixture("tasks-empty", "tasks", (cdp) => expectState(cdp, '.page[aria-label="Tasks"] .ui-empty', "No tasks yet"));
  fixture("tasks-loading", "tasks", (cdp) => expectState(cdp, '.page[aria-label="Tasks"] .ui-skeleton[aria-busy="true"]', "Loading tasks"));
  fixture("tasks-many", "tasks", async (cdp) => {
    const note = await expectRows(cdp, ".task-list > [data-task]", 40);
    await cdp.run(`document.querySelector(".task-list > [data-task]").scrollIntoView({ block: "nearest" })`);
    return note;
  });
  const approvals = '.task-detail [aria-label="Needs your input"]';
  const startQuestionTask = async ({ app, cdp }) => {
    await app.go(ACTIVITIES.indexOf("tasks"));
    await app.setTextarea("#task-prompt", "Review the signup form and ask which files are in scope");
    if (!(await app.clickText(".task-composer button", "^\\s*Start$"))) throw new Error("Task Start button not found");
    await expectState(cdp, ".task-list .task-card.needs", "Needs input");
    await expectState(cdp, approvals, "Which files should I change?");
  };
  add("tasks-needs-input", async (c) => {
    await startQuestionTask(c);
    await c.cdp.run(`document.querySelector(${JSON.stringify(approvals)}).scrollIntoView({ block: "nearest" })`);
  });
  fixture("activity-empty", "activity", (cdp) => expectState(cdp, '.page[aria-label="Activity"] .ui-empty', "No activity yet"));
  fixture("activity-loading", "activity", (cdp) => expectState(cdp, '.page[aria-label="Activity"] .ui-skeleton[aria-busy="true"]', "Loading activity"));
  fixture("activity-error", "activity", (cdp) => expectState(cdp, '.page[aria-label="Activity"] [role="alert"]', "Could not load activity: Activity history is temporarily unavailable."));
  fixture("activity-many", "activity", (cdp) => expectRows(cdp, ".activity-table tbody tr", 40));
  add("activity-needs-input", async (c) => {
    await startQuestionTask(c);
    await c.app.go(ACTIVITIES.indexOf("activity"));
    const firstRow = ".activity-table tbody tr:first-child";
    await expectState(c.cdp, `${firstRow} .activity-title`, "ask_user: Which files should I change?");
    await expectState(c.cdp, `${firstRow} td:last-child`, "waiting");
  });
  fixture("memory-empty", "memory", (cdp) => expectState(cdp, ".mem-section .ui-empty", "Nothing remembered yet"));
  fixture("memory-error", "memory", (cdp) => expectState(cdp, ".mem-section .empty-note.error", "Could not load memories: Memory storage is temporarily unavailable."));

  return S;
}

let vite = null, cdp = null, code = 0;
try {
  const base = positional[0] ?? (vite = await startVite()).url;
  cdp = await launchChrome(findChrome(typeof flags.chrome === "string" ? flags.chrome : undefined));
  const app = makeApp(cdp, base);
  mkdirSync(outDir, { recursive: true });
  const manifest = { generatedAt: new Date().toISOString(), base, configs: wanted, entries: [] };
  const scenes = buildScenes();
  let errTotal = 0, failed = 0;
  for (const cfg of wanted) {
    const c = CONFIGS[cfg]; const narrow = c.width < 760;
    await app.configure(c); cdp.takeLogs();
    let needLoad = true;
    for (const sc of scenes) {
      if (sceneRe && !sceneRe.test(sc.id)) continue;
      if (sc.onlyNarrow && !narrow) continue;
      const entry = { scene: sc.id, config: cfg, file: `${cfg}__${sc.id}.png`, consoleErrors: [], failedRequests: [], note: "" };
      try {
        // a filtered run can skip a group's first scene: always load when the previous scene was not captured in this config
        if (sc.reload !== false || needLoad) { await app.open(sc.query ?? ""); needLoad = false; }
        const note = await sc.fn({ app, cdp, narrow });
        if (note) entry.note = note;
        await sleep(150);
        await cdp.screenshot(join(outDir, entry.file));
      } catch (e) { entry.note = `FAILED: ${e.message}`; failed++; needLoad = true; }
      Object.assign(entry, cdp.takeLogs());
      errTotal += entry.consoleErrors.length;
      manifest.entries.push(entry);
      console.log(`${entry.consoleErrors.length || entry.note.startsWith("FAILED") ? "FAIL" : "ok  "} ${cfg} ${sc.id}${entry.note ? "  (" + entry.note + ")" : ""}${entry.consoleErrors.length ? "  console: " + entry.consoleErrors[0] : ""}`);
    }
  }
  manifest.summary = { scenes: manifest.entries.length, consoleErrors: errTotal, failedRequests: manifest.entries.reduce((n, e) => n + e.failedRequests.length, 0), sceneFailures: failed };
  writeFileSync(join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2));
  console.log(`\nvisual-qa: ${manifest.summary.scenes} screenshots in ${outDir}; ${errTotal} console error(s), ${manifest.summary.failedRequests} failed request(s), ${failed} scene failure(s)`);
  code = errTotal > 0 || failed > 0 ? 1 : 0;
} catch (e) {
  console.error(`visual-qa: ${e.message}`); code = 2;
} finally {
  if (cdp) await cdp.close();
  if (vite) vite.stop();
}
process.exit(code);
