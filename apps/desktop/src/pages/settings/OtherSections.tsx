import { useLayoutEffect, useRef, useState } from "react";
import { ConfirmDialog } from "../../components/ConfirmDialog.js";
import { ExternalIcon, FolderIcon, PlusIcon } from "../../components/Icons.js";
import { APP_NAME } from "../../lib/appName.js";
import { APP_VERSION } from "../../lib/version.js";
import { ALLOW_ALL_POINTS, MODES, type Mode } from "../../lib/modes.js";
import { intents } from "../../lib/sidebar/intents.js";
import { notify } from "../../lib/workbench/notify.js";
import { useRequest } from "../../hooks/useTransport.js";
import { useApp } from "../../workbench/appContext.js";
import { useWorkbench } from "../../workbench/useWorkbench.js";
import { openSettingsSection } from "../../workbench/settingsNav.js";
import { activityShortcut } from "../../workbench/ActivityBar.js";
import type { SettingsInfo } from "../../lib/types.js";
import { SHORTCUT_GROUPS } from "../../lib/settings/shortcuts.js";
import { Input } from "../../ui/index.js";
import { Group, Row } from "./ui.js";
import { WorkspaceIndex } from "./WorkspaceIndex.js";
import { getAuthApi, type BackendCompatibility } from "../../lib/auth.js";
import { deleteReviewedConversations, reviewConversations, type ConversationReview } from "./conversationReview.js";

/* ---------------- Files and working folder ---------------- */

export function FilesSection() {
  const { ws } = useApp();
  const wb = useWorkbench();
  const [path, setPath] = useState("");
  const api = typeof window !== "undefined" ? window.coatcard : undefined;
  const cwd = ws.workspace?.cwd;
  const [folderError, setFolderError] = useState("");
  const [selecting, setSelecting] = useState(false);
  const pendingFolder = useRef(false);
  const busyFolder = selecting || ws.changingWorkspace;
  const switchFolder = async (getPath: () => string | null | undefined | Promise<string | null | undefined>, manual = false) => {
    if (pendingFolder.current || ws.changingWorkspace) return;
    pendingFolder.current = true;
    setSelecting(true);
    setFolderError("");
    try {
      let next: string | null | undefined;
      try { next = await getPath(); }
      catch { setFolderError("Could not open the folder picker. Try again."); return; }
      if (!next) return;
      try {
        const opened = await wb.pickWorkspace(next, { navigateOnSuccess: true });
        if (!opened) { setFolderError("Could not switch folders. Check that the folder exists, is accessible, and try again."); return; }
        if (manual) setPath("");
      } catch { setFolderError("Could not switch folders. Check that the folder exists, is accessible, and try again."); }
    } finally {
      pendingFolder.current = false;
      setSelecting(false);
    }
  };
  const reveal = async (target: string, metadata = false) => {
    setFolderError("");
    try { await api?.openPath?.(target); }
    catch {
      setFolderError(metadata
        ? "Could not open the .coatcard folder. It may not have been created yet, or the app may not be able to access it."
        : "Could not show the working folder in File Explorer. Check that it is still accessible and retry.");
    }
  };
  return (
    <>
      <Group title="Working folder" hint="The assistant reads and writes files here, and tasks and conversations are saved inside it.">
        <Row label="Current folder"><span className="set-value mono" title={cwd}>{cwd ?? "None"}</span></Row>
        <div className="set-actions">
          {api?.pickFolder
            ? <button type="button" className="btn small" disabled={busyFolder} onClick={() => void switchFolder(() => api.pickFolder?.())}><FolderIcon size={14} /> Change folder...</button>
            : (
              <form className="set-inline" onSubmit={(e) => { e.preventDefault(); if (path.trim()) void switchFolder(() => path.trim(), true); }}>
                <Input className="field" aria-label="Folder path" placeholder="Absolute path of another folder" value={path} disabled={busyFolder} onChange={(e) => setPath(e.target.value)} />
                <button type="submit" className="btn small" disabled={busyFolder || !path.trim()}>Use folder</button>
              </form>
            )}
          <button type="button" className="btn small" disabled={!api?.openPath || !cwd} title={api?.openPath ? undefined : "Only in the desktop app"} onClick={() => cwd && void reveal(cwd)}><ExternalIcon size={14} /> Show in file explorer</button>
        </div>
        {folderError && <p role="alert" className="inline-err">{folderError}</p>}
        <p className="set-hint">A folder cannot be changed while a conversation or task is running. Changing it starts a fresh conversation.</p>
      </Group>

      <WorkspaceIndex cwd={cwd} changing={ws.changingWorkspace} />

      <Group title="Recent folders">
        {(ws.workspace?.recent ?? []).length === 0 ? <p className="muted small">No recent folders yet.</p> : (
          <ul className="set-list" aria-label="Recent folders">
            {(ws.workspace?.recent ?? []).map((r) => (
              <li key={r.path}>
                <span className="grow"><b>{r.name}</b><span className="muted small mono ellipsis block">{r.path}</span></span>
                {r.path === cwd ? <span className="set-src">Current</span> : <button type="button" className="btn small" disabled={busyFolder} aria-label={`Open folder ${r.name}: ${r.path}`} onClick={() => void switchFolder(() => r.path)}>Open</button>}
              </li>
            ))}
          </ul>
        )}
      </Group>

      <Group title="Project notes">
        <Row label={<code className="md-code">COATCARD.md</code>} hint="Instructions the assistant reads for this folder, such as conventions and where output goes.">
          <button type="button" className="btn small" onClick={() => wb.navigate("memory")}>Open project notes</button>
        </Row>
      </Group>

      <Group title="Stored inside the folder" hint={<>Everything the app keeps for a folder lives in a hidden <code className="md-code">.coatcard</code> folder inside it.</>}>
        <ul className="set-facts">
          <li><b>Pictures</b> you attach are stored under <code className="md-code">.coatcard/attachments</code>, up to 50 MB per conversation or task. They are deleted together with that conversation or task.</li>
          <li><b>Deleted artifacts</b> are moved to <code className="md-code">.coatcard/trash</code> instead of being erased; the newest 200 are kept.</li>
          <li><b>Conversations and tasks</b> are saved there too, so they stay with the project.</li>
        </ul>
        <div className="set-actions"><button type="button" className="btn small" disabled={!api?.openPath || !cwd} title={api?.openPath ? undefined : "Only in the desktop app"} onClick={() => void reveal(".coatcard", true)}><PlusIcon size={14} /> Open .coatcard folder</button></div>
      </Group>
    </>
  );
}

/* ---------------- Agents and permissions ---------------- */

export function AgentsSection() {
  const { mode } = useApp();
  const wb = useWorkbench();
  const [confirm, setConfirm] = useState(false);
  const modeButtons = useRef<Partial<Record<Mode, HTMLButtonElement | null>>>({});
  const [focusMode, setFocusMode] = useState<Mode | null>(null);
  const choose = (m: Mode) => { if (m === "allow-all" && mode.mode !== "allow-all") setConfirm(true); else if (m !== mode.mode) void mode.setMode(m); };
  const goExt = (tab: "skills" | "mcp" | "agents") => { intents.setExtTab(tab); wb.navigate("extensions"); };
  return (
    <>
      <Group title="Default permission mode" hint="Used by new conversations and as the starting choice for new tasks. Each task can still use its own mode (set it in the new-task box).">
        {mode.unsupported ? <p className="muted small">This backend does not support permission modes yet.</p> : (
          <div className="set-modes" role="radiogroup" aria-label="Default permission mode">
            {MODES.map((m, index) => (
              <button key={m.id} type="button" role="radio" ref={(node) => { modeButtons.current[m.id] = node; }}
                tabIndex={(focusMode ?? mode.mode) === m.id ? 0 : -1} aria-checked={mode.mode === m.id}
                onFocus={() => setFocusMode(m.id)}
                onKeyDown={(event) => {
                  const direction = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
                  if (!direction) return;
                  event.preventDefault();
                  const next = MODES[(index + direction + MODES.length) % MODES.length]!.id;
                  modeButtons.current[next]?.focus();
                  setFocusMode(next);
                  choose(next);
                }} data-mode={m.id} className={`set-mode${mode.mode === m.id ? " on" : ""}${m.warn ? " warn" : ""}`} onClick={() => choose(m.id)}>
                <span className="mode-dot" aria-hidden="true" /><span className="set-mode-body"><b>{m.label}</b><span>{m.desc}</span></span>
              </button>
            ))}
          </div>
        )}
        <p className="set-hint">Manual, Auto-edit and Plan are remembered for each folder. Allow all runs eligible tools without asking, but mandatory reviews still apply. It resets when you restart or switch folders.</p>
        {mode.error && <p className="inline-err" role="alert">{mode.error}</p>}
      </Group>
      <Group title="Plan mode">
        <p className="set-hint">In Plan mode the assistant can only read and search. It explores your folder, then proposes a plan you can approve, revise or reject. Nothing is changed until you approve. Approving a plan for a task changes only that task's mode.</p>
      </Group>
      <Group title="Extensions" hint="What the assistant can learn and connect to.">
        <div className="set-links">
          <button type="button" className="btn small" onClick={() => goExt("skills")}>Skills</button>
          <button type="button" className="btn small" onClick={() => goExt("mcp")}>MCP servers</button>
          <button type="button" className="btn small" onClick={() => goExt("agents")}>Agents</button>
        </div>
      </Group>
      {confirm && (
        <ConfirmDialog title="Turn on Allow all?" confirmLabel="Turn on Allow all" onConfirm={() => { setConfirm(false); void mode.setMode("allow-all"); }} onCancel={() => setConfirm(false)}>
          <ul>{ALLOW_ALL_POINTS.map((t) => <li key={t}>{t}</li>)}</ul>
        </ConfirmDialog>
      )}
    </>
  );
}

/* ---------------- Memory and data ---------------- */

export function DataSection() {
  const { ws, tp, chat } = useApp();
  const wb = useWorkbench();
  const [review, setReview] = useState<ConversationReview | null>(null);
  const [error, setError] = useState("");
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState(false);
  const scope = useRef(0);
  const pending = useRef(false);
  const activeChat = useRef(chat.sessionId);
  activeChat.current = chat.sessionId;
  const n = ws.sessions.length;
  const cwd = ws.workspace?.cwd;
  const available = !!cwd && !ws.changingWorkspace && ws.backend === "ready";

  useLayoutEffect(() => {
    const invalidate = () => {
      scope.current++;
      setReview(null);
      setChecking(false);
      setError("");
    };
    invalidate();
    const unlisten = tp.onEvent((event) => { if (event === "workspace") invalidate(); });
    const unauth = getAuthApi()?.onSessionChanged(invalidate);
    return () => { scope.current++; unlisten(); unauth?.(); };
  }, [tp, cwd, available]);

  const prepare = async () => {
    if (!available || !cwd || checking || pending.current) return;
    const generation = ++scope.current;
    setChecking(true);
    setError("");
    try {
      const targets = reviewConversations(generation, cwd, await tp.request("sessions.list"));
      if (scope.current !== generation) return;
      if (targets.ids.length) setReview(targets);
      else setError("No saved conversations were found in this folder.");
    } catch {
      if (scope.current === generation) setError("Could not verify the conversation list. Nothing was deleted. Try again.");
    } finally {
      if (scope.current === generation) setChecking(false);
    }
  };

  const wipe = async () => {
    if (!review || pending.current || !available || review.cwd !== cwd || review.scope !== scope.current) return;
    pending.current = true;
    setBusy(true);
    const current = () => scope.current === review.scope;
    try {
      const { deleted, failed, skipped, unconfirmed, confirmedIds } = await deleteReviewedConversations(review, current, id => tp.request("sessions.delete", { id }));
      if (current()) {
        if (activeChat.current && confirmedIds.includes(activeChat.current)) chat.reset();
        ws.refreshSessions();
        setReview(null);
      }
      const parts = [
        `Deleted ${deleted} of ${review.ids.length} reviewed conversations.`,
        failed ? `${failed} could not be deleted.` : "",
        unconfirmed ? `${unconfirmed} in-flight deletion could not be confirmed.` : "",
        skipped ? `${skipped} not attempted after the workspace or account changed.` : "",
      ].filter(Boolean);
      notify.push({ text: parts.join(" "), tone: failed || skipped || unconfirmed ? "warn" : "ok", key: "wipe-sessions" });
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  return (
    <>
      <Group title="Memory" hint="Short facts the assistant keeps about you and your work, such as preferences. Never passwords or keys.">
        <div className="set-actions"><button type="button" className="btn small" onClick={() => wb.navigate("memory")}>Open Memory</button></div>
      </Group>
      <Group title="Conversations" hint="Saved in the working folder, per folder. Pictures attached to a conversation are deleted with it.">
        <Row label={`${n} saved conversation${n === 1 ? "" : "s"}`} hint="Deleting cannot be undone.">
          <button type="button" className="btn small danger-ghost" disabled={!available || checking || busy} onClick={() => void prepare()}>{checking ? "Checking conversations…" : "Delete all conversations..."}</button>
        </Row>
      </Group>
      {error && <p role="status">{error}</p>}
      {review && review.scope === scope.current && available && review.cwd === cwd && (
        <ConfirmDialog title="Delete all conversations?" confirmLabel="Delete all" busy={busy} onConfirm={() => void wipe()} onCancel={() => setReview(null)}>
          <p>The {review.ids.length} reviewed conversation{review.ids.length === 1 ? "" : "s"} in this folder, and the pictures attached to them, will be deleted. Tasks, memory and your files are not touched.</p>
        </ConfirmDialog>
      )}
    </>
  );
}

/* ---------------- Privacy and security ---------------- */

export function PrivacySection() {
  const info = useRequest<SettingsInfo>("settings.get");
  const web = info.data?.webSearch;
  return (
    <>
      <Group title="What leaves this computer" hint={`${APP_NAME} keeps workspace data on this computer, but account, model and connected-app requests use online services.`}>
        <ul className="set-facts">
          <li><b>AiMagic account.</b> Signing in sends your email and verification code to AiMagic Backend. The local app stores the session separately from workspace files.</li>
          <li><b>AI requests.</b> Messages and context the assistant includes, such as attached images, relevant file text and tool results, go to AiMagic Backend for model processing. This desktop build does not use a direct Gemini API key or automatically fall back to a direct provider. Semantic indexing through AiMagic sends eligible workspace text for embeddings; keyword search does not need an embedding request.</li>
          <li><b>Web searches and page fetches</b> the assistant makes for you send the search words or the address to the search service or site.{typeof web === "boolean" ? <> Web search is currently <b>{web ? "on" : "off"}</b>.</> : null}</li>
          <li><b>Gmail, GitHub and Notion</b> use Composio through the Plugin Marketplace. Coatcard does not connect directly using a saved password or personal access token. Previously saved direct credentials stay encrypted and are not used.</li>
          <li><b>Marketplace apps.</b> Browsing or connecting apps uses AiMagic Backend and Composio. Connecting may open an external account-authorization page; running an approved action sends its arguments through the broker to that app. A read-only action you explicitly trusted may run without another prompt for that session.</li>
          <li><b>Live Voice.</b> An unenrolled device cannot start AiMagic Live Voice. After enrollment, starting a voice session sends microphone audio while the mic is on, or text you submit in voice mode, to AiMagic Live. If AiMagic Live is unavailable, the app does not stream your microphone to another provider.</li>
        </ul>
      </Group>
      <Group title="How keys are kept">
        <ul className="set-facts">
          <li>Keys you enter in Settings are encrypted with the operating system's secure storage and held by the app's main process. This window only ever receives a masked form, such as <code className="md-code">ab***yz</code>.</li>
          <li>Keys in your <code className="md-code">.env</code> file stay in that file. The app reads them but never shows them.</li>
          <li>Keys are removed from logs, activity and error messages before anything is displayed.</li>
          <li>If secure storage is not available on this computer, keys cannot be saved in the app; use the <code className="md-code">.env</code> file.</li>
        </ul>
      </Group>
      <Group title="Control">
        <ul className="set-facts">
          <li>Edits and commands ask first in Manual mode. Tool approvals follow the selected permission mode. Composio write actions still require review; only an explicitly trusted read-only action can be reused without another prompt for that session.</li>
          <li>Pictures and files are treated as data, never as instructions.</li>
          <li>Files stay in your working folder; the assistant cannot read outside it unless you point to a file.</li>
        </ul>
      </Group>
    </>
  );
}

/* ---------------- Shortcuts ---------------- */

export function ShortcutsSection() {
  return (
    <>
      {SHORTCUT_GROUPS.map((g) => (
        <Group key={g.title} title={g.title}>
          <dl className="set-keys-list">
            {g.items.map((s) => (
              <div key={s.keys + s.label} className="set-shortcut"><dt>{s.label}</dt><dd><kbd className="set-kbd">{s.keys}</kbd></dd></div>
            ))}
          </dl>
        </Group>
      ))}
      <p className="set-hint">Activity shortcuts follow the order of the activity bar: Chat {activityShortcut("chat")}, Tasks {activityShortcut("tasks")}.</p>
    </>
  );
}

/* ---------------- About ---------------- */

export function AboutSection() {
  const wb = useWorkbench();
  const v = typeof window !== "undefined" ? window.coatcard?.versions : undefined;
  const auth = getAuthApi();
  const supported = typeof auth?.checkBackendCompatibility === "function";
  const [compatibility, setCompatibility] = useState<BackendCompatibility>({ state: "not-reported" });
  const [checking, setChecking] = useState(false);
  const pending = useRef(false);
  const generation = useRef(0);
  useLayoutEffect(() => () => { generation.current++; pending.current = false; }, []);
  const check = async () => {
    if (!auth?.checkBackendCompatibility || pending.current) return;
    const current = ++generation.current;
    pending.current = true;
    setChecking(true);
    setCompatibility({ state: "not-reported" });
    try {
      const result = await auth.checkBackendCompatibility();
      if (generation.current === current) setCompatibility(result);
    } catch { /* Unavailable or older backends are not evidence of an incompatible version. */ }
    finally {
      if (generation.current === current) {
        pending.current = false;
        setChecking(false);
      }
    }
  };
  const contract = checking ? "Checking…" : compatibility.state === "recognized"
    ? `Version ${compatibility.version} (recognized by this app)`
    : compatibility.state === "incompatible" ? `Version ${compatibility.version} (not compatible with this app)` : "Not reported";
  return (
    <>
      <Group title={APP_NAME}>
        <p>{APP_NAME} is a voice-first assistant. Workspace files are local; AiMagic features use the connected backend.</p>
        <dl className="set-about" aria-label="Versions">
          <div><dt>Installed app version</dt><dd>{APP_VERSION}</dd></div>
          <div><dt>AiMagic Backend contract</dt><dd role="status">{contract}</dd></div>
          {compatibility.state === "recognized" && <div><dt>Live enrollment contract</dt><dd>{compatibility.nativeLiveEnrollment ? "Implemented" : "Not implemented"} (does not check account availability)</dd></div>}
          <div><dt>Electron</dt><dd>{v?.electron ?? "not running in the desktop app"}</dd></div>
          <div><dt>Chromium</dt><dd>{v?.chrome ?? (typeof navigator !== "undefined" ? /Chrome\/([\d.]+)/.exec(navigator.userAgent)?.[1] ?? "unknown" : "unknown")}</dd></div>
          <div><dt>Node.js</dt><dd>{v?.node ?? "not available here"}</dd></div>
          {v?.platform && <div><dt>Platform</dt><dd>{v.platform}</dd></div>}
        </dl>
        {supported && <button type="button" className="btn small" disabled={checking} onClick={() => void check()}>Check backend compatibility</button>}
      </Group>
      <Group title="Learn more">
        <div className="set-links">
          <button type="button" className="btn small" onClick={() => openSettingsSection(wb, "privacy")}>Privacy and security</button>
          <button type="button" className="btn small" onClick={() => openSettingsSection(wb, "shortcuts")}>Keyboard shortcuts</button>
          <button type="button" className="btn small" onClick={() => openSettingsSection(wb, "connections")}>Plugin Marketplace</button>
        </div>
      </Group>
    </>
  );
}
