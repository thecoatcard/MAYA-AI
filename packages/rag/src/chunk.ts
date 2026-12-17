export interface Chunk { startLine: number; endLine: number; text: string }
export interface ChunkOptions { target?: number; min?: number; max?: number; overlap?: number; maxChunks?: number }

const BOUNDARY = /^(?:export\s|async\s|function[\s*(]|class\s|def\s|fn\s|func\s|pub\s|public\s|private\s|protected\s|interface\s|type\s|enum\s|struct\s|impl\b|module\s|namespace\s|const\s+\w+\s*[=:]|let\s+\w+\s*=|describe\(|it\(|test\(|@\w+|#{1,4}\s|\/\*\*)/;

interface Ent { n: number; s: string }

/**
 * Line-based chunker: ~target chars per chunk, preferring to cut at blank lines and top-level declarations,
 * never exceeding `max` (very long lines are sliced), with a small line overlap between neighbours.
 */
export function chunkText(text: string, o: ChunkOptions = {}): Chunk[] {
  return chunkCoverage(text, o).chunks;
}

export function chunkCoverage(text: string, o: ChunkOptions = {}): { chunks: Chunk[]; truncated: boolean } {
  const target = o.target ?? 1000, min = o.min ?? 400, max = o.max ?? 1400, overlap = o.overlap ?? 150, maxChunks = o.maxChunks ?? 400;
  const ents: Ent[] = [];
  text.split(/\r?\n/).forEach((line, i) => {
    if (line.length <= max) ents.push({ n: i + 1, s: line });
    else for (let p = 0; p < line.length; p += max) ents.push({ n: i + 1, s: line.slice(p, p + max) });
  });
  const out: Chunk[] = [];
  let cur: Ent[] = [];
  let size = 0;
  let fresh = 0; // entries in cur not already emitted as overlap

  const emit = () => {
    let a = 0, b = cur.length;
    while (a < b && !cur[a]!.s.trim()) a++;
    while (b > a && !cur[b - 1]!.s.trim()) b--;
    if (b > a) {
      const part = cur.slice(a, b);
      out.push({ startLine: part[0]!.n, endLine: part[part.length - 1]!.n, text: part.map((e) => e.s).join("\n") });
    }
    // overlap: trailing lines up to `overlap` chars, at most 3, never the whole chunk
    const keep: Ent[] = [];
    let acc = 0;
    for (let i = cur.length - 1; i > 0 && keep.length < 3; i--) {
      acc += cur[i]!.s.length + 1;
      if (acc > overlap) break;
      keep.unshift(cur[i]!);
    }
    cur = keep;
    size = keep.reduce((t, e) => t + e.s.length + 1, 0);
    fresh = 0;
  };

  let i = 0;
  for (; i < ents.length; i++) {
    if (out.length >= maxChunks) break;
    const e = ents[i]!;
    const added = e.s.length + 1;
    if (fresh && size + added > max + 1) emit();
    if (out.length >= maxChunks) break;
    while (cur.length && size + added > max + 1) size -= cur.shift()!.s.length + 1;
    cur.push(e); fresh++;
    size += added;
    const next = ents[i + 1];
    if (size >= max + 1) emit();
    else if (size >= target && !e.s.trim()) emit();
    else if (size >= min && next && BOUNDARY.test(next.s)) emit();
  }
  if (fresh > 0 && out.length < maxChunks) emit();
  return { chunks: out, truncated: ents.slice(i).some(e => !!e.s.trim()) };
}

const STOP = new Set("the a an and or of to in on for is are was were be how what where when why which who does do did with by from at as it this that these those i we you can into about code file files function find show used use using handled handle".split(" "));

/** camelCase / snake_case / kebab -> lowercase parts. */
export function splitIdent(id: string): string[] {
  return id.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").split(/[^A-Za-z0-9]+/).filter(Boolean).map((s) => s.toLowerCase());
}

/** Text added to the FTS body so camelCase/snake_case identifiers are findable by their parts. */
export function ftsBody(text: string): string {
  const extra = new Set<string>();
  for (const m of text.matchAll(/[A-Za-z_][A-Za-z0-9_]{3,}/g)) {
    const parts = splitIdent(m[0]);
    if (parts.length > 1) for (const p of parts) extra.add(p);
  }
  return extra.size ? text + "\n" + [...extra].join(" ") : text;
}

/** Build an FTS5 MATCH expression (OR of quoted terms) from a free-text query; undefined if nothing usable. */
export function ftsQuery(q: string): string | undefined {
  const terms = new Set<string>();
  for (const m of q.matchAll(/[\p{L}\p{N}\p{M}_.-]+/gu)) {
    const raw = m[0].replace(/^[._-]+|[._-]+$/g, "");
    if (!raw) continue;
    if (/[^\x00-\x7f]/.test(raw)) {
      terms.add(`"${raw.toLowerCase()}"`);
      continue;
    }
    const parts = splitIdent(raw);
    if (parts.length > 1) {
      terms.add(`"${parts.join(" ")}"`); // phrase: same words adjacent (matches split identifiers)
      if (!/[_.-]/.test(raw)) terms.add(`"${raw.toLowerCase()}"`); // whole camelCase token as indexed
      for (const p of parts) if (p.length > 2 && !STOP.has(p)) terms.add(`"${p}"`);
    } else {
      const w = raw.toLowerCase();
      if (w.length >= 2 && !STOP.has(w)) terms.add(`"${w}"`);
    }
  }
  return terms.size ? [...terms].slice(0, 40).join(" OR ") : undefined;
}
