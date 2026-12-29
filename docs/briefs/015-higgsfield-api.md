# Brief 015 — Higgsfield API provider (BYOK, Wan 3.0 text-to-video)

## Owner decision

「API 吧。」 — the DGX Spark / local-stack track (brief 014) is cancelled as a product direction.
Its commits stay in history; do not revert them. Add a **Higgsfield API** provider so the plugin
keeps doing text grab + scene split, and sends each scene prompt to Higgsfield for generation.
The account-login MCP route is explicitly out of scope.

## Frozen decisions

- **One provider, one endpoint**: id `higgsfield`, `POST https://api.higgsfield.ai/alibaba/wan-3.0/text-to-video`.
  Input `{prompt, duration, resolution, aspect_ratio, generate_audio, seed?}`; resolution values
  `480p|720p|1080p`, duration 2–30 s. Completion returns `video.url`. Do not add other models.
- **BYOK through the existing `apiKey` channel**: the popup stores one credential string
  `KEY_ID:KEY_SECRET` in a new setting and sends it as the generate request's `apiKey`. The
  adapter splits it into an id and a secret and sends an `Authorization` header whose value is
  the word `Key`, a space, then the id, a colon and the secret — from the Node server only —
  the docs forbid browser/mobile calls with the secret. Never log, echo or persist it on the
  server; error messages must redact it.
- **Job contract unchanged** (`packages/providers/src/types.ts` is normative): submit returns a
  `Job` with `jobId = request_id`, `status: "queued"`, and `raw` holding `status_url`,
  `cancel_url` and the idempotency key. `poll()` GETs `status_url` with the same auth and maps
  `queued`→`queued`, `in_progress`→`running`, `completed`→`succeeded` (`videoUrl = video.url`),
  `failed`/`nsfw`/`canceled`→`failed` with a clear error (nsfw means moderation rejected it and
  it is not billed). Job-level failure returns `status:"failed"` + `error`; transport errors may
  throw. `fetch()` downloads the finished URL without sending credentials to the CDN.
- **Idempotency**: generate one UUID per intended generation **before** POST, send it as
  `Idempotency-Key`, and keep it in `job.raw` so an ambiguous network failure can retry with the
  same key. A 422 "already used with different parameters" must not silently create a new key.
- **Cost**: Higgsfield API does not report actual cost in the status payload; set
  `capabilities.reportsCost = false` and do not invent a number. The popup shows
  「費用以 Higgsfield 帳單為準」for this provider.
- **Popup**: add one option 「Higgsfield（Wan 3.0）」to the existing provider list. Selecting it
  shows a single credential field (`keyId:secret`) and hides local-model/link and local-LLM
  notes; cloud key fields for other providers keep their current behaviour. The default
  provider stays `pika` (an existing test pins this — do not change it). Resolution stays
  selectable (480p/720p/1080p); duration default 5 s.
- **No live API call, no key, no spend** in this run. Tests use a mocked HTTP server on loopback.
  Do not install anything; zero new Node/server runtime dependencies, no `package.json` change.

## Contract

- **goal**: generation through Higgsfield works end to end (single clip, batch/stitch) with the
  existing `Job` contract and BYOK credentials entered in the popup.
- **inputs**: repo at `~/vivid` `main` (v8 at `94c73b9`, 281 tests green), this brief, the
  public Higgsfield API docs read by the orchestrator (auth, lifecycle, polling, idempotency,
  Wan 3.0 text-to-video).
- **output**: local commits on `main`, no push. Orchestrator verifies, pushes, rebuilds the kit.
- **constraints**: work on `main`, no branch/history rewrite/**no push**; commits authored
  `Bo Lin <bo@nissology.ai>`; no secrets; hidden CJK input notes are irrelevant here.
- **done_when**:
  1. `node --test packages/providers apps/server apps/extension` green, count >= 281; tests only
     added or minimally extended (no weakened/deleted assertions), no `package.json` change.
  2. Hermetic tests prove: auth header format and no secret in logs/errors; exact request body
     mapping incl. omitted seed=0; idempotency key present and reused on retry; every status
     mapping including `nsfw`; a failed job is `status:"failed"` + `error`, not a throw; `fetch`
     does not send the credential to the media host; malformed `keyId:secret` is a clear error.
  3. Popup: provider option present; selecting it shows the credential field, hides local model
     notes, leaves default provider `pika`; no key is sent for the comfy/local path.
  4. README documents the Higgsfield provider, the `keyId:secret` setting, Wan 3.0 limits and
     「費用以 Higgsfield 帳單為準」; `docs/decisions.md` records the API choice and that MCP
     account login is deferred; run report with EXPECTED vs SAW and unverifiable fields.
  5. No live spend/download/generation.

## Exits

- Same failure twice with the same output → stop; report EXPECTED vs SAW and what you tried.
- Hard cap: 3 fix attempts per failing gate. Never lower a gate to get green.
- "done" is not evidence; only the gates are.

## Scope control (important)

- **Do not run an independent reviewer round or mutation testing.** The previous brief spent
  very large token volume on that and the owner asked to control burn. Write the code, run the
  suite, report. Keep the change focused; if you find an adjacent problem, write it in the
  report as a follow-up instead of fixing it.
- Before any bug fix, add a test that reproduces it red on current code, then fix and show green.

## Report additions

- EXPECTED vs SAW; DEAD ENDS (one line + reason); every file touched and command run;
  what remains unverifiable (no live Higgsfield call was made); any contradiction in this brief.

## Acceptance gates (verbatim)

    node --test packages/providers apps/server apps/extension

## Authority

- No push — the orchestrator pushes after review. Commit locally on `main` only after gates green.
- Files you may touch: `packages/providers/src/{higgsfield.ts,index.ts}`, new
  `packages/providers/test/higgsfield.test.ts`, `apps/server/src/{server.ts,main.ts}`,
  new `apps/server/test/higgsfield.test.ts` if needed,
  `apps/extension/{api.js,popup.html,popup.js,test/api.test.js}`,
  `README.md`, `docs/decisions.md`, `docs/briefs/015-higgsfield-api.md` (report:
  `docs/briefs/015-higgsfield-api-report.md`).
- Leave brief 012/014, `docs/research/`, untracked dev scripts, `scripts/spark-install.sh`, the
  kit and every unrelated test alone.
