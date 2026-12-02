# Brief 001 — fal.ai provider adapter (first real provider)

## Goal

Implement `FalProvider`, a `VideoProvider` adapter for fal.ai's queue API, in the existing
`packages/providers` package of this repo (vivid). Hermetic tests only — no live network, no API
key needed for this task. This is the project's first real video-generation provider.

## Context — verified facts (from fal.ai docs, fetched 2026-12; do not re-derive)

- Host: `queue.fal.run`. Auth header: `Authorization: Key $FAL_KEY`.
- **Submit**: `POST https://queue.fal.run/{model}` where `{model}` is the FULL endpoint id,
  e.g. `fal-ai/kling-video/v3/pro/text-to-video` (owner/app/path all in the URL). Body = the
  model's own JSON input. Response:
  `{ request_id, response_url, status_url, cancel_url, queue_position }`
  (URLs may appear without scheme, e.g. `queue.fal.run/...` — normalize to `https://`).
- **Status**: `GET {status_url}` → body `{ status: "IN_QUEUE" | "IN_PROGRESS" | "COMPLETED", ... }`.
  HTTP **202** while IN_QUEUE/IN_PROGRESS and **200** when COMPLETED — accept both; the body's
  `status` field is authoritative. On COMPLETED the body may carry `error` (human message) and
  `error_type`; **a failed request also reports status COMPLETED**.
- **Result**: `GET {response_url}` → model output. For video models: `{ "video": { "url": "..." } }`.
  A failed request's result carries the error (shape: `{ "detail": ... }`).
- Queue retries transient runner failures automatically (up to 10×). Do NOT add retries.
- Cost is NOT in the queue API. Platform API (`https://fal.ai/docs/api-reference/platform-apis`)
  may expose per-request usage/cost — check its docs (WebFetch) and implement `costUsd` only if
  it is a single straightforward GET; otherwise leave `costUsd` unset and report it as a follow-up.
  `capabilities.reportsCost` must reflect what you actually implemented.

## Contract change — do this FIRST, as its own commit

Add to `VideoRequest` in `packages/providers/src/types.ts`:

```ts
/** Provider-specific escape hatch, merged into the provider's input last (wins over mapped fields). */
providerOptions?: Record<string, unknown>;
```

Commit exactly: `providers: add VideoRequest.providerOptions escape hatch`

## Deliverable

1. `packages/providers/src/fal.ts` — `FalProvider implements VideoProvider`:
   - `id = "fal"`; capabilities: `textToVideo: true`, `imageToVideo: true`,
     `reportsCost:` per the Platform API finding.
   - `constructor(opts?: { apiKey?: string; fetch?: typeof fetch; baseUrl?: string })`:
     `apiKey` defaults to `process.env.FAL_KEY`; if missing, throw
     `Error("FAL_KEY is not set")`. `fetch` is injectable for tests (default `globalThis.fetch`).
     `baseUrl` default `https://queue.fal.run` (tests override).
   - `submit(req)`: map the generic request to fal input:
     - `prompt` → `prompt`
     - `imageUrl` → image key: default `image_url`; override map for known models
       (at least `fal-ai/kling-video/v3/pro/image-to-video` → `start_image_url`) — document that
       image-key naming is model-specific and the map is the extension point.
     - `durationSec` → `duration`; `resolution` → `resolution`; `aspectRatio` → `aspect_ratio`;
       `generateAudio` → `generate_audio`; `seed` → `seed`.
     - `providerOptions` merged in LAST (top level; wins over mapped fields).
     - Omit `undefined` fields. POST to `{baseUrl}/{model}`.
     - Return `Job { provider: "fal", jobId: request_id, status: "queued",
       raw: { statusUrl, responseUrl, submit: <body sent> } }`.
   - `poll(job)`: one status GET per call (never sleeps, never loops). Map
     IN_QUEUE → `queued`, IN_PROGRESS → `running`, COMPLETED → if `error` present, `failed` with
     `error`; else fetch the result and extract the video URL: primary `video.url`; fallback:
     recursively find the first `url` string in the result; if none, `failed` with a clear message
     (record the raw result in `raw`). On success → `succeeded` + `videoUrl`. Keep `raw` updated.
     Transport errors (fetch reject / non-2xx) may throw — per project rule, job-level failures
     never throw, transport errors may.
   - `fetch(job)`: GET `job.videoUrl` and return the bytes as `Uint8Array`; only valid when
     `succeeded` (throw otherwise, like the mock).
2. `packages/providers/src/index.ts` — export `FalProvider`.
3. `packages/providers/test/fal.test.ts` — hermetic tests using an injected fake fetch that
   captures every call (method, URL, headers, body) and returns scripted responses:
   - happy path: submit → queued; poll → running; poll → completed + result → `succeeded`,
     `videoUrl` extracted; assert the exact URLs used (submit `POST {base}/fal-ai/...`,
     status/result GETs) and `Authorization: Key test-key` header.
   - failed job: COMPLETED + `error` → `status: "failed"`, no throw.
   - submit HTTP 500 → throws.
   - `imageUrl` mapping: Kling model gets `start_image_url`; default model gets `image_url`;
     `providerOptions` overrides a mapped field.
   - missing key (env unset, no option) → constructor throws.
   - `fetch(job)` returns bytes via the injected fetch; refuses a non-succeeded job.
   - URL normalization: a scheme-less `queue.fal.run/...` status URL is used with `https://`.
   No network, no sleeps. All previously existing tests must keep passing.
4. `README.md`: update the Providers section — one line noting the fal adapter now exists.

## Frozen decisions (build exactly these; deviations → report, don't redesign)

- Plain `fetch` only — no `@fal-ai/client` SDK, no new dependencies of any kind.
- No webhooks, no SSE, no cancel support in v1. Polling only.
- `poll()` performs exactly one status check per call.
- Erasable TS only (no enums/namespaces); relative imports carry `.ts` extensions.
- Keep the existing files' style (doc comments, small functions).

## Acceptance (run these; paste the output in your report)

```sh
cd <repo root>
node --test packages/providers
```

All tests (the 6 existing + your new ones) must pass. No typechecker is installed by design —
`node --test` is the gate.

## Commits (exactly two, local only — NEVER push, never branch)

1. `providers: add VideoRequest.providerOptions escape hatch`
2. `providers: fal adapter (queue API, hermetic tests)`

Stage only the files in this brief.

## Do not

- Do not touch `mock.ts` or `job.ts`; `types.ts` only for the `providerOptions` addition.
- Do not make any live network call from tests or code paths exercised by tests.
- Do not edit `CLAUDE.md`, `.env.example`, or anything outside the files listed above.
- Do not create branches, do not push.

## Report (in this order)

1. **Deviations & judgement calls** — every file touched beyond the brief; anything this brief
   got wrong (say so instead of implementing a wrong detail).
2. What changed (per file, one line).
3. Commands run + exact output (`node --test` tail).
4. **Broken, but not this task** — anything suspicious you noticed while working.
5. The cost finding: Platform API — implemented or follow-up, with the doc URL you checked.
