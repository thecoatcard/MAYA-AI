import { basename, extname } from "node:path";

/** Command basenames that are `.cmd` shims on Windows (spawn without a shell gives ENOENT). */
const WIN_SHIMS = new Set(["npx", "npm", "pnpm", "yarn", "bunx", "uvx"]);
/** cmd.exe metacharacters that would allow injection through an argument (and a double quote: node adds its own quoting). */
const CMD_UNSAFE = /[%^&|<>"\r\n\0`]/;

export interface SpawnSpec { command: string; args: string[] }

/**
 * Windows: run npx/npm/... and any .cmd/.bat via `cmd.exe /d /s /c` (no shell metacharacters are allowed in the command or its
 * arguments, so a `${VAR}` value or a config entry cannot inject a second command). Elsewhere the command is spawned as is.
 * `platform` and `comSpec` are parameters for tests.
 */
export function resolveCommand(command: string, args: string[], platform: NodeJS.Platform = process.platform, comSpec: string | undefined = process.env.ComSpec): SpawnSpec {
  if (/[\0\r\n]/.test(command)) throw new Error("invalid command");
  if (platform !== "win32") return { command, args };
  const base = basename(command.replace(/\\/g, "/")).toLowerCase();
  const ext = extname(base);
  const bare = ext ? base.slice(0, -ext.length) : base;
  const shim = ext === ".cmd" || ext === ".bat" || (WIN_SHIMS.has(bare) && ext === "");
  if (!shim) return { command, args };
  for (const part of [command, ...args]) {
    if (CMD_UNSAFE.test(part)) throw new Error(`refusing to run "${base}" through cmd.exe: ${JSON.stringify(part.slice(0, 60))} contains a shell metacharacter (% ^ & | < > " backtick or a newline)`);
  }
  if (command.includes("!")) throw new Error("invalid command");
  return { command: comSpec && /cmd(\.exe)?$/i.test(comSpec) ? comSpec : "cmd.exe", args: ["/d", "/s", "/c", command, ...args] };
}
