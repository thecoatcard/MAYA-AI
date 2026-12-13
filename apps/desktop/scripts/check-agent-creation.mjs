import assert from "node:assert/strict";
import { findChrome, launchChrome, makeApp, startVite } from "./lib/cdp.mjs";

const vite = await startVite();
let cdp;
try {
  cdp = await launchChrome(findChrome(process.argv[2]));
  const app = makeApp(cdp, vite.url);
  await app.configure({ width: 1100, height: 850 });
  await app.open();
  await app.go(4);
  assert.ok(await cdp.until(() => cdp.run(`!![...document.querySelectorAll("summary")].find(e => e.textContent.includes("Add or use a project skill"))`)));
  await cdp.run(`document.querySelectorAll(".vrow").forEach(el => { if (/^agents/i.test(el.textContent.trim())) el.click() })`);
  assert.ok(await cdp.until(() => app.clickText("button", "^\\s*New agent")));
  const form = ".ext-agent-dialog";
  assert.ok(await cdp.until(() => cdp.run(`!!document.querySelector(".ext-agent-dialog .ext-form")`)));
  assert.ok((await cdp.run(`document.querySelector(".ext-agent-dialog .ext-preview").textContent`)).includes("Default read-only built-in tools"));
  await app.setTextarea(form + " .ext-gen textarea", "Read fixture notes and list unresolved questions.");
  assert.ok(await app.clickText(form + " button", "Fill draft locally"));
  assert.equal(await cdp.run(`document.querySelector(".ext-agent-dialog .ext-prompt").value`), "Read fixture notes and list unresolved questions.");
  await app.setTextarea(form + " .ext-prompt", "Keep my own edited instructions.");
  assert.ok(await app.clickText(form + " button", "Draft with AI"));
  assert.ok(await cdp.until(() => cdp.run(`!![...document.querySelectorAll(".ext-agent-dialog button")].find(e => !e.disabled && e.textContent.includes("Draft with AI"))`)));
  assert.equal(await cdp.run(`document.querySelector(".ext-agent-dialog .ext-prompt").value`), "Keep my own edited instructions.");
  assert.equal(await cdp.run(`document.querySelector(".ext-agent-dialog select").value`), "plan");
  assert.equal(await cdp.run(`document.querySelectorAll(".ext-agent-dialog .ext-tool-opt input:checked").length`), 0);
  assert.equal(await cdp.run(`document.querySelector(".ext-agent-dialog button[type=submit]").textContent`), "Save disabled");
  assert.deepEqual(cdp.takeLogs().consoleErrors, []);
  console.log("Agent creation: 13 browser assertions passed (synthetic model and catalogs)");
} finally { await cdp?.close(); vite.stop(); }
