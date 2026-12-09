import { extractMentions, parseSlashText } from "../lib/mentions.js";

/** Mock of the sidecar's suggest.mentions / suggest.commands / chat.send expansion over a fake in-memory workspace (?mock=1). */
const FILES: [string, number][] = [
  ["README.md", 2100], ["package.json", 980], [".env", 140], [".env.example", 90], ["tsconfig.json", 410],
  ["src/main.tsx", 620], ["src/App.tsx", 8800], ["src/signup.ts", 1830], ["src/lib/format.ts", 2400], ["src/lib/mentions.ts", 6100],
  ["src/components/Composer.tsx", 9800], ["src/components/ChatView.tsx", 3100], ["src/components/Sidebar.tsx", 5200], ["src/components/Icons.tsx", 150000],
  ["src/components/ui/Button.tsx", 1900], ["src/styles/theme.css", 12400],
  ["docs/architecture.md", 7300], ["docs/Q3 report.pdf", 120400], ["docs/roadmap.md", 3900],
  ["data/customers.csv", 2210], ["notes/summary.md", 640], ["out/launch-deck.pptx", 482113], ["out/chart.png", 80300],
  ["scripts/build.mjs", 1500],
];
const AGENTS = [
  { name: "reviewer", description: "Reviews diffs for bugs, security issues and style." },
  { name: "researcher", description: "Reads docs and summarises findings with sources." },
];
const BUILTINS: { name: string; description: string; argumentHint?: string }[] = [
  { name: "help", description: "Show what the assistant can do" },
  { name: "clear", description: "Start a new conversation" },
  { name: "new", description: "Start a new conversation" },
  { name: "mode", description: "Change the permission mode", argumentHint: "<manual|auto-edit|plan>" },
  { name: "undo", description: "Restore files to before the last agent turn" },
  { name: "checkpoints", description: "List restore points" },
  { name: "memory", description: "Show or edit the project memory" },
  { name: "mcp", description: "List connected MCP servers" },
];
const SKILLS = [
  { name: "pdf", description: "Read, merge and fill PDF files" },
  { name: "xlsx", description: "Create and edit spreadsheets" },
  { name: "web-research", description: "Search the web and cite sources" },
];
const COMMANDS: { name: string; description: string; argumentHint?: string; source: string }[] = [
  { name: "review", description: "Review a file or diff", argumentHint: "<file>", source: "project" },
  { name: "frontend:component", description: "Scaffold a React component", argumentHint: "<name> [props]", source: "project" },
  { name: "frontend:page", description: "Scaffold a page with routing", argumentHint: "<route>", source: "project" },
  { name: "release-notes", description: "Draft release notes from recent commits", source: "user" },
];

/** Subsequence score: higher is better, 0 means no match. Basename and prefix matches win. */
function score(q: string, path: string): number {
  if (!q) return 1;
  const p = path.toLowerCase();
  const base = p.replace(/\/$/, "").slice(p.replace(/\/$/, "").lastIndexOf("/") + 1);
  if (base.startsWith(q)) return 100 - base.length * 0.1;
  if (base.includes(q)) return 80 - base.length * 0.1;
  if (p.includes(q)) return 60 - p.length * 0.05;
  let j = 0; const b = base;
  for (const ch of q) { j = b.indexOf(ch, j); if (j === -1) { j = -2; break; } j++; }
  if (j !== -2) return 40;
  j = 0;
  for (const ch of q) { j = p.indexOf(ch, j); if (j === -1) return 0; j++; }
  return 20;
}

const quote = (p: string) => (/[\s"'`<>|*?]/.test(p) ? `@"${p}"` : `@${p}`);
const dirs = (() => {
  const set = new Set<string>();
  for (const [p] of FILES) { const parts = p.split("/"); for (let i = 1; i < parts.length; i++) set.add(parts.slice(0, i).join("/") + "/"); }
  return [...set];
})();

export function suggestMentions(rawQuery: string, limit = 20) {
  const q = rawQuery.trim().replace(/^@/, "").replace(/^["']/, "").replace(/\\/g, "/").toLowerCase();
  const items: { kind: string; label: string; insertText: string; detail?: string; score: number }[] = [];
  const slash = q.lastIndexOf("/");
  // `src/co` browses inside `src/` (drill-down); a plain query searches everywhere.
  const scope = slash >= 0 ? q.slice(0, slash + 1) : "";
  const rest = slash >= 0 ? q.slice(slash + 1) : q;
  const entries = [...FILES.map(([p]) => ({ p, dir: false })), ...dirs.map((p) => ({ p, dir: true }))];
  for (const e of entries) {
    const lower = e.p.toLowerCase();
    if (scope) {
      if (!lower.startsWith(scope)) continue;
      const tail = e.p.slice(scope.length).replace(/\/$/, "");
      if (tail.includes("/") || !tail) continue; // direct children only
      const s = score(rest, tail.toLowerCase());
      if (s > 0) items.push({ kind: e.dir ? "dir" : "file", label: e.p, insertText: quote(e.p), detail: e.p.slice(0, e.p.replace(/\/$/, "").lastIndexOf("/") + 1) || undefined, score: s + (e.dir ? 1 : 0) });
      continue;
    }
    if (e.p.startsWith(".env") && q === "") continue;
    const s = score(q, lower);
    if (s > 0) { const cut = e.p.replace(/\/$/, "").lastIndexOf("/"); items.push({ kind: e.dir ? "dir" : "file", label: e.p, insertText: quote(e.p), ...(cut > 0 ? { detail: e.p.slice(0, cut + 1) } : {}), score: s + (e.dir ? 0.5 : 0) }); }
  }
  if (!scope) for (const a of AGENTS) { const s = score(q, a.name); if (s > 0) items.push({ kind: "agent", label: a.name, insertText: `@${a.name}`, detail: a.description, score: s + 20 }); }
  items.sort((a, b) => b.score - a.score || a.label.length - b.label.length || (a.label < b.label ? -1 : 1));
  const capped = items.length > limit;
  return { items: items.slice(0, limit).map((i) => ({ ...i, score: Math.round(i.score) })), ...(capped ? { capped: true } : {}) };
}

export function suggestCommands(rawQuery: string, limit = 30) {
  const q = rawQuery.trim().replace(/^\//, "").toLowerCase();
  const all = [
    ...BUILTINS.map((b) => ({ kind: "builtin", name: b.name, description: b.description, ...(b.argumentHint ? { argumentHint: b.argumentHint } : {}), source: "builtin", insertText: `/${b.name} ` })),
    ...SKILLS.map((s) => ({ kind: "skill", name: s.name, description: s.description, source: "skill", insertText: `/${s.name} ` })),
    ...COMMANDS.map((c) => ({ kind: "command", name: c.name, description: c.description, ...(c.argumentHint ? { argumentHint: c.argumentHint } : {}), source: c.source, insertText: `/${c.name} ` })),
    ...AGENTS.map((a) => ({ kind: "agent", name: a.name, description: a.description, argumentHint: "<task>", source: "agent", insertText: `/agent ${a.name} ` })),
  ];
  const items = all.map((i) => ({ ...i, score: Math.round(score(q, i.name.toLowerCase())) })).filter((i) => i.score > 0);
  items.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  return { items: items.slice(0, limit) };
}

export interface MockMention { kind: string; path: string; range?: { start: number; end: number }; bytes: number; truncated?: boolean; status: "attached" | "refused" | "missing" | "skipped"; reason?: string }
export interface MockCommandResult { name: string; ok: boolean; message: string; action?: "confirm-undo"; checkpoint?: { id: string; label: string; files: number; paths: string[] } }
export interface Prepared { mentions: MockMention[]; warnings: string[]; command?: MockCommandResult }

const SECRET = /(^|\/)(\.env(\..*)?|.*\.(pem|key)|id_[a-z0-9]+|\.npmrc)$/i;

export function createMentionsMock(env: {
  setMode: (m: string) => void;
  newSession: () => void;
  latestCheckpoint: () => { id: string; label: string; files: number; paths: string[] } | undefined;
}) {
  const prepare = (text: string, builtins = true): Prepared => {
    const slash = parseSlashText(text);
    if (builtins && slash) {
      const n = slash.name.toLowerCase();
      if (n === "mode") {
        const want = slash.args.toLowerCase();
        if (want === "allow-all") return { mentions: [], warnings: [], command: { name: n, ok: false, message: "allow-all needs an explicit confirmation: switch it from the mode selector." } };
        if (!["manual", "auto-edit", "plan"].includes(want)) return { mentions: [], warnings: [], command: { name: n, ok: false, message: "Usage: /mode manual | auto-edit | plan" } };
        env.setMode(want);
        return { mentions: [], warnings: [], command: { name: n, ok: true, message: `Mode: ${want}` } };
      }
      if (n === "clear" || n === "new") { env.newSession(); return { mentions: [], warnings: [], command: { name: n, ok: true, message: "New session" } }; }
      if (n === "undo") {
        const c = env.latestCheckpoint();
        if (!c) return { mentions: [], warnings: [], command: { name: n, ok: false, message: "Nothing to undo." } };
        return { mentions: [], warnings: [], command: { name: n, ok: true, message: `Restore ${c.files} file(s) to before: ${c.label}`, action: "confirm-undo", checkpoint: { id: c.id, label: c.label, files: c.files, paths: c.paths.slice(0, 30) } } };
      }
    }
    const mentions: MockMention[] = []; const warnings: string[] = [];
    for (const t of extractMentions(text)) {
      if (t.kind === "agent" || (!t.path.includes("/") && !t.path.includes(".") && AGENTS.some((a) => a.name === t.path))) { mentions.push({ kind: "agent", path: t.path, bytes: 0, status: "attached" }); continue; }
      if (t.kind === "dir") {
        mentions.push(dirs.includes(t.path) ? { kind: "dir", path: t.path, bytes: 0, status: "attached" } : { kind: "dir", path: t.path, bytes: 0, status: "missing", reason: "Folder not found in the working folder." });
        continue;
      }
      const lineMatch = t.lines ? /^L(\d+)(?:-L?(\d+))?$/.exec(t.lines) : null;
      const range = lineMatch ? { start: Number(lineMatch[1]), end: Number(lineMatch[2] ?? lineMatch[1]) } : undefined;
      const f = FILES.find(([p]) => p === t.path);
      if (SECRET.test(t.path)) { mentions.push({ kind: "file", path: t.path, bytes: 0, status: "refused", reason: "Secrets files are never attached." }); warnings.push(`@${t.path} was not attached: secrets files are never attached.`); continue; }
      if (!f) { mentions.push({ kind: "file", path: t.path, bytes: 0, status: "missing", reason: "File not found in the working folder." }); warnings.push(`@${t.path} was not found in the working folder.`); continue; }
      const big = f[1] > 100 * 1024;
      mentions.push({ kind: "file", path: t.path, ...(range ? { range } : {}), bytes: big ? 100 * 1024 : f[1], ...(big ? { truncated: true } : {}), status: "attached" });
      if (big) warnings.push(`@${t.path} is larger than 100 KB and was truncated.`);
    }
    return { mentions, warnings };
  };
  const methods: Record<string, (p: any) => unknown> = {
    "suggest.mentions": (p) => suggestMentions(String(p.query ?? ""), p.limit),
    "suggest.commands": (p) => suggestCommands(String(p.query ?? ""), p.limit),
    "commands.expand": (p) => { const c = COMMANDS.find((x) => x.name === p.name); if (!c) throw new Error(`unknown command: /${String(p.name).slice(0, 64)}`); return { prompt: `${c.description}: ${p.args ?? ""}`, warnings: [], mentions: [], shellCommands: [] }; },
  };
  return { prepare, methods };
}
