# Brief 008 — extension: full-text mode + scene plan + batch UI (+ server hardening)

## Context
- `apps/server` (007): `/split` (LLM scene plan), `/batches` + `GET /batches/{id}` +
  `/stitch` + `/video(?download=1)` + scene regenerate/delete. Live-verified end to end
  (7 scenes, stitch ok, $0.28).
- `apps/extension` (004/006): popup single-clip flow (grab ≤2000 chars → prompt → generate →
  poll → play/download); `grab.js`: selection → article → container → body, junk-stripped.
- This brief: (A) small server hardening, (B) the extension's 整章模式. The existing
  single-clip flow must keep working unchanged.

## Part A — server hardening (small)
1. **CORS origin allowlist.** On every request: if an `Origin` header is present it must match
   `chrome-extension://*`, or an `http:` URL whose hostname is `127.0.0.1` or `localhost`
   (any port) — otherwise respond `403 {"error":"origin not allowed"}` **without CORS headers**.
   No `Origin` header (curl, same-origin non-CORS clients) → allowed. Allowed origins keep the
   current `Access-Control-Allow-Origin: *` response headers. Add `DELETE` to
   `Access-Control-Allow-Methods`. Tests: chrome-extension origin passes; `http://127.0.0.1:9999`
   passes; `https://evil.example` → 403 with no CORS headers; no-Origin passes; OPTIONS from an
   allowed origin → 204 with the headers incl. DELETE.
2. **Mature-content handling becomes an option.** `/split`'s body gains
   `mature?: "adapt" | "off"` — default `"adapt"`. Any other value → 400.
   - `"adapt"`: the system prompt includes this rule (exact text):
     ```
     - Mature content: if the text describes sex, nudity, or graphic violence, do NOT depict it.
       Replace such passages with a tasteful implied moment (a door closing, lights going out, a
       fade to the next morning) or skip them; merge the result with neighbouring beats. Never
       write sexual acts, arousal, or nudity into a scene; keep every scene filmable.
     ```
   - `"off"`: the rule block is omitted from the system prompt (for backends that permit mature
     content; mainstream video providers will reject the resulting prompts at generation time —
     that is the caller's concern, add no extra server-side warnings).
   - Tests: `"adapt"` and the default include the rule; `"off"` omits it; the rest of the
     system prompt is identical in both modes.

## Part B — extension 整章模式
### grab.js
- `grabPageText(limit = 2000)` and `pickText(selection, articleText, containerText, bodyText, limit = 2000)`:
  the limit becomes an argument (the popup passes it via `chrome.scripting.executeScript`'s
  `args`). Keep everything else identical and self-contained; update the source-eval
  serialization test; add pure tests for the limit argument.

### popup (keep it functional, sectioned; all new strings zh-Hant like the rest)
1. Existing single-clip section — unchanged (grab calls `grabPageText(2000)`).
2. **整章模式** section (new heading, below the single flow):
   - **LLM 設定** (collapsible): baseUrl (default `https://openrouter.ai/api/v1`), model
     (default `deepseek/deepseek-chat`), API key (password), and a `18+ 段落處理` select:
     `含蓄改編` (`"adapt"`, default) / `忠實呈現` (`"off"`; note text: 需自備無審查模型，主流影片供應商會擋).
     Persisted in `chrome.storage.local` as `llmBaseUrl`, `llmModel`, `llmApiKey`, `llmMature`
     (same persist/restore pattern as the other fields); `llmMature` is sent as `mature` in
     the `/split` body.
   - **Full-text textarea** (editable) + `[抓取全章]` button → `grabPageText(50000)`; below it a
     char count line.
   - `[產生分鏡]` → `POST /split { text, llm: { apiKey, baseUrl, model } }` → render the plan:
     header `N 段・預估 ≈$X`; per scene: title, an editable prompt textarea, `[刪除]`.
     Cost estimate: provider `pika` → `0.01 × durationSec × N` (480p) / `0.02 × …` (other
     resolutions); provider `fal` → `成本依模型而定`. Recompute when scenes are deleted.
   - `[開始生成]` → `POST /batches { provider, apiKey, model, scenes: [{ prompt, durationSec,
     resolution }] }` (duration/resolution = the single section's current values; model = the
     single section's model field) → the plan list becomes a progress list: per-scene status
     (`queued/running/succeeded $x/failed`), poll `GET /batches/{id}` every 3 s. Errors inline red.
   - When every scene is terminal and ≥1 succeeded: auto `POST /batches/{id}/stitch` → on ok show
     `<video src="{base}/batches/{id}/video" controls>` + `下載影片` link (`?download=1`).
     Stitch failure (e.g. ffmpeg missing): show the error inline; the per-scene clips stay
     reachable via `{base}/jobs/{sceneId}/video`.
   - Per-scene `[重生]` (succeeded/failed scenes): `POST /batches/{id}/scenes/{sceneId}`
     `{ prompt: <current textarea value> }` → resume polling that scene → on succeed auto
     re-stitch and refresh the video.
   - Busy states: disable the section's buttons while an operation runs; never lose typed text on
     re-render (read current textareas before re-rendering).

### api.js additions (pure, no DOM/chrome, fetch injectable — same style as existing)
`splitText(base, body, fetchImpl)`, `createBatch(base, body, fetchImpl)`,
`getBatch(base, id, fetchImpl)`, `stitchBatch(base, id, fetchImpl)`,
`regenerateScene(base, id, sceneId, body, fetchImpl)`, `batchVideoUrl(base, id, download = false)`,
`estimateCost(scenes, provider, durationSec, resolution)` → `number | undefined`.

### Tests
- grab: limit argument cases (pure + serialization).
- api: each new function against fake fetch (URL, method, headers, body round-trip; error
  propagation); `estimateCost` table; batchVideoUrl with/without `?download=1`.
- Existing 140 tests stay green.

### Docs
- `README.md`: the 整章模式 steps, the LLM config shape (OpenRouter default), the ffmpeg note.

## Verification (run yourself)
- `node --test packages/providers apps/server apps/extension` — all green.
- `node -e "console.log(JSON.parse(require('fs').readFileSync('apps/extension/manifest.json')).manifest_version)"` → 3.
- No live provider/LLM calls; do not drive a browser.

## Commits (two, on `main`)
1. `server: origin allowlist + split prompt hardening`
2. `extension: full-text mode, scene plan, batch generation UI`
Author `Bo Lin <bo@nissology.ai>`. Do not push. Leave the untracked `*-smoke.ts`,
`verify-download.ts`, `gen-*.ts`, `run-*.ts` files alone.

## Out of scope
Auto scene-count control in the UI (server default applies), narration, subtitles, per-scene
video editing, a confirm dialog before spending (the estimate line is enough).
