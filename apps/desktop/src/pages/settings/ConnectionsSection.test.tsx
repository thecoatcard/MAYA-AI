import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { ConnectionsSection } from "./ConnectionsSection.js";

const fixture = vi.hoisted(() => ({
  slot: 0,
  state: new Map<number, unknown>(),
  logout: vi.fn(),
  reload: vi.fn(),
  click: undefined as (() => void) | undefined,
}));

vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: (initial: unknown) => {
    const slot = fixture.slot++;
    // Seed the existing account card as signed in without running Electron effects.
    if (slot === 6 && !fixture.state.has(slot)) {
      fixture.state.set(slot, { authenticated: true, email: "fixture@example.test", quota: null });
    }
    return [fixture.state.has(slot) ? fixture.state.get(slot) : initial, (next: unknown) => fixture.state.set(slot, next)];
  },
}));
vi.mock("react/jsx-runtime", async (original) => {
  const runtime = await original<typeof import("react/jsx-runtime")>();
  return {
    ...runtime,
    jsx: (...args: Parameters<typeof runtime.jsx>) => {
      const [type, props] = args;
      const button = props as { children?: unknown; onClick?: () => void };
      if (type === "button" && button.children === "Log out") fixture.click = button.onClick;
      return runtime.jsx(...args);
    },
  };
});
vi.mock("react/jsx-dev-runtime", async (original) => {
  const runtime = await original<typeof import("react/jsx-dev-runtime")>();
  return {
    ...runtime,
    jsxDEV: (...args: Parameters<typeof runtime.jsxDEV>) => {
      const [type, props] = args;
      const button = props as { children?: unknown; onClick?: () => void };
      if (type === "button" && button.children === "Log out") fixture.click = button.onClick;
      return runtime.jsxDEV(...args);
    },
  };
});
vi.mock("../../hooks/useTransport.js", () => ({
  useTransport: () => ({}),
  useEvent: () => {},
  useRequest: () => ({ data: [], reload: fixture.reload }),
}));
vi.mock("../../lib/auth.js", async (original) => ({
  ...await original<typeof import("../../lib/auth.js")>(),
  getAuthApi: () => ({ logout: fixture.logout }),
}));
vi.mock("../../lib/secrets.js", async (original) => ({
  ...await original<typeof import("../../lib/secrets.js")>(),
  getSecretsApi: () => null,
}));
vi.mock("./ComposioSection.js", () => ({ ComposioSection: () => null }));

const render = () => {
  fixture.slot = 0;
  return renderToStaticMarkup(createElement(ConnectionsSection));
};

it("shows a recoverable error and retains the session when logout fails", async () => {
  fixture.logout.mockResolvedValue({ ok: false, error: "Could not finish signing out on this device. Try again." });
  expect(render()).toContain("fixture@example.test");
  expect(fixture.click).toBeTypeOf("function");
  fixture.click!();
  await Promise.resolve();
  const markup = render();
  expect(markup).toContain("Could not finish signing out on this device. Try again.");
  expect(markup).toContain("fixture@example.test");
  expect(markup).not.toContain("Signed out.");
  expect(fixture.reload).not.toHaveBeenCalled();
});
