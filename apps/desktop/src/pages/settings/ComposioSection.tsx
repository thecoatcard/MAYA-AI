import { useEffect, useRef, useState } from "react";
import { useTransport } from "../../hooks/useTransport.js";
import { Group } from "./ui.js";

interface Toolkit { slug: string; name: string; logo?: string; connected: boolean; isNoAuth: boolean }
interface Page { items: Toolkit[]; cursor: string | null; totalPages: number }
interface Reviewed { tool: string; version: string; trusted: boolean }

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
  const [items, setItems] = useState<Toolkit[]>([]);
  const [activeSearch, setActiveSearch] = useState("");
  const [cursor, setCursor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [authorization, setAuthorization] = useState<{ toolkit: string; slug: string; url: string } | null>(null);
  const [resultsAvailable, setResultsAvailable] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const listGeneration = useRef(0);
  const [reviewed, setReviewed] = useState<Reviewed[]>([]);
  const refreshReviewed = async () => {
    try { setReviewed(await transport.request<Reviewed[]>("composio.reviewed")); } catch { setReviewed([]); }
  };
  const load = async (query: string, next?: string) => {
    const generation = ++listGeneration.current;
    setBusy(true); setError("");
    if (!next) { setActiveSearch(query); setItems([]); setCursor(null); setResultsAvailable(false); }
    try {
      const page = await transport.request<Page>("composio.toolkits", { search: query, ...(next ? { cursor: next } : {}) });
      if (generation !== listGeneration.current) return;
      setItems((old) => next ? [...old, ...page.items] : page.items);
      setActiveSearch(query); setCursor(page.cursor); setLoaded(true); setResultsAvailable(true);
      setAuthorization((pending) => pending && page.items.some((item) => item.slug === pending.slug && item.connected) ? null : pending);
      await refreshReviewed();
    } catch (e) { if (generation === listGeneration.current) setError(e instanceof Error ? e.message : "Could not load connected apps."); }
    finally { if (generation === listGeneration.current) setBusy(false); }
  };
  useEffect(() => { void load(""); return () => { listGeneration.current++; }; }, [transport]);
  const connect = async (toolkit: string, name: string) => {
    setBusy(true); setError("");
    setAuthorization(null);
    try {
      const link = await transport.request<{ redirectUrl?: string }>("composio.connect", { toolkit });
      const url = link.redirectUrl ? new URL(link.redirectUrl) : null;
      if (!url || url.protocol !== "https:" || url.username || url.password) throw new Error("No secure connection link was returned.");
      setAuthorization({ toolkit: name, slug: toolkit, url: url.href });
      if (window.coatcard?.openExternal) await window.coatcard.openExternal(url.href);
      else window.open(url.href, "_blank", "noopener,noreferrer");
    } catch (e) { setError(e instanceof Error ? e.message : "Could not start connection."); }
    finally { setBusy(false); }
  };
  const disconnect = async (toolkit: string) => {
    if (!window.confirm(`Disconnect ${toolkit} from Composio?`)) return;
    setBusy(true); setError("");
    try { await transport.request("composio.disconnect", { toolkit }); await load(activeSearch); }
    catch (e) { setError(e instanceof Error ? e.message : "Could not disconnect app."); }
    finally { setBusy(false); }
  };
  const toggleTrust = async (tool: string, enabled: boolean) => {
    setBusy(true); setError("");
    try { await transport.request("composio.trust-read", { tool, enabled }); await refreshReviewed(); }
    catch (e) { setError(e instanceof Error ? e.message : "Could not update action trust."); }
    finally { setBusy(false); }
  };
  return <Group>
    <h3>Browse apps</h3>
    <p className="set-hint">Connect an app to use it in chat. Connected app actions require review unless you have explicitly trusted that read-only action for this session.</p>
    <form onSubmit={(e) => { e.preventDefault(); if (!busy) void load(search.trim()); }} className="set-toolbar">
      <input className="field grow" aria-label="Search connected apps" placeholder="Search apps, for example Slack or Google Drive" value={search} onChange={(e) => setSearch(e.target.value)} maxLength={100} />
      <button className="btn small" type="submit" disabled={busy}>{busy ? "Loading..." : "Search apps"}</button>
    </form>
    {authorization && <div className="set-hint"><p role="status">Finish authorizing {authorization.toolkit} in your browser, then select Refresh connections.</p><a href={authorization.url} target="_blank" rel="noopener noreferrer">Open authorization for {authorization.toolkit}</a></div>}
    {error && <p role="alert" className="set-hint">{error}</p>}
    {busy && !loaded && <p role="status" className="set-hint">Loading apps…</p>}
    {resultsAvailable && !items.length && <p className="set-hint">No apps found.</p>}
    <div className="marketplace-grid" aria-busy={busy}>{items.map((item) => <section className="set-conn" key={item.slug}>
      <header className="set-conn-head"><ToolkitLogo {...item} /><div className="grow"><h3 className="set-conn-title">{item.name}</h3><span className="muted small">{item.connected ? "Connected" : item.isNoAuth ? "No account required" : "Not connected"}</span></div>
        {!item.connected && !item.isNoAuth && <button type="button" className="btn small" disabled={busy} aria-label={`Connect ${item.name}`} onClick={() => void connect(item.slug, item.name)}>Connect</button>}
        {item.connected && <button type="button" className="btn small" disabled={busy} aria-label={`Disconnect ${item.name}`} onClick={() => void disconnect(item.slug)}>Disconnect</button>}
      </header>
    </section>)}</div>
    {cursor && <button className="btn small" type="button" disabled={busy} onClick={() => void load(activeSearch, cursor)}>Load more</button>}
    {(loaded || !!error) && <button className="btn small" type="button" disabled={busy} onClick={() => void load(activeSearch)}>Refresh connections</button>}
    {reviewed.length > 0 && <div className="set-conns"><h3>Reviewed read-only actions</h3>
      <p className="set-hint">Trust applies only for this app session. You can turn it off here; actions with write or destructive hints are never eligible.</p>
      {reviewed.map((action) => <section className="set-conn" key={action.tool}><header className="set-conn-head">
        <div className="grow"><h3 className="set-conn-title">{action.tool}</h3><span className="muted small">Version {action.version}</span></div>
        <button type="button" className="btn small" disabled={busy} aria-label={`${action.trusted ? 'Require review for' : 'Trust read-only'} ${action.tool}`} onClick={() => void toggleTrust(action.tool, !action.trusted)}>{action.trusted ? "Require review" : "Trust read-only"}</button>
      </header></section>)}
    </div>}
  </Group>;
}
