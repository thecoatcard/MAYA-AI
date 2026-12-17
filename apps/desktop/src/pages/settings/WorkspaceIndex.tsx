import { useLayoutEffect, useRef, useState } from "react";
import { canReindex, useWorkspaceIndex } from "../../hooks/useWorkspaceIndex.js";
import { Group } from "./ui.js";

const stateLabel = {
  idle: "Index idle",
  indexing: "Indexing workspace…",
  disabled: "Indexing is disabled",
  refused: "This folder could not be indexed",
  error: "Indexing failed",
};

export function WorkspaceIndex({ cwd, changing }: { cwd?: string; changing: boolean }) {
  return (
    <Group title="Workspace index" hint="The assistant uses this index to search files in the working folder.">
      {changing ? <p role="status">Switching folders…</p> : cwd
        ? <IndexDetails key={cwd} cwd={cwd} />
        : <p className="set-hint">Waiting for a working folder.</p>}
    </Group>
  );
}

function IndexDetails({ cwd }: { cwd: string }) {
  const view = useWorkspaceIndex(cwd);
  const [confirmRebuild, setConfirmRebuild] = useState(false);
  const rebuild = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const statusFocus = useRef<HTMLParagraphElement>(null);
  const restore = useRef(false);
  useLayoutEffect(() => {
    if (confirmRebuild) cancel.current?.focus();
    else if (restore.current) {
      restore.current = false;
      if (rebuild.current && !rebuild.current.disabled) rebuild.current.focus();
      else statusFocus.current?.focus();
    }
  }, [confirmRebuild]);
  const closeReview = () => { restore.current = true; setConfirmRebuild(false); };
  const { status, loading, statusUnsupported, reindexing, reindexUnsupported } = view;
  const label = loading ? "Checking index status…" : statusUnsupported ? "Index status is unavailable on this backend"
    : !status ? "Could not read index status"
      : status.state === "idle" && status.message && !status.mode ? "Index reported a problem"
        : stateLabel[status.state] ?? "Index status is unavailable";
  const details = [
    ["Files", status?.files],
    ["Chunks", status?.chunks],
    ["Embedded chunks", status?.embedded],
    ["Embedding provider", status?.provider],
  ] as const;
  const reported = details.filter(([, value]) => value != null);
  const detailError = view.statusError && !statusUnsupported ? view.statusError : null;
  const reindexError = reindexUnsupported ? "This backend does not support reindexing from Settings." : view.reindexError
    ? `Could not request a reindex. ${view.reindexError}` : null;

  return (
    <>
      <p role="status" tabIndex={-1} ref={statusFocus}>
        <strong>{label}</strong>
        {status?.mode === "lexical" && <>. Using keyword search as a fallback.</>}
        {status?.mode === "semantic" && <>. Semantic search.</>}
      </p>
      {status?.message && <p className="set-hint">{status.message}</p>}
      {reported.length > 0 && (
        <dl className="set-about" aria-label="Index details">
          {reported.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
        </dl>
      )}
      {detailError && <p className="inline-err" role="alert">{detailError}</p>}
      {reindexError && <p className="inline-err" role="alert">{reindexError}</p>}
      {detailError && (
        <div className="set-actions"><button type="button" className="btn small" onClick={view.refresh}>Retry status check</button></div>
      )}
      {status && status.state !== "disabled" && !reindexUnsupported && (
        <div className="set-actions">
          <button type="button" className="btn small" disabled={!canReindex(view)} onClick={() => view.reindex()}>
            {reindexing ? "Requesting reindex…" : "Reindex workspace"}
          </button>
          {!confirmRebuild && <button ref={rebuild} type="button" className="btn small" disabled={!canReindex(view)} onClick={() => setConfirmRebuild(true)}>
            Rebuild semantic index
          </button>}
          {confirmRebuild && <div role="group" aria-label="Confirm semantic index rebuild">
            <p>Eligible workspace text will be sent to AI Magic Backend for embeddings. If the rebuild fails, the existing index is kept.</p>
            <button type="button" className="btn small" disabled={!canReindex(view)} onClick={() => {
              closeReview();
              view.reindex(true);
            }}>Confirm rebuild</button>
            <button ref={cancel} type="button" className="btn small" onClick={closeReview}>Cancel</button>
          </div>}
        </div>
      )}
    </>
  );
}
