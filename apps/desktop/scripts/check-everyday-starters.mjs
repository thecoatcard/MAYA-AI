// Cloud/browser smoke for the real renderer against a private local ?mock=1 Vite server.
// Optional CHROME_PATH to select a local Chromium executable.
import assert from "node:assert/strict";
import { findChrome, launchChrome, makeApp, startVite } from "./lib/cdp.mjs";

const server = await startVite();
let browser;
try {
  browser = await launchChrome(findChrome());
  const app = makeApp(browser, server.url);
  const read = () => browser.run(`(() => {
    const composer = document.querySelector(".composer textarea");
    const starters = document.querySelector('ul[aria-label="Draft starters"]');
    const note = document.getElementById(starters.getAttribute("aria-describedby"));
    return { draft: composer.value, focussed: composer === document.activeElement,
      labels: [...starters.querySelectorAll("button")].map((button) => button.textContent.trim()),
      disabled: [...starters.querySelectorAll("button")].every((button) => button.disabled),
      note: note.textContent, sent: Boolean(document.querySelector(".thread")),
      active: Boolean(document.querySelector('.composer button[aria-label="Stop generating"]')),
      overflow: document.documentElement.scrollWidth > innerWidth + 1 };
  })()`);
  const labels = ["Turn notes into a checklist", "Draft my weekly brief", "Draft a meeting follow-up", "Preview a file organization plan"];

  for (const [width, height, theme] of [[1280, 800, "coatcard-dark"], [1280, 800, "coatcard-light"], [640, 400, "coatcard-dark"]]) {
    await app.configure({ width, height, theme, reducedMotion: true });
    await app.open();
    await app.go(1);
    assert.ok(await browser.until(() => browser.run('document.querySelectorAll(".task-card").length > 0')));
    const originalTasks = await browser.run('document.querySelectorAll(".task-card").length');
    await app.go(0);
    const baseline = await read();
    assert.deepEqual(baseline.labels, labels);
    assert.match(baseline.note, /Draft only/);
    assert.equal(baseline.overflow, false);
    assert.equal(baseline.draft, "");

    await app.setTextarea(".composer textarea", "My own unsent draft");
    assert.equal(await browser.until(async () => (await read()).disabled), true);
    await browser.run('document.querySelector(".suggest-row").click()');
    assert.equal((await read()).draft, "My own unsent draft");

    await app.setTextarea(".composer textarea", "");
    assert.ok(await browser.until(async () => !(await read()).disabled));
    await browser.run('document.querySelector(".suggest-row").focus()');
    await browser.key("Enter", "Enter", 13, 0, "\r");
    assert.ok(await browser.until(async () => (await read()).draft.includes("notes I provide")));
    const picked = await read();
    assert.equal(picked.focussed, true);
    assert.equal(picked.sent, false);
    assert.equal(picked.active, false);
    assert.equal(picked.overflow, false);

    const edited = picked.draft + "\nMy synthetic meeting note.";
    await app.setTextarea(".composer textarea", edited);
    await app.go(1);
    // Only the fixture's initial tasks should exist. The starter must not create one.
    assert.equal(await browser.run('document.querySelectorAll(".task-card").length'), originalTasks);
    await app.go(0);
    assert.equal((await read()).draft, edited);
    assert.equal((await read()).sent, false);
    await app.go(1);
    assert.equal(await browser.run('document.querySelectorAll(".task-card").length'), originalTasks);
    assert.deepEqual(browser.takeLogs(), { consoleErrors: [], failedRequests: [] });
    console.log(`${theme} ${width}×${height}: editable, focussed, preserved, and not sent`);
  }
} finally {
  if (browser) await browser.close();
  server.stop();
}
