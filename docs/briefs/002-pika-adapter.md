# Brief 002 — Pika provider adapter (second real provider)

## Goal

Implement `PikaProvider`, a `VideoProvider` adapter for the Pika API (`dev.pika.art` — an
aggregator platform hosting Pika's own models plus third-party ones), in `packages/providers`.
Hermetic tests only — no live network, no API key needed. This mirrors the fal adapter
(brief 001): read `packages/providers/src/fal.ts` and
`docs/briefs/001-fal-adapter-report.md` first and keep this adapter consistent with them.

## Context — verified facts (from Pika's official docs + its public catalog, fetched 2026-12-02; do not re-derive)

- Base URL: `https://api.dev.pika.art`. Auth: `X-API-Key: $PIKA_API_KEY` (Bearer also accepted;
  use `X-API-Key`). Recommended env var name: `PIKA_API_KEY`.
- **Submit**: `POST {base}/v1/media/{model}` — `{model}` is the full endpoint id, e.g.
  `pika/pika-2.5/text-to-video`, `pika/pika-h3-flex/image-to-video`,
  `bytedance/seedance-2.5/text-to-video`. Body = the model's own JSON input. Response 200:
  `{ "id": "<job id>", "status": "queued" }`. **A rejected submit (insufficient balance, rate
  limit, unpriceable input) still returns the job object with `status: "failed"` and
  `error: { code, message }` set** — that is a failed JOB, not a transport error.
- **Poll**: `GET {base}/v1/media/jobs/{id}` → the job object:
  - `status`: `queued` | `running` | `completed` | `failed` | `cancelled`.
  - `output` once completed: `{ media_type: "video", video: { url, content_type } }`.
  - `error` on failure: `{ code, message }` — `code` is stable and machine-readable
    (`invalid_input`, `content_moderation`, `provider_error`, `provider_timeout`,
    `provider_unavailable`, `rate_limited`, `insufficient_balance`, `membership_required`,
    `cycle_limit_exceeded`, `admission_suspended`, `timed_out`, `internal`; unrecognized values
    normalize to `provider_error`).
  - `billing` (terminal jobs; `null` on the submit response): `{ state: "settled" | "pending" |
    "unavailable", charge_micro_usd }`. Only `settled` is a charge; `charge_micro_usd` is in
    micro-USD (the balance's unit). `pending` → retry at 1s/2s/5s; `unavailable` → retry ≥30s.
  - `usage` (provider units; may be `null`).
- **Input schemas** (verified via the public catalog — no key needed:
  `GET https://api.dev.pika.art/catalog/apis/{api_id}?expand=inputs`):
  - `pika/pika-2.5/text-to-video`: prompt, `duration_s` (5|10), resolution (480p/720p/1080p),
    aspect_ratio, seed, negative_prompt.
  - `pika/pika-2.5/image-to-video`: prompt, `image`, `duration_s`, resolution, seed, negative_prompt.
  - `pika/pika-h3-flex/text-to-video`: prompt, `duration` (int 3–15), resolution (480p/768p
    native; 1080p/2k/4k upscale), aspect_ratio, seed, rewrite.
  - `pika/pika-h3-flex/image-to-video`: + `image`.
  - `bytedance/seedance-2.5/text-to-video`: prompt, `duration`, resolution, seed,
    `generate_audio`, draft (no aspect_ratio declared).
  - The duration KEY differs per model (`duration_s` vs `duration`) — see the mapping below.
    Whether undeclared fields are ignored or rejected is undocumented; callers can drop a
    mapped field by setting it to `undefined` in `providerOptions`.
- No free tier (prepaid balance; `insufficient_balance` until funded). Keys are server-side
  only per Pika's docs — consistent with `docs/decisions.md` (BYOK).

## Deliverable

1. `packages/providers/src/pika.ts` — `PikaProvider implements VideoProvider`:
   - `id = "pika"`; capabilities `{ textToVideo: true, imageToVideo: true, reportsCost: true }`.
   - `constructor(opts?: { apiKey?: string; fetch?: typeof fetch; baseUrl?: string })`:
     `apiKey` defaults to `process.env.PIKA_API_KEY`; missing → `Error("PIKA_API_KEY is not set")`.
     `fetch` injectable (default `globalThis.fetch`); `baseUrl` default `https://api.dev.pika.art`
     (tests override), trailing slashes trimmed.
   - `submit(req)`: map generic → Pika input:
     - `prompt` → `prompt`.
     - `imageUrl` → `image` (default; `PIKA_IMAGE_KEYS` override map — extension point mirroring
       fal's `FAL_IMAGE_KEYS`).
     - `durationSec` → `duration_s` by default; `PIKA_DURATION_KEYS` override map, seeded with the
       verified entries: `pika/pika-h3-flex/text-to-video` → `duration`,
       `pika/pika-h3-flex/image-to-video` → `duration`,
       `bytedance/seedance-2.5/text-to-video` → `duration`.
     - `resolution` → `resolution`; `aspectRatio` → `aspect_ratio`; `generateAudio` →
       `generate_audio`; `seed` → `seed`.
     - `providerOptions` merged LAST (top level, wins; a key set to `undefined` drops the field).
     - Omit `undefined` fields. POST to `{base}/v1/media/{model}` with `X-API-Key`. Non-2xx → throw.
     - Response: if `error` present or `status === "failed"` → return a failed Job with
       `error: "<code>: <message>"` (no throw). If `id` is missing → throw. Otherwise Job
       `{ provider: "pika", jobId: id, status: "queued", raw: { submit: <body> } }`
       (`status: "running"` maps to `running`; any other unexpected submit status → throw).
   - `poll(job)`: exactly one `GET {base}/v1/media/jobs/{jobId}` per call (never sleeps/loops).
     - `queued` → `queued`; `running` → `running`.
     - `completed` → `output.video.url` non-empty string → `succeeded` + `videoUrl`; else
       `failed` ("completed without a video URL"), keeping the raw body. Cost: if
       `billing.state === "settled"` → `costUsd = charge_micro_usd / 1_000_000`; `pending` /
       `unavailable` / `null` → leave `costUsd` unset (re-polling a succeeded job refreshes it).
     - `failed` → `failed` with `error: "<code>: <message>"` (tolerate missing fields).
     - `cancelled` → `failed` with error `"cancelled"` (the contract has no cancelled status).
     - Unknown status → throw.
     - Keep `raw` updated: `{ submit?, status: <last job body> }`.
   - `fetch(job)`: like fal — GET `job.videoUrl`, **no** Authorization header (media URL; key
     hygiene), return `Uint8Array`; refuse a non-succeeded job. (If the live test later shows the
     file URL needs the key, that is a follow-up — do not add it now.)
2. `packages/providers/src/index.ts` — export `PikaProvider`.
3. `packages/providers/test/pika.test.ts` — hermetic, injected fake fetch (same pattern as
   `fal.test.ts`; copy the helper into the file, keep it self-contained). Cover: happy path over
   the documented URLs + `X-API-Key` header + cost (`372189` → assert `costUsd === 372189 / 1_000_000`,
   compute the division in the test); `billing.state: "pending"` → `costUsd` unset; failed job
   error-code mapping; `cancelled` → failed; completed-without-url → failed; submit returns
   `failed` (`insufficient_balance`) → failed job, no throw; submit non-2xx → throw; missing key
   → constructor throws; mapping test (`duration_s` default; h3-flex / seedance get `duration`);
   `providerOptions` wins and `undefined` drops; errors never leak the key; `fetch` returns bytes
   without an auth header; `fetch` refuses a non-succeeded job.
4. `README.md` — one line: the Pika adapter exists (aggregator: Pika's own + third-party models).
5. `.env.example` — add `PIKA_API_KEY=` with a one-line comment.

## Frozen decisions (build exactly these; deviations → report, don't redesign)

- Plain `fetch` only; zero new dependencies; polling only — no webhooks, uploads, idempotency
  keys or cancel in v1.
- `poll()` performs exactly one status GET per call.
- Mapping mirrors the fal adapter's approach (always-map + key-name override maps +
  `providerOptions` wins).
- Erasable TS only; relative imports carry `.ts`; keep the existing files' style.

## Acceptance

```sh
cd <repo root>
node --test packages/providers
```

All tests (25 existing + new) pass.

## Commit (exactly one, local only — never push, never branch)

`providers: pika adapter (media jobs API, hermetic tests)`

Stage only the files in this brief.

## Do not

- Touch `fal.ts`, `mock.ts`, `job.ts`, or `types.ts` (the contract needs nothing new).
- Make any live network call from tests or code paths exercised by tests.
- Edit `CLAUDE.md`.

## Report (same shape as brief 001's)

1. **Deviations & judgement calls** — files touched beyond the brief; anything this brief got wrong.
2. What changed (per file, one line).
3. Commands run + exact output (`node --test` tail).
4. **Broken, but not this task**.
5. From the public catalog (`GET /catalog/apis`): 2–3 additional video operations worth
   onboarding next, with their exact `api_id`s.
