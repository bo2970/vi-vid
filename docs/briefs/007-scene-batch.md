# Brief 007 — server: scene splitting + batch generation + ffmpeg stitching

## Context
- `apps/server` (003/005): local API — `POST /generate`, `GET /jobs/{id}`, `GET /jobs/{id}/video`
  (+`?download=1`), `GET /health`, `GET /` (test page). Keys in memory only, redacted, never logged.
- `packages/providers`: fal + pika adapters (submit/poll/fetch). Do NOT modify.
- New capability: the full-chapter pipeline. The extension will send the full text; the server
  (a) splits it into scenes via a text LLM (BYOK), (b) generates one clip per scene, (c) stitches
  the clips with ffmpeg. This brief = the SERVER side only (the extension UI is the next brief).

## New endpoints (same style as the existing ones; CORS already global)

1. `POST /split` — body `{ "text": string, "llm": { "apiKey": string, "baseUrl": string, "model": string }, "targetScenes"?: number }`
   - validate: text 1–100_000 chars; llm fields non-empty; baseUrl `http(s)://`.
   - ONE OpenAI-compatible chat call: `POST {baseUrl}/chat/completions`, `Authorization: Bearer <key>`,
     body `{ model, temperature: 0.4, messages: [system, user] }`, fetch with a 120 s AbortController timeout.
   - SYSTEM prompt (verbatim):
     ```
     You are a storyboard artist who turns prose into short cinematic video scenes.
     Read the text and produce a scene plan for a short video adaptation.
     Rules:
     - 3 to 12 scenes, following the requested count.
     - Each scene: a short title (3-6 words) and ONE vivid English visual prompt, 1-2 sentences,
       describing people, action, setting, light and mood. Camera language welcome. No dialogue
       lines, no on-screen text.
     - Keep recurring characters consistent: describe each one's key look once in "style", and
       repeat those key descriptors in every scene prompt where they appear.
     - Skip passages with nothing visual (inner monologue, exposition); merge small beats.
     - No explicit sexual content, no graphic violence; keep it filmable and tasteful.
     Return ONLY a JSON object, no code fences, no commentary:
     {"style": "<one paragraph: overall look + recurring character descriptors>",
      "scenes": [{"title": "...", "prompt": "..."}, ...]}
     ```
   - USER message: the text, then `Produce about N scenes.` where N = `targetScenes` ?? `clamp(round(text.length / 1200), 3, 12)`.
   - Parse tolerantly: take the first `{...}` block from the reply (strip code fences if present);
     require `{ style?: string, scenes: [{ title?: string, prompt: string }] }` with ≥1 scene.
   - → 200 `{ style, scenes: [{ title, prompt }] }`. LLM HTTP error / timeout / unparseable →
     502 `{ error }` (never echo the key; extend the existing redaction to llm keys).

2. `POST /batches` — body `{ provider, apiKey, scenes: [{ prompt, durationSec?, resolution? }] }` (1–20 scenes)
   - submit each scene as a job (reuse the /generate machinery + job store), sequentially; a
     transport throw marks that scene failed and continues.
   - → 201 `{ id, scenes: [{ id, status, error? }] }` (scene id = `crypto.randomUUID()`).
   - batch store: in-memory, cap 20, evict oldest (drop keys + stitched bytes).

3. `GET /batches/{id}` — poll every non-terminal scene job (same logic as `GET /jobs/{id}`) →
   200 `{ id, status: "running"|"done"|"failed", scenes: [{ id, status, videoUrl?, error?, costUsd? }], stitched: boolean }`.
   (`failed` = every scene failed; `videoUrl` = the scene's provider URL, for debugging.)

4. `POST /batches/{id}/stitch` — all scenes terminal, ≥1 succeeded
   - download each succeeded scene via the provider's `fetch()`, write clips to a temp dir
     (`os.tmpdir()`), ffmpeg concat: `-f concat -safe 0 -i list.txt -c copy`; on failure retry
     with `-c:v libx264 -c:a aac`; read the result back into memory (Buffer); delete temp files
     best-effort.
   - `ffmpeg` from PATH (`node:child_process` execFile, 180 s timeout); missing → 501
     `{ error: "ffmpeg is required for stitching — install it (e.g. brew install ffmpeg)" }`;
     non-zero exit → 502 with the tail of stderr.
   - → 200 `{ ok: true, scenes: <n>, bytes: <size> }`; not all terminal → 409; none succeeded → 409.
   - re-stitching replaces previous bytes.

5. `GET /batches/{id}/video` (+ `?download=1` with `Content-Disposition: attachment;
   filename="vivid-batch-{id}.mp4"`) — streams the stitched mp4; 409 if not stitched.

6. `POST /batches/{id}/scenes/{sceneId}` — body `{ prompt? }` (default: existing prompt) →
   resubmit that scene (new job, same provider/key/duration/resolution), replace the scene's job,
   invalidate the stitched result → 200 `{ id, status }`.
   `DELETE /batches/{id}/scenes/{sceneId}` — remove the scene, invalidate stitch → 200 `{ ok: true }`.

## Files
- `apps/server/src/llm.ts` — `splitScenes(text, llm, fetchImpl?)` + prompt constants (fetch injectable).
- `apps/server/src/stitch.ts` — `stitchClips(clips: Uint8Array[], workDir, runner?)` → `Uint8Array`
  (runner injectable for tests; default shells out to ffmpeg).
- `apps/server/src/server.ts` — extend: batch store, new routes, redaction covers llm keys.
- `apps/server/test/{llm,stitch,batches}.test.ts` — see below.
- `README.md` — routes list + ffmpeg requirement + the LLM config shape.

## Tests (hermetic; keep the existing 95 green)
- llm: happy path (fake fetch → JSON), JSON inside prose/code fences, malformed → error, HTTP
  error → error, timeout → error, target-count appears in the user message, key only in the header.
- stitch: real ffmpeg with two lavfi 1 s color clips → stitched duration ≈ 2 s (ffprobe);
  **skip the suite when ffmpeg is missing** (`t.skip()`); runner-throw → error.
- batches: create (mock providers) → poll → done; one scene fails → others fine; stitch 409 while
  running; stitch happy (mock provider `fetch` returns the lavfi-generated mp4 bytes) → video
  streams + `?download=1` header; regenerate scene replaces the job + invalidates stitch; delete
  scene; eviction; **no key appears in any batch response text**.

## Verification (run yourself)
- `node --test packages/providers apps/server apps/extension` — all green.
- `node apps/server/src/main.ts` + `curl -s localhost:8787/health` + a 400 from `/split` with a
  missing `llm` field — then kill it. No live provider or LLM calls.

## Commit
One commit on `main`: `server: scene splitting, batch generation, ffmpeg stitching`.
Author `Bo Lin <bo@nissology.ai>`. Do not push. Leave the untracked `*-smoke.ts`,
`verify-download.ts`, `gen-*.ts` files alone.

## Out of scope
Extension UI (next brief), cost estimation, persistent storage, auth beyond BYOK, video editing
beyond plain concatenation.
