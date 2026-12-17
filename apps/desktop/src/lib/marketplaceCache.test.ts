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

  it("marks the reviewed connection unknown until refresh without letting an older response revert it", async () => {
    const { store, request } = setup();
    request.mockResolvedValueOnce(page([slack]));
    await store.refresh();
    const old = defer<ReturnType<typeof page>>();
    request.mockReturnValueOnce(old.promise);
    const refresh = store.refresh(true);
    await Promise.resolve();
    store.disconnectResult(slack.slug, "removed-confirmed-connection");
    old.resolve(page([slack]));
    await refresh;
    expect(store.getSnapshot().result.items).toEqual([{ ...slack, connected: false, connectionState: "unknown", disconnectMarker: undefined }]);
  });

  it("CA06 checks the initiating toolkit independently of search and stops after exact proof", async () => {
    const { store, request, expire } = setup();
    const oldCatalogue = defer<ReturnType<typeof page>>();
    request.mockResolvedValueOnce(page([{ ...github, connectionState: "disconnected" }]))
      .mockReturnValueOnce(oldCatalogue.promise)
      .mockResolvedValueOnce({ status: "connected" });
    await store.search("GitHub");
    store.startAuthorization(github.slug);
    const search = store.search("Slack");
    await Promise.resolve();
    await store.pollAuthorization();
    oldCatalogue.resolve(page([{ ...github, connectionState: "disconnected" }]));
    await search;
    expect(request).toHaveBeenLastCalledWith("composio.toolkit-status", { toolkit: "github" }, 10_000);
    expect(store.getSnapshot()).toMatchObject({ query: "Slack", authorization: null, authorizationNotice: "Connection confirmed." });
    expire();
    await store.pollAuthorization();
    expect(request).toHaveBeenCalledTimes(3);
    request.mockResolvedValueOnce(page([{ ...github, connectionState: "connected" }]));
    await store.search("GitHub");
    expect(store.getSnapshot().result.items[0]?.connectionState).toBe("connected");
  });

  it("CA06 coalesces reads and ignores late proof after cancellation, replacement and scope change", async () => {
    const { store, request, expire } = setup();
    for (const invalidate of [() => store.cancelAuthorization(), () => store.startAuthorization("gmail"), () => store.clear(), () => expire(300_000)]) {
      const proof = defer<{ status: string }>();
      request.mockReturnValueOnce(proof.promise);
      store.startAuthorization("github");
      const pending = store.pollAuthorization();
      await Promise.resolve();
      expect(store.pollAuthorization(true)).toBe(pending);
      invalidate();
      proof.resolve({ status: "connected" });
      await pending;
      expect(store.getSnapshot().authorizationNotice).not.toBe("Connection confirmed.");
    }
    expect(request).toHaveBeenCalledTimes(4);
    expect(store.getSnapshot().authorizationNotice).toMatch(/expired/);
  });

  it("CA06 expires a pending automatic watcher and throttles failures and unconfirmed checks", async () => {
    const { store, request, expire } = setup();
    request.mockRejectedValueOnce(new Error("Offline")).mockResolvedValueOnce({ status: "disconnected" });
    store.startAuthorization(github.slug);
    await store.pollAuthorization();
    await store.pollAuthorization();
    expect(request).toHaveBeenCalledTimes(1);
    expire(15_000);
    await store.pollAuthorization();
    expect(store.getSnapshot().authorization?.slug).toBe(github.slug);
    expire(300_000);
    await store.pollAuthorization();
    expect(store.getSnapshot().authorization).toBeNull();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("CA06 watches a generic initiating toolkit and can manually verify complete exact catalogue evidence", async () => {
    const { store, request } = setup();
    store.startAuthorization("slack");
    request.mockResolvedValueOnce({ status: "unknown" });
    await store.pollAuthorization();
    expect(request).toHaveBeenCalledExactlyOnceWith("composio.toolkit-status", { toolkit: "slack" }, 10_000);
    request.mockResolvedValueOnce(page([slack], "next")).mockResolvedValueOnce(page([slack]));
    await store.pollAuthorization(true);
    expect(store.getSnapshot().authorizationNotice).toMatch(/not confirmed/);
    expect(store.getSnapshot().authorization?.slug).toBe("slack");
    await store.pollAuthorization(true);
    expect(request).toHaveBeenLastCalledWith("composio.toolkits", { search: "slack" }, 10_000);
    expect(store.getSnapshot().authorizationNotice).toBe("Connection confirmed.");
  });
  it("CA05 reserves before dispatch and preserves ambiguity through cancel and timeout, without another POST", async () => {
    const { store, request, expire } = setup();
    const first = store.claimAuthorization("slack", "Slack")!;
    expect(store.claimAuthorization("slack", "Slack")).toBeNull();
    expect(store.getSnapshot().attempts[0]).toMatchObject({ slug: "slack", stage: "requesting" });
    first.failed(false);
    expect(store.getSnapshot().attempts[0]).toMatchObject({ stage: "uncertain" });
    request.mockResolvedValueOnce(page([]));
    await store.checkAuthorization("slack");
    store.cancelAuthorization();
    expire(400_000);
    expect(store.claimAuthorization("slack", "Slack")).toBeNull();
    expect(store.getSnapshot().attempts[0]?.stage).toBe("uncertain");
    expect(request).toHaveBeenCalledExactlyOnceWith("composio.toolkits", { search: "slack" }, 10_000);
  });

  it("CA05 permits a new attempt only after a pre-send refusal or scope reset and never revives old links", async () => {
    const { store } = setup();
    store.claimAuthorization("github", "GitHub")!.failed(true);
    const second = store.claimAuthorization("github", "GitHub")!;
    store.clear();
    expect(second.link("https://fixture.test/old")).toBe(false);
    second.failed(false);
    expect(store.getSnapshot().attempts).toEqual([]);
    expect(store.claimAuthorization("github", "GitHub")).not.toBeNull();
  });

  it("CA05 keeps a verified link through stop and only accepts positive exact confirmation on manual recovery", async () => {
    const { store, request } = setup();
    const url = "https://fixture.test/authorization";
    store.claimAuthorization("gmail", "Gmail")!.link(url);
    store.cancelAuthorization();
    expect(store.getSnapshot().attempts[0]?.url).toBe(url);
    expect(store.claimAuthorization("gmail", "Gmail")).toBeNull();
    request.mockResolvedValueOnce({ status: "connected" });
    await store.checkAuthorization("gmail");
    expect(store.getSnapshot().attempts).toEqual([]);
    expect(store.getSnapshot().authorizationNotice).toBe("Connection confirmed.");
    expect(request).toHaveBeenCalledExactlyOnceWith("composio.toolkit-status", { toolkit: "gmail" }, 10_000);
  });

  it("CA05 keeps the no-replay guard through a local service interruption and ignores the old receipt", () => {
    const { store } = setup();
    const first = store.claimAuthorization("github", "GitHub")!;
    store.transportInterrupted();
    expect(first.link("https://fixture.test/late")).toBe(false);
    expect(store.getSnapshot().attempts).toEqual([{ slug: "github", name: "GitHub", stage: "uncertain" }]);
    expect(store.claimAuthorization("github", "GitHub")).toBeNull();
  });
});
