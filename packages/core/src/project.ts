import { execFile } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

/** Compact project context for the dynamic tail of the system prompt. Never reads .env or any file other than package.json. */
export interface GitInfo {
  branch: string;
  ahead?: number;
  behind?: number;
  staged: number;
  modified: number;
  untracked: number;
  deleted: number;
  conflicts: number;
  clean: boolean;
}
export interface ProjectInfo {
  cwd: string;
  os: string;
  shell: string;
  git?: GitInfo;
  packageManager?: string;
  packageName?: string;
  scripts?: string[];
  languages: string[];
  frameworks: string[];
  hasTests: boolean;
}

export const PROJECT_CONTEXT_MAX_BYTES = 1500;
const GIT_TIMEOUT_MS = 2000;
const isWin = process.platform === "win32";

/** `git status --porcelain=v1 --branch` via execFile (argv array: no shell, no injection). Counts only, never file names. */
export function readGit(cwd: string): Promise<GitInfo | undefined> {
  return new Promise((done) => {
    execFile("git", ["status", "--porcelain=v1", "--branch", "--no-renames"], { cwd, timeout: GIT_TIMEOUT_MS, windowsHide: true, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" } }, (err, stdout) => {
      if (err || typeof stdout !== "string") return done(undefined);
      const lines = stdout.split(/\r?\n/).filter(Boolean);
      const head = lines.find((l) => l.startsWith("## "));
      if (!head) return done(undefined);
      let branch = head.slice(3);
      let ahead: number | undefined, behind: number | undefined;
      const track = branch.match(/\[(.*)\]\s*$/);
      if (track) {
        ahead = Number(track[1].match(/ahead (\d+)/)?.[1]) || undefined;
        behind = Number(track[1].match(/behind (\d+)/)?.[1]) || undefined;
        branch = branch.slice(0, track.index).trim();
      }
      branch = branch.split("...")[0].replace(/^No commits yet on /, "").replace(/^HEAD \(no branch\)$/, "(detached HEAD)").slice(0, 80);
      const g: GitInfo = { branch, staged: 0, modified: 0, untracked: 0, deleted: 0, conflicts: 0, clean: true, ...(ahead ? { ahead } : {}), ...(behind ? { behind } : {}) };
      for (const l of lines) {
        if (l.startsWith("## ")) continue;
        const x = l[0], y = l[1];
        if (l.startsWith("??")) g.untracked++;
        else if (x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D")) g.conflicts++;
        else {
          if (x !== " ") g.staged++;
          if (y === "M") g.modified++;
          if (y === "D" || x === "D") g.deleted++;
        }
      }
      g.clean = !g.staged && !g.modified && !g.untracked && !g.deleted && !g.conflicts;
      done(g);
    });
  });
}

const FRAMEWORKS: [string, string][] = [
  ["next", "Next.js"], ["react", "React"], ["vue", "Vue"], ["svelte", "Svelte"], ["@angular/core", "Angular"], ["vite", "Vite"], ["electron", "Electron"],
  ["express", "Express"], ["fastify", "Fastify"], ["@nestjs/core", "NestJS"], ["vitest", "Vitest"], ["jest", "Jest"], ["mocha", "Mocha"], ["playwright", "Playwright"], ["tailwindcss", "Tailwind"],
];

function readPackageJson(cwd: string): any | undefined {
  try {
    const f = join(cwd, "package.json");
    if (statSync(f).size > 1024 * 1024) return undefined;
    const j = JSON.parse(readFileSync(f, "utf8"));
    return j && typeof j === "object" ? j : undefined;
  } catch { return undefined; }
}

function detectPackageManager(cwd: string, pkg: any): string | undefined {
  const pm = typeof pkg?.packageManager === "string" ? pkg.packageManager.split("@")[0] : undefined;
  if (pm && /^(npm|pnpm|yarn|bun)$/.test(pm)) return pm;
  const has = (f: string) => existsSync(join(cwd, f));
  if (has("pnpm-lock.yaml")) return "pnpm";
  if (has("yarn.lock")) return "yarn";
  if (has("bun.lockb") || has("bun.lock")) return "bun";
  if (has("package-lock.json")) return "npm";
  return pkg ? "npm" : undefined;
}

function detectTests(cwd: string, pkg: any, names: Set<string>): boolean {
  if (typeof pkg?.scripts?.test === "string" && !/no test specified/i.test(pkg.scripts.test)) return true;
  for (const d of ["test", "tests", "__tests__", "spec"]) if (names.has(d)) return true;
  for (const f of ["vitest.config.ts", "vitest.config.js", "jest.config.js", "jest.config.ts", "pytest.ini", "conftest.py", "playwright.config.ts"]) if (names.has(f)) return true;
  // one shallow level: src/*.test.* or src/**/__tests__ are the common layouts
  try {
    for (const d of ["src", "packages", "apps", "lib"]) {
      if (!names.has(d)) continue;
      const sub = readdirSync(join(cwd, d), { withFileTypes: true }).slice(0, 200);
      if (sub.some((e) => e.isFile() && /\.(test|spec)\.[cm]?[jt]sx?$|_test\.(go|py)$/.test(e.name))) return true;
      if (sub.some((e) => e.isDirectory() && (e.name === "__tests__" || e.name === "tests"))) return true;
      for (const e of sub.filter((x) => x.isDirectory()).slice(0, 20)) {
        if (readdirSync(join(cwd, d, e.name)).some((n) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(n))) return true;
      }
    }
  } catch { /* ignore */ }
  return false;
}

/** Everything except git is synchronous and cheap (one directory listing + package.json). */
export function readProjectFiles(cwd: string): Omit<ProjectInfo, "git"> {
  let names = new Set<string>();
  try { names = new Set(readdirSync(cwd)); } catch { /* unreadable */ }
  const pkg = readPackageJson(cwd);
  const languages: string[] = [];
  const add = (c: boolean, l: string) => { if (c && !languages.includes(l)) languages.push(l); };
  add(names.has("tsconfig.json") || !!(pkg?.devDependencies?.typescript || pkg?.dependencies?.typescript), "TypeScript");
  add(!!pkg, "JavaScript");
  add(names.has("pyproject.toml") || names.has("requirements.txt") || names.has("setup.py"), "Python");
  add(names.has("Cargo.toml"), "Rust");
  add(names.has("go.mod"), "Go");
  add(names.has("pom.xml") || names.has("build.gradle") || names.has("build.gradle.kts"), "Java/Kotlin");
  add([...names].some((n) => /\.(csproj|sln)$/.test(n)), "C#");
  add(names.has("Gemfile"), "Ruby");
  add(names.has("composer.json"), "PHP");
  const deps = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) } as Record<string, unknown>;
  const frameworks = FRAMEWORKS.filter(([k]) => k in deps).map(([, v]) => v).slice(0, 8);
  if (names.has("pnpm-workspace.yaml") || pkg?.workspaces) frameworks.unshift("monorepo");
  const scripts = pkg?.scripts && typeof pkg.scripts === "object" ? Object.keys(pkg.scripts).filter((k) => /^[\w:.-]{1,40}$/.test(k)).slice(0, 14) : undefined;
  return {
    cwd,
    os: `${process.platform} ${process.arch}`,
    shell: isWin ? "cmd.exe" : "/bin/sh",
    ...(detectPackageManager(cwd, pkg) ? { packageManager: detectPackageManager(cwd, pkg) } : {}),
    ...(typeof pkg?.name === "string" ? { packageName: pkg.name.slice(0, 80) } : {}),
    ...(scripts?.length ? { scripts } : {}),
    languages,
    frameworks,
    hasTests: detectTests(cwd, pkg, names),
  };
}

/** Compact text for the system prompt, hard-capped (~1.5 KB). */
export function formatProjectContext(p: ProjectInfo, maxBytes = PROJECT_CONTEXT_MAX_BYTES): string {
  const lines = ["Project context:"];
  lines.push(`- cwd: ${p.cwd}`);
  lines.push(`- OS: ${p.os}; shell for the bash tool: ${p.shell}`);
  if (p.git) {
    const g = p.git;
    const parts = [g.staged && `${g.staged} staged`, g.modified && `${g.modified} modified`, g.deleted && `${g.deleted} deleted`, g.untracked && `${g.untracked} untracked`, g.conflicts && `${g.conflicts} conflicts`].filter(Boolean);
    const sync = [g.ahead && `ahead ${g.ahead}`, g.behind && `behind ${g.behind}`].filter(Boolean).join(", ");
    lines.push(`- git: branch ${g.branch}${sync ? ` (${sync})` : ""}; ${g.clean ? "clean" : parts.join(", ")}`);
  } else lines.push("- git: not a git repository");
  if (p.packageName || p.packageManager) lines.push(`- package: ${[p.packageName, p.packageManager && `manager ${p.packageManager}`].filter(Boolean).join(", ")}`);
  if (p.scripts?.length) lines.push(`- scripts: ${p.scripts.join(", ")}`);
  if (p.languages.length) lines.push(`- languages: ${p.languages.join(", ")}`);
  if (p.frameworks.length) lines.push(`- frameworks/tools: ${p.frameworks.join(", ")}`);
  lines.push(`- tests: ${p.hasTests ? "present" : "none found"}`);
  let text = lines.join("\n");
  if (Buffer.byteLength(text) > maxBytes) text = Buffer.from(text).subarray(0, maxBytes - 3).toString("utf8").replace(/�$/, "") + "...";
  return text;
}

const cache = new Map<string, { info: ProjectInfo; text: string }>();
const inflight = new Map<string, Promise<ProjectInfo>>();
const key = (cwd: string) => resolve(cwd);

/** Compute (or return the cached) project info for a workspace. `refresh` recomputes. */
export function projectInfo(cwd: string, opts: { refresh?: boolean } = {}): Promise<ProjectInfo> {
  const k = key(cwd);
  const hit = cache.get(k);
  if (hit && !opts.refresh) return Promise.resolve(hit.info);
  const running = inflight.get(k);
  if (running && !opts.refresh) return running;
  const files = readProjectFiles(k);
  const p = readGit(k).then((git) => {
    const info: ProjectInfo = { ...files, ...(git ? { git } : {}) };
    if (inflight.get(k) === p) cache.set(k, { info, text: formatProjectContext(info) });
    return info;
  }).finally(() => { if (inflight.get(k) === p) inflight.delete(k); });
  inflight.set(k, p);
  return p;
}

/** Synchronous view for the system-prompt builder: "" until projectInfo(cwd) has completed once. */
export function cachedProjectContext(cwd: string): string {
  return cache.get(key(cwd))?.text ?? "";
}
export function clearProjectCache(cwd?: string) {
  if (cwd !== undefined) {
    const k = key(cwd);
    cache.delete(k);
    inflight.delete(k);
  } else {
    cache.clear();
    inflight.clear();
  }
}
