import type { ArtifactInfo } from "../types.js";

/** Artifacts side bar: a folder tree built from `artifacts.list` paths. Pure. */
export interface TreeFile { kind: "file"; name: string; path: string; artifact: ArtifactInfo }
export interface TreeDir { kind: "dir"; name: string; path: string; children: TreeNode[]; count: number }
export type TreeNode = TreeFile | TreeDir;
export interface TreeRow { node: TreeNode; depth: number }

const norm = (p: string) => p.replace(/\\/g, "/");
const segs = (p: string) => norm(p).split("/").filter(Boolean);
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** Longest common leading directory (segment-wise) of the given paths; the file name itself is never part of it. */
export function commonDir(paths: readonly string[]): string[] {
  if (!paths.length) return [];
  const all = paths.map((p) => segs(p).slice(0, -1));
  let n = all[0]!.length;
  for (const a of all) { let i = 0; while (i < n && i < a.length && a[i] === all[0]![i]) i++; n = i; }
  return all[0]!.slice(0, n);
}

/**
 * Tree of folders and files. Paths are shown relative to `base` (the working folder) when they live inside it, otherwise relative
 * to their common directory. Folders sort before files; both sort by natural name order.
 */
export function buildTree(list: readonly ArtifactInfo[], base?: string): TreeNode[] {
  const baseSegs = base ? segs(base) : [];
  const inside = (p: string) => { const s = segs(p); return baseSegs.length > 0 && s.length > baseSegs.length && baseSegs.every((x, i) => s[i]?.toLowerCase() === x.toLowerCase()); };
  const cut = list.length && list.every((a) => inside(a.path)) ? baseSegs.length : commonDir(list.map((a) => a.path)).length;
  const root: TreeDir = { kind: "dir", name: "", path: "", children: [], count: 0 };
  for (const a of list) {
    const s = segs(a.path).slice(cut);
    if (!s.length) continue;
    let dir = root;
    for (let i = 0; i < s.length - 1; i++) {
      const p = s.slice(0, i + 1).join("/");
      let next = dir.children.find((c): c is TreeDir => c.kind === "dir" && c.name === s[i]);
      if (!next) { next = { kind: "dir", name: s[i]!, path: p, children: [], count: 0 }; dir.children.push(next); }
      next.count++;
      dir = next;
    }
    dir.children.push({ kind: "file", name: s[s.length - 1]!, path: a.path, artifact: a });
  }
  const sort = (nodes: TreeNode[]) => {
    nodes.sort((a, b) => (a.kind === b.kind ? collator.compare(a.name, b.name) : a.kind === "dir" ? -1 : 1));
    for (const n of nodes) if (n.kind === "dir") sort(n.children);
  };
  sort(root.children);
  return root.children;
}

/** Rows to render: a collapsed folder hides its descendants. */
export function flattenTree(nodes: readonly TreeNode[], collapsed: ReadonlySet<string>, depth = 0, out: TreeRow[] = []): TreeRow[] {
  for (const n of nodes) {
    out.push({ node: n, depth });
    if (n.kind === "dir" && !collapsed.has(n.path)) flattenTree(n.children, collapsed, depth + 1, out);
  }
  return out;
}
export function dirPaths(nodes: readonly TreeNode[], out: string[] = []): string[] {
  for (const n of nodes) if (n.kind === "dir") { out.push(n.path); dirPaths(n.children, out); }
  return out;
}
/** True when the tree has at least one folder (flat lists do not need a tree). */
export const hasFolders = (nodes: readonly TreeNode[]) => nodes.some((n) => n.kind === "dir");
