import assert from "node:assert/strict";
import { findChrome, launchChrome, makeApp, startVite } from "./lib/cdp.mjs";

// In-memory transport and PTY stub. This never opens a shell or uses a real workspace.
const p = '[data-zone-host="bottomPanel"]';
const vite = await startVite();
let cdp;
try {
  cdp = await launchChrome(findChrome());
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
    const state = window.__bottomFixture = { created: 0, sent: 0, closed: 0 };
    window.coatcard = { terminal: {
      profiles: async () => [{ id: "fixture", name: "Synthetic PowerShell" }],
      create: async ({id}) => { state.created++; return { id, cwd: "C:/mock-workspace" }; },
      input: async () => { state.sent++; },
      resize: async () => {},
      close: async () => { state.closed++; },
      onEvent: () => () => {},
    } };
  })()` });
  const app = makeApp(cdp, vite.url);
  const selector = (tail) => JSON.stringify(p + " " + tail);
  const wait = async (expr, note) => assert.ok(await cdp.until(() => cdp.run(expr), 10000), note);
  const show = (id) => cdp.run(`window.__wb.revealPanel("bottomPanel", ${JSON.stringify(id)})`);
  const get = (tail) => `document.querySelector(${selector(tail)})`;
  const has = (tail, value) => `${get(tail)}?.textContent.includes(${JSON.stringify(value)})`;
  const click = async (tail) => assert.equal(await cdp.run(`!!${get(tail)} && (${get(tail)}.click(), true)`), true, tail);
  for (const [width, height, theme] of [[1120, 790, "coatcard-dark"], [390, 510, "coatcard-light"]]) {
    await app.configure({ width, height, theme, reducedMotion: true });
    await app.open();
    await show("terminal");
    await wait(has(".bottom-empty", "No terminal sessions"), "interactive terminal empty state");
    await wait(`${get("#terminal-profile")}?.value === "fixture"`, "synthetic profile loaded");
    assert.equal(await app.clickText(p + " button", "^ New terminal$"), true);
    await wait(has(".interactive-terminal-location", "Open"), "synthetic terminal status");
    const id = await cdp.run(`${get("#terminal-session")}.value`);
    await show("jobs");
    await wait(has(".bottom-empty", "No background jobs"), "jobs empty state");
    await show("terminal");
    await wait(`${get("#terminal-session")}?.value === ${JSON.stringify(id)}`, "same open terminal after switching tabs");
    await wait("window.__bottomFixture.created === 1 && window.__bottomFixture.closed === 0 && window.__bottomFixture.sent === 0", "no recreated terminal or actual input");
    await cdp.run(`${get('[data-tab="terminal"]')}.focus()`);
    await cdp.key("ArrowRight", "ArrowRight", 39);
    await wait(`document.activeElement?.dataset.tab === "jobs"`, "keyboard arrow moves focus to next tab");
    await cdp.key("Enter", "Enter", 13);
    await wait(`${get('[data-active-tab="jobs"]')} !== null`, "keyboard activates next tab");
    await show("problems");
    await wait(has(".bottom-empty", "No problems reported"), "problems default is clear");
    await show("output");
    await wait(has(".bottom-empty", "No steps yet"), "output default is empty");
    await app.sendChat("panels demo");
    await wait(`${get(".ol-steps")} !== null`, "simulated tool output reaches Output");
    await show("problems");
    await wait(`${get(".pb-row")} !== null`, "simulated errors and warnings reach Problems");
    await show("jobs");
    await wait(has(".bottom-status", "1 running"), "mock running job updates Jobs");
    await show("terminal");
    assert.equal(await app.clickText(p + " .terminal-view-switch button", "^ Maya output$"), true);
    await wait(has(".pn-cmd-head", "npm run build"), "simulated Maya command text retained");
    await click('[aria-label="Find in output (Ctrl+F)"]');
    await wait(`${get('input[aria-label="Find in output"]')} !== null`, "find field opens");
    await wait(`(() => { const el = ${get(".panel-body")}; return el && el.clientWidth > 0 && el.scrollWidth <= el.clientWidth + 1 && ${get(".pn-scroll")}.clientHeight > 0; })()`, "bottom panel remains in bounds with search open");
    const logs = cdp.takeLogs();
    assert.deepEqual(logs.consoleErrors, []);
    assert.deepEqual(logs.failedRequests, []);
  }
  console.log("Bottom panel: compact light and desktop dark, keyboard tabs, persistent mock terminal, streamed output, jobs and problems passed.");
} finally {
  await cdp?.close();
  vite.stop();
}
