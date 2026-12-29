# Brief 019 — generate with the logged-in Higgsfield session (no API key)

## Owner problem (verbatim)

「我登入了為什麼強制輸入 API token」 — 017 built login, 018 cleaned the UI, but generation still
reads `keyId:secret`. Fix: when the user is logged in, generation uses the MCP session and the
credential field is not required.

## Live tool list (already obtained from the owner's logged-in server, 2026-12-29)

`GET /mcp/tools` returned 308 Higgsfield MCP tools. Relevant contract facts:
- `generate_video` input: `params` required; `params.model` default `"auto"`, `params.prompt`
  string, `params.duration` integer, `params.aspect_ratio` string (e.g. `16:9`); no `resolution`
  field. Output: `results[]` with `id`, `status`, `params`, `results`, plus `error`, `cost`,
  `adjustments`, `request_id`. The tool description says to pass its `wait_args` to `jobs_wait`;
  when absent, construct `{jobs:[{index:0,job_id:results[0].id}]}`.
- `jobs_wait` input: `{jobs:[{index,job_id}],timeout_seconds}` (0–15). Output: `{jobs:[{index,
  job_id,status,type,model,short_id,result_url,file_name,error}],summary,all_terminal,timed_out,
  aborted,poll_after_seconds}`. Statuses: `pending/waiting/queued/dna/script/visuals/vision/flow/
  ip_detect`, `completed`, `failed`, `nsfw`, `ip_detected`, `canceled`, `lookup_failed`.
- `estimate_video_cost` quotes credits only (no USD); keep 「費用以 Higgsfield 帳單為準」.
- Do not use `show_generations`/widgets; only `tools/call` for `generate_video` and `jobs_wait`.

## Frozen decisions

- **New provider `higgsfield-mcp`** in `packages/providers`, implementing the unchanged `VideoProvider`
  contract via MCP `tools/call`. Existing API-key provider `higgsfield` stays as fallback.
- **Server selection**: when a request has no video credential but the in-memory OAuth session is
  authenticated, use `higgsfield-mcp` with a fresh (auto-refreshed) bearer token; when a
  `keyId:secret` is present, use the existing API-key provider; when neither, fail with a clear
  job error 「請先登入 Higgsfield，或輸入 API key（keyId:secret）」. Never log or persist the token.
- **Mapping**: `submit()` → `generate_video` with `params:{model:"auto",prompt,duration,
  aspect_ratio:"16:9"}`; `jobId = results[0].id`; `poll()` → `jobs_wait` with one job and
  `timeout_seconds:0`; terminal `completed` → `succeeded` + `videoUrl = result_url`;
  `failed/nsfw/ip_detected/canceled` → `failed` + `error` (not a throw); queue states → `queued`
  or `running`; `lookup_failed` is a transport error. `fetch()` downloads `result_url` over HTTPS
  without sending the bearer to the CDN; apply the same URL/redirect guard as the API-key adapter.
- **Popup**: no credential required when `/auth/status` says authenticated; re-check status before
  generate; replace the old error text; keep the API-key field as fallback. A stale saved key must
  not override an active login unless the user explicitly clears the login.
- **No live MCP generation call by the coding agent** (no owner token here), no key, no spend.
  Tests use a mocked MCP server on loopback. No new runtime dependency, no `package.json` change.
- `types.ts`, `/health`, `/split`, `/split-lazy`, batch/stitch, pika/fal/comfy adapters unchanged.

## Contract

- **goal**: 已登入 → 按製作影片 → 直接用 Higgsfield 帳號生成並拼接，完全不需 API key。
- **inputs**: repo `~/vivid` `main` (v12 at `3100cfa`, 381 tests green), this brief, the live tool
  facts above.
- **output**: local commits on `main`, no push; orchestrator verifies/pushes/rebuilds kit.
- **constraints**: work on `main`, no branch/history rewrite/**no push**; commits authored
  `Bo Lin <bo@nissology.ai>`.
- **done_when**:
  1. `node --test packages/providers apps/server apps/extension` green, count >= 381; no adapter
     test deleted, no assertion weakened, no `package.json` change.
  2. Hermetic tests: submit body mapping; job id from `results[0].id`; `wait_args` constructed when
     absent; every status mapping incl. `nsfw`/`ip_detected`; `fetch` sends no bearer; token never
     in logs/errors; no-credential + not-logged-in gives the exact clear error; logged-in path
     sends no `keyId:secret`; API-key fallback still works.
  3. Popup: logged-in status suppresses the credential requirement and the old red error; fallback
     field still present; source-text pins updated honestly (no weakened assertions).
  4. README + decisions + report (EXPECTED vs SAW, unverifiable, follow-ups).
  5. No live call; no new dependency.

## Exits

- Same failure twice with the same output → stop and report EXPECTED vs SAW.
- Hard cap: 3 fix attempts per gate. Never lower a gate to get green.
- Before a bug fix, add a failing test on current code, then fix and show green.

## Scope control

- **No independent reviewer round, no mutation testing** — token burn matters.
- Adjacent problems go in the report, not into the code. Do not touch WebGPU storyboarding (brief
  020) or the Pages/CIMD branch.

## Report additions

EXPECTED vs SAW; DEAD ENDS; files/commands; unverifiable (no live generation; real credit cost and
`result_url` download untested); contradictions in this brief.

## Acceptance gates (verbatim)

    node --test packages/providers apps/server apps/extension

## Authority

- No push — orchestrator pushes after review; commit locally on `main` only after gates green.
- Files you may touch: new `packages/providers/src/higgsfield-mcp.ts`, new
  `packages/providers/test/higgsfield-mcp.test.ts`, `packages/providers/src/index.ts`,
  `apps/server/src/{server.ts,mcp.ts,oauth.ts,main.ts}`, new `apps/server/test/higgsfield-mcp.test.ts`
  if needed, `apps/extension/{api.js,popup.js,popup.html}`, `apps/extension/test/api.test.js`,
  `README.md`, `docs/decisions.md`, `docs/briefs/019-oauth-generation.md` (report:
  `docs/briefs/019-oauth-generation-report.md`).
- Leave `/health` pins, briefs 012–018, `docs/research/`, `scripts/`, the kit and untracked dev
  scripts alone.
