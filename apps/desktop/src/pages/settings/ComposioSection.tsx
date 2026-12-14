import { useState } from "react";
import { useTransport } from "../../hooks/useTransport.js";
import type { ConnStatus, MailStatus } from "../../lib/secrets.js";
import { beginComposioAuthorization, legacyComposioOptions } from "./composioMigration.js";
import { Group } from "./ui.js";

interface Toolkit { slug: string; name: string; logo?: string; connected: boolean; isNoAuth: boolean }
interface Page { items: Toolkit[]; cursor: string | null; totalPages: number }
interface Reviewed { tool: string; version: string; trusted: boolean }

export function ComposioSection({ nativeConnections, mailProvider }: {
  nativeConnections?: readonly ConnStatus[];
  mailProvider?: MailStatus["provider"];
} = {}) {
  const transport = useTransport();
  const [search, setSearch] = useState("");
  const [activeSearch, setActiveSearch] = useState("");
  const [authorizing, setAuthorizing] = useState<Toolkit | null>(null);
  const legacyApps = legacyComposioOptions(nativeConnections, mailProvider);
  const [items, setItems] = useState<Toolkit[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [reviewed, setReviewed] = useState<Reviewed[]>([]);
  const refreshReviewed = async () => {
    try { setReviewed(await transport.request<Reviewed[]>("composio.reviewed")); } catch { setReviewed([]); }
  };
  const load = async (query: string, next?: string) => {
    setBusy(true); setError("");
    try {
      const page = await transport.request<Page>("composio.toolkits", { search: query, ...(next ? { cursor: next } : {}) });
      setItems((old) => next ? [...old, ...page.items] : page.items);
      setCursor(page.cursor); setLoaded(true); setActiveSearch(query);
      setAuthorizing((pending) => pending && page.items.some((app) => app.slug === pending.slug && app.connected) ? null : pending);
      await refreshReviewed();
    } catch (e) { setError(e instanceof Error ? e.message : "Could not load connected apps."); }
    finally { setBusy(false); }
  };
  const connect = async (toolkit: Toolkit) => {
    setBusy(true); setError("");
    try {
      await beginComposioAuthorization(transport, toolkit.slug, async (url) => {
        if (window.coatcard?.openExternal) await window.coatcard.openExternal(url);
        else window.open(url, "_blank", "noopener,noreferrer");
      });
      setAuthorizing(toolkit);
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
    <h3>Composio Marketplace</h3>
    <p className="set-hint">Use your AiMagic sign-in to connect an app. The assistant asks for review before each connected app action.</p>
    {legacyApps.length > 0 && <section aria-label="Existing native connections">
      <p className="set-hint">Your existing connections still work. To use Composio instead, authorize the app separately in your browser. No saved credentials are copied or removed.</p>
      <div className="set-toolbar">{legacyApps.map((app) => <button key={app.slug} type="button" className="btn small" disabled={busy}
        onClick={() => { setSearch(app.name); void load(app.name); }}>Find {app.name} in Marketplace</button>)}</div>
    </section>}
    <form onSubmit={(e) => { e.preventDefault(); void load(search.trim()); }} className="set-toolbar">
      <input className="field grow" aria-label="Search connected apps" placeholder="Search apps, for example Slack or Google Drive" value={search} onChange={(e) => setSearch(e.target.value)} maxLength={100} />
      <button className="btn small" type="submit" disabled={busy}>{busy ? "Loading..." : "Search apps"}</button>
    </form>
    {authorizing && <p role="status" className="set-hint">Finish authorizing {authorizing.name} in your browser, then select Refresh connections.</p>}
    {error && <p role="alert" className="set-hint">{error}</p>}
    {loaded && !items.length && <p className="set-hint">No apps found.</p>}
    <div className="marketplace-grid" aria-busy={busy}>{items.map((item) => <section className="set-conn" key={item.slug}>
      <header className="set-conn-head"><span className="marketplace-logo" aria-hidden="true">{item.name.trim().charAt(0).toUpperCase()}</span><div className="grow"><h3 className="set-conn-title">{item.name}</h3><span className="muted small">{item.connected ? "Connected" : item.isNoAuth ? "No account required" : "Not connected"}</span></div>
        {!item.connected && !item.isNoAuth && <button type="button" className="btn small" disabled={busy} onClick={() => void connect(item)}>Connect</button>}
        {item.connected && <button type="button" className="btn small" disabled={busy} onClick={() => void disconnect(item.slug)}>Disconnect</button>}
      </header>
    </section>)}</div>
    {cursor && <button className="btn small" type="button" disabled={busy} onClick={() => void load(activeSearch, cursor)}>Load more</button>}
    {loaded && <button className="btn small" type="button" disabled={busy} onClick={() => void load(activeSearch)}>Refresh connections</button>}
    {reviewed.length > 0 && <div className="set-conns"><h3>Reviewed read-only actions</h3>
      <p className="set-hint">Trust applies only for this app session. You can turn it off here; actions with write or destructive hints are never eligible.</p>
      {reviewed.map((action) => <section className="set-conn" key={action.tool}><header className="set-conn-head">
        <div className="grow"><h3 className="set-conn-title">{action.tool}</h3><span className="muted small">Version {action.version}</span></div>
        <button type="button" className="btn small" disabled={busy} onClick={() => void toggleTrust(action.tool, !action.trusted)}>{action.trusted ? "Require review" : "Trust read-only"}</button>
      </header></section>)}
    </div>}
  </Group>;
}
