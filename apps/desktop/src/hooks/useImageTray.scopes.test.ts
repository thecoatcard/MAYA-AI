import { beforeEach, expect, it, vi } from "vitest";
const hook = vi.hoisted(() => ({ index: 0, slots: [] as any[], encode: vi.fn(), cleanup: undefined as (() => void) | undefined }));
vi.mock("react", () => ({
  useReducer: (_: unknown, n: number) => [n, () => {}],
  useRef: (value: unknown) => hook.slots[hook.index++] ?? (hook.slots[hook.index - 1] = { current: value }),
  useCallback: (fn: unknown) => fn,
  useEffect: (fn: () => () => void) => { hook.cleanup ??= fn(); },
}));
vi.mock("../lib/images.js", async importOriginal => ({
  ...await importOriginal<typeof import("../lib/images.js")>(),
  encodeImage: hook.encode,
}));
import { useImageTray } from "./useImageTray.js";
const tray = (scope: string) => { hook.index = 0; return useImageTray({ scope }); };
beforeEach(() => { hook.cleanup?.(); hook.cleanup = undefined; hook.slots = []; hook.encode.mockReset(); });
const fixture = new File(["fixture"], "fixture.png", { type: "image/png" });
const image = () => ({ mime: "image/png", bytes: 7, dataBase64: "Zml4dHVyZQ==", blob: fixture });

it("stores delayed image only in its original conversation, never the currently selected one", async () => {
  let finish!: (v: ReturnType<typeof image>) => void;
  hook.encode.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const pending = tray("A").add([fixture]);
  expect(tray("A").isBusy()).toBe(true);
  expect(tray("B").isBusy()).toBe(false);
  finish(image());
  await pending;
  expect(tray("B").items).toEqual([]);
  expect(tray("A").items.map(x => x.name)).toEqual(["fixture.png"]);
});

it("does not revive old image after clearing or unmounting the tray", async () => {
  let finish!: (v: ReturnType<typeof image>) => void;
  hook.encode.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const pending = tray("A").add([fixture]);
  tray("A").clear();
  finish(image());
  await pending;
  expect(tray("A").items).toEqual([]);
  const exiting = tray("A").add([fixture]);
  hook.cleanup?.();
  finish(image());
  await exiting;
  expect(tray("A").items).toEqual([]);
});
