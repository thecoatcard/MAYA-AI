import assert from "node:assert/strict";
import { findChrome, launchChrome, makeApp, startVite } from "./lib/cdp.mjs";

const vite = await startVite();
let cdp;
try {
  cdp = await launchChrome(findChrome());
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: `
    Object.defineProperty(navigator, "clipboard", { value: {
      writeText: async (text) => { window.__copiedMarkdownCode = text; },
    } });
  ` });
  const app = makeApp(cdp, vite.url);
  const wait = async (expr, note) => assert.ok(await cdp.until(() => cdp.run(expr), 18000), note);
  const md = ".turn-text .md";
  const node = (tail) => `document.querySelector(${JSON.stringify(md + " " + tail)})`;
  for (const [width, height, theme] of [[1280, 850, "coatcard-dark"], [360, 740, "coatcard-light"]]) {
    await app.configure({ width, height, theme, reducedMotion: true });
    await app.open();
    await app.sendChat("demo markdown");
    await wait(`!!${node("h2")}`, "answer appears while streaming");
    await cdp.run(`window.__initialHeading = ${node("h2")}`);
    await wait(`Boolean(${node(".md-codeblock.open code")})`, "open fenced code appears");
    assert.equal(await cdp.run(`!!${node(".md-codeblock.open .tok-k")}`), false);
    await wait(`!!${node(".md-codeblock:not(.open) .tok-k")} && !!${node('a[href="https://example.com/guide"]')}`, "complete response highlights fenced code and keeps links");
    assert.equal(await cdp.run(`${node("h2")} === window.__initialHeading`), true, "existing heading node survives streamed updates");
    assert.equal(await cdp.run(`(() => {
      const table = ${node(".md-table-wrap")}, code = ${node(".md-pre")};
      const answer = ${node("h2")}.parentElement.getBoundingClientRect();
      return [table, code].every((e) => e.tabIndex === 0 && e.getBoundingClientRect().right <= answer.right + 1);
    })()`), true, "tables and code stay inside the answer and can be focused");
    assert.equal(await app.clickText(md + " .md-code-btn", "Toggle line wrapping|Wrap"), true);
    assert.ok(await cdp.run(`!!${node(".md-pre.wrap")}`), "wrap toggle still works");
    assert.equal(await app.clickText(md + " .md-code-btn", "Copy code"), true);
    await wait(`window.__copiedMarkdownCode === ${node(".md-pre code")}.textContent`, "copy preserves original code text");
    assert.equal(await cdp.run(`${node('a[href="https://example.com/guide"]')}.rel`), "noreferrer noopener");
    const logs = cdp.takeLogs();
    assert.deepEqual(logs.consoleErrors, []);
    assert.deepEqual(logs.failedRequests, []);
  }
  console.log("Streamed Markdown: stable headings, code highlighting and copy, safe links, and compact keyboard-focusable scroll regions passed.");
} finally {
  await cdp?.close();
  vite.stop();
}
