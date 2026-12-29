# Brief 015 run report — Higgsfield API provider (BYOK, Wan 3.0 text-to-video)

**Status: built, committed locally on `main` (eight commits, listed under "Commits"), not
pushed. Gates 1–5 are green on the evidence below. Nothing is red.**

Tests **311/311** (281 before, +30 new, 0 skipped). Three existing assertions were extended —
all in `apps/extension/test/api.test.js`, all listed under "Existing tests touched". No other
existing test file changed. Zero new dependencies; no `package.json` changed.

**The one thing to keep in mind: none of this has touched Higgsfield.** No live call, no key,
no spend, no download. The adapter is written from the brief's frozen decisions and tested
against a stand-in on loopback. And the public docs do not list the endpoint the brief
freezes — see "Contradictions" 1 before the first paid clip.

As the brief asked: no independent reviewer round, no mutation testing. Two defects were fixed
after the first four commits, each red → green — see "Fixed after the first commits".

## What changed

- **`packages/providers/src/higgsfield.ts`** (new) — `HiggsfieldProvider`, id `higgsfield`.
  - One endpoint: `POST {base}/alibaba/wan-3.0/text-to-video`, base `https://api.higgsfield.ai`.
    Any other `model`, an `imageUrl`, a duration outside 2–30 s or a resolution other than
    `480p|720p|1080p` is refused **before** a request is made.
  - Body: `{prompt, duration, resolution, aspect_ratio, generate_audio, seed?}`. `seed` is left
    out when it is `0` or absent. Every other field is always sent; what a request leaves out
    is filled with `HIGGSFIELD_DEFAULTS` — 5 s, `480p`, `16:9`, `generate_audio: false`
    (my choice, see "Contradictions" 3). `providerOptions` is merged last, as the contract says.
  - Auth: `parseHiggsfieldCredential("KEY_ID:KEY_SECRET")` splits at the first colon; the
    header is `Authorization: Key KEY_ID:KEY_SECRET`, on API calls only. The credential sits in
    private fields, is not in `Job.raw`, and the pair, the secret and the id are each cut out
    of every error message the adapter produces (`[redacted]`). Nothing is logged.
  - `submit()` → `{jobId: request_id, status: "queued", raw: {status_url, cancel_url,
    idempotency_key, submit}}`.
  - `poll()`: one GET of `status_url`. `queued`→`queued`, `in_progress`→`running`,
    `completed`→`succeeded` + `videoUrl = video.url`, `failed`/`nsfw`/`canceled`→`failed` +
    `error`. `completed` without a URL is `failed` too. Only a missing HTTP answer, a non-2xx
    or an unknown status throws.
  - `fetch()`: plain GET of `videoUrl`, no headers at all. The URL must be `https:` (or on the
    API's own host): a `completed` status with any other URL is a `failed` job, and `fetch()`
    refuses such a URL outright. A redirect is followed only to a URL that passes the same
    rule, at most three times.
  - Idempotency: one UUID per `submit()`, made before the POST. A POST that got **no HTTP
    answer** is repeated with the same key and body (`submitRetries`, default 2 → three
    attempts, `retryDelayMs` 500). Any HTTP answer ends the attempts. When all fail, the error
    carries `idempotencyKey`, and `providerOptions.idempotencyKey` sends a given key again.
    A `422` that mentions the idempotency key is thrown as such — no second POST, no new key.
  - Not in the brief, added for the credential's sake: `status_url` is only used when it is on
    the API's own origin or on `*.higgsfield.ai` over https. Anything else fails the submit
    (or the poll) instead of sending the key there.
  - `capabilities.reportsCost = false`; no `costUsd` is ever set.
- **`packages/providers/src/index.ts`** — exports the above.
- **`apps/server/src/server.ts`**
  - `ServerOptions.higgsfield` turns the provider on (see "Contradictions" 2 for why it is an
    option). `DEFAULT_MODELS.higgsfield` = the one endpoint, so `/batches` needs no `model`.
  - `readCredentials`: a Higgsfield `apiKey` that is not `KEY_ID:KEY_SECRET` is a `400` with
    the reason, before anything is submitted. Reading the code, a malformed key would otherwise
    make a batch whose `GET /batches/{id}` answers `500` (the adapter is built outside a
    `try` there) — not reproduced, since the check went in first.
  - Nothing else: the job/batch/stitch paths are the existing ones.
- **`apps/server/src/main.ts`** — passes `higgsfield: {}`. No new environment variable.
- **`apps/extension/api.js`**
  - `MODELS.higgsfield`, `HIGGSFIELD_LIMITS`, `HIGGSFIELD_COST_NOTE`, `keyFieldFor()`,
    `costNote()`, `isHiggsfieldKey()`; `SETTINGS_FIELDS` gains `higgsfieldKey`.
  - `buildGenerateBody`: for Higgsfield the credential shape, the model, 2–30 s and the three
    resolutions are checked before anything is sent; the message never quotes the key.
  - `pollUntilDone` takes `maxCostPolls` (default unchanged, 10).
- **`apps/extension/popup.html`** — option `Higgsfield（Wan 3.0）`; inside `videoKeyField` the
  shared key now sits in `sharedKeyField`, next to a new `higgsfieldKeyField` (one password
  field `higgsfieldKey`, its `已儲存 ••••` row, and a note with the limits and
  「費用以 Higgsfield 帳單為準」).
- **`apps/extension/popup.js`** — selecting Higgsfield shows its field instead of the shared
  key, hides `localNote`, `localModels`, `llmLocalNote` and `localStackStatus`, sets the clip to
  5 s (min 2, max 30) and keeps the resolution selectable. The single-clip and batch paths
  take the credential from `higgsfieldKey`. Where a price would be — the single-clip estimate,
  `N 段・…` next to 開始生成, the cost line after a clip — the popup shows
  「費用以 Higgsfield 帳單為準」. A finished Higgsfield clip is not polled 10 more times for a
  cost that never comes.
- **`README.md`**, **`docs/decisions.md`** — see gate 4.

## Gates

| # | Gate | EXPECTED | SAW |
|---|---|---|---|
| 1 | `node --test packages/providers apps/server apps/extension` | green, ≥ 281, no `package.json` change | `tests 311, pass 311, fail 0, skipped 0`; `git diff --stat -- package.json` empty |
| 2 | hermetic proofs | each item below has a test | all present and green — table below |
| 3 | popup | option present; credential field shown; local notes hidden; default `pika`; no key on the local path | three popup tests on the stub DOM + one markup test, green |
| 4 | docs | README + decisions + this report | written |
| 5 | no live spend | none | none: the only hosts contacted by tests are `127.0.0.1` ports the tests opened |

Gate 2, item by item (`P` = `packages/providers/test/higgsfield.test.ts`, 16 tests;
`S` = `apps/server/test/higgsfield.test.ts`, 6 tests; `E` = `apps/extension/test/api.test.js`, +8):

| Required proof | Where |
|---|---|
| Auth header format | P "submit → queued → running → succeeded…": the header as it arrived on the wire, compared to the literal string; S end-to-end test |
| No secret in logs/errors | P "the secret is never logged…": `console.*` mocked, API echoing the key back in 401/422/500 bodies, in `error`, in a status value, in the clip URL; S: every response and log line of each test scanned |
| Exact request body, seed 0 omitted | P "the request body is exactly…" |
| Idempotency key present, reused on retry | P "every submit gets its own…", "a POST that got no answer is retried with the same…", "when no attempt gets through…" |
| 422 does not make a new key | P "an HTTP answer ends the attempts…": one POST, same key, clear error |
| Every status mapping incl. `nsfw` | P "every status maps onto the job contract…"; S "a rejected generation is a failed job…" |
| Failed job is `failed` + `error`, not a throw | same two |
| `fetch` sends no credential to the media host | P "fetch downloads the clip without…" (a second loopback host records the request); S end-to-end and batch tests |
| Malformed `keyId:secret` is a clear error | P "a malformed keyId:secret…"; S "…is a 400…"; E "buildGenerateBody for higgsfield…", and the popup test |

The "ambiguous failure" in those tests is a real one: the stand-in reads the whole request,
then destroys the socket.

## Fixed after the first commits (red → green)

The security-review hook that runs after each command flagged the adapter once the first four
commits were in: `video.url` comes from the API's response and the **server** downloads it, so
a response naming `http://169.254.169.254/…`, a LAN address or a `file:` URL would have been
fetched from inside the server's network and its bytes served at `/jobs/{id}/video`. It takes
a forged or compromised Higgsfield response to get there — the fal and pika adapters have the
same shape — but the guard is small.

- Test first: P "a clip URL is only downloaded over https…".
  EXPECTED `failed`; SAW, on the committed code, `AssertionError … + 'succeeded' - 'failed'`
  for `http://localhost:<port>/latest/meta-data`.
- Fix: `isDownloadable()` — `https:` anywhere, or the API's own host; checked in `poll()`
  (→ `failed` job) and again in `fetch()` (→ throws, nothing requested).
- After: that file 15/15, the gate 310/310.

The hook then flagged the fix itself, twice:

1. **A redirect got around the check** — an allowed URL answering `302` to a disallowed one
   was followed. Test first: P "a redirect of the clip download is followed only to…".
   EXPECTED a rejection and no request at the other host; SAW, on the commit above,
   `AssertionError: expected a rejection`. Fix: the download uses `redirect: "manual"` and
   takes each hop itself, re-checking the target, three hops at most. After: 16/16, 311/311.
2. **`https:` to a private address, and DNS rebinding, are not ruled out — NOT fixed; an
   owner decision.** The check reads the URL, not the address the connection ends up at.
   Closing that properly means checking the connected address (a custom dispatcher — that is
   a dependency, which needs the owner's agreement) or allow-listing Higgsfield's CDN hosts
   (unknown until a live call). What stands in the way meanwhile: the URL comes from the
   authenticated API on a pinned host, and any other host must be `https:`, so the target has
   to present a certificate valid for the name in the URL — which a metadata endpoint or a
   LAN device does not. Recommendation: allow-list the CDN host once the first live clip
   shows what it is.

The same download gap in the fal and pika adapters is untouched (they fetch whatever URL
their API names, following redirects).

## Existing tests touched

`apps/extension/test/api.test.js`, three assertions — nothing deleted, nothing loosened:

1. The pinned `PERSISTED` list gains `"higgsfieldKey"` (the brief's "new setting").
2. `Object.keys(MODELS)`: `["fal","pika","comfy"]` → `[…, "higgsfield"]`.
3. "Exactly two password fields in the whole popup" → **three**, and the three ids are now
   named. This one changes an expected value rather than appending to a list: the new
   credential is a password field, so the old count cannot hold.

Every other source-text pin on `popup.js` still passes unchanged, including
`$("videoKeyField").hidden = local;`, `$("llmLocalNote").hidden = !localLlm;` and "the video
key is required at exactly two call sites". The pin on the default provider (`pika`) is untouched.

## Contradictions in the brief

1. **The frozen endpoint is not in the public docs I could read.** A docs-only fetch (no API
   call) found no `alibaba/wan-3.0/text-to-video`. The nearest documented model is
   `alibaba/happy-wan/text-to-video`: duration **2–45** s (integer), **no `seed` field**,
   `additionalProperties: false`, defaults `1080p` / `auto` / audio **on**. The brief's values
   are implemented exactly as frozen (`wan-3.0`, 2–30 s, `seed?`). If the docs are the whole
   truth, the first live submit is a `404`; if Wan 3.0 shares that schema, a non-zero `seed`
   is a `422` (the popup never sends one). I read those docs through a fetch agent, not first
   hand — treat this as a lead to check in the console, not a finding.
2. **Turning the provider on by default changes `/health`, which `apps/server/test/server.test.ts`
   pins twice — and that file is not on the list I may touch.** So `createServer()` without
   options is unchanged, the provider is behind `ServerOptions.higgsfield`, and `main.ts`
   always sets it (the pattern `llmUnload` already uses). Running `node apps/server/src/main.ts`
   serves `["fal","pika","comfy","higgsfield"]`. If you would rather have it on by default:
   drop the `if (higgsfield)` in `defaultProviders` and extend those two `/health` assertions.
3. **The body lists `aspect_ratio` and `generate_audio` as always present, but nothing in the
   popup or `/batches` carries them.** The adapter fills them (`16:9`, `false`), and `480p`/5 s
   when a request has no resolution/duration. Explicit values keep a clip off the API's own
   defaults, which per the docs above are the dearest ones. These four defaults are mine.
4. **"Keep the key in `job.raw` so an ambiguous failure can retry with it" — but a submit that
   fails returns no job.** Covered inside the adapter instead (same-key retries, the key on
   the error, `providerOptions.idempotencyKey`). The server does not use that last hook:
   "重生" after a failed submit is a new generation with a new key.

## Unverifiable (no live Higgsfield call was made)

- That the endpoint exists and accepts this body; that `Key id:secret` is accepted; the real
  shape of the submit and status responses beyond what the tests imitate.
- That a repeated `Idempotency-Key` really is one generation and one charge — the retry on a
  lost answer rests on it.
- That `status_url` is on `api.higgsfield.ai` or another `*.higgsfield.ai` host. If not, every
  submit fails with "status_url that is not on the API's host" — loudly, and after Higgsfield
  accepted the request.
- That the clip URL downloads without credentials, and that it is `https:`. If the CDN hands
  out plain http, every clip ends `failed` with "video URL is not one that may be downloaded";
  if it redirects to plain http or more than three times, the download is a `502`.
- The exact text of the 422 idempotency conflict: it is recognised by the word "idempotency"
  in the body. Otherwise it still throws, as a plain `HTTP 422`.
- Stitching real Wan 3.0 clips with ffmpeg; clips of mixed resolutions in one batch.
- Real cost. Nothing is shown, by decision.
- The popup in a real Chrome: the popup tests drive `popup.js` on the stub DOM.
- Types: no `tsc` on this machine and nothing was installed. Node's type stripping runs every file.
- LuLu: the first live call from `node` to `api.higgsfield.ai` will raise a firewall prompt; a
  submit that hangs is that prompt, not the adapter (it has no timeout, like the other adapters).

## Follow-ups (found, not fixed — out of scope)

- **Cancel.** A scene deleted or regenerated while queued keeps generating at Higgsfield and
  is billed. `cancel_url` is in `job.raw`; a `cancel(job)` on the adapter would be picked up by
  the server's existing `abandonJob`.
- **Same-key retry across "重生"** needs the server to remember the key of a failed submit.
- **`429` + `Retry-After`** is surfaced as an error, not waited on.
- **Clip download hardening**: the open decision above (private addresses / DNS), and the fal
  and pika adapters, which have no check at all.
- The server's test page (`GET /`, `testpage.ts`) does not list `higgsfield`.
- No environment fallback for the credential, so `.env.example` has no entry.
- For pika and fal the popup still says the text "does not leave this machine" when the LLM
  is local, and still polls 10 times for a cost fal never reports. Left as they were.
- The kit is not rebuilt (orchestrator's step).

## DEAD ENDS

- `assert.rejects(p, /^higgsfield: …/)` — a RegExp is matched against `"Error: <message>"`, so
  an anchored pattern never matches; that assertion reads `.message` instead. One red run.
- Provider on by default in `createServer()` — breaks the two `/health` pins in a file outside
  the allowed list. Not attempted; see "Contradictions" 2.
- Validating the credential by building the adapter inside `readCredentials` — an extra
  factory call per request, which the existing tests' recording factories would see. Not
  attempted; a per-provider check table is used.
- A `requireVideoKey()` helper in `popup.js` — an existing test pins the literal
  `!isLocal(provider) && !requireKey("apiKey", NEED_VIDEO_KEY)` at exactly two call sites. The
  Higgsfield branch is written in front of that literal at both.

## Files touched

New: `packages/providers/src/higgsfield.ts`, `packages/providers/test/higgsfield.test.ts`,
`apps/server/test/higgsfield.test.ts`, `docs/briefs/015-higgsfield-api-report.md`.

Changed: `packages/providers/src/index.ts`, `apps/server/src/server.ts`,
`apps/server/src/main.ts`, `apps/extension/api.js`, `apps/extension/popup.html`,
`apps/extension/popup.js`, `apps/extension/test/api.test.js`, `README.md`, `docs/decisions.md`.

Not touched: `packages/providers/src/types.ts`, `package.json`, `.env.example`, briefs 012/014,
`docs/research/`, `scripts/spark-install.sh`, the untracked dev scripts, every other test.

## Commands run

- `node --test packages/providers apps/server apps/extension` — the gate, after each step; last run 311/311.
- `node --test packages/providers/test/higgsfield.test.ts`, `node --test apps/server/test/higgsfield.test.ts`, `node --test apps/extension` — the new files on their own.
- Read-only: `git log`, `git status`, `git diff`, `grep`, `sed -n`, `ls`, `wc`, `node --version`, `git config user.name` / `user.email`.
- In-place edits with `python3` (exact-string replacements, each asserting one match).
- `git add` / `git commit` (local), eight times.
- One docs-only web fetch of `docs.higgsfield.ai` through a fetch agent: nine page fetches, no API endpoint, nothing about this project in the request.
- Not run: `git push`, any install, any call to `api.higgsfield.ai`, `tsc`, ffmpeg on real clips.

## Commits

`git log 4a31f48..HEAD`, oldest first:

1. `providers: higgsfield adapter (Wan 3.0 text-to-video, BYOK keyId:secret)`
2. `server: higgsfield provider behind ServerOptions.higgsfield, keyId:secret checked up front`
3. `extension: Higgsfield（Wan 3.0） option with its own credential field, no cost figure`
4. `docs: brief 015 run report, README Higgsfield section, decisions`
5. `providers: higgsfield downloads a clip over https only`
6. `docs: brief 015 report - clip URL guard`
7. `providers: higgsfield follows a clip redirect only to an allowed URL`
8. `docs: brief 015 report - redirect guard, open decision on address checks`

## First live run — what to check, in order

1. In the Higgsfield console: is the endpoint id really `alibaba/wan-3.0/text-to-video`, and
   does its schema have `seed`? (Contradiction 1.)
2. One "快速單支" at 480p, 5 s. Expect `queued` → `running` → the clip. A `404` on submit is the
   endpoint id; a `status_url … not on the API's host` error is the host rule.
3. Compare the Higgsfield bill with that one clip before running a chapter.
