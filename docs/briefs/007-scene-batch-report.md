# Brief 007 run report — scene splitting, batch generation, stitching

**Status: DONE + live-verified end to end.** Claude Code (fable 5.2) implemented
`docs/briefs/007-scene-batch.md`; commits `5fe2d3a` + `6ffd06a` (security follow-up).
Tests **140/140** (95 existing + 45 new; the real-ffmpeg tests run here and skip cleanly
when ffmpeg is absent).

## What shipped
- `apps/server/src/llm.ts` — `splitScenes(text, llm, fetchImpl?, options?)`: one
  OpenAI-compatible chat call (120 s timeout), tolerant JSON parsing, **does not follow
  redirects** (SSRF hardening raised by the security hook), rejects `baseUrl` with a query
  or fragment.
- `apps/server/src/stitch.ts` — `stitchClips(clips, workDir, runner?)`: ffmpeg concat with
  `-c copy`, libx264/aac re-encode fallback, temp-file cleanup.
- `apps/server/src/server.ts` — `/split`, `/batches` (1–20 scenes; optional `model` defaulting
  per provider), `GET /batches/{id}` (polls non-terminal scenes + cost-settling polls),
  `POST /batches/{id}/stitch`, `GET /batches/{id}/video` (+`?download=1`), scene
  regenerate/delete (invalidates the stitch; races → 409). Batch store cap 20 with eviction;
  redaction now covers LLM keys.
- `README.md` — routes, the `llm` config shape, ffmpeg requirement.

## Live verification (orchestrator)
- **Real split** (OpenRouter `deepseek/deepseek-chat`; the user's AO3 chapter, 7,897 chars):
  HTTP 200, 7 scenes + a style bible. **The safety instruction was partially ignored**
  (scene 4 described explicit content) — replaced by hand through the plan-edit flow; scene 3
  softened. Fix queued for 008: strengthen the prompt's explicit-content rule into an
  implied-moment replacement.
- **Real batch** (pika, 7 × 4 s 480p): all seven submitted, ran in parallel, **7/7 succeeded,
  $0.04 each = $0.28**.
- **Stitch**: ok — 7 scenes, 8,027,791 bytes; output h264 864×480 @ 24 fps + aac,
  **31.24 s**; `?download=1` returned the correct Content-Disposition.
- Contact-sheet frame check: all four sampled tiles clean (elevator / moonlit bedroom /
  morning-after / pharmacy run).

## Open items (folded into the 008 brief)
- CORS: add an Origin allowlist (chrome-extension + localhost + no-Origin for curl) and add
  `DELETE` to the allow-methods header.
- Strengthen the split system prompt's explicit-content rule.
