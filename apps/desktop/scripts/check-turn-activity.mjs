// Safe Windows renderer check: node scripts/check-turn-activity.mjs [screenshot-directory]
import assert from "node:assert/strict";
import { join } from "node:path";
import { findChrome, launchChrome, makeApp, startVite } from "./lib/cdp.mjs";

const vite = await startVite();
let cdp;
try {
  cdp = await launchChrome(findChrome());
  const app = makeApp(cdp, vite.url);
  const check = async (expr, name) => assert.ok(await cdp.until(() => cdp.run(expr), 12000), name);
  const shot = (name) => process.argv[2] && cdp.screenshot(join(process.argv[2], name + ".png"));
  const view = ".thread [data-turn-phase]:not([data-turn-phase=ended])";
  const select = (phase) => ".thread [data-turn-phase=" + phase + "]";
  const active = async (phase, text) => {
    const sel = JSON.stringify(select(phase));
    await check("!!document.querySelector(" + sel + ")", "phase " + phase);
    const metrics = await cdp.run("(() => {const phase=document.querySelector(" + sel + "); const row=phase.matches('.turn-activity')?phase:phase.querySelector('.turn-activity'); return {summary:row.textContent, height:row.getBoundingClientRect().height, markers:document.querySelectorAll(" + JSON.stringify(view) + ").length, legacy:!!document.querySelector('.thread .typing, .thread .typing-dots')};})()");
    assert.ok(metrics.summary.includes(text), JSON.stringify(metrics));
    assert.equal(metrics.markers, 1, "only one transcript status is active");
    assert.equal(metrics.legacy, false, "no duplicate skeleton/dot stack");
    assert.ok(metrics.height >= 24 && metrics.height <= 38, "compact status: " + JSON.stringify(metrics));
  };
  const click = (sel) => cdp.run("document.querySelector(" + JSON.stringify(sel) + ")?.click()");
  const checkMock = () => check("new URL(location.href).searchParams.get('mock') === '1'", "mock transport route");


  await app.configure({ width: 1280, height: 900, theme: "coatcard-dark" });
  await app.open();
  await checkMock();
  await cdp.run("document.documentElement.dataset.motion = 'full'");
  await app.sendChat("demo markdown");
  await active("thinking", "Thinking");
  assert.equal(await cdp.run("getComputedStyle(document.querySelector('.thread [data-turn-phase=thinking] .turn-activity-mark i')).animationName"), "turn-status-breathe", "full motion uses one compact activity animation");
  await shot("thinking-dark");
  await click(".thread [data-turn-phase=thinking] .wl-head");
  await check("!!document.querySelector('.thread [aria-label=\"Recorded steps\"]')", "recorded trace expands");
  await check("document.querySelector('.thread [aria-label=\"Recorded steps\"]').textContent.includes('Model processing')", "only generic processing metadata shown");
  assert.equal(await cdp.run("!!document.querySelector('.thread [aria-label=\"Recorded steps\"] .spin')"), false, "expanded active steps do not add a second spinner");
  await click(".thread [data-turn-phase=thinking] .wl-head");
  await active("working", "Working");
  await check("!!document.querySelector('.thread [data-turn-phase=working] .turn-activity-detail')", "recorded active tool can be identified");
  await active("writing", "Writing reply");
  await check("!!document.querySelector('.thread [data-turn-phase=writing] + .turn-text .md')", "answer is progressively rendered below a stable phase line");
  await shot("writing-dark");
  await check("!!document.querySelector('.thread [data-turn-phase=ended] .turn-activity-detail')", "ended trace shows recorded duration and steps");
  await check("document.querySelector('.thread-wrap > [role=status]')?.textContent === 'Run ended'", "single stable live region announces a discrete end");
  await click(".thread [data-turn-phase=ended] .wl-head");
  await check("!!document.querySelector('.thread [aria-label=\"Recorded steps\"]')", "trace still available after end");

  await app.configure({ width: 360, height: 740, theme: "coatcard-light", reducedMotion: true });
  await app.open();
  await checkMock();
  await app.sendChat("make a plan");
  await active("needs-input", "Needs input");
  await check("!!document.querySelector('.approval-dock .plan-card')", "approval controls remain available");
  await check("getComputedStyle(document.querySelector('.thread [data-turn-phase=needs-input] .turn-activity-mark')).animationName === 'none'", "waiting state needs no motion");
  assert.equal(await cdp.run("document.querySelector('.thread [data-turn-phase=needs-input]').closest('.turn').hasAttribute('aria-busy')"), false, "the waiting turn does not mask approvals from assistive technology");
  await shot("needs-input-light-360");
  await click(".approval-dock .plan-card .plan-reject");
  await check("!document.querySelector('.approval-dock .plan-card')", "declining the mock closes the original approval");
  await check("!!document.querySelector('.thread [data-turn-phase=ended]')", "declined plan ends without being reported as success");

  await cdp.run("document.documentElement.dataset.motion = 'full'");
  await app.sendChat("demo markdown");
  await active("thinking", "Thinking");
  assert.equal(await cdp.run("getComputedStyle(document.querySelector('.thread [data-turn-phase=thinking] .turn-activity-mark i')).animationName"), "none", "system reduced-motion stops the activity glyph");
  await shot("thinking-light-360");

  const logs = cdp.takeLogs();
  assert.deepEqual(logs.consoleErrors, []);
  assert.deepEqual(logs.failedRequests, []);
  console.log("Single compact phase, on-demand trace, streaming answer, approval and reduced motion passed.");
} finally {
  await cdp?.close();
  vite.stop();
}
