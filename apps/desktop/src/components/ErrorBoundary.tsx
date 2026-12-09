import { Component, useState, type ErrorInfo, type ReactNode } from "react";
import { AlertIcon, CopyIcon, RefreshIcon } from "./Icons.js";
import { APP_NAME } from "../lib/appName.js";
import { copyText } from "../lib/clipboard.js";
import { consumeCrashRequest, crashDetails, crashKey, crashMessage, isChunkError, maybeCrash, reportCrash, type CrashScope } from "../lib/crash.js";

/** Calm recovery card: title, one line, Try again (remounts the subtree), Reload (chunk failures and the root), Copy details (short, redacted, no stack). */
export function CrashCard({ error, scope, name, onRetry }: { error: unknown; scope: CrashScope; name: string; onRetry: () => void }) {
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "failed">("idle");
  const copy = async () => {
    const copied = await copyText(crashDetails(error, scope, name));
    setCopyStatus(copied ? "copied" : "failed");
  };
  return <CrashView error={error} scope={scope} name={name} copied={copyStatus === "copied"} copyFailed={copyStatus === "failed"} onRetry={onRetry} onCopy={() => void copy()} />;
}

/** The card itself (no state: unit tested by rendering it to a string). */
export function CrashView({ error, scope, name, copied, copyFailed, onRetry, onCopy }: { error: unknown; scope: CrashScope; name: string; copied: boolean; copyFailed?: boolean; onRetry: () => void; onCopy: () => void }) {
  const chunk = isChunkError(error);
  return (
    <div className={`crash crash-${scope}`} role="alert" data-crash={name} data-crash-scope={scope}>
      <div className="crash-card">
        <span className="crash-icon" aria-hidden="true"><AlertIcon size={22} /></span>
        <h2 className="crash-title">{scope === "root" ? `${APP_NAME} hit a problem` : `${name} could not be shown`}</h2>
        <p className="crash-msg">{crashMessage(error, scope)}</p>
        <div className="crash-actions">
          <button type="button" className="btn primary" onClick={onRetry} data-autofocus><RefreshIcon size={15} /> Try again</button>
          {(chunk || scope === "root") && <button type="button" className="btn" onClick={() => location.reload()}>Reload app</button>}
          <button type="button" className="btn" onClick={onCopy} aria-live="polite"><CopyIcon size={15} /> {copied ? "Copied" : "Copy details"}</button>
        </div>
        {copyFailed && <p role="status">Couldn’t copy details. You can try again.</p>}
      </div>
    </div>
  );
}

interface Props {
  scope: CrashScope;
  /** shown in the card and the Problems feed, e.g. "Tasks" or "Terminal panel" */
  name: string;
  children: ReactNode;
  /** called before the subtree remounts (a failed lazy import must be re-created, React caches the rejection) */
  onRetry?: () => void;
  /** when this value changes the boundary clears itself (e.g. the page id, the active tab) */
  resetKey?: string;
}
interface State { error: unknown; failed: boolean; attempt: number }

/** Isolates a render crash to its subtree: the rest of the window (title bar, activity bar, status bar, other panes) keeps working. */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null, failed: false, attempt: 0 };
  static getDerivedStateFromError(error: unknown): Partial<State> { return { error, failed: true }; }
  componentDidCatch(error: unknown, _info: ErrorInfo) { consumeCrashRequest(this.props.name); reportCrash(error, this.props.scope, this.props.name); }
  componentDidUpdate(prev: Props) { if (this.state.failed && prev.resetKey !== this.props.resetKey) this.setState((s) => ({ error: null, failed: false, attempt: s.attempt + 1 })); }
  private retry = () => { this.props.onRetry?.(); this.setState((s) => ({ error: null, failed: false, attempt: s.attempt + 1 })); };
  render() {
    if (this.state.failed) return <CrashCard error={this.state.error} scope={this.props.scope} name={this.props.name} onRetry={this.retry} />;
    return <ProbeScope key={this.state.attempt} name={this.props.name}>{this.props.children}</ProbeScope>;
  }
}

/** Throws first when the mock crash trigger names this boundary (`?mock=1&crash=<name>`, lower case, spaces as dashes). */
function ProbeScope({ name, children }: { name: string; children: ReactNode }) {
  maybeCrash(crashKey(name));
  return <>{children}</>;
}
