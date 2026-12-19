import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, dirname, isAbsolute, join } from "node:path";

const require = createRequire(import.meta.url);
const MAX_SESSIONS = 12;
const UUID = /^[a-f0-9-]{36}$/i;
const secretEnv = /^(?:ELECTRON_RUN_AS_NODE|AIMAGIC_TOKEN|GEMINI_API_KEYS?|GOOGLE_API_KEY|GITHUB_TOKEN|GH_TOKEN|NOTION_TOKEN|GMAIL_APP_PASSWORD)$/i;
const isFile = (file) => {
  try { return isAbsolute(file) && statSync(file).isFile(); } catch { return false; }
};

export function terminalProfiles(platform = process.platform, env = process.env, installed = isFile) {
  const paths = (env.PATH ?? env.Path ?? "").split(platform === "win32" ? ";" : delimiter).map((p) => p.trim().replace(/^"|"$/g, "")).filter(isAbsolute);
  const find = (name) => paths.map((root) => join(root, name)).find(installed);
  const profiles = [];
  const add = (id, name, args, ...files) => {
    const file = files.find((candidate) => candidate && installed(candidate));
    if (file) profiles.push({ id, name, args, file });
  };
  if (platform === "win32") {
    const system = join(env.SystemRoot ?? "C:\\Windows", "System32");
    const git = find("git.exe");
    add("pwsh", "PowerShell 7", ["-NoLogo"], find("pwsh.exe"), join(env.ProgramFiles ?? "C:\\Program Files", "PowerShell", "7", "pwsh.exe"));
    add("powershell", "Windows PowerShell", ["-NoLogo"], join(system, "WindowsPowerShell", "v1.0", "powershell.exe"));
    add("cmd", "Command Prompt", ["/D"], env.ComSpec, join(system, "cmd.exe"));
    add("git-bash", "Git Bash", ["-i"], git && join(dirname(dirname(git)), "bin", "bash.exe"),
      ...[env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA && join(env.LOCALAPPDATA, "Programs")]
        .filter(Boolean).map((root) => join(root, "Git", "bin", "bash.exe")));
    add("wsl-bash", "Bash (WSL)", ["-i"], join(system, "bash.exe"));
  } else {
    add("bash", "Bash", ["-i"], find("bash"), "/bin/bash", "/usr/bin/bash");
    add("zsh", "Zsh", ["-i"], find("zsh"), "/bin/zsh");
    add("fish", "Fish", ["-i"], find("fish"));
    add("pwsh", "PowerShell", ["-NoLogo"], find("pwsh"));
    add("sh", "POSIX Shell", ["-i"], "/bin/sh");
    const preferred = profiles.findIndex((p) => p.file === env.SHELL);
    if (preferred > 0) profiles.unshift(...profiles.splice(preferred, 1));
  }
  return profiles;
}

const range = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
const dimensions = (cols, rows) => range(cols, 2, 500) && range(rows, 1, 250);

/** Owns local PTYs in the desktop main process, independently of the AI and web bridge. */
export function registerTerminalIpc({ ipcMain, guard, getDirectory, spawn = (...args) => require("node-pty").spawn(...args), profiles = terminalProfiles }) {
  const sessions = new Map();
  const get = (sender, id) => {
    const session = sessions.get(id);
    return session?.owner === sender ? session : undefined;
  };
  const emit = (session, payload) => {
    if (!session.owner.isDestroyed()) session.owner.send("terminal_event", { id: session.id, ...payload });
  };
  const flush = (session) => {
    clearTimeout(session.timer);
    session.timer = undefined;
    if (!session.output) return;
    const data = session.output;
    session.output = "";
    emit(session, { kind: "data", data });
  };
  const remove = (session) => {
    if (!session) return;
    sessions.delete(session.id);
    clearTimeout(session.timer);
    session.dataSub?.dispose();
    session.exitSub?.dispose();
    try { session.pty?.kill(); } catch { /* process already exited */ }
  };
  const bind = (name, fn) => ipcMain.handle(name, (event, args) => {
    guard(event);
    return fn(event, args);
  });

  bind("terminal_profiles", () => profiles().map(({ id, name }) => ({ id, name })));
  bind("terminal_create", async (event, args) => {
    const { id, profile, cols, rows } = args ?? {};
    if (typeof id !== "string" || !UUID.test(id) || sessions.has(id) || !dimensions(cols, rows)) throw new Error("Invalid terminal request.");
    if (sessions.size >= MAX_SESSIONS) throw new Error(`Close a terminal before opening another. The limit is ${MAX_SESSIONS}.`);
    const selected = profiles().find((p) => p.id === profile);
    if (!selected) throw new Error("This shell is not installed.");
    const session = { owner: event.sender, id, output: "" };
    sessions.set(id, session);
    try {
      const cwd = await getDirectory();
      if (get(event.sender, id) !== session) throw new Error("Terminal was closed.");
      guard(event);
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !secretEnv.test(key)));
      env.TERM = "xterm-256color";
      let pty;
      try {
        pty = spawn(selected.file, selected.args, {
          cwd, env, cols, rows, name: env.TERM,
          ...(process.platform === "win32" ? { useConptyDll: true } : {}),
        });
      }
      catch { throw new Error("Could not start this shell. Check that it is installed and the working folder still exists."); }
      session.pty = pty;
      session.dataSub = pty.onData((data) => {
        session.output += data;
        if (session.output.length >= 32768) flush(session);
        else session.timer ??= setTimeout(() => flush(session), 16);
      });
      session.exitSub = pty.onExit(({ exitCode }) => {
        if (get(event.sender, id) !== session) return;
        flush(session);
        sessions.delete(id);
        session.dataSub?.dispose();
        session.exitSub?.dispose();
        emit(session, { kind: "exit", exitCode });
      });
      return { id, cwd };
    } catch (error) {
      if (get(event.sender, id) === session) remove(session);
      throw error;
    }
  });
  bind("terminal_input", (event, args) => {
    if (typeof args?.data !== "string" || args.data.length > 65536) throw new Error("Terminal input is too large.");
    const pty = get(event.sender, args.id)?.pty;
    if (!pty) throw new Error("Terminal session ended. Open a new terminal.");
    try { pty.write(args.data); } catch { throw new Error("Terminal session ended. Open a new terminal."); }
  });
  bind("terminal_resize", (event, args) => {
    if (!dimensions(args?.cols, args?.rows)) return;
    const pty = get(event.sender, args.id)?.pty;
    try { pty?.resize(args.cols, args.rows); } catch { /* process exited while resizing */ }
  });
  bind("terminal_close", (event, args) => remove(get(event.sender, args?.id)));
  return { closeAll: () => { for (const session of sessions.values()) remove(session); } };
}
