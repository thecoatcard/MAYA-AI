import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { ConnectionsSection } from "./ConnectionsSection.js";

const fixture = vi.hoisted(() => ({
  slot: 0,
  state: new Map<number, unknown>(),
  logout: vi.fn(),
  liveStatus: vi.fn(),
  liveEnroll: vi.fn(),
  radios: [] as (() => void)[],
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
    return [fixture.state.has(slot) ? fixture.state.get(slot) : (typeof initial === "function" ? initial() : initial), (next: unknown) => fixture.state.set(slot, next)];
  },
}));
vi.mock("react/jsx-runtime", async (original) => {
  const runtime = await original<typeof import("react/jsx-runtime")>();
  return {
    ...runtime,
    jsx: (...args: Parameters<typeof runtime.jsx>) => {
      const [type, props] = args;
      const button = props as { children?: unknown; onClick?: () => void; name?: string; onChange?: () => void };
      if (type === "input" && button.name === "voice-transport" && button.onChange) fixture.radios.push(button.onChange);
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
      const button = props as { children?: unknown; onClick?: () => void; name?: string; onChange?: () => void };
      if (type === "input" && button.name === "voice-transport" && button.onChange) fixture.radios.push(button.onChange);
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
  getAuthApi: () => ({ logout: fixture.logout, liveStatus: fixture.liveStatus, liveEnroll: fixture.liveEnroll }),
}));
vi.mock("../../lib/secrets.js", async (original) => ({
  ...await original<typeof import("../../lib/secrets.js")>(),
  getSecretsApi: () => null,
}));
vi.mock("./ComposioSection.js", () => ({ ComposioSection: () => null }));

const render = () => {
  fixture.slot = 0;
  fixture.radios = [];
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

it("keeps Direct as the local default and lets a user select Native without enrolling", () => {
  fixture.state.clear();
  const webStorage = { getItem: vi.fn(() => null), setItem: vi.fn() };
  vi.stubGlobal("window", { localStorage: webStorage });
  try {
    const initial = render();
    expect(initial).toContain("Direct Gemini (existing configured key)");
    expect(initial).toContain("AiMagic Live (requires device enrollment)");
    expect(initial).not.toContain("Enable Live Voice");
    expect(fixture.radios).toHaveLength(2);
    fixture.radios[1]();
    expect(webStorage.setItem).toHaveBeenCalledWith("coatcard.voice.transport", "native");
    expect(fixture.liveEnroll).not.toHaveBeenCalled();
    const selected = render();
    expect(selected).toContain("AiMagic Live never falls back to Direct Gemini.");
    expect(fixture.liveEnroll).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
    fixture.state.clear();
  }
});
