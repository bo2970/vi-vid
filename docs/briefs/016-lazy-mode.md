# Brief 016 — lazy mode: text → scenes with no LLM key

## Owner decision

「OAuth 為主＋懶人模式。分鏡服務盡量也調用 higgsfield，沒有的話…看看有沒有可以在
webGPU 上跑的本地小模型（不用額外輸入 key）。」

Research result: Higgsfield's public API has **no text→storyboard endpoint** — every documented
generation endpoint takes one `prompt`, and Cinema Studio 4.0 auto-selects director settings but
produces one shot per request. So storyboarding stays ours. WebGPU small-model storyboarding is
deferred to brief 018 (needs owner approval for a browser-side dependency). This brief ships the
keyless mechanical path: **lazy mode**.

## Frozen decisions

- **New server route `POST /split-lazy {text, maxScenes?, charsPerScene?}`**, returning the same
  scene-plan shape as `/split` so the existing batch/confirm/stitch flow works unchanged. No LLM
  call, no API key, no network call. Cap `maxScenes` at 24 (cost control) and default
  `charsPerScene` to ~240 Chinese characters per 5-second clip.
- **Chunker**: split on paragraph breaks first, then sentence boundaries (。！？／newlines), then
  a hard character limit; never cut a sentence in half if a boundary exists; strip HTML artifacts;
  merge tiny chunks into the next one. Each scene prompt = the chunk plus a fixed cinematic suffix
  describing a 5-second shot (camera, lighting, no subtitles). Keep the source language — no
  translation.
- **UI**: a 分鏡方式 selector in settings with 懶人（免 key，default）and 智慧（LLM，現有 `/split`）.
  Fresh installs default to lazy; existing installs keep their current LLM setup unless the user
  switches. In lazy mode 製作影片 must work with **no LLM key field shown** and must never call
  `/split` with a cloud key. The Higgsfield / pika / fal / comfy provider choice is unaffected.
- **Explicit text**: lazy mode passes raw text through, so Higgsfield's NSFW moderation may reject
  a clip (not charged). Document this plainly; do not silently rewrite 18+ text.
- **No live API/LLM call, no key, no spend** in this run. No new runtime dependencies, no
  `package.json` change, no change to `/split` or the `Job`/batch contract.

## Contract

- **goal**: paste a chapter → one click → keyless scene plan → existing generation flow, for any
  provider including Higgsfield.
- **inputs**: repo at `~/vivid` `main` (v9 at `a362bc8`, 311 tests green), this brief.
- **output**: local commits on `main`, no push; orchestrator verifies/pushes/rebuilds kit.
- **constraints**: work on `main`, no branch/history rewrite/**no push**; commits authored
  `Bo Lin <bo@nissology.ai>`.
- **done_when**:
  1. `node --test packages/providers apps/server apps/extension` green, count >= 311; tests only
     added/minimally extended, no `package.json` change.
  2. Tests: paragraph/sentence boundary chunking; hard cap 24 scenes; tiny-chunk merge; HTML
     artifact stripping; empty/whitespace text rejected; long chapter (>50k chars) does not hang;
     scene plan shape identical to `/split`; keyless request accepted and no LLM URL hit.
  3. Popup: 分鏡方式 selector present, lazy default on fresh install, LLM key hidden in lazy mode,
     `buildGenerateBody` (or equivalent) never sends an LLM key from lazy mode.
  4. README + decisions + run report (EXPECTED vs SAW, unverifiable, follow-ups).
  5. No live call.

## Exits

- Same failure twice with the same output → stop, report EXPECTED vs SAW.
- Hard cap: 3 fix attempts per gate. Never lower a gate to get green.
- Before a bug fix, add a failing test on current code, then fix and show green.

## Scope control

- **No independent reviewer round, no mutation testing** — the owner asked to control token burn.
- Adjacent problems go in the report as follow-ups, not into this brief.

## Report additions

EXPECTED vs SAW; DEAD ENDS; files touched/commands run; what remains unverifiable; any
contradiction in this brief.

## Acceptance gates (verbatim)

    node --test packages/providers apps/server apps/extension

## Authority

- No push — orchestrator pushes after review; commit locally on `main` only after gates green.
- Files you may touch: `apps/server/src/{server.ts,llm.ts}`, new `apps/server/src/lazy-split.ts`,
  new `apps/server/test/lazy-split.test.ts`, `apps/extension/{api.js,popup.html,popup.js}`,
  `apps/extension/test/api.test.js`, `README.md`, `docs/decisions.md`,
  `docs/briefs/016-lazy-mode.md` (report: `docs/briefs/016-lazy-mode-report.md`).
- Leave briefs 012/014/015, `docs/research/`, `scripts/spark-install.sh`, untracked dev scripts,
  the kit, and every unrelated test alone.
