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
  assert.ok(await cdp.until(() => cdp.run(`!![...document.querySelectorAll("button")].find(e => e.textContent.trim() === "Add a skill")`)));
  await cdp.run(`document.querySelectorAll(".vrow").forEach(el => { if (/^agents/i.test(el.textContent.trim())) el.click() })`);
  assert.ok(await cdp.until(() => cdp.run(`(() => { const button = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "New agent"); if (!button) return false; button.focus(); button.click(); return true; })()`)));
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
  const onScreen = (cls, action, scroll = false) => cdp.run(`(() => {
    const dialog = document.querySelector(${JSON.stringify(cls)});
    const footer = dialog?.querySelector(".ui-dialog__foot");
    const body = dialog?.querySelector(".ui-dialog__body");
    const button = [...(footer?.querySelectorAll("button") ?? [])].find(b => b.textContent.trim() === ${JSON.stringify(action)});
    if (!button) return false;
    if (${scroll}) body.scrollTop = body.scrollHeight;
    const box = dialog.getBoundingClientRect();
    const target = button.getBoundingClientRect();
    return box.top >= 0 && box.bottom <= innerHeight && box.left >= 0 && box.right <= innerWidth &&
      target.height > 0 && target.top >= 0 && target.bottom <= innerHeight &&
      document.elementFromPoint(target.left + target.width / 2, target.top + target.height / 2)?.closest("button") === button;
  })()`);
  assert.ok(await onScreen(form, "Save disabled", true), "save stays visible after scrolling to the end");
  await cdp.key("Escape", "Escape", 27);
  assert.ok(await cdp.until(() => cdp.run(`!document.querySelector(".ext-agent-dialog") && document.activeElement?.textContent.trim() === "New agent"`)), "Escape closes and restores focus");
  await app.configure({ width: 360, height: 480, theme: "coatcard-light" });
  await app.open();
  await app.go(4);
  assert.ok(await cdp.until(() => app.clickText("button", "^\\s*Add a skill\\s*$")));
  assert.ok(await onScreen(".ext-managed-dialog", "Done"), "add skill help action is visible");
  assert.ok(await app.clickText(".ext-managed-dialog button", "^\\s*Done\\s*$"));
  assert.ok(await cdp.until(() => cdp.run(`!!document.querySelector('[aria-label="Review and enable release-notes"]')`)));
  await cdp.run(`document.querySelector('[aria-label="Review and enable release-notes"]').click()`);
  assert.ok(await cdp.until(() => onScreen(".ext-managed-dialog", "Approve & enable", true)), "skill review approval is visible and clickable");
  assert.ok(await app.clickText(".ext-managed-dialog button", "^\\s*Approve & enable\\s*$"));
  const switchOn = (label) => cdp.run(`[...document.querySelectorAll('[role="switch"][aria-checked="true"]')].some(e => document.getElementById(e.getAttribute("aria-labelledby"))?.textContent === ${JSON.stringify(label)})`);
  assert.ok(await cdp.until(() => switchOn("Disable release-notes")), "the explicit action enables the mock skill");
  await cdp.run(`document.querySelectorAll(".vrow").forEach(el => { if (/^agents/i.test(el.textContent.trim())) el.click() })`);
  assert.ok(await cdp.until(() => app.clickText("button", "^\\s*New agent")));
  assert.ok(await onScreen(form, "Save disabled"), "agent create form fits the compact viewport before scrolling");
  assert.ok(await onScreen(form, "Save disabled", true), "agent save button stays in viewport after scrolling");
  assert.ok(await app.clickText(form + " button", "^\\s*Save disabled\\s*$"));
  assert.ok(await cdp.until(() => cdp.run(`!!document.querySelector(".ui-dialog__foot [role=alert]")`)), "validation stays beside the button");
  await app.setTextarea(form + " .ext-gen textarea", "Read fixture notes and list questions.");
  assert.ok(await app.clickText(form + " button", "Fill draft locally"));
  await cdp.run(`(() => {
    const input = document.querySelector(".ext-agent-dialog input[placeholder='code-reviewer']");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "dialog-fixture");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  assert.ok(await app.clickText(form + " button", "^\\s*Save disabled\\s*$"));
  assert.ok(await cdp.until(() => cdp.run(`!document.querySelector(".ext-agent-dialog")`)), "sticky footer submits the form");
  assert.ok(await cdp.until(() => cdp.run(`!!document.querySelector('[aria-label="Review and enable dialog-fixture"]')`)), "new project agent stays disabled");
  await cdp.run(`document.querySelector('[aria-label="Review and enable dialog-fixture"]').click()`);
  assert.ok(await cdp.until(() => onScreen(".ext-managed-dialog", "Approve & enable", true)), "agent review approval stays visible");
  assert.ok(await app.clickText(".ext-managed-dialog button", "^\\s*Approve & enable\\s*$"));
  assert.ok(await cdp.until(() => switchOn("Disable dialog-fixture")), "the explicit action enables the mock agent");
  assert.deepEqual(cdp.takeLogs().consoleErrors, []);
  console.log("Extension dialog positioning, actions, focus and synthetic agent creation passed");
} finally { await cdp?.close(); vite.stop(); }
