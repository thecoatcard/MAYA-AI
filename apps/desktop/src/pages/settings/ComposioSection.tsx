import { useContext, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useTransport } from "../../hooks/useTransport.js";
import { createMarketplace, groupToolkits, toolkitConnectionState, type Marketplace, type Toolkit } from "../../lib/marketplaceCache.js";
import { MarketplaceContext } from "../../workbench/appContext.js";
import { RpcError } from "../../transport.js";
import { beginComposioAuthorization } from "./composioMigration.js";
import { Group } from "./ui.js";

function ToolkitLogo({ slug, name, remote }: { slug: string; name: string; remote: boolean }) {
  const [failed, setFailed] = useState(false);
  return <span className="marketplace-logo" aria-hidden="true">
    {failed || !remote ? name.trim().charAt(0).toUpperCase() : (
      <img src={"https://logos.composio.dev/api/" + encodeURIComponent(slug)}
        alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer"
        onError={() => setFailed(true)} />
    )}
  </span>;
}

const canConfirmDisconnect = (item: Toolkit) => typeof item.disconnectMarker === "string" && /^[a-f0-9]{64}$/.test(item.disconnectMarker);

function ToolkitGroup({ title, items, label, empty, busy, remote, blocked, onConnect, onDisconnect }: {
  title: string; items: Toolkit[]; label: string; empty?: string; busy: boolean; remote: boolean; blocked: Set<string>;
  onConnect: (slug: string) => void; onDisconnect: (item: Toolkit) => void;
}) {
  const heading = useId();
  return <section className="marketplace-section" aria-labelledby={heading}>
    <h4 id={heading} className="marketplace-heading">{title}{items.length > 0 && <span className="muted small" aria-label={items.length + " apps"}>{items.length}</span>}</h4>
    {items.length === 0 ? <p className="set-hint">{empty}</p> : <div className="marketplace-grid">
      {items.map((item) => <article className="set-conn" key={item.slug}>
        <header className="set-conn-head">
          <ToolkitLogo slug={item.slug} name={item.name} remote={remote} />
          <div className="grow"><h5 className="set-conn-title">{item.name}</h5><span className="muted small">{label}</span></div>
          {toolkitConnectionState(item) === "disconnected" && <button type="button" className="btn small" disabled={busy || blocked.has(item.slug)} aria-label={"Connect " + item.name} onClick={() => onConnect(item.slug)}>Connect</button>}
                    {toolkitConnectionState(item) === "connected" && (canConfirmDisconnect(item)
            ? <button type="button" className="btn small" disabled={busy} aria-label={"Disconnect " + item.name} onClick={() => onDisconnect(item)}>Disconnect</button>
            : <span className="muted small">Refresh to review this connection before disconnecting.</span>)}
        </header>
      </article>)}
    </div>}
  </section>;
}

export function ComposioSection() {
  const transport = useTransport();
  const sharedCache = useContext(MarketplaceContext);
  const cache = useMemo(() => sharedCache ?? createMarketplace(transport), [sharedCache, transport]);
  const { result, draft, query, authorization, authorizationNotice, attempts, reviewed } = useSyncExternalStore(cache.subscribe, cache.getSnapshot, cache.getSnapshot);
  const [action, setAction] = useState<{ owner: Marketplace; version: number; pending: boolean; error: string } | null>(null);
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const version = cache.scopeVersion();
  const activeHandoff = attempts.find(attempt => attempt.slug === authorization?.slug);
  const currentAction = action?.owner === cache && action.version === version ? action : null;
  const actionBusy = currentAction?.pending ?? false;
  const { connected, disconnected, pending, unknown, "no-auth": noAccount } = groupToolkits(result.items);

  useEffect(() => {
    const sync = () => {
      if (document.visibilityState === "hidden") return;
      void cache.pollAuthorization();
      void cache.refresh();
      void cache.refreshReviewed();
    };
    const foreground = () => sync();
    sync();
    const interval = window.setInterval(() => sync(), 15_000);
    window.addEventListener("focus", foreground);
    window.addEventListener("online", foreground);
    document.addEventListener("visibilitychange", foreground);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener("focus", foreground);
      window.removeEventListener("online", foreground);
      document.removeEventListener("visibilitychange", foreground);
    };
  }, [cache, version]);

  const run = async (operation: (isCurrent: () => boolean) => Promise<void>, fallback: string) => {
    if (actionBusy) return;
    const start = cache.scopeVersion();
    const isCurrent = () => mounted.current && cache.scopeVersion() === start;
    setAction({ owner: cache, version: start, pending: true, error: "" });
    let error = "";
    try { await operation(isCurrent); }
    catch (e) { error = e instanceof Error ? e.message : fallback; }
    finally { if (isCurrent()) setAction({ owner: cache, version: start, pending: false, error }); }
  };
  const connect = (slug: string) => run(async (isCurrent) => {
    const target = cache.getSnapshot().result.items.find(item => item.slug === slug);
    if (!target || toolkitConnectionState(target) !== "disconnected" || cache.getSnapshot().authorization?.slug === slug) return;
    const receipt = cache.claimAuthorization(slug, target.name);
    if (!receipt) return;
    try {
      await beginComposioAuthorization(transport, slug, async (url) => {
        if (!receipt.link(url) || !isCurrent()) return;
        // Preserve the verified link for manual opening if the browser could not be launched.
        try {
          if (window.coatcard?.openExternal) await window.coatcard.openExternal(url);
          else window.open(url, "_blank", "noopener,noreferrer");
        } catch { /* The current-scope manual link is already visible. */ }
      });
    } catch (error) {
      receipt.failed(error instanceof RpcError && error.code === "not_sent");
    }
  }, "Could not start connection.");
  const disconnect = (target: Toolkit) => {
    const { slug, name, disconnectMarker } = target;
    if (toolkitConnectionState(target) !== "connected" || !canConfirmDisconnect(target) || cache.scopeVersion() !== version) return;
    if (!window.confirm("Disconnect the reviewed " + name + " connection from Composio?")) return;
    if (cache.scopeVersion() !== version || !cache.getSnapshot().result.items.some(item =>
      item.slug === slug && toolkitConnectionState(item) === "connected" && item.disconnectMarker === disconnectMarker)) return;
    void run(async (isCurrent) => {
      try {
        const result = await transport.request<{ outcome?: string }>("composio.disconnect", { toolkit: slug, disconnectMarker });
        if (!isCurrent()) return;
        if (result?.outcome !== "removed-confirmed-connection" && result?.outcome !== "already-disconnected") {
          throw new Error("Unconfirmed disconnect receipt.");
        }
        cache.disconnectResult(slug, result.outcome);
        void cache.refresh(true);
      } catch {
        if (!isCurrent()) return;
        void cache.refresh(true);
        throw new Error("Could not confirm disconnection. Review the refreshed connection before trying again.");
      }
    }, "Could not confirm disconnection.");
  };
  const toggleTrust = (tool: string, enabled: boolean) => run(async (isCurrent) => {
    await transport.request("composio.trust-read", { tool, enabled });
    if (isCurrent()) await cache.refreshReviewed(true);
  }, "Could not update action trust.");

  const resultBusy = actionBusy || result.pending || !!result.error;
  const groupProps = { busy: resultBusy, remote: !transport.mock, blocked: new Set(attempts.map(attempt => attempt.slug)), onConnect: (slug: string) => void connect(slug), onDisconnect: disconnect };
  const hasResults = result.pages > 0;
  return <Group title="Browse apps">
    <p className="set-hint">Connect an app to use it in chat. Gmail, GitHub and Notion connect here through Composio. Connected app actions require review unless you have explicitly trusted that read-only action for this session.</p>
    <form onSubmit={(e) => { e.preventDefault(); if (!actionBusy) void (draft.trim() === query && result.error ? cache.refresh(true) : cache.search(draft)); }} className="set-toolbar">
      <input className="field grow" aria-label="Search connected apps" placeholder="Search apps, for example Slack or Google Drive" value={draft} onChange={(e) => cache.setDraft(e.target.value)} maxLength={100} />
      <button className="btn small" type="submit">Search apps</button>
    </form>
    {authorization && <div className="set-hint">
      <p role="status">{activeHandoff?.url ? `Finish authorizing ${activeHandoff.name} in your browser.` : `Authorization for ${activeHandoff?.name ?? authorization.slug} has not been confirmed.`} {authorization.automatic && !authorization.manualOnly ? "We’ll check for confirmation for up to five minutes." : "Then use Check connection to confirm."}</p>
      {activeHandoff?.url && <a href={activeHandoff.url} target="_blank" rel="noopener noreferrer" onClick={event => { if (version !== cache.scopeVersion()) event.preventDefault(); }}>Open authorization for {activeHandoff.name}</a>}
      <button type="button" className="btn small" onClick={() => void cache.pollAuthorization(true)}>Check connection</button>
      <button type="button" className="btn small ghost" onClick={cache.cancelAuthorization}>Stop checking</button>
    </div>}
    {attempts.filter(attempt => attempt.slug !== authorization?.slug).map(attempt => <div key={attempt.slug} className="set-hint">
      <p role="status">{attempt.stage === "requesting" ? `Requesting authorization for ${attempt.name}.` : `Authorization for ${attempt.name} has not been confirmed.`}</p>
      {attempt.url && <a href={attempt.url} target="_blank" rel="noopener noreferrer" onClick={event => { if (version !== cache.scopeVersion()) event.preventDefault(); }}>Open authorization for {attempt.name}</a>}
      {attempt.stage !== "requesting" && <button type="button" className="btn small" aria-label={"Check connection for " + attempt.name} onClick={() => void cache.checkAuthorization(attempt.slug)}>Check connection for {attempt.name}</button>}
    </div>)}
    {authorizationNotice && <p role="status" className="set-hint">{authorizationNotice}</p>}
    {currentAction?.error && <p role="alert" className="set-hint">{currentAction.error}</p>}
    {result.error && <p role={hasResults ? "status" : "alert"} className="set-hint">{hasResults ? "Showing the last results. " : ""}{result.error}</p>}
    {result.pending && !hasResults && <p role="status" className="set-hint">Loading apps.</p>}
    {hasResults && <>
      <ToolkitGroup title="Connected apps" items={connected} label="Connected" empty={query ? "No connected apps match this search." : "No connected apps in these results."} {...groupProps} />
      {disconnected.length > 0 && <ToolkitGroup title="Available apps" items={disconnected} label="Not connected" {...groupProps} />}
      {pending.length > 0 && <ToolkitGroup title="Authorization pending" items={pending} label="Waiting for connection confirmation" {...groupProps} />}
      {unknown.length > 0 && <ToolkitGroup title="Connection status unavailable" items={unknown} label="Refresh connections to check again" {...groupProps} />}
      {noAccount.length > 0 && <ToolkitGroup title="No account required" items={noAccount} label="Ready to use" {...groupProps} />}
      {!result.items.length && <p className="set-hint">No apps found.</p>}
    </>}
    {(hasResults || result.error) && <div className="set-toolbar">
      {result.cursor && <button className="btn small" type="button" disabled={resultBusy} onClick={() => void cache.more()}>Load more</button>}
      <button className="btn small ghost" type="button" disabled={result.pending} onClick={() => { void cache.refresh(true); void cache.refreshReviewed(true); }}>Refresh connections</button>
    </div>}
    {reviewed.length > 0 && <div className="set-conns"><h3>Reviewed read-only actions</h3>
      <p className="set-hint">Trust applies only for this app session. You can turn it off here; actions with write or destructive hints are never eligible.</p>
      {reviewed.map((item) => <section className="set-conn" key={item.tool}><header className="set-conn-head">
        <div className="grow"><h3 className="set-conn-title">{item.tool}</h3><span className="muted small">Version {item.version}</span></div>
        <button type="button" className="btn small" disabled={actionBusy} aria-label={`${item.trusted ? "Require review for" : "Trust read-only"} ${item.tool}`} onClick={() => void toggleTrust(item.tool, !item.trusted)}>{item.trusted ? "Require review" : "Trust read-only"}</button>
      </header></section>)}
    </div>}
  </Group>;
}
