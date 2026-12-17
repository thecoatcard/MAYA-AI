import { describe, expect, it, vi } from "vitest";
import type { Transport } from "../transport.js";
import { createMarketplace, groupToolkits, MARKETPLACE_SYNC_MS, type Toolkit } from "./marketplaceCache.js";

const slack = { slug: "slack", name: "Slack", connected: true, isNoAuth: false };
const github = { slug: "github", name: "GitHub", connected: false, isNoAuth: false };
const news = { slug: "hackernews", name: "Hacker News", connected: false, isNoAuth: true };
const page = (items: Toolkit[], cursor: string | null = null) => ({ items, cursor });
const defer = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

function setup() {
  let now = 100;
  const request = vi.fn<(name: string, p?: unknown) => Promise<unknown>>();
  const store = createMarketplace({ request: request as Transport["request"] }, () => now);
  return { store, request, expire: (delay = MARKETPLACE_SYNC_MS) => { now += delay; } };
}

describe("Marketplace cache", () => {
  it("puts connected apps first and separates available apps from apps that need no account", () => {
    const noAuth = { ...news, connectionState: "no-auth" as const };
    const disconnected = { ...github, connectionState: "disconnected" as const };
    const pending = { ...slack, connectionState: "pending" as const };
    expect(groupToolkits([noAuth, github, slack, disconnected, pending, news])).toEqual({
      "no-auth": [noAuth], unknown: [github, news], connected: [slack], disconnected: [disconnected], pending: [pending],
    });
  });

  it("reuses search and its rows across unsubscribe/remount without refetching a fresh query", async () => {
    const { store, request } = setup();
    const off = store.subscribe(vi.fn());
    store.setDraft(" GitHub ");
    request.mockResolvedValueOnce(page([github]));
    await store.search(store.getSnapshot().draft);
    off();
    const remount = store.subscribe(vi.fn());
    await store.refresh();
    expect(store.getSnapshot()).toMatchObject({ draft: " GitHub ", query: "GitHub", result: { items: [github] } });
    expect(request).toHaveBeenCalledExactlyOnceWith("composio.toolkits", { search: "GitHub" });
    remount();
  });

  it("retains old rows and atomically updates status across loaded pages in a background recheck", async () => {
    const { store, request, expire } = setup();
    request.mockResolvedValueOnce(page([slack], "old")).mockResolvedValueOnce(page([github]));
    await store.refresh();
    await store.more();
    expire();
    const pending = defer<ReturnType<typeof page>>();
    request.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(page([{ ...github, connected: true }]));
    const recheck = store.refresh();
    expect(store.refresh()).toBe(recheck);
    expect(store.getSnapshot().result).toMatchObject({ items: [slack, github], pending: true });
    pending.resolve(page([slack], "new"));
    await recheck;
    expect(request).toHaveBeenLastCalledWith("composio.toolkits", { search: "", cursor: "new" });
    expect(store.getSnapshot().result).toMatchObject({ items: [slack, { ...github, connected: true }], pending: false, pages: 2 });
  });

  it("does not replace a newer search with a slower old search", async () => {
    const { store, request } = setup();
    const slow = defer<ReturnType<typeof page>>();
    request.mockReturnValueOnce(slow.promise).mockResolvedValueOnce(page([github]));
    const older = store.search("slack");
    await store.search("github");
    slow.resolve(page([slack]));
    await older;
    expect(store.getSnapshot()).toMatchObject({ query: "github", result: { items: [github] } });
  });

  it("keeps same-account cached rows on a network error, then stops displaying them on sign-out", async () => {
    const { store, request } = setup();
    request.mockResolvedValueOnce(page([slack])).mockRejectedValueOnce(new Error("Offline"))
      .mockRejectedValueOnce(new Error("Sign in to AiMagic to use connected apps."));
    await store.refresh();
    await store.refresh(true);
    expect(store.getSnapshot().result).toMatchObject({ items: [slack], error: "Offline", pending: false });
    await store.refresh(true);
    expect(store.getSnapshot().result.items).toEqual([]);
  });

  it("clears search, reviewed actions and pending results when the account scope changes", async () => {
    const { store, request } = setup();
    const catalog = defer<ReturnType<typeof page>>();
    const reviewed = defer<unknown[]>();
    request.mockReturnValueOnce(reviewed.promise).mockReturnValueOnce(catalog.promise);
    store.setDraft("slack");
    const reviews = store.refreshReviewed();
    const previous = store.search("slack");
    await Promise.resolve();
    store.clear();
    request.mockResolvedValueOnce(page([news]));
    const fresh = store.refresh();
    catalog.resolve(page([slack]));
    reviewed.resolve([{ tool: "SLACK_READ", trusted: true, version: "old" }]);
    await Promise.all([reviews, previous, fresh]);
    expect(store.getSnapshot()).toMatchObject({ draft: "", query: "", reviewed: [], result: { items: [news] } });
  });

  it("moves a disconnected app immediately without letting a pre-disconnect response revert it", async () => {
    const { store, request } = setup();
    request.mockResolvedValueOnce(page([slack]));
    await store.refresh();
    const old = defer<ReturnType<typeof page>>();
    request.mockReturnValueOnce(old.promise);
    const refresh = store.refresh(true);
    await Promise.resolve();
    store.disconnectResult(slack.slug);
    old.resolve(page([slack]));
    await refresh;
    expect(store.getSnapshot().result.items).toEqual([{ ...slack, connected: false, connectionState: "disconnected" }]);
  });

  it("expires an unfinished OAuth reminder even when the background request fails", async () => {
    const { store, request, expire } = setup();
    request.mockRejectedValueOnce(new Error("Offline"));
    store.startAuthorization(github.slug);
    expire(5 * 60_000);
    await store.refresh(false, 15_000);
    expect(store.getSnapshot().authorization).toBeNull();
  });

  it("clears the OAuth reminder after a background result shows the app connected", async () => {
    const { store, request } = setup();
    request.mockResolvedValueOnce(page([{ ...github, connected: true }]));
    store.startAuthorization(github.slug);
    await store.refresh();
    expect(store.getSnapshot().authorization).toBeNull();
  });
});
