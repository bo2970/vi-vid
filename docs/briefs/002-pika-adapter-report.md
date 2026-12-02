`PikaProvider` is in as one local commit on `main` (`e9a15cd`, not pushed), and all 47 tests pass (25 existing + 22 new). Nothing has been run against live Pika, and there was no type check — no `tsc` on this machine, so the tests ran under Node's type stripping only.

## 1. Deviations & judgement calls

No files were touched beyond the brief. One thing the brief got wrong, then five calls of my own:

- **Undeclared input fields are probably rejected, not ignored.** All seven catalog schemas I fetched for item 5 declare `additionalProperties: false`, including `pika/pika-2.5/text-to-video`. So the always-map approach will likely get `invalid_input` when a caller sets a field the model lacks (e.g. `generateAudio` on pika-2.5, `aspectRatio` on seedance text-to-video). I built the mapping as frozen; callers must drop such fields with `providerOptions: { key: undefined }`. Not confirmed live.
- **Settled cost is reported on every terminal job, not only `completed`.** A `failed`, `cancelled` or completed-without-URL job with `billing.state === "settled"` also gets `costUsd`, since it may have been charged. The brief only specified this for `completed`.
- **A rejected submit with no `id` returns a failed job with `jobId: ""`.** The brief orders the failed check before the missing-id throw, so this case had to return something; `poll()` refuses such a job without calling the network.
- **`raw.submit` is the input body sent**, as in fal (brief 001 said "body sent"; 002 just says "body"). A rejected submit also keeps Pika's response in `raw.status`, so the error code survives.
- **Non-2xx submit throws even if the body is a job object**, per the brief. Whether Pika sends rejections as 200 or as 4xx is not established; if 4xx, `insufficient_balance` will surface as a thrown error rather than a failed job.
- **Smaller:** an empty `PIKA_API_KEY=` counts as missing, and `jobId` is URL-encoded in the poll path.

## 2. What changed

- `packages/providers/src/pika.ts` — new: `PikaProvider`, plus `PIKA_IMAGE_KEYS` (empty) and `PIKA_DURATION_KEYS` (the three verified entries).
- `packages/providers/src/index.ts` — exports `PikaProvider`.
- `packages/providers/test/pika.test.ts` — new: 22 hermetic tests on an injected fake fetch.
- `README.md` — one sentence in Providers: the Pika adapter exists, is an aggregator, and reports cost.
- `.env.example` — `PIKA_API_KEY=` with a one-line comment.

## 3. Commands run + output

`node --test packages/providers` (the 19 fal and 6 mock tests pass as before; the Pika lines and the summary):

```
✔ pika: submit → queued → running → succeeded with cost, over the documented URLs (10.343792ms)
✔ pika: poll keeps raw updated with the last job body (0.308417ms)
✔ pika: unsettled billing leaves costUsd unset; polling the finished job again picks it up (0.716625ms)
✔ pika: a failed job maps to failed with `<code>: <message>`, not an exception (0.409792ms)
✔ pika: a cancelled job is a failed job (0.112375ms)
✔ pika: completed without a video URL is a failed job that keeps the raw body (0.591334ms)
✔ pika: a settled charge is reported on a job that ended without a clip too (0.266292ms)
✔ pika: a submit that comes back failed is a failed job, not an exception (0.189875ms)
✔ pika: submit maps a running job, and throws on a response it cannot use (0.393208ms)
✔ pika: transport errors throw (submit non-2xx, status non-2xx, unknown status) (0.312291ms)
✔ pika: errors never leak the API key (0.170542ms)
✔ pika: maps the generic request onto Pika input and omits what is unset (0.122042ms)
✔ pika: durationSec goes to the model's own duration key (0.200417ms)
✔ pika: imageUrl is sent as `image` (0.087ms)
✔ pika: providerOptions is merged last and wins; a key set to undefined drops the field (0.072417ms)
✔ pika: constructor needs a key — option or PIKA_API_KEY (0.100458ms)
✔ pika: the key from PIKA_API_KEY is the one sent, and a trailing slash on baseUrl is trimmed (0.085208ms)
✔ pika: the default base URL is the documented one (0.085625ms)
✔ pika: poll needs only the job id, and refuses a job that has none (0.078375ms)
✔ pika: fetch returns the clip's bytes, without sending the key to the media host (0.141166ms)
✔ pika: fetch refuses a job that has not succeeded and throws on a failed download (0.068834ms)
✔ pika: identifies itself and claims cost reporting (0.022083ms)
ℹ tests 47
ℹ suites 0
ℹ pass 47
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 94.24425
```

`git log -2` after the commit; `main` is 2 ahead of `origin/main`, because `00703e1` was already unpushed:

```
e9a15cd Bo Lin <bo@nissology.ai> providers: pika adapter (media jobs API, hermetic tests)
00703e1 Bo Lin <bo@nissology.ai> docs: decisions (BYOK) + brief 002 (pika adapter)
```

The only network calls were unauthenticated GETs to the public catalog (`/catalog/apis` and seven `?expand=inputs` lookups) for item 5.

## 4. Broken, but not this task

- **Nothing re-polls a succeeded job, so a `pending` charge is never picked up.** `waitForVideo` returns at the first `succeeded`; if billing has not settled by then, `costUsd` stays unset until some caller polls again (Pika suggests 1s/2s/5s).
- **The `image` default only fits Pika's own models.** Third-party image-to-video endpoints use `image_url` (seedance 2.5, Kling 3.0, Veo 3.1 lite) or `first_frame_url` (Wan 3.0). `PIKA_IMAGE_KEYS` is empty, so those need an entry or `providerOptions` before they work.
- **Some generic fields have no matching name on third-party models.** Wan and seedance image-to-video call aspect ratio `ratio`; Kling and Wan take `audio` (Kling: `"native"`/`"off"`, Wan: boolean) instead of `generate_audio`. Key-name maps for duration and image do not cover these.
- **`waitForVideo` still propagates a thrown poll** (carried over from brief 001): one transient 502 aborts the wait.

## 5. Worth onboarding next

The catalog lists 95 video operations. Three that fit the pipeline, with what each needs:

| `api_id` | Price (720p) | Needs |
|---|---|---|
| `bytedance/seedance-2.5/image-to-video` | per video token | `PIKA_IMAGE_KEYS` → `image_url`, `PIKA_DURATION_KEYS` → `duration` (required); aspect is `ratio` |
| `kling/kling-3.0/text-to-video` | $0.068/s | `duration` (int 3–15); has `aspect_ratio`; no `seed`; audio is `audio: "native" \| "off"` |
| `alibaba/wan3.0-video/text-to-video` | $0.065/s ($0.0325 at 480p) | `duration`; aspect is `ratio`; audio is boolean `audio` |

The seedance one is the natural first step: its text-to-video sibling is already mapped, and it gives a start-frame path for keeping scenes consistent. Kling 3.0 and Wan 3.0 also have image-to-video siblings (`kling/kling-3.0/image-to-video`, `alibaba/wan3.0-video/image-to-video`).
