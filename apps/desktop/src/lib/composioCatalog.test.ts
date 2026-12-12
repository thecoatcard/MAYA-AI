import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  CATALOG_KEY,
  accountKey,
  clearUserCatalogCache,
  getUserCatalog,
  mergeToolkitPages,
  readCachedCatalog,
  setUserCatalog,
  setUserCatalogToolkitConnected,
  updateUserCatalogItems,
  writeCachedCatalogIfChanged,
} from "./composioCatalog.js";

describe("composioCatalog", () => {
  const store = new Map<string, string>();
  beforeEach(() => {
    store.clear();
    clearUserCatalogCache();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    });
  });

  it("never persists or restores user connection state in localStorage", () => {
    const wrote = writeCachedCatalogIfChanged([
      { slug: "github", name: "GitHub", isNoAuth: false, connected: true } as any,
    ]);
    expect(wrote).toBe(true);
    expect(store.get(CATALOG_KEY)).not.toContain("connected");

    const restored = readCachedCatalog();
    expect(restored).toEqual([{ slug: "github", name: "GitHub", logo: undefined, isNoAuth: false, connected: null }]);
  });

  it("handles corrupt localStorage and deduplicates catalog entries", () => {
    store.set(CATALOG_KEY, "{not-valid-json");
    expect(readCachedCatalog()).toEqual([]);

    expect(writeCachedCatalogIfChanged([
      { slug: "github", name: "GitHub", isNoAuth: false, logo: "" },
      { slug: "github", name: "GitHub Dup", isNoAuth: true },
      { slug: "slack", name: "Slack", isNoAuth: false, logo: "https://example.com/slack.png" },
    ])).toBe(true);

    expect(readCachedCatalog()).toEqual([
      { slug: "github", name: "GitHub", logo: undefined, isNoAuth: false, connected: null },
      { slug: "slack", name: "Slack", logo: "https://example.com/slack.png", isNoAuth: false, connected: null },
    ]);
  });

  it("updates localStorage only when catalog entries change", () => {
    expect(writeCachedCatalogIfChanged([{ slug: "github", name: "GitHub", isNoAuth: false }])).toBe(true);
    expect(writeCachedCatalogIfChanged([{ slug: "github", name: "GitHub", isNoAuth: false }])).toBe(false);
    expect(writeCachedCatalogIfChanged([
      { slug: "github", name: "GitHub", isNoAuth: false },
      { slug: "slack", name: "Slack", isNoAuth: false },
    ])).toBe(true);
  });

  it("isolates in-memory connection state per signed-in user and clears on logout", () => {
    const alice = accountKey("Alice@example.com", "https://aimagicbackend.onrender.com/");
    const bob = accountKey("bob@example.com", "https://aimagicbackend.onrender.com");

    expect(accountKey("", "https://aimagicbackend.onrender.com")).toBe("");
    expect(accountKey(null, "https://aimagicbackend.onrender.com")).toBe("");

    setUserCatalog(alice, [{ slug: "github", name: "GitHub", isNoAuth: false, connected: true }]);
    const aliceCatalog = getUserCatalog(alice);
    expect(aliceCatalog?.[0]?.connected).toBe(true);
    expect(getUserCatalog(bob)).toBeNull();
    expect(getUserCatalog("")).toBeNull();

    // Mutating returned array does not corrupt cached state.
    aliceCatalog![0]!.connected = false;
    expect(getUserCatalog(alice)?.[0]?.connected).toBe(true);

    setUserCatalog(bob, [{ slug: "github", name: "GitHub", isNoAuth: false, connected: false }]);
    expect(getUserCatalog(alice)).toBeNull();
    expect(getUserCatalog(bob)?.[0]?.connected).toBe(false);

    clearUserCatalogCache();
    expect(getUserCatalog(bob)).toBeNull();
  });

  it("merges cursor pages without duplicate slugs and updates overlapping entries", () => {
    const page1 = [
      { slug: "github", name: "GitHub", isNoAuth: false, connected: false },
      { slug: "slack", name: "Slack", isNoAuth: false, connected: true },
    ];
    const page2 = [
      { slug: "slack", name: "Slack", isNoAuth: false, connected: false },
      { slug: "notion", name: "Notion", isNoAuth: false, connected: true },
    ];

    expect(mergeToolkitPages(page1, page2)).toEqual([
      { slug: "github", name: "GitHub", isNoAuth: false, connected: false },
      { slug: "slack", name: "Slack", isNoAuth: false, connected: false },
      { slug: "notion", name: "Notion", isNoAuth: false, connected: true },
    ]);
  });

  it("patches in-memory connection state for search updates and disconnects without writing to localStorage", () => {
    const alice = accountKey("alice@example.com", "https://aimagicbackend.onrender.com");
    const bob = accountKey("bob@example.com", "https://aimagicbackend.onrender.com");

    setUserCatalog(alice, [
      { slug: "github", name: "GitHub", isNoAuth: false, connected: false },
      { slug: "slack", name: "Slack", isNoAuth: false, connected: true },
    ]);

    updateUserCatalogItems(alice, [
      { slug: "github", name: "GitHub", isNoAuth: false, connected: true },
    ]);
    // Ignored for non-active account.
    updateUserCatalogItems(bob, [
      { slug: "slack", name: "Slack", isNoAuth: false, connected: false },
    ]);

    expect(getUserCatalog(alice)).toEqual([
      { slug: "github", name: "GitHub", isNoAuth: false, connected: true },
      { slug: "slack", name: "Slack", isNoAuth: false, connected: true },
    ]);

    setUserCatalogToolkitConnected(alice, "slack", false);
    expect(getUserCatalog(alice)?.find((i) => i.slug === "slack")?.connected).toBe(false);
    expect(store.get(CATALOG_KEY)).toBeUndefined();
  });
});
