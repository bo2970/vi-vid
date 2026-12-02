# Brief 003 — local generation server (BYOK) + built-in test page

## Context
`@vivid/providers` (packages/providers) is done: fal + pika adapters behind the
`VideoProvider` contract (submit/poll/fetch), hermetic tests green, live-smoke
verified. Both adapters take `{ apiKey }` in their constructor options (BYOK).

Next: a **local HTTP server** so a browser (the upcoming extension, and a
built-in test page for now) can generate videos through those adapters using
the **caller's own API key**. Zero runtime dependencies; plain Node with type
stripping, like the rest of the repo.

## Deliverable
New workspace member `apps/server` (`@vivid/server`, private, `type: "module"`).

### Endpoints (JSON; flat paths)
1. `GET /health` → `200 {"ok":true,"providers":["fal","pika"]}`
2. `POST /generate` — body `{"provider":"fal"|"pika","apiKey":"...","request":VideoRequest}`
   - validate: known provider, non-empty `apiKey` string, non-empty `request.model` and
     `request.prompt` → else `400 {"error":"..."}`
   - construct the adapter with `{ apiKey }`; call `submit(request)`
   - store `{ job, apiKey, providerId }` in an in-memory `Map` under `crypto.randomUUID()`
   - → `201 {"id","provider","status","videoUrl"?,"error"?}`
   - a rejected submit (e.g. pika "no balance" answers with a failed job) is still `201`
     with `status:"failed"` + `error` — the job exists, it just failed
   - adapter transport error (`submit` throws) → `502 {"error":"..."}`
   - job cap: at most `opts.maxJobs` (default 100), evict oldest on overflow; eviction
     drops the stored key
3. `GET /jobs/{id}` — look up, call `poll(job)` with the stored key, store the refreshed
   job → `200 {"id","provider","status","videoUrl"?,"error"?,"costUsd"?}`
   (never `raw`, never the key; poll even when terminal — pika settles cost on re-poll)
   - unknown id → `404 {"error":"unknown job"}`; poll transport error → `502 {"error":"..."}`
4. `GET /jobs/{id}/video` — when `succeeded`: `fetch(job)` → `200` mp4 bytes,
   `Content-Type: video/mp4`, `Content-Length` set
   - not succeeded → `409 {"error":"not ready"}`; unknown → `404`
5. `GET /` → `200 text/html` — the built-in test page (below)
6. `OPTIONS *` → `204` with CORS headers. ALL responses carry:
   `Access-Control-Allow-Origin: *`, `Access-Control-Allow-Methods: GET,POST,OPTIONS`,
   `Access-Control-Allow-Headers: Content-Type`.
7. Unknown path → `404 {"error":"not found"}`; wrong method on known path → `405`.

### Behavior rules
- **Key handling**: `apiKey` arrives per request, lives only in the in-memory job record
  (later polls need it). NEVER logged, never persisted, never echoed in any response.
  Log lines: method, path, status, ms — nothing else.
- **Binding**: `127.0.0.1` by default; env `HOST` to override (LAN testing is opt-in).
  Port: env `PORT`, default `8787`. `EADDRINUSE` → clear error message, exit 1.
- Body limit 1 MiB → `413`. Malformed JSON → `400`.
- Job-level failures never throw out of a handler (status+error in JSON); transport-level
  failures → 5xx JSON.

### Built-in test page (`GET /`)
Self-contained inline HTML/CSS/JS (no external assets): provider `<select>` (fal|pika),
API key `<input type="password">` (NOT persisted anywhere), model text input with a
`<datalist>` of suggestions (pika: `pika/pika-h3-flex/text-to-video`, `pika/pika-2.5/text-to-video`,
`alibaba/wan3.0-video/text-to-video`, `kling/kling-3.0/text-to-video`; fal:
`fal-ai/kling-video/v3/pro/text-to-video`, `minimax/h3-max/text-to-video`), duration number
(default 3), resolution select (480p default / 720p / 1080p), prompt textarea, Generate
button. On generate: `POST /generate`, then poll `GET /jobs/{id}` every 3s, status line;
on success show `<video src="/jobs/{id}/video" controls>` plus `costUsd` when reported;
errors inline. Switching provider swaps the default model (pika→h3-flex, fal→kling v3 pro).
Keep it functional, not pretty.

## Files
- `apps/server/package.json` — `@vivid/server`, private, `type:"module"`, `start`: `node src/main.ts`, `test`: `node --test`
- `apps/server/src/server.ts` — `createServer(opts)`: `opts.providers` = record id → factory `(apiKey)=>VideoProvider` (defaults: fal/pika adapters), `opts.maxJobs`, returns a `node:http` server. All logic here; no top-level side effects.
- `apps/server/src/main.ts` — boot `createServer()`, log `listening on http://HOST:PORT`
- `apps/server/src/testpage.ts` — exports the HTML string
- `apps/server/test/server.test.ts` — tests below
- root `package.json` — extend `test` script to `node --test packages/providers apps/server`

Import providers **by relative path** (`../../providers/src/index.ts`). Do NOT run
`pnpm install`, add no dependencies, do not modify `packages/providers`, and leave the
untracked `fal-smoke.ts` / `pika-smoke.ts` at the repo root alone (orchestrator scratch).
You have NO API keys: make NO live calls to fal/pika; hermetic tests only.

## Tests (hermetic; inject MockProvider-based factories; real HTTP via `listen(0)`)
≈12 cases: health; happy path generate→poll→succeeded→`/video` exact bytes; unknown
provider 400; empty apiKey 400; missing prompt 400; unknown job 404 (both routes);
`/video` before success 409; submit transport throw → 502; job-level failed submit
(use an inline stub provider — do not modify the providers package) → 201+failed+error;
OPTIONS preflight 204 + CORS header on responses; the apiKey never appears in any
response text; eviction (maxJobs=1) → oldest 404. `GET /` → 200 + `text/html`.

## Verification (run yourself)
- `node --test packages/providers apps/server` — all green (47 existing + new)
- `node apps/server/src/main.ts` + `curl -s localhost:8787/health` + `curl -s localhost:8787/ | head -c 200`, then kill it.

## Commit
One commit, direct on `main` (repo rules): `server: local generation API + test page (BYOK, zero deps, hermetic tests)`.
Author `Bo Lin <bo@nissology.ai>`. Do not push.

## Out of scope
The extension (next milestone), page-text grabbing, scene splitting, narration/stitching,
cancel/delete, persistence across restarts, any auth beyond BYOK.
