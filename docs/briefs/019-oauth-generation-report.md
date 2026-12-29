# Brief 019 run report — generate with the logged-in Higgsfield session

**Status: built, committed locally on `main` (listed under "Commits"), not pushed. The
acceptance gate is green. One frozen decision is delivered in the popup but not in the
server's own answer — a test outside this brief's authority pins the old text (see
"EXPECTED vs SAW"). One security question is open and is the owner's call (see "Security").**

Tests **414/414** (381 before, +33, 0 skipped, 0 deleted). No live OAuth, MCP or API call, no
token, no key, no spend. No new dependency; `package.json`, `types.ts`, `oauth.ts`, `main.ts`,
`manifest.json`, the pika / fal / comfy / API-key adapters and every existing server test
file are untouched. As the brief asked: no independent reviewer round, no mutation testing.

## What the owner gets

已登入 → 按「製作影片」→ the clips are generated with the Higgsfield account and stitched. No
API key is asked for, and none is sent.

- The popup asks the server `GET /auth/status` right before every generation. Logged in → the
  request has no `apiKey` field at all. A credential that is still saved stays home.
- The server sees `provider: "higgsfield"` without a key, finds the login, and generates
  through Higgsfield's MCP server with `generate_video` / `jobs_wait`.
- Not logged in and no credential → nothing is sent; the settings open on
  `請先登入 Higgsfield，或輸入 API key（keyId:secret）`. The old red text
  (`還沒有 Higgsfield 憑證：…`) is gone from the popup.
- The API-key field is still there, labelled as the fallback, and still works.

## What changed

**`packages/providers/src/higgsfield-mcp.ts`** (new, 683 lines) — `HiggsfieldMcpProvider`, id
`higgsfield-mcp`, the unchanged `VideoProvider` contract over MCP streamable HTTP.

- `submit()` → `tools/call generate_video` with `params: { model, prompt, duration,
  aspect_ratio }`; job id = `results[0].id`; `Job.raw` keeps the `jobs_wait` handle, the
  params sent and the tool's answer (credits, `request_id`) — never the token.
- `poll()` → `tools/call jobs_wait` with `{ jobs: [{ index, job_id }], timeout_seconds: 0 }`:
  the tool's `wait_args` entry for the job when it gave one, built from the job id when not.
- Status map: `pending` / `waiting` / `queued` → `queued`; `dna` / `script` / `visuals` /
  `vision` / `flow` / `ip_detect` → `running`; `completed` → `succeeded` + `videoUrl =
  result_url`; `failed` / `nsfw` / `ip_detected` / `canceled` → `failed` + `error`;
  `lookup_failed` → throw.
- `fetch()` → `result_url` with no headers at all, `redirect: "manual"`, https only (or the
  MCP endpoint's own host), three redirects at most — the API-key adapter's rule, copied.
- `url` and `accessToken` are both required: no default endpoint, no environment fallback.
  `accessToken` may be a function; it is asked before every call.
- One MCP session per token (`initialize` + `notifications/initialized`), reused; a session
  the server forgot (`404`) is reopened once.

**`apps/server/src/server.ts`**

- `readCredentials` (`:469`) is async: `higgsfield` + no `apiKey` + `loginServes(req)` →
  `{ providerId: "higgsfield-mcp", apiKey: "" }`. A key that is sent always wins.
- `loginServes` (`:397`): loopback socket, loopback `Host`, and — for a browser caller — the
  extension or the server's own origin; then `oauth.status().authenticated`.
- One `HiggsfieldMcpProvider` per server (`:277`), given `oauth.accessToken()` as its token
  source. It exists only when the built-in `higgsfield` adapter does.
- `loginRequest` (`:192`): on this path `POST /generate` takes `prompt`, `durationSec`,
  `aspectRatio`; the model is always `auto`; `providerOptions` is not passed on.
- `/health`, `/split`, `/split-lazy`, stitching and the provider list are unchanged.
  `higgsfield-mcp` is not in the list and cannot be named by a request; a job's answer does
  carry `provider: "higgsfield-mcp"`.
- `apps/server/src/mcp.ts`: one comment (it pointed at "brief 018" for generation).

**`apps/extension`**

- `api.js`: `generationAuth(status, apiKey)` (`:302`), `buildLoginGenerateBody(fields)`
  (`:379`), `buildBodyFor(auth, fields)` (`:384`), `NEED_LOGIN_OR_KEY`, `HIGGSFIELD_LOGIN`;
  `costNote` knows `higgsfield-mcp`. `buildGenerateBody` behaves exactly as before.
- `popup.js`: `credentialNow()` (`:186`) replaces `requireKey`; both places a request is
  built (`:494`, `:826`) go through it and `buildBodyFor`.
- `popup.html`: the account note now says the login generates (model chosen by Higgsfield,
  解析度 not applied); the credential label and note say it is the fallback.

**Docs**: `README.md` (new section "Generating with the login (MCP, brief 019)", plus the
server, extension and login sections), `docs/decisions.md` (entry of 2026-12-30).

## Gates (`done_when`)

| # | Gate | Result |
|---|------|--------|
| 1 | `node --test packages/providers apps/server apps/extension` green, ≥ 381; nothing deleted or weakened; no `package.json` change | **414 pass, 0 fail.** `package.json` untouched. Existing assertions that changed are all in `apps/extension/test/api.test.js` and are listed below. |
| 2 | Hermetic tests for the listed behaviours | Green — see the table below. One item is covered at the popup, not at the server's 400: see "EXPECTED vs SAW". |
| 3 | Popup: logged-in status suppresses the credential requirement and the old red error; fallback field present; pins updated honestly | Green. |
| 4 | README + decisions + report | Done. |
| 5 | No live call; no new dependency | Both new test files install a loopback-only `fetch` guard before anything runs and end by asserting nothing left the machine; the extension file's stricter guard was already there. |

Where each item of gate 2 is tested (`P` = `packages/providers/test/higgsfield-mcp.test.ts`,
`S` = `apps/server/test/higgsfield-mcp.test.ts`, `E` = `apps/extension/test/api.test.js`):

| Item | Test |
|------|------|
| submit body mapping | P "submit: initialize, notifications/initialized, then tools/call…"; P "submit mapping: the defaults…"; S "logged in, no key: /generate → /jobs → /video…" |
| job id from `results[0].id` | P "the job id is results[0].id…" |
| `wait_args` constructed when absent | same test, six shapes of `wait_args` including none |
| every status mapping incl. `nsfw` / `ip_detected` | P "poll: every status of jobs_wait…" (24 states); S "…a batch is generated, each bad ending is a failed scene…" |
| `fetch` sends no bearer | P "fetch: the clip is downloaded without the bearer…" (headers as they arrive on the wire); S asserts it on the media host in three tests |
| token never in logs / errors | P "the token is in no error and no job error…", P "the token is cut out before a quoted text is cut to length…"; S `assertNoSecret` over every response and log line in every test |
| no credential + not logged in → the exact error | E "generationAuth…", E three popup tests; S "a login that ends under a generation…" (server, exact text) — **not** the server's request-time 400, see below |
| logged-in path sends no `keyId:secret` | S "logged in, no key…" (API host got zero requests, no `Key ` header anywhere); E "popup, logged in and no credential anywhere…" |
| API-key fallback still works | S "a keyId:secret that is sent is what generates — logged in or not…"; every pre-existing higgsfield test, unchanged |

## EXPECTED vs SAW

Nothing is red. One thing is not what the brief froze:

**The server's answer to a keyless `higgsfield` request when nobody is logged in.**

- EXPECTED (brief, "Server selection"): fail with
  `請先登入 Higgsfield，或輸入 API key（keyId:secret）`.
- SAW (built): `400 {"error":"apiKey must be a non-empty string"}` — unchanged from before.
- Why: `apps/server/test/higgsfield.test.ts:268-269` pins exactly that text for exactly that
  request (`""` and a missing `apiKey`, `/generate` and `/batches`), and that file is not in
  the list this brief may touch. Changing the text turns the gate red; changing the pin is
  outside my authority. I kept the gate and the authority, and report the decision as not met
  at this one place.
- What the user sees is still the exact sentence: the popup checks the login first and shows
  it itself without sending anything. The server does say the sentence where no pin exists —
  when a login ends under a generation that was using it (poll, 重生: `502` with exactly that
  text).
- To finish it, three lines: in `apps/server/src/server.ts:487` answer `NEED_LOGIN_OR_KEY`
  when `providerId === HIGGSFIELD_ID`, and change the two regexes at
  `apps/server/test/higgsfield.test.ts:268-269` to `/^請先登入 Higgsfield，或輸入 API key（keyId:secret）$/`.

## Existing assertions that changed (all in `apps/extension/test/api.test.js`)

No test was deleted (90 → 95 in this file). Each change replaces a pin on behaviour the brief
asked to change with a pin on the new behaviour; none became looser.

| Test | Was | Now |
|------|-----|-----|
| "the settings: one secret field…" | `requireKey(KEY_ID, NEED_HIGGSFIELD_KEY)` ×2, `buildGenerateBody($(KEY_ID).value, {` ×2 | `generationAuth(account, $(KEY_ID).value)` ×1, `credentialNow()` ×2, `buildBodyFor(auth, {` ×2, `$(KEY_ID).value` read in exactly 3 places, popup.js names neither builder, the old words are in no source file |
| "popup, an install left on 全本機模式…", "…a pika key and an OpenRouter key…", "popup, Higgsfield from the first open…" | notice matches `/還沒有 Higgsfield 憑證/` | notice **equals** `請先登入 Higgsfield，或輸入 API key（keyId:secret）` |
| "popup, Higgsfield from the first open…" (malformed credential) | no request at all after the click | exactly one request: `GET /auth/status` |
| "the settings are Higgsfield's…" | wiring pin on `requireKey` | wiring pin on `credentialNow`; the note must also say 備用 / 已登入時不需要填 / 請先登出 |
| "popup, a saved comfy provider is ignored…" | request list of 4 | the same list with `GET /auth/status` before each generation |
| "the settings have a Higgsfield 帳號 block…" | note says 還不會用來生成影片 | note says the login generates, no credential needed, model chosen by Higgsfield, 解析度 not applied; the old claim appears nowhere |
| "popup, Higgsfield 帳號: … a login changes nothing about generating" | logged in + no credential → settings open, nothing sent | retitled; logged in → keyless request, no settings; a credential typed while logged in is not sent; after 登出 it is |
| "brief 018: popup.js imports nothing of the hidden providers…" | must import `buildGenerateBody` | must import `generationAuth` and `buildBodyFor` |
| helper `strayRequests` | a keyless `/generate` or `/batches` is always stray | stray unless the last `/auth/status` answered 已登入 — and a *keyed* one is stray when it did |

## Security

An automated security hook reviewed three of my commits. What it raised, and what I did:

- **Fixed — the token could survive in part.** I truncated quoted text to 300 characters and
  *then* redacted, in seven places; a token straddling the cut left its first characters in a
  job error. Reproduced red (`…at-SECRET-hfmcp…` in the error), fixed, green. Commit `b5eed2b`.
- **Fixed — `providerOptions` could steer a generation by login.** A keyless `/generate`
  carried `providerOptions` into `generate_video`, overriding `model: "auto"` and adding
  parameters. Reproduced red, fixed with a field-by-field request. Commit `24594a3`.
- **Fixed — any page on any local port could spend the account.** Narrowed to the extension
  or the server's own origin. Reproduced red, fixed. Commit `24594a3`.
- **Open — any installed browser extension, and any program on this machine, can generate
  with the login while it is held.** The server accepts every `chrome-extension://` origin:
  it cannot tell ViVid's popup from another extension (an unpacked extension's id follows its
  folder path), and a caller with no `Origin` is indistinguishable from `curl`. Before this
  brief a keyless request was inert; now it spends credits. Closing it needs a pairing secret
  between popup and server, or a pinned extension id — a product change the brief does not
  cover. **This is the decision I would put to the owner first.** It is stated in the README
  and in `docs/decisions.md`.
- **Not changed — the clip download accepts any `https:` URL**, including one that resolves
  to a private address. The brief freezes "the same URL/redirect guard as the API-key
  adapter", and that is the guard. The URL comes from Higgsfield's MCP server over TLS, not
  from a caller. An allowlist of Higgsfield's CDN hosts would close it for both adapters once
  a live run shows which hosts those are.

## Unverifiable here

Nothing below could be checked without a live Higgsfield login, which this machine does not
have. The first real clip is the first real test.

- What `generate_video` really answers: whether the output arrives as `structuredContent` or
  as JSON text (both are read), where `wait_args` sits, whether `results[0].id` is the id
  `jobs_wait` wants (the tool's `wait_args` win when present).
- Whether the token the login yields is accepted for `tools/call` (017 verified `tools/list`
  only, by the owner).
- `result_url`: its host, whether it redirects, and how long it lasts. If it is a signed URL
  that expires, a clip fetched long after it completed would fail — a finished job is not
  polled again.
- Credits charged per clip; which model `auto` picks; which durations and aspect ratios it
  accepts. The popup's 2–30 s limit is Wan 3.0's, not the MCP tool's.
- Session behaviour of the real MCP server: whether it issues `Mcp-Session-Id`, answers `404`
  for a forgotten one, or ties a session to a token.
- Statuses beyond the list in the brief. An unknown one counts as `running` only while
  `jobs_wait` says `all_terminal: false`; otherwise it is an error.
- The popup in a real Chrome: its tests drive `popup.js` on a stub DOM. In particular that the
  popup's requests carry `Origin: chrome-extension://…` (the server serves a request with no
  `Origin` too, so this cannot lock the popup out).
- Rate limits: a 20-scene batch is 20 `jobs_wait` calls every 3 s while it generates.

## Contradictions and interpretations in the brief

1. **The server's error text vs the pinned test** — above.
2. **"fail with a clear job error"** — I did not make it a failed *job*: a request with
   nothing to generate with is refused (`400`), as every missing key is. Where a login ends
   under a running generation it is a `502` carrying the sentence, not a failed scene: the
   generation may still be running at Higgsfield, and logging in again picks it up.
3. **New provider vs "`/health` unchanged"** — `/health` lists the provider map, so
   `higgsfield-mcp` is deliberately not in it.
4. **`model: "auto"` vs the popup** — the popup always names the API's Wan 3.0 model. The
   adapter passes `VideoRequest.model` through (the contract's meaning); the server sets
   `auto` on this path. The mapping the brief froze is what reaches Higgsfield.
5. **"A stale saved key must not override an active login"** — enforced in the popup, which
   does not send the key while logged in. The server follows the brief's other rule (a key
   that is present is used), so a caller that does send a key gets the API-key path.
6. **Not in the brief, added by me**: generation by login is for this machine only, and the
   two request rules under "Security". Each is one function (`loginServes`, `loginRequest`).
7. Brief says "v12 at `3100cfa`"; the tree started at `5e9813e` (the brief's own commit).
   `oauth.ts` and `main.ts` are on the may-touch list and needed no change.

## DEAD ENDS

- **Adapter taking an injected `callTool` from `apps/server/src/mcp.ts`** (no duplicated
  JSON-RPC / event-stream code) — abandoned: the brief puts the provider and its `tools/call`
  in `packages/providers`, which cannot import from `apps/server`. Cost: about 100 lines of
  response reading exist twice (`mcp.ts`, `higgsfield-mcp.ts`).
- **Changing the server's 400 text** — abandoned on reading `higgsfield.test.ts:268`.
- **A default MCP URL in the adapter** — not done: brief 017 leaked one live call through a
  default URL in a test. `url` is required.
- **Polling a finished job again** (to refresh `result_url`) — not done: a later
  `lookup_failed` would turn a finished clip into an error, and there is no cost to settle.
- **Retrying `generate_video` after no answer** — not done: no idempotency key, so a retry
  can be a second billed generation.
- **A keyless batch without `model`** answered `400 model must be a non-empty string` in my
  first server version (no default model for the login path). Caught by my own test before
  any commit; fixed.
- **Two wrong expectations in tests I wrote**, both corrected to what the code truly does
  after checking the code was right: the settings notice is not cleared when the settings
  close (pre-existing), and a redacted 304-character text is cut at 300.
- **A 30 ms timeout test** that also timed out a poll — cut to one 5 ms submit timeout, to
  stay inside "no sleeps longer than a few ms".
- **`git stash` mid-run**, to check one commit in isolation: it took the uncommitted
  extension and docs changes with it. Popped at once, nothing lost; not a technique to repeat
  on a tree with work in progress.

## Adjacent problems (not touched)

- `packages/providers/src/higgsfield.ts:161` and `:302` truncate before redacting — the same
  bug I fixed in the new adapter, in the API-key adapter. Not on this brief's file list.
- The login's MCP session is not closed (`DELETE`) at logout; it is dropped when the next
  token opens a new one.
- The 解析度 setting stays on screen while logged in although it is not applied; the account
  note says so.
- The server's test page (`GET /`) has no way to use the login.
- A batch that finished is polled up to ten more times by the popup for a cost Higgsfield
  never reports (pre-existing; also true of the API-key path).

## Follow-ups, in the order I would take them

1. **Owner decision: who may generate with the login** — pairing secret or pinned extension
   id (see "Security").
2. **One live clip**, logged in, 快速單支, 5 s. If it fails, the error text names the step:
   `did not accept the login` (token), `unexpected generate_video answer` (output shape),
   `unexpected status "…"` (a status not in the list), `GET … → HTTP 4xx` (the download).
3. Move the server's 400 to the brief's sentence (three lines, above).
4. Fix the redaction order in the API-key adapter.
5. Share the MCP response reader between `mcp.ts` and the adapter.

## Commits (local, `main`, not pushed)

    f215a69 providers: higgsfield-mcp adapter - generate through the account's MCP session
    b5eed2b providers: higgsfield-mcp - cut the token out before cutting a quoted text to length
    7c6664a server: a higgsfield request without a key is generated with the logged-in account
    ea0d626 extension: logged in means no credential - the popup asks /auth/status before generating
    f45c4fd docs: generation by login - README and decisions
    24594a3 server: generation by login - only the extension or the server's own page, only the mapped fields
    1ba4e01 docs: generation by login - who is served, and what a request may carry

This report is the commit after `1ba4e01`. All authored `Bo Lin <bo@nissology.ai>`.

## Files touched

New: `packages/providers/src/higgsfield-mcp.ts`, `packages/providers/test/higgsfield-mcp.test.ts`
(17 tests), `apps/server/test/higgsfield-mcp.test.ts` (11 tests),
`docs/briefs/019-oauth-generation-report.md`.

Changed: `packages/providers/src/index.ts`, `apps/server/src/server.ts`,
`apps/server/src/mcp.ts` (a comment), `apps/extension/api.js`, `apps/extension/popup.js`,
`apps/extension/popup.html`, `apps/extension/test/api.test.js` (+5 tests), `README.md`,
`docs/decisions.md`.

Not touched: everything else — including `docs/briefs/019-oauth-generation.md` and the eight
untracked dev scripts at the repo root.

## Commands run

    node --version                                                   # v26.9.0
    node --test packages/providers apps/server apps/extension        # the gate: 381 at the start, 414 at the end
    node --test packages/providers/test/higgsfield-mcp.test.ts       # while writing the adapter
    node --test apps/server/test/higgsfield-mcp.test.ts              # while wiring the server
    node --test apps/extension                                       # while changing the popup
    git status / diff / log / add / commit                           # local only; no push
    git stash / git stash pop                                        # once, see DEAD ENDS
    grep / sed -n / wc / python3 (in-place text edits of the files listed above)

No `tsc` is installed in this repo, so nothing was type-checked: the TypeScript is checked
only by running it.
