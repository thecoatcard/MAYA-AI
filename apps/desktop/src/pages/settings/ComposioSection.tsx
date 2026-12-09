import { useState } from "react";
import { useTransport } from "../../hooks/useTransport.js";
import { Group } from "./ui.js";

interface Toolkit { slug: string; name: string; logo?: string; connected: boolean; isNoAuth: boolean }
interface Page { items: Toolkit[]; cursor: string | null; totalPages: number }
interface Reviewed { tool: string; version: string; trusted: boolean }

export function ComposioSection() {
  const transport = useTransport();
  const [search, setSearch] = useState("");
  const [items, setItems] = useState<Toolkit[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [reviewed, setReviewed] = useState<Reviewed[]>([]);
  const refreshReviewed = async () => {
    try { setReviewed(await transport.request<Reviewed[]>("composio.reviewed")); } catch { setReviewed([]); }
  };
  const load = async (next?: string) => {
    setBusy(true); setError("");
    try {
      const page = await transport.request<Page>("composio.toolkits", { search: search.trim(), ...(next ? { cursor: next } : {}) });
      setItems((old) => next ? [...old, ...page.items] : page.items);
      setCursor(page.cursor); setLoaded(true);
      await refreshReviewed();
    } catch (e) { setError(e instanceof Error ? e.message : "Could not load connected apps."); }
    finally { setBusy(false); }
  };
  const connect = async (toolkit: string) => {
    setBusy(true); setError("");
    try {
      const link = await transport.request<{ redirectUrl?: string }>("composio.connect", { toolkit });
      if (!link.redirectUrl || !/^https:\/\//.test(link.redirectUrl)) throw new Error("No secure connection link was returned.");
      if (window.coatcard?.openExternal) await window.coatcard.openExternal(link.redirectUrl);
      else window.open(link.redirectUrl, "_blank", "noopener,noreferrer");
    } catch (e) { setError(e instanceof Error ? e.message : "Could not start connection."); }
    finally { setBusy(false); }
  };
  const disconnect = async (toolkit: string) => {
    if (!window.confirm(`Disconnect ${toolkit} from Composio?`)) return;
    setBusy(true); setError("");
    try { await transport.request("composio.disconnect", { toolkit }); await load(); }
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
    <h3>Connected apps via Composio</h3>
    <p className="set-hint">Use your AiMagic sign-in to connect an app. The assistant asks for review before each connected app action.</p>
    <form onSubmit={(e) => { e.preventDefault(); void load(); }} className="set-toolbar">
      <input className="field grow" aria-label="Search connected apps" placeholder="Search apps, for example Slack or Google Drive" value={search} onChange={(e) => setSearch(e.target.value)} maxLength={100} />
      <button className="btn small" type="submit" disabled={busy}>{busy ? "Loading..." : "Search apps"}</button>
    </form>
    {error && <p role="alert" className="set-hint">{error}</p>}
    {loaded && !items.length && <p className="set-hint">No apps found.</p>}
    <div className="set-conns">{items.map((item) => <section className="set-conn" key={item.slug}>
      <header className="set-conn-head"><div className="grow"><h3 className="set-conn-title">{item.name}</h3><span className="muted small">{item.connected || item.isNoAuth ? "Ready" : "Not connected"}</span></div>
        {!item.connected && !item.isNoAuth && <button type="button" className="btn small" disabled={busy} onClick={() => void connect(item.slug)}>Connect</button>}
        {item.connected && <button type="button" className="btn small" disabled={busy} onClick={() => void disconnect(item.slug)}>Disconnect</button>}
      </header>
    </section>)}</div>
    {cursor && <button className="btn small" type="button" disabled={busy} onClick={() => void load(cursor)}>Load more</button>}
    {loaded && <button className="btn small" type="button" disabled={busy} onClick={() => void load()}>Refresh connections</button>}
    {reviewed.length > 0 && <div className="set-conns"><h3>Reviewed read-only actions</h3>
      <p className="set-hint">Trust applies only for this app session. You can turn it off here; actions with write or destructive hints are never eligible.</p>
      {reviewed.map((action) => <section className="set-conn" key={action.tool}><header className="set-conn-head">
        <div className="grow"><h3 className="set-conn-title">{action.tool}</h3><span className="muted small">Version {action.version}</span></div>
        <button type="button" className="btn small" disabled={busy} onClick={() => void toggleTrust(action.tool, !action.trusted)}>{action.trusted ? "Require review" : "Trust read-only"}</button>
      </header></section>)}
    </div>}
  </Group>;
}
