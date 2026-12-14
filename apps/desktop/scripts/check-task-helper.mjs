import assert from "node:assert/strict";
import { findChrome, launchChrome, makeApp, startVite } from "./lib/cdp.mjs";

const vite = await startVite();
let cdp;
try {
  cdp = await launchChrome(findChrome(process.argv[2]));
  const app = makeApp(cdp, vite.url);
  await app.configure({ width: 900, height: 800 });
  await app.open();
  await cdp.run(`document.querySelector('.ab-item[data-activity=tasks]').click()`);
  assert.ok(await cdp.until(() => cdp.run(`!!document.querySelector('.task-composer details')`)));
  await cdp.run(`document.querySelector('.task-composer details summary').click()`);
  const status = () => cdp.run(`document.querySelector('.task-composer details [role=status]').textContent`);
  const fill = async (text) => {
    await cdp.run(`(() => { const input = document.querySelector('.task-composer details input');
      input.focus(); input.select(); })()`);
    await cdp.send("Input.insertText", { text });
  };
  const taskCount = () => cdp.run(`document.querySelectorAll('.task-list .task-card').length`);
  const before = await taskCount();
  await fill("skill:pdf-summarizer");
  await cdp.key("Enter", "Enter", 13);
  assert.ok(await cdp.until(async () => /enabled user skill.*manual use.*No helper has been assigned or run/.test(await status())));
  const button = (text) => cdp.run(`[...document.querySelectorAll('.task-composer details button')].find(b => b.textContent === ${JSON.stringify(text)}).click()`);
  const note = () => cdp.run(`[...document.querySelectorAll('.task-composer details [role=status]')].find(el => el.textContent.startsWith('Draft note:'))?.textContent || ''`);
  await button("Add draft note");
  assert.ok(await cdp.until(async () => /Draft note: pdf-summarizer.*not sent or run/.test(await note())));
  await fill("agent:release-writer");
  await cdp.run(`document.querySelector('.task-composer details button').click()`);
  assert.ok(await cdp.until(async () => /No eligible exact match.*Extensions.*Agents/.test(await status())));
  assert.match(await note(), /Draft note: pdf-summarizer/);
  await button("Remove draft note");
  assert.equal(await note(), "");
  assert.equal(await taskCount(), before);
  assert.equal(await cdp.run(`document.querySelector('#task-prompt').value`), "");
  assert.deepEqual(cdp.takeLogs().consoleErrors, []);
  console.log("Task helper preview: 9 browser checks passed (mock app only)");
} finally { await cdp?.close(); vite.stop(); }
