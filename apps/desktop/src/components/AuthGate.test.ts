import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { AuthGate } from "./AuthGate.js";

it("keeps the frameless window controls available before authentication completes", () => {
  const auth = { status: vi.fn(), requestOtp: vi.fn(), verifyOtp: vi.fn(), logout: vi.fn() };
  vi.stubGlobal("window", { coatcard: { auth, win: {} } });
  try {
    const html = renderToStaticMarkup(createElement(AuthGate, { children: "private workbench" }));
    expect(html).not.toContain("private workbench");
    for (const label of ["Minimize", "Maximize", "Close"]) expect(html).toContain(`aria-label="${label}"`);
  } finally { vi.unstubAllGlobals(); }
});
