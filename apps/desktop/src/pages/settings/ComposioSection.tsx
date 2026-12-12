import { useEffect, useRef, useState } from "react";
import { useTransport } from "../../hooks/useTransport.js";
import { getAuthApi, type AuthSession } from "../../lib/auth.js";
import {
  accountKey,
  clearUserCatalogCache,
  getUserCatalog,
  mergeToolkitPages,
  readCachedCatalog,
  setUserCatalog,
  setUserCatalogToolkitConnected,
  updateUserCatalogItems,
  writeCachedCatalogIfChanged,
  type ToolkitItem as Toolkit,
} from "../../lib/composioCatalog.js";
import { Group } from "./ui.js";

interface Page { items: Toolkit[]; cursor: string | null; totalPages: number }
interface Reviewed { tool: string; version: string; trusted: boolean }

function isHttpsUrl(value: string | undefined): value is string {
  if (!value) return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

function ToolkitLogo({ slug, name }: Toolkit) {
  const [failed, setFailed] = useState(false);
  return <span className="marketplace-logo" aria-hidden="true">
    {failed ? name.trim().charAt(0).toUpperCase() : (
      <img src={`https://logos.composio.dev/api/${encodeURIComponent(slug)}`}
        alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer"
        onError={() => setFailed(true)} />
    )}
  </span>;
}

export function ComposioSection() {
  const transport = useTransport();
  const [search, setSearch] = useState("");
  const [items, setItems] = useState<Toolkit[]>(readCachedCatalog);
  const [activeSearch, setActiveSearch] = useState("");
  const [cursor, setCursor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [authorizationOpened, setAuthorizationOpened] = useState(false);
  const [loaded, setLoaded] = useState(() => items.length > 0);
  const [reviewed, setReviewed] = useState<Reviewed[]>([]);

  const mountedRef = useRef(true);
  const userKeyRef = useRef("");
  const activeSearchRef = useRef("");
  const itemsRef = useRef<Toolkit[]>(items);
  const requestSeqRef = useRef(0);

  const commitItems = (nextItems: Toolkit[]) => {
    itemsRef.current = nextItems;
    setItems(nextItems);
  };

  const refreshReviewed = async (seq?: number, reqKey?: string) => {
    try {
      const next = await transport.request<Reviewed[]>("composio.reviewed");
      if (!mountedRef.current) return;
      if (seq !== undefined && (seq !== requestSeqRef.current || reqKey !== userKeyRef.current)) return;
      if (Array.isArray(next)) setReviewed(next);
    } catch {
      // Keep prior reviewed list on transient read failure during background load.
    }
  };

  const load = async (query: string, next?: string, activeKey = userKeyRef.current) => {
    const seq = ++requestSeqRef.current;
    const reqKey = activeKey;
    setBusy(true);
    setError("");
    try {
      const page = await transport.request<Page>("composio.toolkits", { search: query, ...(next ? { cursor: next } : {}) }, 25_000);
      if (!mountedRef.current || seq !== requestSeqRef.current || reqKey !== userKeyRef.current) return;
      const pageItems = Array.isArray(page?.items) ? page.items : [];
      const nextCursor = typeof page?.cursor === "string" && page.cursor ? page.cursor : null;
      const nextItems = next
        ? mergeToolkitPages(itemsRef.current, pageItems)
        : mergeToolkitPages([], pageItems);
      if (!query) {
        writeCachedCatalogIfChanged(nextItems);
        if (reqKey) setUserCatalog(reqKey, nextItems);
      } else if (reqKey) {
        updateUserCatalogItems(reqKey, pageItems);
      }
      commitItems(nextItems);
      activeSearchRef.current = query;
      setActiveSearch(query);
      setCursor(nextCursor);
      setLoaded(true);
      setAuthorizationOpened(false);
      await refreshReviewed(seq, reqKey);
    } catch (e) {
      if (!mountedRef.current || seq !== requestSeqRef.current || reqKey !== userKeyRef.current) return;
      setError(e instanceof Error ? e.message : "Could not load connected apps.");
    } finally {
      if (mountedRef.current && seq === requestSeqRef.current) setBusy(false);
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    const auth = getAuthApi();
    if (!auth) {
      void load("", undefined, "");
      return () => { mountedRef.current = false; };
    }
    let sessionChanged = false;
    const applySession = (s: AuthSession, isChange: boolean) => {
      const key = s.authenticated && !s.expired ? accountKey(s.email, s.baseUrl) : "";
      const prevKey = userKeyRef.current;
      userKeyRef.current = key;
      if (!key) {
        clearUserCatalogCache();
        requestSeqRef.current++;
        const cached = readCachedCatalog();
        commitItems(cached);
        setLoaded(cached.length > 0);
        setCursor(null);
        setAuthorizationOpened(false);
        setReviewed([]);
        setError("");
        setBusy(false);
        return;
      }
      if (isChange && key !== prevKey) {
        const fallback = getUserCatalog(key) ?? readCachedCatalog();
        commitItems(fallback);
        setLoaded(fallback.length > 0);
        setCursor(null);
        setAuthorizationOpened(false);
        setReviewed([]);
      } else {
        const userCached = getUserCatalog(key);
        if (userCached) {
          commitItems(userCached);
          setLoaded(true);
        }
      }
      void load(activeSearchRef.current, undefined, key);
    };

    void auth.status()
      .then((s) => {
        if (!mountedRef.current || sessionChanged) return;
        applySession(s, false);
      })
      .catch(() => {
        if (mountedRef.current && !sessionChanged) void load("", undefined, "");
      });

    const off = auth.onSessionChanged((s) => {
      if (!mountedRef.current) return;
      sessionChanged = true;
      applySession(s, true);
    });

    return () => {
      mountedRef.current = false;
      off();
    };
  }, [transport]);

  const connect = async (toolkit: string) => {
    const reqKey = userKeyRef.current;
    setBusy(true);
    setError("");
    try {
      const link = await transport.request<{ redirectUrl?: string }>("composio.connect", { toolkit }, 25_000);
      if (!isHttpsUrl(link?.redirectUrl)) throw new Error("No secure connection link was returned.");
      if (!mountedRef.current || reqKey !== userKeyRef.current) return;
      if (window.coatcard?.openExternal) await window.coatcard.openExternal(link.redirectUrl);
      else if (!window.open(link.redirectUrl, "_blank", "noopener,noreferrer")) throw new Error("Could not open authorization link. Allow pop-ups and try again.");
      if (mountedRef.current && reqKey === userKeyRef.current) setAuthorizationOpened(true);
    } catch (e) {
      if (mountedRef.current) setError(e instanceof Error ? e.message : "Could not start connection.");
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const disconnect = async (toolkit: string) => {
    if (!window.confirm(`Disconnect ${toolkit} from Composio?`)) return;
    const reqKey = userKeyRef.current;
    setBusy(true);
    setError("");
    try {
      await transport.request("composio.disconnect", { toolkit }, 25_000);
      if (!mountedRef.current || reqKey !== userKeyRef.current) return;
      const updated = itemsRef.current.map((item) => (item.slug === toolkit ? { ...item, connected: false } : item));
      commitItems(updated);
      setUserCatalogToolkitConnected(reqKey, toolkit, false);
      await load(activeSearchRef.current, undefined, reqKey);
    } catch (e) {
      if (mountedRef.current) setError(e instanceof Error ? e.message : "Could not disconnect app.");
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const toggleTrust = async (tool: string, enabled: boolean) => {
    setBusy(true);
    setError("");
    try {
      await transport.request("composio.trust-read", { tool, enabled });
      const next = await transport.request<Reviewed[]>("composio.reviewed");
      if (mountedRef.current && Array.isArray(next)) setReviewed(next);
    } catch (e) {
      if (mountedRef.current) setError(e instanceof Error ? e.message : "Could not update action trust.");
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  return <Group>
    <h3>Browse apps</h3>
    <p className="set-hint">Connect an app to use it in chat. Manual asks for review unless you trust a read-only action. Auto Edit and Allow All run Composio actions automatically.</p>
    <form onSubmit={(e) => { e.preventDefault(); void load(search.trim()); }} className="set-toolbar">
      <input className="field grow" aria-label="Search connected apps" placeholder="Search apps, for example Slack or Google Drive" value={search} onChange={(e) => setSearch(e.target.value)} maxLength={100} />
      <button className="btn small" type="submit" disabled={busy}>{busy ? "Loading..." : "Search apps"}</button>
    </form>
    {authorizationOpened && <p role="status" className="set-hint">Finish authorizing in your browser, then select Refresh connections.</p>}
    {error && <p role="alert" className="set-hint">{error}</p>}
    {busy && !loaded && <p role="status" className="set-hint">Loading apps…</p>}
    {loaded && !items.length && <p className="set-hint">No apps found.</p>}
    <div className="marketplace-grid" aria-busy={busy}>{items.map((item) => <section className="set-conn" key={item.slug}>
      <header className="set-conn-head"><ToolkitLogo {...item} /><div className="grow"><h3 className="set-conn-title">{item.name}</h3><span className="muted small">{item.connected ? "Connected" : item.isNoAuth ? "No account required" : item.connected === null ? (busy ? "Checking connection…" : "Status unavailable") : "Not connected"}</span></div>
        {item.connected === false && !item.isNoAuth && <button type="button" className="btn small" disabled={busy} onClick={() => void connect(item.slug)}>Connect</button>}
        {item.connected && <button type="button" className="btn small" disabled={busy} onClick={() => void disconnect(item.slug)}>Disconnect</button>}
      </header>
    </section>)}</div>
    {cursor && <button className="btn small" type="button" disabled={busy} onClick={() => void load(activeSearch, cursor)}>Load more</button>}
    {(loaded || error) && <button className="btn small" type="button" disabled={busy} onClick={() => void load(activeSearch)}>Refresh connections</button>}
    {reviewed.length > 0 && <div className="set-conns"><h3>Reviewed read-only actions</h3>
      <p className="set-hint">Trust applies only for this app session. You can turn it off here; actions with write or destructive hints are never eligible.</p>
      {reviewed.map((action) => <section className="set-conn" key={action.tool}><header className="set-conn-head">
        <div className="grow"><h3 className="set-conn-title">{action.tool}</h3><span className="muted small">Version {action.version}</span></div>
        <button type="button" className="btn small" disabled={busy} onClick={() => void toggleTrust(action.tool, !action.trusted)}>{action.trusted ? "Require review" : "Trust read-only"}</button>
      </header></section>)}
    </div>}
  </Group>;
}
