import { isSecretEnvName } from "./safety.js";
import { familyOf, pickShellKind, type ShellKind } from "./shell.js";

export type CmdRisk = "read" | "write" | "destructive";
export interface Classification {
  risk: CmdRisk;
  reason: string;
  /** Normalised first 1-2 words of the (first non-cd) command, e.g. "npm test", "git commit", "rm". */
  prefix: string;
  /** True when the command has several statements, pipes or substitutions (an allow-prefix rule should not apply blindly). */
  compound: boolean;
}

type Fam = "ps" | "cmd" | "sh";
interface R { risk: CmdRisk; reason: string }
const RANK: Record<CmdRisk, number> = { read: 0, write: 1, destructive: 2 };
const mk = (risk: CmdRisk, reason: string): R => ({ risk, reason });
const worse = (a: R, b: R): R => (RANK[b.risk] > RANK[a.risk] ? b : a);

// ------------------------------------------------------------------ tokenizer

interface Word { text: string; block?: string }
interface Seg { words: Word[]; subs: string[]; outRedirect: boolean; heredoc: boolean; op: string }
class ParseError extends Error {}

const newSeg = (): Seg => ({ words: [], subs: [], outRedirect: false, heredoc: false, op: "" });
const NULL_DEVICES = /^(\/dev\/null|nul:?|\$null|\/dev\/stderr|\/dev\/stdout)$/i;

function readBalanced(src: string, start: number, open: string, close: string, fam: Fam): [string, number] {
  let depth = 0;
  let q: string | null = null;
  for (let j = start; j < src.length; j++) {
    const c = src[j];
    if (q) {
      if (c === "\\" && q === '"' && fam === "sh") j++;
      else if (c === q) q = null;
      continue;
    }
    if (c === "'" || c === '"') { q = c; continue; }
    if (c === "`" && fam === "ps") { j++; continue; }
    if (c === open) depth++;
    else if (c === close && --depth === 0) return [src.slice(start + 1, j), j];
  }
  throw new ParseError(`unbalanced ${open}`);
}

function tokenize(src: string, fam: Fam): Seg[] {
  const segs: Seg[] = [];
  let seg = newSeg();
  let word = "";
  let has = false;
  let quoted = false;
  let redir: "out" | "in" | null = null;

  const endWord = () => {
    if (!has) return;
    if (redir) {
      if (redir === "out" && !NULL_DEVICES.test(word)) seg.outRedirect = true;
      redir = null;
    } else seg.words.push({ text: word });
    word = ""; has = false; quoted = false;
  };
  const endSeg = (op: string) => {
    endWord();
    if (redir === "out") seg.outRedirect = true;
    redir = null;
    seg.op = op;
    if (seg.words.length || seg.subs.length || seg.outRedirect || seg.heredoc) segs.push(seg);
    seg = newSeg();
  };
  const addSub = (inner: string) => { seg.subs.push(inner); word += "$()"; has = true; };

  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (c === " " || c === "\t") { endWord(); i++; continue; }
    if (c === "\r") { i++; continue; }
    if (c === "\n") { endSeg("\n"); i++; continue; }
    if (c === "#" && !has && fam !== "cmd") {
      if (fam === "ps" && n === "<") { const e = src.indexOf("#>", i + 2); i = e < 0 ? src.length : e + 2; continue; }
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (c === "'") {
      has = true; quoted = true; i++;
      for (;;) {
        if (i >= src.length) throw new ParseError("unterminated '");
        if (src[i] === "'") {
          if (fam === "ps" && src[i + 1] === "'") { word += "'"; i += 2; continue; }
          i++; break;
        }
        word += src[i++];
      }
      continue;
    }
    if (c === '"') {
      has = true; quoted = true; i++;
      for (;;) {
        if (i >= src.length) throw new ParseError('unterminated "');
        const d = src[i];
        if (d === '"') {
          if (fam === "ps" && src[i + 1] === '"') { word += '"'; i += 2; continue; }
          i++; break;
        }
        if (fam === "sh" && d === "\\") { word += src[i + 1] ?? ""; i += 2; continue; }
        if (fam === "ps" && d === "`") { word += src[i + 1] ?? ""; i += 2; continue; }
        if (d === "$" && src[i + 1] === "(" && fam !== "cmd") {
          const [inner, end] = readBalanced(src, i + 1, "(", ")", fam);
          if (src[i + 2] !== "(") seg.subs.push(inner);
          word += "$()"; i = end + 1; continue;
        }
        if (d === "`" && fam === "sh") {
          const e = src.indexOf("`", i + 1);
          if (e < 0) throw new ParseError("unterminated `");
          seg.subs.push(src.slice(i + 1, e)); word += "$()"; i = e + 1; continue;
        }
        word += d; i++;
      }
      continue;
    }
    if (c === "\\" && fam === "sh") {
      if (n === "\n") { i += 2; continue; }
      word += n ?? ""; has = true; quoted = true; i += 2; continue;
    }
    if (c === "`") {
      if (fam === "ps") { word += n ?? ""; has = true; i += 2; continue; }
      if (fam === "sh") {
        const e = src.indexOf("`", i + 1);
        if (e < 0) throw new ParseError("unterminated `");
        addSub(src.slice(i + 1, e)); i = e + 1; continue;
      }
    }
    if (c === "^" && fam === "cmd") { word += n ?? ""; has = true; i += 2; continue; }
    if (c === "$" && n === "(" && fam !== "cmd") {
      const [inner, end] = readBalanced(src, i + 1, "(", ")", fam);
      if (src[i + 2] !== "(") seg.subs.push(inner);
      word += "$()"; has = true; i = end + 1; continue;
    }
    if (c === "$" && n === "{") {
      const e = src.indexOf("}", i);
      if (e < 0) throw new ParseError("unterminated ${");
      word += src.slice(i, e + 1); has = true; i = e + 1; continue;
    }
    if (c === "@" && n === "(" && fam === "ps") {
      const [inner, end] = readBalanced(src, i + 1, "(", ")", fam);
      addSub(inner); i = end + 1; continue;
    }
    if (c === "(" && !has) {
      const [inner, end] = readBalanced(src, i, "(", ")", fam);
      seg.subs.push(inner); i = end + 1;
      // A group is an expression/argument: make it a placeholder word so `(x) foo` is not read as a bare command.
      word = "()"; has = true; endWord();
      continue;
    }
    if (c === "{" && !has && fam === "ps") {
      const [inner, end] = readBalanced(src, i, "{", "}", fam);
      if (redir) { redir = null; } else seg.words.push({ text: "{}", block: inner });
      i = end + 1; continue;
    }
    if (c === ";") { endSeg(";"); i++; continue; }
    if (c === "&") {
      if (n === "&") { endSeg("&&"); i += 2; continue; }
      if (n === ">") {
        endWord(); i += 2; if (src[i] === ">") i++;
        redir = "out"; continue;
      }
      if (fam === "ps" && !has && seg.words.length === 0) { i++; continue; } // call operator
      endSeg("&"); i++; continue;
    }
    if (c === "|") {
      if (n === "|") { endSeg("||"); i += 2; continue; }
      endSeg("|"); i += n === "&" ? 2 : 1; continue;
    }
    if (c === ">") {
      if (has && !quoted && /^(\d+|\*)$/.test(word)) { word = ""; has = false; } else endWord();
      let j = i + 1;
      if (src[j] === ">") j++;
      if (src[j] === "&" && /[\d-]/.test(src[j + 1] ?? "")) { i = j + 2; continue; } // 2>&1
      if (src[j] === "&") j++;
      if (src[j] === "|") j++;
      redir = "out"; i = j; continue;
    }
    if (c === "<") {
      endWord();
      if (n === "<" && src[i + 2] === "<") { redir = "in"; i += 3; continue; } // here-string
      if (n === "<") { seg.heredoc = true; i += 2; continue; }
      if (n === "(") {
        const [inner, end] = readBalanced(src, i + 1, "(", ")", fam);
        seg.subs.push(inner); i = end + 1; word = "()"; has = true; endWord(); continue;
      }
      redir = "in"; i++; continue;
    }
    word += c; has = true; i++;
  }
  endSeg("");
  return segs;
}

// ------------------------------------------------------------------ tables

const set = (s: string) => new Set(s.split(/\s+/).filter(Boolean));

const READ_SIMPLE = set(`
  ls dir cat type head tail pwd echo printf which where wc tree du df whoami date uname id groups ver uptime ps tasklist netstat
  file stat basename dirname realpath readlink md5sum sha1sum sha256sum shasum cksum cut tr nl column fold rev tac od xxd hexdump strings
  less more diff cmp comm paste join expand test [ true false : sleep seq jq vol systeminfo nproc free lsof pstree arch locale
  grep egrep fgrep rg ag findstr select-string sls
  get-childitem gci get-content gc get-item gi get-itemproperty gp get-location gl get-command gcm get-help help man get-process gps
  get-service gsv get-date get-host get-variable gv get-alias gal get-member gm test-path resolve-path split-path join-path convert-path
  measure-object measure select-object select where-object ? group-object group format-table ft format-list fl format-wide out-string
  out-host out-null write-output write-host get-filehash get-acl get-psdrive get-module get-computerinfo compare-object convertto-json
  convertfrom-json convertto-csv convertfrom-csv new-timespan get-culture get-ciminstance get-wmiobject get-childitemproperty
  cd chdir pushd popd set-location sl push-location pop-location
`);

const NET_CMDS = set("curl wget iwr irm invoke-webrequest invoke-restmethod ftp tftp");
const INTERP_CMDS = set("sh bash zsh dash ksh fish pwsh powershell cmd iex invoke-expression python python3 node perl ruby php lua deno bun source");
const SUBCMD_TOOLS = set("git npm pnpm yarn npx docker kubectl cargo go dotnet pip pip3 gh az aws gcloud terraform make mvn gradle brew apt apt-get winget choco bun deno uv");
const VERSION_TOOLS = set("node npm pnpm yarn npx python python3 pip pip3 git go cargo rustc java javac dotnet deno bun tsc docker kubectl gh uv make gcc g++ clang cmake pwsh powershell ruby php perl terraform");
const DESTRUCTIVE_CMDS = set(`
  format diskpart mkfs fdisk parted wipefs shred srm sdelete shutdown reboot halt poweroff restart-computer stop-computer logoff
  taskkill pkill killall stop-process remove-itemproperty clear-disk format-volume initialize-disk remove-partition cipher vssadmin
`);
const REMOVE_CMDS = set("rm rmdir rd del erase remove-item ri");
const OPAQUE_BLOCK_OK = set("where-object where ? select-object select sort-object group-object measure-object");

const GIT_READ = set(`
  status diff log show blame shortlog describe rev-parse rev-list ls-files ls-tree ls-remote cat-file show-ref merge-base name-rev grep
  diff-tree diff-index diff-files for-each-ref count-objects verify-commit check-ignore var version help whatchanged
`);
const NPM_READ = set("ls list ll la view info show outdated search explain why bin root prefix ping whoami help version-info docs fund");

const SQL_DESTRUCTIVE = /\bdrop\s+(database|table|schema|index|user|view)\b|\btruncate\s+(table\s+)?\w|\bdelete\s+from\s+\w+\s*(;|"|'|$)/i;
const REG_PATH = /^(hklm|hkcu|hkcr|hku|hkey_)/i;

// ------------------------------------------------------------------ helpers

const lc = (s: string) => s.toLowerCase();
const SAFE_DIRS = /^(\/bin|\/usr\/bin|\/usr\/local\/bin|\/sbin|\/usr\/sbin)$|[\\/](system32|windowspowershell[\\/]v1\.0|windows)$|[\\/]git[\\/](usr[\\/])?(bin|cmd)$|[\\/]powershell[\\/]\d+$/i;

/** Normalise a command word: basename, no extension, lowercase unless bash. `plain` = no (untrusted) directory part. */
function cmdName(w: string, fam: Fam): { name: string; plain: boolean } {
  const m = /^(.*)[\\/]([^\\/]*)$/.exec(w);
  const dir = m ? m[1] : "";
  let base = m ? m[2] : w;
  base = base.replace(/\.(exe|cmd|bat|com|ps1)$/i, "");
  if (fam !== "sh") base = lc(base);
  else if (/^[A-Z]/.test(base)) base = base; // bash is case-sensitive: LS is not ls
  return { name: base, plain: !m || SAFE_DIRS.test(dir) };
}

function flagsOf(args: string[]): string[] { return args.filter((a) => /^[-/][A-Za-z?]/.test(a) || a.startsWith("--")); }
function hasShort(args: string[], ch: string): boolean {
  return args.some((a) => /^-[A-Za-z]+$/.test(a) && a.includes(ch));
}
function hasAny(args: string[], names: string[]): boolean {
  const l = args.map(lc);
  return names.some((n) => l.includes(n));
}
/** PowerShell parameter match by unambiguous prefix, e.g. -r/-rec/-recurse for "recurse". */
function psParam(args: string[], full: string, min = 1): boolean {
  return args.some((a) => {
    const m = /^-([A-Za-z]+)(:.*)?$/.exec(a);
    if (!m) return false;
    const b = lc(m[1]);
    return b.length >= min && full.startsWith(b);
  });
}

function secretRef(words: string[]): string | null {
  const re = /\$\{?(?:env:)?([A-Za-z_][A-Za-z0-9_]*)\}?|%([A-Za-z_][A-Za-z0-9_]*)%|\benv:([A-Za-z_][A-Za-z0-9_]*)/g;
  for (const w of words) {
    for (let m = re.exec(w); m; m = re.exec(w)) {
      const name = m[1] ?? m[2] ?? m[3];
      if (name && isSecretEnvName(name)) return name;
    }
  }
  return null;
}

function prefixOf(name: string, rest: string[]): string {
  const second = rest[0];
  if (SUBCMD_TOOLS.has(name) && second && /^[a-z][a-z0-9:_-]*$/i.test(second) && !second.startsWith("-")) return `${name} ${lc(second)}`;
  return name;
}

// ------------------------------------------------------------------ per-command rules

interface SegResult { r: R; prefix: string; net: boolean; interp: boolean; isCd: boolean }

function gitRisk(args: string[]): R {
  let i = 0;
  while (i < args.length && args[i].startsWith("-")) {
    const a = args[i];
    if (a === "-C" || a === "--git-dir" || a === "--work-tree") i += 2;
    else if (a === "-c" || a.startsWith("-c")) return mk("write", "git -c can run configured commands");
    else i++;
  }
  const sub = args[i];
  const a = args.slice(i + 1);
  const la = a.map(lc);
  if (!sub) return mk("read", "git without subcommand");
  const pathspecAll = a.some((x) => x === "." || x === ":/" || x === "*" || x === ":/." || x === "./");
  switch (sub) {
    case "push": {
      const force = a.some((x) => x === "-f" || x === "--force" || x.startsWith("--force-with-lease") || x === "--mirror" || x === "--delete" || x === "-d" || /^\+/.test(x) || /^:[^:]/.test(x)) || (hasShort(a, "f") && a.some((x) => /^-[a-z]+$/.test(x)));
      return force ? mk("destructive", "git push --force/--delete rewrites or deletes remote history") : mk("write", "git push");
    }
    case "reset": return la.includes("--hard") ? mk("destructive", "git reset --hard discards local changes") : mk("write", "git reset");
    case "clean":
      if (la.includes("-n") || la.includes("--dry-run")) return mk("read", "git clean dry run");
      return a.some((x) => /^-[a-z]*f/i.test(x) || x === "--force") ? mk("destructive", "git clean -f deletes untracked files") : mk("write", "git clean");
    case "checkout":
      if (a.includes("--") && pathspecAll) return mk("destructive", "git checkout -- . discards working tree changes");
      if (pathspecAll || la.includes("-f") || la.includes("--force")) return mk("destructive", "git checkout of the whole tree/-f discards changes");
      return mk("write", "git checkout");
    case "switch": return la.includes("-f") || la.includes("--force") || la.includes("--discard-changes") ? mk("destructive", "git switch -f discards changes") : mk("write", "git switch");
    case "restore": {
      const stagedOnly = la.includes("--staged") && !la.includes("--worktree") && !la.includes("-w");
      return pathspecAll && !stagedOnly ? mk("destructive", "git restore of the whole tree discards changes") : mk("write", "git restore");
    }
    case "branch": {
      if (a.some((x) => x === "-D" || (x === "--delete" && la.includes("--force")) || x === "-fd" || x === "-df")) return mk("destructive", "git branch -D deletes a branch");
      const wf = new Set(["-d", "-m", "-M", "-c", "-C", "-f", "-u", "-t", "--delete", "--move", "--copy", "--force", "--edit-description", "--track", "--set-upstream-to", "--unset-upstream"]);
      if (a.some((x) => wf.has(x) || x.startsWith("--set-upstream-to"))) return mk("write", "git branch modifies branches");
      const listing = a.some((x) => ["-l", "--list", "--contains", "--merged", "--no-merged", "--points-at"].includes(x));
      const positional = a.filter((x) => !x.startsWith("-"));
      return positional.length && !listing ? mk("write", "git branch creates a branch") : mk("read", "git branch listing");
    }
    case "tag": {
      if (a.some((x) => x === "-d" || x === "--delete" || x === "-f" || x === "-a" || x === "-s" || x === "-m")) return mk("write", "git tag modifies tags");
      const listing = a.some((x) => ["-l", "--list", "-n", "--contains", "--merged", "--points-at"].includes(x));
      return a.filter((x) => !x.startsWith("-")).length && !listing ? mk("write", "git tag creates a tag") : mk("read", "git tag listing");
    }
    case "remote": {
      const s = a.find((x) => !x.startsWith("-"));
      return !s || s === "show" || s === "get-url" ? mk("read", "git remote listing") : mk("write", "git remote modifies remotes");
    }
    case "stash": {
      const s = a[0];
      if (s === "drop" || s === "clear") return mk("destructive", "git stash drop/clear discards stashed work");
      return s === "list" || s === "show" ? mk("read", "git stash list") : mk("write", "git stash");
    }
    case "reflog": return a[0] === "expire" || a[0] === "delete" ? mk("destructive", "git reflog expire/delete") : mk("read", "git reflog");
    case "config": {
      const get = la.some((x) => ["--get", "--get-all", "--get-regexp", "--list", "-l"].includes(x));
      return get && !la.some((x) => ["--unset", "--add", "--replace-all", "--edit", "-e"].includes(x)) ? mk("read", "git config read") : mk("write", "git config writes");
    }
    case "worktree": return a[0] === "list" ? mk("read", "git worktree list") : mk("write", "git worktree");
    case "submodule": return a[0] === "status" ? mk("read", "git submodule status") : mk("write", "git submodule");
    case "filter-branch": case "filter-repo": case "prune": return mk("destructive", `git ${sub} rewrites/deletes history`);
    case "gc": return la.some((x) => x.startsWith("--prune=now")) ? mk("destructive", "git gc --prune=now") : mk("write", "git gc");
    case "update-ref": return la.includes("-d") ? mk("destructive", "git update-ref -d") : mk("write", "git update-ref");
  }
  if (GIT_READ.has(sub)) {
    if (la.some((x) => x.startsWith("--output") || x === "--ext-diff")) return mk("write", `git ${sub} with --output writes a file`);
    return mk("read", `git ${sub}`);
  }
  return mk("write", `git ${sub}`);
}

function pkgRisk(name: string, args: string[]): R {
  const sub = args.find((x) => !x.startsWith("-"));
  if (!sub) {
    if (args.some((x) => ["-v", "--version", "-V"].includes(x))) return mk("read", `${name} version`);
    return name === "yarn" ? mk("write", "yarn install") : mk("write", `${name} without subcommand`);
  }
  if (NPM_READ.has(sub)) return mk("read", `${name} ${sub}`);
  const rest = args.slice(args.indexOf(sub) + 1);
  if (sub === "config" || sub === "c") return ["get", "list", "ls"].includes(rest[0]) ? mk("read", `${name} config read`) : mk("write", `${name} config`);
  if (sub === "audit") return rest.includes("fix") ? mk("write", "npm audit fix") : mk("read", "npm audit");
  if (sub === "version" && !rest.length) return mk("read", `${name} version`);
  return mk("write", `${name} ${sub}`);
}

function dockerLike(name: string, args: string[]): R | null {
  const sub = args.find((x) => !x.startsWith("-"));
  if (name === "docker") {
    if (sub && ["ps", "images", "logs", "inspect", "info", "version", "stats", "top", "port", "diff", "history"].includes(sub)) return mk("read", `docker ${sub}`);
    if (sub === "compose" || sub === "network" || sub === "volume" || sub === "image" || sub === "container") {
      const s2 = args[args.indexOf(sub) + 1];
      if (["ls", "ps", "logs", "config", "inspect", "list"].includes(s2)) return mk("read", `docker ${sub} ${s2}`);
    }
  }
  if (name === "kubectl" && sub && ["get", "describe", "logs", "version", "top", "api-resources", "explain", "cluster-info"].includes(sub)) return mk("read", `kubectl ${sub}`);
  if (name === "gh") {
    const s2 = args.filter((x) => !x.startsWith("-"))[1];
    if (sub && ["pr", "issue", "repo", "run", "release", "workflow", "gist"].includes(sub) && s2 && ["list", "view", "status", "diff", "checks"].includes(s2)) return mk("read", `gh ${sub} ${s2}`);
    if (sub === "api" || sub === "auth") return mk("write", `gh ${sub}`);
  }
  if (name === "cargo" && sub && ["tree", "metadata", "search", "locate-project"].includes(sub)) return mk("read", `cargo ${sub}`);
  if (name === "go" && sub && ["version", "env", "list"].includes(sub)) return mk("read", `go ${sub}`);
  if ((name === "pip" || name === "pip3") && sub && ["list", "show", "freeze", "check"].includes(sub)) return mk("read", `pip ${sub}`);
  if (name === "dotnet" && args.some((x) => ["--info", "--list-sdks", "--list-runtimes", "--version"].includes(x))) return mk("read", "dotnet info");
  return null;
}

function removeRisk(name: string, args: string[], fam: Fam): R {
  const lows = args.map(lc);
  if (args.some((a) => REG_PATH.test(a))) return mk("destructive", "deletes registry keys");
  if (name === "del" || name === "erase" || name === "rd" || name === "rmdir") {
    if (lows.some((a) => a === "/s" || a === "/f")) return mk("destructive", `${name} /s or /f deletes recursively/forcibly`);
  }
  // recursive flag: sh-style bundles (-rf) or PowerShell -Recurse by prefix
  const rec = args.some((a) => {
    if (a === "--recursive") return true;
    const m = /^-([A-Za-z]+)$/.exec(a);
    if (!m) return false;
    const b = lc(m[1]);
    if ("recurse".startsWith(b)) return true;
    return b.length <= 4 && b.includes("r") && !"force".startsWith(b);
  });
  if (rec) return mk("destructive", `${name} with recursive flag deletes a directory tree`);
  return mk("write", `${name} deletes files`);
}

function classifyWords(name: string, plain: boolean, words: string[], fam: Fam, depth: number, blocks: string[]): R {
  const args = words.slice(1);
  const la = args.map(lc);

  // inline interpreters
  if (name === "powershell" || name === "pwsh") {
    if (psParam(args, "encodedcommand", 1) && args.some((a) => /^-e/i.test(a)) && !args.some((a) => /^-(c|co|com|comm|comma|comman|command)$/i.test(a))) return mk("destructive", "PowerShell encoded command hides its content");
    const ci = args.findIndex((a) => /^-(c|co|com|comm|comma|comman|command)$/i.test(a));
    if (ci >= 0 && args[ci + 1] !== undefined) return worse(mk("read", "powershell -Command"), innerRisk(args.slice(ci + 1).join(" "), "ps", depth));
    return mk("write", "powershell session/script");
  }
  if (["bash", "sh", "zsh", "dash", "ksh"].includes(name)) {
    const ci = args.findIndex((a) => /^-[a-z]*c[a-z]*$/.test(a));
    if (ci >= 0 && args[ci + 1] !== undefined) return innerRisk(args[ci + 1], "sh", depth);
    return mk("write", `${name} runs a script`);
  }
  if (name === "cmd") {
    const ci = la.findIndex((a) => a === "/c" || a === "/k" || a === "/r");
    if (ci >= 0 && args[ci + 1] !== undefined) return innerRisk(args.slice(ci + 1).join(" "), "cmd", depth);
    return mk("write", "cmd session");
  }
  if (name === "iex" || name === "invoke-expression") return mk("write", "Invoke-Expression runs arbitrary code");
  if (name === "eval" || name === "source" || name === "." || name === "exec") return mk("write", `${name} runs arbitrary code`);

  // destructive families
  if (REMOVE_CMDS.has(name)) return removeRisk(name, args, fam);
  if (name.startsWith("mkfs")) return mk("destructive", "mkfs formats a filesystem");
  if (DESTRUCTIVE_CMDS.has(name)) {
    if (name === "cipher") return la.some((a) => a === "/w" || a.startsWith("/w:")) ? mk("destructive", "cipher /w wipes free space") : mk("write", "cipher");
    return mk("destructive", `${name} is destructive`);
  }
  if (name === "dd") return args.some((a) => a.startsWith("of=")) ? mk("destructive", "dd writes raw data to a target") : mk("write", "dd");
  if (name === "reg") return la[0] === "delete" ? mk("destructive", "reg delete removes registry keys") : la[0] === "query" ? mk("read", "reg query") : mk("write", "reg");
  if (name === "chmod" || name === "chown" || name === "chgrp" || name === "icacls") {
    const rec = args.some((a) => a === "-R" || a === "--recursive" || a === "/t");
    const wide = args.some((a) => /^(0?777|a\+rwx|ugo\+rwx|0?666|everyone:)/i.test(a));
    return rec && wide ? mk("destructive", `${name} -R with wide-open permissions`) : mk("write", name);
  }
  if (name === "git") return gitRisk(args);
  if (["npm", "pnpm", "yarn"].includes(name)) return pkgRisk(name, args);

  // version probes
  if (VERSION_TOOLS.has(name) && args.length === 1 && ["-v", "--version", "-V", "version", "-version", "--info"].includes(args[0])) return mk("read", `${name} version`);
  const dl = dockerLike(name, args);
  if (dl) return dl;

  // read commands with write-capable options
  if (READ_SIMPLE.has(name)) {
    if (!plain) return mk("write", `${name} from an unrecognised directory`);
    if ((name === "rg" || name === "ag") && la.some((a) => a.startsWith("--pre") || a === "--search-zip")) return mk("write", "rg --pre runs a command");
    if (name === "tree" && la.includes("-o")) return mk("write", "tree -o writes a file");
    if (name === "date" && (la.includes("-s") || la.some((a) => a.startsWith("--set")))) return mk("write", "date -s sets the clock");
    if (name === "set" && fam === "ps") return args.length ? mk("write", "Set-Variable") : mk("read", "set");
    if (["pushd", "popd", "cd", "chdir", "sl", "set-location", "push-location", "pop-location"].includes(name)) return mk("read", "changes only the session directory");
    if (name === "diff" && la.some((a) => a.startsWith("--output"))) return mk("write", "diff output");
    for (const b of blocks) {
      if (OPAQUE_BLOCK_OK.has(name) && !/(?:^|[\s(])[A-Za-z]+-[A-Za-z]+/.test(b) && /^[\w\s.$'"\-=!,*+\/\\:%\[\]@]*$/.test(b)) continue;
      return worse(mk("read", name), innerRisk(b, fam, depth));
    }
    return mk("read", `read-only command: ${name}`);
  }
  if (name === "sort") return args.some((a) => a === "-o" || a.startsWith("-o") || a.startsWith("--output")) ? mk("write", "sort -o writes a file") : mk("read", "sort");
  if (name === "uniq") return args.filter((a) => !a.startsWith("-")).length > 1 ? mk("write", "uniq output file") : mk("read", "uniq");
  if (name === "hostname") return args.filter((a) => !a.startsWith("-")).length ? mk("write", "hostname sets the name") : mk("read", "hostname");
  if (name === "ipconfig" || name === "ifconfig") return args.every((a) => /^[-/](all|a)$/i.test(a)) ? mk("read", name) : mk("write", name);
  if (name === "unzip" && (la.includes("-l") || la.includes("-z"))) return mk("read", "unzip -l lists");
  if (name === "env" || name === "printenv") {
    const bad = secretRef(args.map((a) => `$${a}`));
    if (name === "printenv" && args.every((a) => !isSecretEnvName(a))) return bad ? mk("write", "may print a secret") : mk("read", "printenv");
    if (name === "env" && !args.length) return mk("read", "env listing");
    return mk("write", `${name} with arguments`);
  }
  if (name === "set" && fam === "cmd") return !args.length ? mk("read", "set listing") : mk("write", "set modifies the environment");
  if (name === "find") {
    if (la.some((a) => a === "-delete")) return mk("destructive", "find -delete removes files");
    const ei = la.findIndex((a) => ["-exec", "-execdir", "-ok", "-okdir"].includes(a));
    if (ei >= 0) {
      const inner = args.slice(ei + 1);
      const end = inner.findIndex((a) => a === ";" || a === "+" || a === "\\;");
      return worse(mk("write", "find -exec runs commands"), innerWords(end < 0 ? inner : inner.slice(0, end), fam, depth));
    }
    if (la.some((a) => /^-f(print|printf|ls)/.test(a))) return mk("write", "find -fprint writes a file");
    return mk("read", "find");
  }
  if (name === "xargs") {
    const i = args.findIndex((a) => !a.startsWith("-"));
    return worse(mk("write", "xargs runs commands"), i >= 0 ? innerWords(args.slice(i), fam, depth) : mk("write", "xargs"));
  }
  return mk("write", `unrecognised command '${name}' (treated as write)`);
}

function innerWords(words: string[], fam: Fam, depth: number): R {
  if (!words.length) return mk("write", "empty command");
  const c = cmdName(words[0], fam);
  if (/[$%(]/.test(words[0])) return mk("write", "dynamic command");
  return classifyWords(c.name, c.plain, words, fam, depth + 1, []);
}

function innerRisk(text: string, fam: Fam, depth: number): R {
  if (depth >= 5) return mk("write", "nesting too deep");
  try { return classifyAll(text, fam, depth + 1).r; } catch { return mk("write", "could not parse nested command"); }
}

function classifySeg(seg: Seg, fam: Fam, depth: number): SegResult {
  let r = mk("read", "read-only");
  let net = false;
  let interp = false;
  if (seg.outRedirect) r = mk("write", "output redirection writes a file");
  if (seg.heredoc) r = worse(r, mk("write", "here-document"));
  for (const s of seg.subs) {
    const sub = depth >= 5 ? { r: mk("write", "nesting too deep"), net: false, interp: false } : classifyAll(s, fam, depth + 1);
    r = worse(r, sub.r);
    net ||= sub.net;
  }
  let words = seg.words.map((w) => w.text);
  const blocks = seg.words.filter((w) => w.block !== undefined).map((w) => w.block!);
  let floor: R | null = null;
  let isCd = false;
  if (!words.length) return { r, prefix: "", net, interp, isCd };

  // env-assignment prefixes and wrapper commands
  for (let guard = 0; guard < 8 && words.length; guard++) {
    if (fam === "sh" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) {
      words = words.slice(1);
      if (!words.length) return { r: worse(r, mk("write", "variable assignment")), prefix: "", net, interp, isCd };
      continue;
    }
    const w0 = cmdName(words[0], fam).name;
    if (w0 === "sudo" || w0 === "doas" || w0 === "runas") {
      floor = mk("write", `${w0} elevates privileges`);
      let i = 1;
      while (i < words.length && words[i].startsWith("-")) i += ["-u", "-g", "-h", "-p", "-C", "-D"].includes(words[i]) ? 2 : 1;
      words = words.slice(i);
      continue;
    }
    if (["time", "nohup", "command", "builtin", "stdbuf"].includes(w0)) {
      words = words.slice(1);
      while (words.length && words[0].startsWith("-")) words = words.slice(1);
      continue;
    }
    if (w0 === "nice" || w0 === "timeout") {
      let i = 1;
      while (i < words.length && (words[i].startsWith("-") || /^\d+[smhd]?$/.test(words[i]))) i++;
      words = words.slice(i);
      continue;
    }
    if (w0 === "env" && words.length > 1) {
      let i = 1;
      while (i < words.length && (/^[A-Za-z_]\w*=/.test(words[i]) || words[i] === "-i")) i++;
      if (i > 1 && i < words.length) { words = words.slice(i); continue; }
    }
    break;
  }
  if (!words.length) return { r, prefix: "", net, interp, isCd };
  if (floor) r = worse(r, floor);

  const head = words[0];
  if (/^[$%]/.test(head) || /[$%]/.test(head.replace(/\$\(\)/g, "")) && !/^\$\(\)$/.test(head)) {
    // dynamic command name ($cmd, %X%): cannot know what runs
    return { r: worse(r, mk("write", "dynamic command name")), prefix: "", net, interp, isCd };
  }
  if (head === "()" || head === "{}") return { r, prefix: "", net, interp, isCd };
  const { name, plain } = cmdName(head, fam);
  const rest = words.slice(1);
  isCd = ["cd", "chdir", "pushd", "popd", "set-location", "sl"].includes(name);
  net = net || NET_CMDS.has(name) || words.some((w) => /downloadstring|downloadfile|downloaddata|net\.webclient|invoke-webrequest|invoke-restmethod/i.test(w));
  interp = INTERP_CMDS.has(name);

  let base = classifyWords(name, plain, words, fam, depth, blocks);
  if (!plain && base.risk === "read") base = mk("write", `${name} from an unrecognised directory`);
  if (NET_CMDS.has(name) && base.risk === "read") base = mk("write", `${name} makes network requests`);
  if (RANK[base.risk] < 2 && SQL_DESTRUCTIVE.test(words.join(" ")) && base.risk !== "read") base = mk("destructive", "destructive SQL statement");
  if (base.risk === "read") {
    const s = secretRef(words);
    if (s) base = mk("write", `references secret-like variable ${s}`);
  }
  // network content handed to an interpreter via substitution/argument: iex (irm ...), bash -c "$(curl ...)"
  if ((interp || name === "iex" || name === "invoke-expression") && (seg.subs.length || rest.length)) {
    if (net) base = mk("destructive", "executes downloaded content");
  }
  r = worse(r, base);
  return { r, prefix: prefixOf(name, rest), net, interp: interp || name === "iex" || name === "invoke-expression", isCd };
}

interface All { r: R; prefix: string; compound: boolean; net: boolean; interp: boolean }

function classifyAll(text: string, fam: Fam, depth: number): All {
  if (depth > 5) throw new ParseError("nesting too deep");
  const segs = tokenize(text, fam);
  if (!segs.length) return { r: mk("write", "empty command"), prefix: "", compound: false, net: false, interp: false };
  let r = mk("read", "read-only");
  let net = false;
  let interp = false;
  let prefix = "";
  let anySub = false;
  const results: SegResult[] = [];
  for (const s of segs) {
    const sr = classifySeg(s, fam, depth);
    results.push(sr);
    if (RANK[sr.r.risk] > RANK[r.risk] || (r.risk === "read" && sr.r.risk === "read" && r.reason === "read-only")) r = worse(r, sr.r);
    net ||= sr.net;
    interp ||= sr.interp;
    anySub ||= s.subs.length > 0;
    if (!prefix && sr.prefix && !sr.isCd) prefix = sr.prefix;
  }
  if (!prefix) prefix = results.find((x) => x.prefix)?.prefix ?? "";
  // pipelines: network output piped into an interpreter
  for (let i = 0; i < segs.length; i++) {
    if (segs[i].op !== "|") continue;
    let a = i;
    while (a > 0 && segs[a - 1].op === "|") a--;
    let b = i + 1;
    while (b < segs.length - 1 && segs[b].op === "|") b++;
    const group = results.slice(a, b + 1);
    const firstNet = group.findIndex((g) => g.net);
    if (firstNet >= 0 && group.slice(firstNet + 1).some((g) => g.interp)) r = worse(r, mk("destructive", "pipes network content into a shell/interpreter"));
  }
  return { r, prefix, compound: segs.length > 1 || anySub, net, interp };
}

// ------------------------------------------------------------------ public API

/**
 * Classify a shell command line as read / write / destructive using a small tokenizer (quotes, operators,
 * redirections, substitutions, nested -c/-Command strings). Unknown or unparseable input is never 'read'.
 */
export function classifyCommand(command: string, shell?: ShellKind): Classification {
  const fam = familyOf(shell ?? pickShellKind());
  if (!command || !command.trim()) return { risk: "write", reason: "empty command", prefix: "", compound: false };
  if (command.includes("\0")) return { risk: "write", reason: "NUL byte in command", prefix: "", compound: false };
  if (/:\s*\(\s*\)\s*\{/.test(command)) return { risk: "destructive", reason: "fork bomb pattern", prefix: "", compound: false };
  try {
    const a = classifyAll(command, fam, 0);
    return { risk: a.r.risk, reason: a.r.reason, prefix: a.prefix, compound: a.compound };
  } catch (e: any) {
    return { risk: "write", reason: `could not parse command (${e?.message ?? "error"}); treated as write`, prefix: "", compound: true };
  }
}
