// Windows/Chrome renderer regression against the in-memory marketplace, never a real account.
import assert from "node:assert/strict";
import { findChrome, launchChrome, makeApp, startVite } from "./lib/cdp.mjs";

const settingsSection = (id) => {
  const side = document.querySelector('.sb-view[data-view="settings"] [data-key="' + id + '"]');
  if (side?.getClientRects().length) { side.click(); return; }
  const select = document.querySelector("#settings-section-select");
  if (select?.getClientRects().length) {
    select.value = id;
    select.dispatchEvent(new Event("change", { bubbles: true }));
    return;
  }
  const nav = document.querySelector('.set-nav [data-section="' + id + '"]');
  if (!nav) throw new Error("Settings section unavailable: " + id);
  nav.click();
};
const read = () => {
  const sections = [...document.querySelectorAll(".marketplace-section")];
  return {
    sections: sections.map((section) => [...section.querySelectorAll("h4,h5")].map((heading) => heading.childNodes[0]?.textContent)),
    connected: !!document.querySelector('[aria-label="Disconnect Slack"]'),
    available: !!document.querySelector('[aria-label="Connect Slack"]'),
    search: document.querySelector('[aria-label="Search connected apps"]')?.value,
    loading: document.querySelector(".set-group")?.textContent.includes("Loading apps."),
    refreshing: [...document.querySelectorAll("button")].find((btn) => btn.textContent === "Refresh connections")?.disabled,
    noOverflow: sections.every((section) => section.scrollWidth <= section.clientWidth + 1),
  };
};
const search = (value) => {
  const box = document.querySelector('[aria-label="Search connected apps"]');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(box, value);
  box.dispatchEvent(new Event("input", { bubbles: true }));
  return true;
};
const clickLabel = (label) => {
  const button = [...document.querySelectorAll("button")].find((btn) => btn.textContent.trim() === label);
  if (!button) throw new Error("Button not found: " + label);
  button.click();
};

const vite = await startVite();
let cdp;
try {
  cdp = await launchChrome(findChrome());
  const app = makeApp(cdp, vite.url);
  const run = (fn, ...args) => cdp.run("(" + fn.toString() + ")(..." + JSON.stringify(args) + ")");
  const wait = async (test, description) => assert.ok(await cdp.until(async () => test(await run(read)), 5000), description);
  for (const [width, height, theme] of [[1280, 900, "coatcard-dark"], [420, 850, "coatcard-light"]]) {
    await app.configure({ width, height, theme });
    await app.open("qaScene=marketplace-sync");
    await app.go(6);
    await run(settingsSection, "connections");
    await wait((s) => s.connected, "mock catalog initially shows connected Slack");
    const start = await run(read);
    assert.deepEqual(start.sections, [["Connected apps", "Slack"], ["Available apps", "GitHub"], ["No account required", "Hacker News"]]);
    assert.ok(start.noOverflow, "group layout does not overflow");
    await run(settingsSection, "general");
    await cdp.until(() => cdp.run("!document.querySelector('.marketplace-section')"));
    await run(settingsSection, "connections");
    await wait((s) => s.connected && !s.loading && !s.refreshing, "cached groups appear again without another fetch");
    await run(clickLabel, "Refresh connections");
    await wait((s) => s.connected && s.refreshing && !s.loading, "connected row remains mounted during delayed sync");
    await wait((s) => s.available && !s.connected && !s.refreshing, "completed sync moves Slack to its new group");
    await run(search, "GitHub");
    await run(clickLabel, "Search apps");
    await wait((s) => s.sections.some((group) => group[1] === "GitHub") && s.sections.length === 2, "search filters groups");
    await run(settingsSection, "general");
    await cdp.until(() => cdp.run("!document.querySelector('.marketplace-section')"));
    await run(settingsSection, "connections");
    await wait((s) => s.search === "GitHub" && s.sections.length === 2 && !s.refreshing, "search field and results survive navigation");
    console.log("Marketplace grouping, stale-while-revalidate, search and return passed at", width, theme);
  }
  const logs = cdp.takeLogs();
  assert.deepEqual(logs.consoleErrors, []);
  assert.deepEqual(logs.failedRequests, []);
} finally {
  await cdp?.close();
  vite.stop();
}
