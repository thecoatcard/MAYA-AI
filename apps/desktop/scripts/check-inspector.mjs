// Run on the user's PC: node scripts/check-inspector.mjs [snapshot-directory]
import assert from "node:assert/strict";
import { join } from "node:path";
import { findChrome, launchChrome, makeApp, startVite } from "./lib/cdp.mjs";

const vite = await startVite();
let cdp;
try {
  cdp = await launchChrome(findChrome());
  const app = makeApp(cdp, vite.url);
  const panel = ".right-panel [role=tabpanel]";
  const output = process.argv[2];
  const wait = async (expr, note) => assert.ok(await cdp.until(() => cdp.run(expr), 12000), note);
  const click = async (selector) => assert.equal(await cdp.run("(() => { const e=document.querySelector(" + JSON.stringify(selector) + "); if (!e) return false; e.click(); return true; })()"), true, selector);
  const snapshot = (name) => output && cdp.screenshot(join(output, name + ".png"));
  const content = (selector, text) => "document.querySelector(" + JSON.stringify(selector) + ")?.textContent.includes(" + JSON.stringify(text) + ")";

  await app.configure({ width: 1280, height: 900 });
  await app.open();
  await wait("!!window.__wb", "mock workbench");
  await cdp.run("window.__wb.revealPanel('rightPanel','plan')");
  await wait(content(panel + " .inspector-heading", "Current conversation"), "chat-scoped Plan identity");
  await wait(content(panel + " .inspector-empty", "No plan for this conversation"), "empty Plan explains how to start");

  await app.sendChat("make a plan");
  await wait("!!document.querySelector(" + JSON.stringify(panel + " .pl-plan.pending") + ")", "pending plan appears in the open inspector");
  await wait(content(panel + " .inspector-trace", "Awaiting approval"), "proposal trace reflects real pending state");
  await snapshot("plan-pending-dark");
  await app.clickText(panel + " .pl-actions button", "Revise");
  await app.setTextarea(panel + " .pl-revise textarea", "Only validate the email field.");
  await app.clickText(panel + " .pl-revise button", "Send feedback");
  await wait("document.querySelectorAll('.right-panel .inspector-trace-row').length === 2", "revision history and next proposal");
  await wait(content(panel + " .inspector-trace", "Changes requested"), "revision decision is recorded");
  await click(panel + " .plan-reject");
  await wait(content(panel + " .inspector-trace", "Rejected"), "rejected decision reflected in plan history");
  await wait("!document.querySelector('.plan-card')", "rejecting in inspector resolves original chat gate");

  await cdp.run("window.__wb.selectTask('t1'); window.__wb.revealPanel('rightPanel','task')");
  await wait(content(panel + " .inspector-heading", "Background work"), "Task identity is not current chat");
  await wait(content(panel + " .td-title", "Summarise Q3 report"), "selected task title and detail");
  await wait(content(panel + " .inspector-step-meta", "Completed"), "completed steps carry text status and timestamps");
  await wait("document.querySelector(" + JSON.stringify(panel + ' progress[aria-label="Background task to-do progress"]') + ")?.value === 2", "task progress comes from task's own checklist");
  await snapshot("task-trace-dark");
  await click(panel + ' [aria-label="Close details"]');
  await wait(content(panel + " .inspector-empty", "Choose a task"), "closing details clears only the selected task");
  await click(".right-panel [data-tab=plan]");
  await wait(content(panel + " .inspector-trace", "Rejected"), "selecting a task does not replace chat Plan state");

  await click(".right-panel [data-tab=preview]");
  await wait(content(panel + " .pn-empty", "Nothing to preview"), "empty preview has a Browse artifacts action");
  await cdp.run("window.__wb.openPreview('notes/summary.md')");
  await wait(content(panel + " .drawer-md", "Q3 summary"), "Markdown file and path render");
  await wait(content(panel + " .inspector-file-path", "notes/summary.md"), "source file path is shown");
  await snapshot("preview-markdown-dark");
  await cdp.run("window.__wb.openPreview('out/chart.png')");
  await wait("!!document.querySelector('.right-panel img.drawer-img') && !document.querySelector('.right-panel .drawer-md')", "image replaces previous preview without mixed content");
  await cdp.run("window.__wb.openPreview('src/signup.ts')");
  await wait("!!document.querySelector('.right-panel pre.drawer-pre')", "text preview remains available");
  await click(panel + ' [aria-label="Close preview"]');
  await wait(content(panel + " .pn-empty", "Nothing to preview"), "closing preview restores empty state");
  await click(panel + " .inspector-empty button");
  await wait("document.querySelector('.ab-item[data-activity=artifacts]')?.classList.contains('active')", "Browse artifacts navigates to its actual page");

  await app.configure({ width: 1000, height: 780, theme: "coatcard-light", reducedMotion: true });
  await app.open();
  // Existing pane-budget rules cannot fit both sidebars here. Close navigation before checking inspector sizing.
  await click('[data-sidebar-toggle][aria-expanded="true"]');
  await cdp.run("window.__wb.selectTask('t1'); window.__wb.revealPanel('rightPanel','task')");
  await wait(content(panel + " .td-title", "Summarise Q3 report"), "task inspector handles compact light mode");
  await wait(content(panel + " .inspector-step-meta", "Completed"), "compact task trace is measured after its steps load");
  await snapshot("task-trace-light");
  await wait("(() => { const p=document.querySelector('.right-panel .inspector-body'); return p && p.getBoundingClientRect().width>0 && p.scrollWidth <= p.clientWidth+1; })()", "compact inspector contains its content");
  const logs = cdp.takeLogs();
  assert.deepEqual(logs.consoleErrors, []);
  assert.deepEqual(logs.failedRequests, []);
  console.log("Plan revision/rejection, scoped task trace, preview routing and light/compact layout passed.");
} finally {
  await cdp?.close();
  vite.stop();
}
