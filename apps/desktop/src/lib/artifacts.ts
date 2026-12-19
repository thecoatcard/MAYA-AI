import type { ArtifactInfo } from "./types.js";

/** Artifacts page logic: classification by extension, filter/sort/search, optimistic list edits. Pure + unit tested. */
export type ArtType = "doc" | "slides" | "sheet" | "pdf" | "image" | "code" | "md" | "other";
export type SortKey = "newest" | "name" | "size";

export const ART_TYPES: ArtType[] = ["doc", "slides", "sheet", "pdf", "image", "code", "md", "other"];
export const ART_LABEL: Record<ArtType, string> = { doc: "Documents", slides: "Slides", sheet: "Spreadsheets", pdf: "PDF", image: "Images", code: "Code", md: "Markdown", other: "Other" };
export const ART_KIND: Record<ArtType, string> = { doc: "Document", slides: "Slides", sheet: "Spreadsheet", pdf: "PDF", image: "Image", code: "Code", md: "Markdown", other: "File" };
/** CSS custom property that carries each type's accent colour (defined in theme.css for both themes). */
export const ART_COLOR: Record<ArtType, string> = {
  doc: "var(--kind-docx)", slides: "var(--kind-pptx)", sheet: "var(--kind-xlsx)", pdf: "var(--kind-pdf)", image: "var(--kind-image)",
  code: "var(--kind-code, var(--info))", md: "var(--kind-md, var(--accent))", other: "var(--dim)",
};

const EXT: Record<string, ArtType> = {
  docx: "doc", doc: "doc", rtf: "doc", odt: "doc",
  pptx: "slides", ppt: "slides", odp: "slides", key: "slides",
  xlsx: "sheet", xls: "sheet", csv: "sheet", tsv: "sheet", ods: "sheet",
  pdf: "pdf",
  png: "image", jpg: "image", jpeg: "image", gif: "image", webp: "image", bmp: "image", svg: "image", ico: "image",
  md: "md", markdown: "md", mdx: "md",
  ts: "code", tsx: "code", js: "code", jsx: "code", mjs: "code", cjs: "code", json: "code", py: "code", rb: "code", go: "code", rs: "code", java: "code", c: "code", h: "code", cpp: "code", cs: "code",
  css: "code", scss: "code", html: "code", htm: "code", xml: "code", yml: "code", yaml: "code", toml: "code", sh: "code", ps1: "code", sql: "code", txt: "code", log: "code",
};

/** Let editable controls handle their own keys, even inside a file row. */
export function artifactRowShortcut(key: string, editing: boolean, target?: Pick<HTMLElement, "tagName" | "isContentEditable"> | null) {
  if (editing || target?.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/i.test(target?.tagName ?? "")) return null;
  return key === "Delete" ? "delete" : key === "F2" ? "rename" : null;
}
/** Scope a delayed rename receipt to the editor that submitted it. */
export function ownsArtifactRename(current: symbol | null, submitted: symbol | null, currentScope: number, submittedScope: number) {
  return current !== null && current === submitted && currentScope === submittedScope;
}
export const extOf = (name: string): string => { const i = name.lastIndexOf("."); return i > 0 ? name.slice(i + 1).toLowerCase() : ""; };
export const artType = (a: Pick<ArtifactInfo, "name">): ArtType => EXT[extOf(a.name)] ?? "other";
export const isMarkdown = (name: string) => artType({ name }) === "md";

const ts = (v?: number | string) => (typeof v === "number" ? v : v ? Date.parse(v) || 0 : 0);

export function searchArtifacts(list: ArtifactInfo[], q: string): ArtifactInfo[] {
  const s = q.trim().toLowerCase();
  return s ? list.filter((a) => a.name.toLowerCase().includes(s) || a.path.toLowerCase().includes(s)) : list;
}
export const filterByTypes = (list: ArtifactInfo[], types: ReadonlySet<ArtType>) => (types.size ? list.filter((a) => types.has(artType(a))) : list);

export function sortArtifacts(list: ArtifactInfo[], key: SortKey): ArtifactInfo[] {
  const l = [...list];
  if (key === "name") return l.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
  if (key === "size") return l.sort((a, b) => (b.size ?? 0) - (a.size ?? 0) || a.name.localeCompare(b.name));
  return l.sort((a, b) => ts(b.modifiedAt) - ts(a.modifiedAt) || a.name.localeCompare(b.name));
}

export function typeCounts(list: ArtifactInfo[]): Partial<Record<ArtType, number>> {
  const c: Partial<Record<ArtType, number>> = {};
  for (const a of list) { const t = artType(a); c[t] = (c[t] ?? 0) + 1; }
  return c;
}

/** Path of the same folder with a new file name (keeps "/" or "\\" as found). */
export function renamedPath(path: string, newName: string): string {
  const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return (i >= 0 ? path.slice(0, i + 1) : "") + newName;
}

export const withRenamed = (list: ArtifactInfo[], path: string, newName: string, confirmedPath = renamedPath(path, newName)): ArtifactInfo[] =>
  list.map((a) => (a.path === path ? { ...a, path: confirmedPath, name: newName, kind: kindFor(newName) } : a));
export const withoutPath = (list: ArtifactInfo[], path: string): ArtifactInfo[] => list.filter((a) => a.path !== path);

const KIND_BY_TYPE: Partial<Record<ArtType, ArtifactInfo["kind"]>> = { doc: "docx", slides: "pptx", sheet: "xlsx", pdf: "pdf", image: "image" };
function kindFor(name: string): ArtifactInfo["kind"] { return KIND_BY_TYPE[artType({ name })] ?? "other"; }

/** Cheap client-side check so obvious mistakes never reach the backend (the backend still validates). */
export function validateName(oldName: string, next: string): string | null {
  const n = next.trim();
  if (!n) return "Enter a file name.";
  if (n === oldName) return null; // unchanged: treated as cancel by the caller
  if (/[\\/]/.test(n)) return "A file name cannot contain slashes.";
  if (/[<>:"|?*\u0000-\u001f]/.test(n)) return 'A file name cannot contain < > : " | ? * or control characters.';
  if (/[. ]$/.test(n)) return "A file name cannot end with a dot or a space.";
  if (n.length > 200) return "That name is too long.";
  return null;
}

export const trashNote = "The file is moved to the .coatcard/trash folder inside your working folder, so you can still recover it from there.";
