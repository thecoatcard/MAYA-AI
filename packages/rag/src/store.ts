import { DatabaseSync } from "node:sqlite";
import { lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { ftsBody, type Chunk } from "./chunk.js";

const SCHEMA_VERSION = "1";
const MAX_NOVEL_KEYWORD_SCAN = 4096;

export interface FileRow { path: string; mtimeMs: number; size: number; hash: string; lang: string; truncated?: boolean }
export interface ChunkRow { id: number; path: string; startLine: number; endLine: number; lang: string; text: string }
export interface NewChunk extends Chunk { hash: string; emb?: Float32Array | null }
export interface Stats { files: number; chunks: number; embedded: number; model: string | null; dim: number | null; updatedAt: number | null; partialFiles: number; unmeasuredFiles: number }

type Novel = (path: string, start: number, end: number) => boolean;

const toBlob = (v: Float32Array) => new Uint8Array(v.buffer, v.byteOffset, v.byteLength);

export function storageDirectory(cwd: string, create: boolean, sessions = false): string {
  let path = cwd;
  for (const name of sessions ? [".coatcard", "rag", "sessions"] : [".coatcard", "rag"]) {
    path = join(path, name);
    if (create) {
      try { mkdirSync(path); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    if (!lstatSync(path).isDirectory()) throw new Error(`RAG storage path is not a regular directory: ${path}`);
  }
  return path;
}

/** Min-heap keyed by score; used for top-k selection. */
export class TopK<T> {
  private a: { s: number; v: T }[] = [];
  constructor(private k: number) {}
  get min() { return this.a.length < this.k ? -Infinity : this.a[0]!.s; }
  push(s: number, v: T) {
    const a = this.a;
    if (a.length < this.k) { a.push({ s, v }); this.up(a.length - 1); }
    else if (s > a[0]!.s) { a[0] = { s, v }; this.down(0); }
  }
  private up(i: number) {
    const a = this.a;
    while (i > 0) { const p = (i - 1) >> 1; if (a[p]!.s <= a[i]!.s) break; [a[p], a[i]] = [a[i]!, a[p]!]; i = p; }
  }
  private down(i: number) {
    const a = this.a;
    for (;;) {
      let m = i; const l = 2 * i + 1, r = l + 1;
      if (l < a.length && a[l]!.s < a[m]!.s) m = l;
      if (r < a.length && a[r]!.s < a[m]!.s) m = r;
      if (m === i) break;
      [a[m], a[i]] = [a[i]!, a[m]!]; i = m;
    }
  }
  sorted(): { s: number; v: T }[] { return [...this.a].sort((x, y) => y.s - x.s); }
}

export class RagStore {
  readonly db: DatabaseSync;
  readonly path: string;
  private closed = false;

  constructor(cwd: string, filename = "index.sqlite") {
    if (filename !== "index.sqlite" && !/^index-migration-[0-9a-f-]{36}\.sqlite$/.test(filename)) throw new Error("Invalid RAG index filename");
    const dir = storageDirectory(cwd, true);
    this.path = join(dir, filename);
    for (const path of [this.path, this.path + "-wal", this.path + "-shm", this.path + "-journal"]) {
      try {
        const entry = lstatSync(path);
        if (!entry.isFile() || entry.nlink !== 1) throw new Error(`RAG storage path is not a regular index file: ${path}`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    this.db = new DatabaseSync(this.path);
    try {
      this.db.exec("PRAGMA busy_timeout=8000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;");
      this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS files(path TEXT PRIMARY KEY, mtime REAL, size INTEGER, hash TEXT, lang TEXT, truncated INTEGER);
      CREATE TABLE IF NOT EXISTS chunks(id INTEGER PRIMARY KEY, path TEXT NOT NULL, start INTEGER, end_ INTEGER, lang TEXT, text TEXT, h TEXT, emb BLOB);
      CREATE INDEX IF NOT EXISTS chunks_path ON chunks(path);
      CREATE INDEX IF NOT EXISTS chunks_pending ON chunks(id) WHERE emb IS NULL;
      CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(body, path);
    `);
      const v = this.getMeta("schema");
      if (v && v !== SCHEMA_VERSION) throw new Error(`unsupported RAG index schema version: ${v}`);
      this.tx(() => {
        const columns = this.db.prepare("PRAGMA table_info(files)").all() as { name: string }[];
        if (!columns.some(c => c.name === "truncated")) this.db.exec("ALTER TABLE files ADD COLUMN truncated INTEGER");
        this.setMeta("schema", SCHEMA_VERSION);
      });
    } catch (error) {
      this.close();
      throw error;
    }
  }

  version(): number {
    return Number((this.db.prepare("PRAGMA data_version").get() as { data_version: number }).data_version);
  }

  /** Install a completely built replacement atomically; failures leave the previous public index untouched. */
  replaceFrom(path: string, expectedVersion: number, expectedSpace: string | undefined) {
    this.db.prepare("ATTACH DATABASE ? AS rag_replacement").run(path);
    try {
      this.tx(() => {
        if (this.version() !== expectedVersion || this.getMeta("space") !== expectedSpace) {
          throw new Error("Index changed during rebuild. No replacement was installed.");
        }
        this.db.exec(`
          DELETE FROM fts; DELETE FROM chunks; DELETE FROM files; DELETE FROM meta;
          INSERT INTO files(path,mtime,size,hash,lang,truncated) SELECT path,mtime,size,hash,lang,truncated FROM rag_replacement.files;
          INSERT INTO chunks(id,path,start,end_,lang,text,h,emb) SELECT id,path,start,end_,lang,text,h,emb FROM rag_replacement.chunks;
          INSERT INTO fts(rowid,body,path) SELECT rowid,body,path FROM rag_replacement.fts;
          INSERT INTO meta(key,value) SELECT key,value FROM rag_replacement.meta;
        `);
      });
    } finally {
      this.db.exec("DETACH DATABASE rag_replacement");
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try { this.db.close(); } catch { /* already closed */ }
  }

  getMeta(k: string): string | undefined {
    return (this.db.prepare("SELECT value FROM meta WHERE key=?").get(k) as any)?.value;
  }
  setMeta(k: string, v: string) {
    this.db.prepare("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(k, v);
  }

  private tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try { const r = fn(); this.db.exec("COMMIT"); return r; } catch (e) { try { this.db.exec("ROLLBACK"); } catch { /* ignore */ } throw e; }
  }

  /** Keep search ranks and row lookups on the same SQLite snapshot. */
  readSnapshot<T>(fn: () => T): T {
    this.db.exec("BEGIN");
    try { return fn(); } finally { this.db.exec("ROLLBACK"); }
  }

  clear() {
    this.tx(() => { this.db.exec("DELETE FROM chunks; DELETE FROM files; DELETE FROM fts; DELETE FROM meta WHERE key<>'schema'"); });
  }

  /** Drop stored vectors when the embedding model/dimension changed. Returns true when vectors were invalidated. */
  useEmbedSpace(model: string, dim: number): boolean {
    const cur = `${model}|${dim}`;
    return this.tx(() => {
      const prev = this.getMeta("space");
      if (prev === cur) return false;
      this.db.exec("UPDATE chunks SET emb=NULL");
      this.setMeta("space", cur);
      return prev !== undefined;
    });
  }

  files(): Map<string, FileRow> {
    const m = new Map<string, FileRow>();
    for (const r of this.db.prepare("SELECT path,mtime,size,hash,lang,truncated FROM files").all() as any[]) m.set(r.path, { path: r.path, mtimeMs: r.mtime, size: r.size, hash: r.hash, lang: r.lang, truncated: r.truncated === null ? undefined : !!r.truncated });
    return m;
  }

  /** Existing embeddings of a file keyed by chunk text hash, so unchanged chunks are not re-embedded after an edit. */
  embeddingsByHash(path: string): Map<string, Uint8Array> {
    const m = new Map<string, Uint8Array>();
    for (const r of this.db.prepare("SELECT h,emb FROM chunks WHERE path=? AND emb IS NOT NULL").all(path) as any[]) m.set(r.h, r.emb);
    return m;
  }

  replaceFile(f: FileRow, chunks: NewChunk[], reuse?: Map<string, Uint8Array> | boolean) {
    this.tx(() => {
      const existing = reuse === true ? this.embeddingsByHash(f.path) : reuse || undefined;
      this.deleteChunksOf(f.path);
      const ins = this.db.prepare("INSERT INTO chunks(path,start,end_,lang,text,h,emb) VALUES(?,?,?,?,?,?,?) RETURNING id");
      const fts = this.db.prepare("INSERT INTO fts(rowid,body,path) VALUES(?,?,?)");
      for (const c of chunks) {
        const emb = c.emb ? toBlob(c.emb) : (existing?.get(c.hash) ?? null);
        const id = (ins.get(f.path, c.startLine, c.endLine, f.lang, c.text, c.hash, emb) as any).id as number;
        fts.run(id, ftsBody(c.text), f.path);
      }
      this.upsertFile(f);
    });
  }

  private upsertFile(f: FileRow) {
    this.db.prepare("INSERT INTO files(path,mtime,size,hash,lang,truncated) VALUES(?,?,?,?,?,?) ON CONFLICT(path) DO UPDATE SET mtime=excluded.mtime,size=excluded.size,hash=excluded.hash,lang=excluded.lang,truncated=excluded.truncated")
      .run(f.path, f.mtimeMs, f.size, f.hash, f.lang, f.truncated === undefined ? null : Number(f.truncated));
  }
  touchFile(f: FileRow) { this.upsertFile(f); }

  private deleteChunksOf(path: string) {
    this.db.prepare("DELETE FROM fts WHERE rowid IN (SELECT id FROM chunks WHERE path=?)").run(path);
    this.db.prepare("DELETE FROM chunks WHERE path=?").run(path);
  }
  deleteFile(path: string) {
    this.tx(() => { this.deleteChunksOf(path); this.db.prepare("DELETE FROM files WHERE path=?").run(path); });
  }

  pending(limit: number): { id: number; text: string }[] {
    return this.db.prepare("SELECT id,text FROM chunks WHERE emb IS NULL ORDER BY id LIMIT ?").all(limit) as any;
  }
  setEmbeddings(rows: { id: number; vec: Float32Array; text?: string }[], space?: string): number {
    return this.tx(() => {
      if (space && this.getMeta("space") !== space) throw new Error("index embedding space changed during indexing");
      const up = this.db.prepare("UPDATE chunks SET emb=? WHERE id=? AND (? IS NULL OR (emb IS NULL AND text=?))");
      let written = 0;
      for (const r of rows) written += Number(up.run(toBlob(r.vec), r.id, r.text ?? null, r.text ?? null).changes);
      return written;
    });
  }

  stats(): Stats {
    const c = this.db.prepare("SELECT COUNT(*) n, SUM(emb IS NOT NULL) e FROM chunks").get() as any;
    const f = this.db.prepare("SELECT COUNT(*) n, SUM(truncated=1) partial, SUM(truncated IS NULL) unmeasured FROM files").get() as any;
    const sp = this.getMeta("space");
    return {
      files: f.n, chunks: c.n, embedded: c.e ?? 0, partialFiles: f.partial ?? 0, unmeasuredFiles: f.unmeasured ?? 0,
      model: sp ? sp.split("|")[0]! : null, dim: sp ? Number(sp.split("|")[1]) : null,
      updatedAt: this.getMeta("updated") ? Number(this.getMeta("updated")) : null,
    };
  }

  getChunks(ids: number[]): Map<number, ChunkRow> {
    const m = new Map<number, ChunkRow>();
    for (let i = 0; i < ids.length; i += 200) {
      const part = ids.slice(i, i + 200);
      const rows = this.db.prepare(`SELECT id,path,start,end_,lang,text FROM chunks WHERE id IN (${part.map(() => "?").join(",")})`).all(...part) as any[];
      for (const r of rows) m.set(r.id, { id: r.id, path: r.path, startLine: r.start, endLine: r.end_, lang: r.lang, text: r.text });
    }
    return m;
  }

  /** BM25 keyword search. Returns chunk ids best-first (bm25 is lower = better, so order by it ascending). */
  keyword(match: string, limit: number, lang?: string, accept?: (path: string) => boolean, novel?: Novel): { id: number; path: string }[] {
    const scan = !!novel || !!accept;
    const sql = `SELECT f.rowid id, f.path path, c.start, c.end_ FROM fts f JOIN chunks c ON c.id=f.rowid
      WHERE fts MATCH ? ${lang ? "AND c.lang=?" : ""} ORDER BY bm25(fts,1.0,2.5), f.rowid LIMIT ?`;
    const rows = this.db.prepare(sql).iterate(...(lang ? [match, lang] : [match]), scan ? -1 : limit);
    const hits: { id: number; path: string }[] = [];
    const extra: { id: number; path: string }[] = [];
    const ids = new Set<number>();
    let examined = 0;
    for (const row of rows) {
      const { id, path, start, end_ } = row as { id: number; path: string; start: number; end_: number };
      if (accept && !accept(path)) continue;
      if (novel && ++examined > Math.max(limit, MAX_NOVEL_KEYWORD_SCAN)) break;
      if (hits.length < limit) { hits.push({ id, path }); ids.add(id); }
      if (novel && extra.length < limit && novel(path, start, end_)) extra.push({ id, path });
      if (hits.length >= limit && (!novel || extra.length >= limit)) break;
    }
    return [...hits, ...extra.filter(hit => !ids.has(hit.id))];
  }

  /** Brute-force cosine (vectors are unit length, so dot product) with a bounded heap. */
  vector(q: Float32Array, limit: number, accept?: (path: string, lang: string) => boolean, novel?: Novel): { id: number; score: number }[] {
    const heap = new TopK<number>(limit);
    const extra = novel ? new TopK<number>(limit) : undefined;
    const scratch = new Uint8Array(q.length * 4);
    const view = new Float32Array(scratch.buffer);
    for (const r of this.db.prepare("SELECT id,path,start,end_,lang,emb FROM chunks WHERE emb IS NOT NULL").iterate() as Iterable<any>) {
      if (accept && !accept(r.path, r.lang)) continue;
      const b = r.emb as Uint8Array;
      if (b.byteLength !== scratch.byteLength) continue;
      scratch.set(b);
      let d = 0;
      for (let i = 0; i < q.length; i++) d += q[i]! * view[i]!;
      if (d > heap.min) heap.push(d, r.id);
      if (extra && d > extra.min && novel!(r.path, r.start, r.end_)) extra.push(d, r.id);
    }
    const overall = heap.sorted();
    const ids = new Set(overall.map(x => x.v));
    return [...overall, ...(extra?.sorted().filter(x => !ids.has(x.v)) ?? [])].map(x => ({ id: x.v, score: x.s }));
  }
}
