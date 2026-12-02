`FalProvider` is in, with both commits local on `main` (not pushed) and all 25 tests passing (6 existing + 19 new). Nothing has been run against live fal.

## 1. Deviations & judgement calls

No files were touched beyond the brief. Four behaviours go beyond or against its wording:

- **The brief's `durationSec → duration` mapping is wrong for Kling v3 pro.** fal's schema for both Kling v3 pro endpoints declares `duration` as a string enum (`"3"`…`"15"`), not a number. I added `FAL_STRING_DURATION`, a set holding those two model ids, which get `String(durationSec)`; every other model gets the number as the brief says. `providerOptions` still wins.
- **A failed result GET is treated as a failed job, not a throw.** When status is COMPLETED with no `error` but the result GET returns non-2xx with `{ detail }`, `poll()` returns `status: "failed"`. The brief's "non-2xx may throw" would have thrown a generation failure out of `poll()`, which the CLAUDE.md hard rule forbids. A non-2xx result without `detail` still throws.
- **`poll()` throws on a job with no `raw.statusUrl` / `raw.responseUrl`.** I did not mark it `failed`, because the generation may still be running and billed on fal. An unknown `status` value and a submit response missing `request_id` or the URLs also throw.
- **The video download sends no `Authorization` header.** The clip is on a media host, so the key stays with the queue URLs.

One smaller call: an empty `FAL_KEY=` (as in `.env.example`) counts as missing.

## 2. What changed

- `packages/providers/src/types.ts` — added `VideoRequest.providerOptions` (commit 1, `a903b0f`).
- `packages/providers/src/fal.ts` — new: `FalProvider`, plus the `FAL_IMAGE_KEYS` and `FAL_STRING_DURATION` per-model maps.
- `packages/providers/src/index.ts` — exports `FalProvider`.
- `packages/providers/test/fal.test.ts` — new: 19 hermetic tests on an injected fake fetch.
- `README.md` — one line in Providers: the fal adapter exists and does not report cost yet.

Commit 2 is `c335724`.

## 3. Commands run + output

`node --test packages/providers`:

```
✔ fal: submit → queued → running → succeeded, over the documented URLs (11.305709ms)
✔ fal: poll keeps raw updated with the last status and the result (0.328083ms)
✔ fal: COMPLETED with an error is a failed job, not an exception (0.26475ms)
✔ fal: a result that answers with an error status and `detail` is a failed job, not an exception (0.270166ms)
✔ fal: falls back to the first url anywhere in the result (0.231208ms)
✔ fal: a result with no url at all is a failed job that keeps the raw result (0.205208ms)
✔ fal: transport errors throw (submit 500, status 500, undecodable result error) (0.392583ms)
✔ fal: errors never leak the API key (0.09525ms)
✔ fal: maps the generic request onto fal input and omits what is unset (0.15ms)
✔ fal: imageUrl goes to the model's own image key (0.150542ms)
✔ fal: Kling v3 gets duration as a string, as its schema declares (0.104ms)
✔ fal: providerOptions is merged last and wins over mapped fields (0.174375ms)
✔ fal: constructor needs a key — option or FAL_KEY (0.116334ms)
✔ fal: the key from FAL_KEY is the one sent (0.093292ms)
✔ fal: fetch returns the clip's bytes, without sending the key to the media host (0.131167ms)
✔ fal: fetch refuses an unfinished job and throws on a failed download (0.086125ms)
✔ fal: scheme-less queue URLs are used with https:// (0.138375ms)
✔ fal: poll needs the handle submit() stored on the job (0.039125ms)
✔ fal: identifies itself and does not claim cost reporting (0.03275ms)
✔ submit → poll → succeeded, with reported cost (0.430458ms)
✔ a failing job ends as failed with an error, not an exception (0.086ms)
✔ waitForVideo polls until success (2.643458ms)
✔ waitForVideo gives up at the deadline (21.038875ms)
✔ fetch returns the finished clip's bytes (0.155584ms)
✔ fetch refuses an unfinished job (0.079417ms)
ℹ tests 25
ℹ suites 0
ℹ pass 25
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 90.002833
```

`git log` after the second commit:

```
c335724 Bo Lin <bo@nissology.ai> providers: fal adapter (queue API, hermetic tests)
a903b0f Bo Lin <bo@nissology.ai> providers: add VideoRequest.providerOptions escape hatch
e4393cf Bo Lin <bo@nissology.ai> docs: brief 001 (fal adapter)
```

## 4. Broken, but not this task

- **`Job.raw` is documented as "Debugging only" in `types.ts`, but the fal adapter needs it to poll.** The status and result URLs live there, per the brief, and cannot be rebuilt from `jobId` alone. Anything that persists jobs must keep `raw`; the contract comment should say so or the handle should get its own field.
- **Kling v3 pro accepts fewer generic fields than the contract offers.** Per fal's schema, neither endpoint has `resolution` or `seed`, and image-to-video has no `aspect_ratio`. Whether fal ignores or rejects unknown fields is not documented, so a caller setting those may get a 422.
- **Only Kling v3 pro's `duration` type was checked.** Other fal models may also want strings (or forms like `"8s"`); they currently need `providerOptions` or a new entry in `FAL_STRING_DURATION`.
- **`waitForVideo` propagates a thrown poll.** One transient 502 on a status GET aborts the wait, since the adapter adds no retries by design.

## 5. Cost finding

Follow-up, not implemented: `reportsCost` is `false` and `costUsd` is unset.

The Platform API does have a per-request lookup: `GET https://api.fal.ai/v1/models/billing-events?request_id=<id>`, returning `cost_total` in USD. I judged it not straightforward for three reasons:

- **Key scope:** it needs a key with billing permissions (`BILLING` or `FULL` preset); the docs do not list the normal `API` preset, so `FAL_KEY` would presumably get a 403. A second key means a new env var, and `.env.example` was off-limits.
- **Timing:** the docs do not say how soon a billing event appears after completion, so cost may be missing at the poll that reports `succeeded`.
- **Window:** `start` defaults to 24 hours ago, so older requests need an explicit time range.

Docs checked: `https://fal.ai/docs/api-reference/platform-apis`, `https://fal.ai/docs/platform-apis/v1/models/billing-events.md`, and `https://fal.ai/docs/api-reference/platform-apis/authentication.md`. The Kling schema came from `https://fal.ai/api/openapi/queue/openapi.json?endpoint_id=fal-ai/kling-video/v3/pro/text-to-video` and the matching `image-to-video` URL.
