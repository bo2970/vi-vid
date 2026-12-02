# Brief 008 run report — full-text mode + scene plan + batch UI (+ server hardening)

**Status: DONE + browser-verified (popup) + live-verified (real split, both modes).**
Commits `db37d5a` (server) + `812da68` (extension). Tests **161/161** (140 + 21 new).

## What shipped
- **Server**: Origin allowlist (`chrome-extension://*`, `http://127.0.0.1|localhost` any port;
  anything else → 403 without CORS headers; no-Origin allowed; `DELETE` added to
  allow-methods). `/split` gains `mature: "adapt" | "off"` — default `"adapt"` (implied-moment
  rule verbatim), `"off"` omits the rule, anything else → 400.
- **Extension**: `grabPageText(limit = 2000)` / `pickText(..., limit)` (popup passes the limit
  through `executeScript` args); `api.js` gains `splitText`, `createBatch`, `getBatch`,
  `stitchBatch`, `regenerateScene`, `batchVideoUrl`, `estimateCost`; popup 整章模式 — LLM
  settings (persisted, incl. `llmMature`), 抓取全章 (50 000), editable scene plan with cost
  estimate + 刪除, 開始生成 with per-scene status (3 s polling), auto-stitch, video + 下載影片,
  per-scene 重生 (auto re-stitch, cache-busted), 片段 links, 30-min poll cap, red char count
  over 100 000. Single-clip flow unchanged.
- README updated (routes, LLM config, ffmpeg note).

## Verification (orchestrator)
- `node --test …` → **161/161**.
- **Browser (Playwright, extension loaded)**: popup renders; single-section defaults intact;
  整章模式 present; LLM fields default to `https://openrouter.ai/api/v1` /
  `deepseek/deepseek-chat` / `llmMature=adapt`; dummy-key 產生分鏡 → inline error
  (`LLM request failed: HTTP 401 …`) — the full popup → server → OpenRouter path exercised.
- **Live split regression** (real key, 008 server): `mature:"adapt"` → 200 and `mature:"off"`
  → 200. (The dummy run's "Missing Authentication header" is OpenRouter's wording for an
  invalid key — confirmed by the real-key run.)
- Kit v4 rebuilt; full suite green from the kit layout.

## Notes / limitations (reviewed)
- 開始生成 becomes 重新生成全部 after a batch — one click from spending again; acceptable.
- The popup must stay open during a batch (polling + stitch live there).
- The allowlist means the server's test page opened via a LAN IP (not 127.0.0.1/localhost)
  gets 403 on its fetches — acceptable for this tool; noted in the run output.
