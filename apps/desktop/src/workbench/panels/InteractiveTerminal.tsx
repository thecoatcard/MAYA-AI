import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import type { ITheme } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import type { TerminalBridge, TerminalProfile } from "../../lib/terminalBridge.js";
import { Button, Dialog, Input } from "../../ui/index.js";
import { BottomEmpty } from "./BottomEmpty.js";
import { useTheme } from "../../hooks/useTheme.js";
import { PlusIcon, TrashIcon } from "../../components/Icons.js";

type Session = {
  id: string; name: string; cwd?: string; error?: string;
  phase: "starting" | "running" | "exited" | "failed"; exitCode?: number;
  term: Terminal; fit: FitAddon; view: HTMLDivElement;
};

let sessions: Session[] = [];
let current: string | undefined;
let unlisten: (() => void) | undefined;
const observers = new Set<() => void>();
const subscribe = (fn: () => void) => { observers.add(fn); return () => { observers.delete(fn); }; };
const snapshot = () => sessions;
const publish = (next: Session[]) => { sessions = next; observers.forEach((fn) => fn()); };
const get = (id: string) => sessions.find((session) => session.id === id);
const change = (id: string, patch: Partial<Session>) => {
  publish(sessions.map((session) => session.id === id ? { ...session, ...patch } : session));
};
const profileKey = "coatcard.terminal.profile";
function storedProfile() {
  try { return localStorage.getItem(profileKey) ?? ""; } catch { return ""; }
}
function errorText(error: unknown, fallback: string) {
  if (error instanceof Error) {
    // Electron adds the channel name to errors returned by invoke().
    return error.message.replace(/^Error invoking remote method '[^']+': Error: /, "").slice(0, 250) || fallback;
  }
  return fallback;
}

function terminalTheme(light: boolean): ITheme {
  const css = getComputedStyle(document.documentElement);
  const token = (name: string) => css.getPropertyValue(name).trim();
  const foreground = token("--terminal-fg");
  const background = token("--terminal-bg");
  const red = token("--bad");
  const green = token("--ok");
  const yellow = token("--warn");
  const blue = token("--link");
  const magenta = token("--accent");
  const cyan = token("--info");
  const neutral = token("--dim");
  return {
    foreground, background, cursor: foreground,
    ...(light ? { black: foreground, red, green, yellow, blue, magenta, cyan, white: neutral,
      brightBlack: neutral, brightRed: red, brightGreen: green, brightYellow: yellow,
      brightBlue: blue, brightMagenta: magenta, brightCyan: cyan, brightWhite: foreground } : {}),
  };
}

function addSession(api: TerminalBridge, profile: TerminalProfile, light: boolean) {
  unlisten ??= api.onEvent((event) => {
    const session = get(event.id);
    if (!session) return;
    if (event.kind === "data") session.term.write(event.data);
    else {
      session.term.options.disableStdin = true;
      session.term.write(`\r\n[Process exited with code ${event.exitCode}]\r\n`);
      change(event.id, { phase: "exited", exitCode: event.exitCode });
    }
  });
  const id = crypto.randomUUID();
  const view = document.createElement("div");
  view.className = "interactive-terminal-emulator";
  const fit = new FitAddon();
  const term = new Terminal({
    fontFamily: "Consolas, Menlo, monospace", fontSize: 13, cursorBlink: true, scrollback: 5000,
    theme: terminalTheme(light), disableStdin: true, screenReaderMode: true,
    linkHandler: { activate: () => {} },
  });
  term.loadAddon(fit);
  term.onData((data) => {
    if (get(id)?.phase !== "running") return;
    for (let offset = 0; offset < data.length; offset += 16384) {
      void api.input({ id, data: data.slice(offset, offset + 16384) }).catch((error) => {
        if (get(id)?.phase === "running") change(id, { error: errorText(error, "Could not send terminal input.") });
      });
    }
  });
  publish([...sessions, { id, name: profile.name, phase: "starting", term, fit, view }]);
  void api.create({ id, profile: profile.id, cols: term.cols, rows: term.rows }).then(({ cwd }) => {
    const active = get(id);
    if (active?.phase !== "starting") return;
    term.options.disableStdin = false;
    change(id, { cwd, phase: "running" });
    void api.resize({ id, cols: term.cols, rows: term.rows }).catch(() => {});
  }, (error) => {
    if (get(id)?.phase === "starting") change(id, { phase: "failed", error: errorText(error, "Could not open the terminal.") });
  });
  return id;
}

function removeSession(api: TerminalBridge, id: string) {
  get(id)?.term.dispose();
  publish(sessions.filter((session) => session.id !== id));
  void api.close(id).catch(() => {});
  if (!sessions.length) { unlisten?.(); unlisten = undefined; }
}

function ConsoleView({ api, session }: { api: TerminalBridge; session: Session }) {
  const slot = useRef<HTMLDivElement>(null);
  const { themeId, resolved } = useTheme();
  const { id, view, term, fit } = session;
  useEffect(() => {
    const el = slot.current;
    if (!el) return;
    el.appendChild(view);
    if (!term.element) term.open(view);
    let frame = 0;
    const resize = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (!el.clientWidth || !el.clientHeight) return;
        fit.fit();
        if (get(id)?.phase === "running") void api.resize({ id, cols: term.cols, rows: term.rows }).catch(() => {});
      });
    };
    const observer = new ResizeObserver(resize);
    observer.observe(el);
    resize();
    term.focus();
    return () => { cancelAnimationFrame(frame); observer.disconnect(); view.remove(); };
  }, [api, id, view, term, fit]);
  useEffect(() => { term.options.theme = terminalTheme(resolved === "light"); }, [term, themeId, resolved]);
  return <div className="interactive-terminal-slot" ref={slot} aria-label={`${session.name} terminal`} />;
}

export default function InteractiveTerminal({ api }: { api: TerminalBridge }) {
  const list = useSyncExternalStore(subscribe, snapshot, snapshot);
  const [selected, setSelected] = useState(current);
  const [profiles, setProfiles] = useState<TerminalProfile[]>();
  const [loadError, setLoadError] = useState("");
  const [shell, setShell] = useState(storedProfile);
  const [renaming, setRenaming] = useState<{ id: string; name: string }>();
  const { resolved } = useTheme();
  const active = list.find((session) => session.id === selected) ?? list.at(-1);
  const profile = profiles?.find((item) => item.id === shell) ?? profiles?.[0];

  useEffect(() => {
    let alive = true;
    void api.profiles().then((items) => { if (alive) setProfiles(items); },
      (error) => { if (alive) setLoadError(errorText(error, "Could not find installed shells.")); });
    return () => { alive = false; };
  }, [api]);

  const select = (id: string | undefined) => { current = id; setSelected(id); };
  const close = () => {
    if (!active) return;
    const index = list.findIndex((session) => session.id === active.id);
    select(list[index + 1]?.id ?? list[index - 1]?.id);
    removeSession(api, active.id);
  };
  const rename = () => {
    const name = renaming?.name.trim();
    if (!renaming || !name) return;
    change(renaming.id, { name });
    setRenaming(undefined);
  };

  return (
    <div className="pn interactive-terminal">
      <div className="interactive-terminal-toolbar" role="group" aria-label="Terminal sessions">
        <label className="bottom-inline-label" htmlFor="terminal-profile">Shell<span className="sr-only"> profile</span></label>
        <select id="terminal-profile" value={profile?.id ?? ""} disabled={!profiles?.length} onChange={(event) => {
          setShell(event.target.value);
          try { localStorage.setItem(profileKey, event.target.value); } catch { /* preference is optional */ }
        }}>
          {!profiles?.length && <option value="">{profiles ? "No shells found" : "Finding shells…"}</option>}
          {profiles?.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
        <Button size="sm" variant="secondary" iconLeading={<PlusIcon size={14} />} disabled={!profile || list.length >= 12}
          onClick={() => { if (profile) select(addSession(api, profile, resolved === "light")); }}>New terminal</Button>
        {active && <>
          <label className="sr-only" htmlFor="terminal-session">Active terminal</label>
          <select id="terminal-session" value={active.id} onChange={(event) => select(event.target.value)}>
            {list.map((session, index) => <option key={session.id} value={session.id}>{index + 1}. {session.name}{session.phase === "exited" ? " (exited)" : ""}</option>)}
          </select>
          <Button size="sm" variant="ghost" onClick={() => setRenaming({ id: active.id, name: active.name })}>Rename</Button>
          <Button size="sm" variant="ghost" aria-label="Clear terminal display" onClick={() => active.term.clear()}>Clear</Button>
          <Button size="sm" variant="ghost" aria-label="Close terminal" iconLeading={<TrashIcon size={14} />} onClick={close}>Close</Button>
        </>}
      </div>
      {loadError && <p className="pn-empty" role="alert">{loadError}</p>}
      {active ? <>
        <div className="interactive-terminal-location" role="status">
          <span className="bottom-badge" data-tone={active.phase === "running" ? "ok" : active.phase === "failed" ? "bad" : "accent"}>{active.phase === "running" ? "Open" : active.phase === "failed" ? "Failed" : active.phase === "exited" ? "Exited" : "Starting"}</span>
          <span className="bottom-path mono" title={active.cwd}>{active.error ?? (active.phase === "exited" ? `Exit code ${active.exitCode}` : active.cwd)}</span>
        </div>
        <ConsoleView api={api} session={active} />
      </> : <div className="pn-scroll"><BottomEmpty title="No terminal sessions" description="Choose a shell above and select New terminal. Your sessions stay open when you switch panels." /></div>}
      <Dialog open={!!renaming} title="Rename terminal" onClose={() => setRenaming(undefined)} onConfirm={rename}
        confirmLabel="Rename" confirmDisabled={!renaming?.name.trim()}>
        <Input aria-label="Terminal name" data-autofocus value={renaming?.name ?? ""} maxLength={60}
          onChange={(event) => renaming && setRenaming({ ...renaming, name: event.target.value })}
          onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); rename(); } }} />
      </Dialog>
    </div>
  );
}
