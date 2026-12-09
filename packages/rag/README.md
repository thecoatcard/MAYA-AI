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

## Embeddings (`COATCARD_EMBED_PROVIDER`)

| value | behaviour |
| --- | --- |
| `auto` (default) | local Ollama if reachable (cached probe, re-probed every ~60s), else Gemini key pool, else keyword-only |
| `local` | Ollama at `COATCARD_EMBED_URL` (default `http://127.0.0.1:11434`), model `nomic-embed-text` (768d); `mxbai-embed-large` (1024d) and `bge-m3` work too, the dimension is read from the first response |
| `gemini` | `gemini-embedding-001`, 768d, rotating `GEMINI_API_KEYS` with cooldown |
| `none` | keyword-only |

`COATCARD_EMBED_MODEL` applies to the chosen provider (in `auto`, a `gemini*` name goes to Gemini, anything else to local);
`COATCARD_EMBED_DIM` is optional. The index records `provider:model` and the dimension; changing either re-embeds the vectors
(never mixes spaces) while keyword search keeps working. In `auto` the active backend sticks to the index's vector space when it
is available, so a temporarily stopped Docker server does not trigger a full re-embed.

## Local embeddings (Docker)

```
docker compose up -d --wait embeddings     # or: pnpm embeddings:up   (first run downloads the model, ~275 MB for nomic)
curl http://127.0.0.1:11434/api/embed -d '{"model":"nomic-embed-text","input":["hello"]}'
pnpm embeddings:logs / pnpm embeddings:down   # down keeps the model volume
```

Switch provider with `COATCARD_EMBED_PROVIDER=local|gemini|auto|none` in `.env`. Other models: set `EMBED_MODEL` for compose and
`COATCARD_EMBED_MODEL` for the app to the same name. Privacy: in `local` mode code never leaves the machine; in `auto`/`gemini`
chunks are sent to Gemini whenever the local server is not used. The port binds to 127.0.0.1 only. CPU only is fine (batches of 16,
2 in parallel); about 1 GB RAM for nomic; a GPU block is provided commented out in `docker-compose.yml`.

## Limits

Files over 512 KiB (64 KiB for json/yaml/csv), binaries, non-UTF8, lockfiles, `.env*`/keys and gitignored paths are skipped.
Symlinks and junctions are never followed. Brute-force vector scan is fine up to ~100k chunks.
