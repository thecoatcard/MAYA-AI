# @coatcard/rag

Retrieval for big workspaces: hybrid search (BM25 keyword + vector cosine, fused with reciprocal rank fusion) over an
incremental per-workspace index at `<workspace>/.coatcard/rag/index.sqlite` (`node:sqlite`, no dependencies).

```ts
import { ragTools, autoIndex } from "@coatcard/rag";
const tools = ragTools({ scope: () => currentSessionId });   // search_codebase, index_status, reindex, rag_scope
const handle = autoIndex(cwd);                               // background incremental index when a workspace opens
```

## Scoping

- **Workspace:** every tool call uses `ctx.cwd`; the index is chosen by the realpath of that directory, so one tool set can
  serve several workspaces and switching cwd switches index. Workspaces never share chunks.
- **Session:** the index is shared by all sessions of a workspace (re-embedding per session would be wasteful). Per-session
  state (ranges already returned, search on/off) lives in `.coatcard/rag/sessions/<sessionId>.json`, capped at 20 sessions /
  30 days. The session id is `ctx.sessionId` if the tool context carries one, else `ragTools({ scope })` (string or function).
  No id = stateless.
- **Guards:** filesystem roots, the user profile and its Documents/Desktop/Downloads, and OS directories are refused;
  workspaces with more than 50k indexable files are refused unless `reindex {full:true}`.

## Embeddings

Semantic retrieval uses only the approved AI Magic Backend over HTTPS. It requires a signed-in account.
Eligible indexed code chunks and search queries are sent to that gateway for embeddings. To keep retrieval
keyword-only, set `COATCARD_EMBED_PROVIDER=none`. There is no Ollama, direct Gemini, or alternate-origin fallback.
The older `auto` and `gemini` values also select the Backend. A stored `local` setting or legacy
`COATCARD_EMBED_URL` must be removed explicitly before Backend embeddings are used.

The vector space records the Backend route, requested model and native dimension. An old or incompatible
index is not overwritten on startup; keyword results remain available. After signing in, use
Settings > Workspace index > Rebuild semantic index (then Confirm rebuild), or call `reindex {full:true}` to build a separate replacement. It is installed only after a complete successful run.
A failed or cancelled rebuild leaves the existing index intact. `COATCARD_EMBED_MODEL` optionally selects a
Backend embedding model. `COATCARD_EMBED_DIM`, when set, must match the Backend's native vector length.

## Limits

Files over 512 KiB (64 KiB for json/yaml/csv), binaries, non-UTF8, lockfiles, `.env*`/keys and gitignored paths are skipped.
Symlinks and junctions are never followed. Brute-force vector scan is fine up to ~100k chunks.
