import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { shortcutKeys } from "./components/ContextMenu.js";
import { createExclusive } from "./components/Popover.js";

const here = dirname(fileURLToPath(import.meta.url));
const read = (p: string) => readFileSync(join(here, p), "utf8");

/**
 * Regression for the delete-conversation dialog that was squeezed into the 280px side bar: a workbench zone uses `contain: layout`
 * and `overflow: hidden`, which re-anchors and clips any `position: fixed` descendant. Every overlay must therefore live in a
 * portal at the document root. (The measured version of this is scripts/check-layout.mjs.)
 */
describe("overlays are portalled to the document root", () => {
  it("zones really do clip and contain their children (the cause)", () => {
    expect(read("styles/workbench.css")).toMatch(/\.zone\s*\{[^}]*overflow:\s*hidden[^}]*contain:\s*layout/);
  });
  it("Portal renders through createPortal(document.body)", () => {
    const s = read("ui/Portal.tsx");
    expect(s).toMatch(/createPortal\(children, document\.body\)/);
  });
  it("ConfirmDialog is the shared Dialog: portal, alertdialog, modal, focus trap, Escape, focus return", () => {
    const c = read("components/ConfirmDialog.tsx");
    expect(c).toMatch(/<Dialog open /);
    expect(c).toMatch(/destructive=\{danger\}/); // danger -> destructive
    expect(c).toMatch(/onClose=\{onCancel\}/); // onCancel -> onClose
    expect(c).toMatch(/backdropDismiss/);
    expect(c).not.toMatch(/dlg-scrim/);
    const d = read("ui/Dialog.tsx");
    expect(d).toMatch(/<Portal>/);
    expect(d).toMatch(/dialogRole\(destructive\)/);
    expect(d).toMatch(/aria-modal="true"/);
    expect(d).toMatch(/useFocusTrap\(box, true/); // traps Tab, moves focus in, returns it on close
    expect(d).toMatch(/useInertOutside/);
    expect(d).toMatch(/e\.key === "Escape"/);
  });
  it("the dialog backdrop covers the whole window, centres its box and is flat (no blur)", () => {
    const css = read("styles/ui.css");
    expect(css).toMatch(/\.ui-scrim\s*\{[^}]*position:\s*fixed;[^}]*inset:\s*0;[^}]*place-items:\s*center/);
    expect(css).toMatch(/\.ui-scrim\s*\{[^}]*z-index:\s*var\(--z-modal\)/);
    expect(css).not.toMatch(/\.ui-scrim\s*\{[^}]*backdrop-filter/);
    expect(read("styles/features.css")).not.toMatch(/\.dlg|\.dlg-scrim/); // the legacy dialog rules are gone
  });
  it("Popover is portalled and fixed too (the ui-popover / ui-menu surface is position: fixed)", () => {
    const s = read("components/Popover.tsx");
    expect(s).toMatch(/<Portal>/);
    expect(s).toMatch(/Escape|useDismiss/);
    expect(read("styles/ui.css")).toMatch(/\.ui-popover, \.ui-menu \{ position: fixed/);
  });
  it("context menus, the image preview, status popovers and the mention menu keep their portals", () => {
    for (const f of ["components/ContextMenu.tsx", "components/StatusPopover.tsx", "components/MentionMenu.tsx"]) expect(read(f), f).toMatch(/<Portal>/);
    expect(read("components/Images.tsx")).toMatch(/<Dialog open /); // the image dialog is the shared Dialog (which is portalled)
  });
  it("no other component draws its own full-window fixed overlay outside a portal", () => {
    const comps = ["components/MessageList.tsx", "components/ChatView.tsx", "pages/TasksPage.tsx", "pages/SettingsPage.tsx", "workbench/views/ChatSideBar.tsx", "workbench/views/TasksSideBar.tsx"];
    for (const f of comps) expect(read(f), f).not.toMatch(/className="[^"]*dlg-scrim/);
  });
});

describe("Settings has one navigation and no Connections activity", () => {
  it("the page draws its own list only when the side bar is not the list", () => {
    const s = read("pages/SettingsPage.tsx");
    expect(s).toMatch(/navPlace\(/);
    expect(s).toMatch(/place === "page" && \(/);
  });
  it("Connections is not registered as an activity, view or page", () => {
    expect(read("workbench/ActivityBar.tsx")).not.toMatch(/id: "connections"/);
    expect(read("workbench/builtin.tsx")).not.toMatch(/"connections"/);
    expect(read("workbench/Workbench.tsx")).not.toMatch(/ConnectionsPage/);
    expect(read("lib/types.ts")).not.toMatch(/"connections"/);
  });
  it("the status bar deep link opens Settings > Connections", () => {
    expect(read("workbench/statusItems.tsx")).toMatch(/openSettingsSection\(wb, "connections"\)/);
  });
  it("the Voice status controls have a dedicated named setup shortcut, not enrollment", () => {
    const voice = read("workbench/statusItems.tsx").split("export function VoiceItem()")[1]!.split("export function ThemeItem()")[0]!;
    expect(voice).toMatch(/label="Open Live Voice setup"[^\n]*openSettingsSection\(wb, "voice"\)/);
    expect(voice).not.toMatch(/liveEnroll/);
    expect(read("workbench/views/InfoSideBars.tsx")).toMatch(/label: "App", ids: \[[^\]]*"voice"/);
  });
  it("secrets never touch localStorage", () => {
    for (const f of ["pages/settings/ConnectionsSection.tsx", "lib/secrets.ts", "lib/settings/secretsForm.ts", "mock/secretsMock.ts"]) expect(read(f), f).not.toMatch(/localStorage|sessionStorage/);
  });
});

describe("one transient overlay at a time", () => {
  it("claiming closes the previously open overlay and only that one", () => {
    const ex = createExclusive();
    const closed: string[] = [];
    const a = ex.claim(() => closed.push("a"));
    expect(ex.size()).toBe(1);
    const b = ex.claim(() => closed.push("b"));
    expect(closed).toEqual(["a"]);
    expect(ex.size()).toBe(1);
    b();
    expect(ex.size()).toBe(0);
    a(); // unregistering an already closed overlay is harmless
    expect(closed).toEqual(["a"]);
  });
  it("an overlay that unregistered itself is not closed by the next one", () => {
    const ex = createExclusive();
    const closed: string[] = [];
    const off = ex.claim(() => closed.push("a"));
    off();
    ex.claim(() => closed.push("b"));
    expect(closed).toEqual([]);
  });
});

describe("context menu shortcut labels", () => {
  it("splits a combo into one key per Kbd", () => {
    expect(shortcutKeys("Ctrl+Shift+N")).toEqual(["Ctrl", "Shift", "N"]);
    expect(shortcutKeys("Del")).toEqual(["Del"]);
    expect(shortcutKeys("current")).toEqual(["current"]);
    expect(shortcutKeys(" Ctrl + B ")).toEqual(["Ctrl", "B"]);
    expect(shortcutKeys("")).toEqual([]);
  });
});
