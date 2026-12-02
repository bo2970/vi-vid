# Brief 003 run report — local generation server (BYOK)

**Status: DONE + live-verified.** Claude Code (fable 5.2, 15 turns, 0 denials) built
`apps/server` per `docs/briefs/003-server.md`; commit `b78f663`.

## What shipped
- `apps/server/src/server.ts` (256 lines) — `createServer(opts)`: `/health`, `POST /generate`
  (BYOK), `GET /jobs/{id}`, `GET /jobs/{id}/video`, `GET /` (test page), CORS on everything,
  1 MiB body limit, in-memory job map (max 100, evicts oldest incl. its key), key redaction
  in error text, request log = `METHOD path status ms` only.
- `apps/server/src/testpage.ts` — self-contained test page: provider select, key input
  (never persisted), model input + datalist, duration/resolution, prompt, generate button,
  inline status, `<video>` on success.
- `apps/server/src/main.ts` — boots `HOST`/`PORT` (default `127.0.0.1:8787`).
- `apps/server/test/server.test.ts` — 19 hermetic tests (real HTTP via `listen(0)`).
- root `package.json` — test script now `node --test packages/providers apps/server`.

## Verification (orchestrator)
- `node --test packages/providers apps/server` → **66/66 pass** (47 existing + 19 new).
- Diff scope clean: only `apps/server/*` + root test script; `packages/providers`,
  `CLAUDE.md` untouched; zero new dependencies.
- **Live full-stack smoke** (server + real Pika key, the BYOK path): boot → `/health` ok →
  `POST /generate` (h3-flex t2v, 3 s, 480p) → `201 queued` → 4 polls → `succeeded`
  (`costUsd: 0`) → `GET /jobs/{id}/video` → 1,632,546-byte h264+aac mp4. **15 s end-to-end.**
- Test page: renders in Chrome; all controls present; screenshot taken.

## Deviations / judgement calls (agent, reviewed and accepted)
- Import path corrected to `../../../packages/providers/src/index.ts` (brief's path was
  one level off).
- Jobs rejected at submit (empty `jobId` — pika's no-balance rejection) are not re-polled:
  `PikaProvider.poll()` throws for an empty job id, so the stored failed job is returned.
- Adapter error text is redacted of the caller's key before it reaches a response; keys are
  trimmed (whitespace-only → 400).
- Optional `opts.log` sink added so tests stay quiet and assert log lines carry no secrets.
- Extra tests beyond the brief: malformed JSON, 413, 405, poll/fetch 502, re-polling a
  terminal job.

## Security-hook findings (reviewed: no change needed)
- Wildcard CORS on a localhost API: accepted — no shared key is held server-side, job ids
  are random UUIDs; worst case a page submits with its own key and evicts old jobs.
- SSRF on `/jobs/{id}/video`: not caller-exploitable — the fetched URL comes from the
  provider's own response, never from the request.

## Open items
- `README.md` / `CLAUDE.md` still say `node --test packages/providers` (docs sync — fold
  into brief 004).
- No `tsc` on this machine → no static type check (unchanged; Node type-stripping only).
- fal live path still blocked on fal balance (pika verified live; fal adapter code-complete).
