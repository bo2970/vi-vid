# Brief 009 — simple three-function UI + optional translation

## Owner's direction (verbatim)

「好繼續這個專案。先簡化介面吧，簡化成三個功能 1. 抓出文本 2. 翻譯 3. 製作影片
那些什麼輸入的API key 的應該藏到 setting 裡，說不定之後就抽象成儲值消費，不用管後面的model是什麼」

Decision after discussion: **翻譯是可選的閱讀輸出 — 譯文可看／可複製，影片一律用原文。**
Reason: `/split` already accepts any language and emits English video prompts; translating
first only doubles LLM cost/latency and adds distortion. Subtitles/narration are a future
milestone where the translation becomes useful downstream.

## Contract

- **goal**: the popup shows exactly three sequential functions — ① 抓出文本 → ② 翻譯（可選）
  → ③ 製作影片 — with all keys/models/advanced knobs in a settings view reached by a gear.
- **inputs**: current repo at `~/vivid` (`main`, 162 tests green); existing server APIs and
  the discussion in `~/agent-logs/vivid-009-ui-simplify-discussion-001.json`.
- **output**: working extension + server + tests + docs; commit locally on `main`. The
  orchestrator reviews, pushes, and rebuilds the downloadable kit.
- **constraints**:
  - Zero new runtime dependencies; no build step; plain `.js` in the extension.
  - Zero secrets in the repo, tests hermetic (no network, no keys, no long sleeps).
  - BYOK unchanged: keys travel per request, stay in server memory only, are masked in errors,
    never logged. `chrome.storage.local` remains the only client-side store.
  - Server API is additive only — old popup + new server must keep working.
  - Keep the existing 6 `chrome.storage.local` key names (element ids are storage keys; never
    rename an existing id). Add persistence for everything newly hidden in settings.
  - Do not use `innerHTML` for page-derived or LLM text (existing code uses `textContent`).
  - Work on `main`; no branches, no history rewrite, **no push**. Commits authored
    `Bo Lin <bo@nissology.ai>`.
- **done_when** (all of these, with exact commands):
  1. `node --test packages/providers apps/server apps/extension` — green, test count >= 162,
     zero new dependencies, no secrets in fixtures.
  2. `/translate` tests: success; `finish_reason: "length"` → 502; refusal/content_filter →
     error; HTTP 401/402/429 with keys masked; timeout; 3xx not followed; 400 for text length,
     bad `targetLang`, bad `llm`; foreign Origin → 403; preflight includes `/translate`.
  3. Segmentation tests: concatenated chunks == original; no chunk over the limit; no split
     inside a surrogate pair; paragraph boundaries preferred.
  4. Persistence test: all 6 legacy storage keys remain in the persisted list.
  5. Browser verification (you may describe steps; the orchestrator runs them): popup renders
     3 cards + gear; with only a pika key a single clip generates; missing key opens settings;
     settings/draft survive popup reopen; `/translate` progress shows n/m and a failed segment
     can be retried; full-chapter flow still reaches download; old-server `/translate` 404
     shows 「請更新 server」.
  6. One live `/translate` smoke on ONE <=300-char segment with a real key, recording cost and
     refusal count. Do **not** run live video generation (already verified in 007/008) — the
     owner controls pika spend.

## Frozen design decisions (do not re-litigate)

- One sequential flow with 3 cards sharing one text; no tabs. Gear icon opens a settings view
  **inside the same popup** (no separate options page).
- ① grabs the whole chapter by default (keep 抓取頁面文字 and 抓取全章 behaviour; preserve
  paragraph breaks — `grab.js` currently flattens newlines in both the pure rule and its
  embedded copy used by tests).
- ② target-language dropdown only: 繁中 (default `zh-TW`) / 简中 (`zh-CN`) / English (`en`) /
  日本語 (`ja`). No source-language picker. Chunked client-side translation with n/m progress
  and per-segment retry. The translated text is for reading/copying; **video generation always
  uses the original text**.
- ③ default whole-chapter path = split → batch → auto-stitch. Keep a "快速單支" switch: it is
  the only path that needs no LLM key and the cheapest demo (~$0.03 for 3 s 480p). Keep scene
  plan editing (collapsed by default) with the visible "N 段・預估 $X → 開始生成" confirmation —
  it is the only spend confirmation. Keep 補充說明 under ③ advanced (it only affects the single
  clip via `composePrompt`; `/split` does not use it). Keep download/重生/片段 in the result
  area — 片段 is the only output if ffmpeg is missing.
- 18+ handling, server URL, provider, both keys, model, duration, resolution, LLM Base URL /
  Model / key, and default target language all move into settings; model-related fields go
  under 進階. Main view keeps only: text, target language, cost estimate, status.
- Show the server hostname in the main view whenever it is non-local, because keys are sent
  there. Settings shows stored keys as 「已儲存 ••••末四碼」 with a clear button; hiding a key
  is not a security claim.
- 「檢查連線」 moves to settings but runs automatically on popup open; only show a red bar on
  failure. Missing key → open settings, not a bare error.
- Migration: keep the 6 storage keys; server API additive; new popup + old server must show
  「請更新 server」 on `/translate` 404. Kit layout unchanged; gitignored kit zip lives outside
  the repo.

## Server shape (smallest change)

- Refactor the chat fetch out of `splitScenes` in `apps/server/src/llm.ts` into a shared helper;
  keep all 19 existing llm tests green (behaviour-preserving).
- New `POST /translate { text, llm: { apiKey, baseUrl, model }, targetLang }` → `{ text }`.
  One bounded segment per call (<= 3000 chars; 400 if longer). Reuse `isApiBaseUrl`, no
  redirects (3xx → 502), key masking, timeouts. Check `finish_reason`: `"length"` → 502,
  content filter/refusal → error. Validate `targetLang` against the 4-value whitelist.
- Add `/translate` to the hardcoded preflight POST path list in `server.ts` (otherwise CORS
  blocks the extension) and keep the 1 MB body cap.

## Exits

- Same failure twice with the same output → stop; report EXPECTED vs SAW + what you tried.
- Hard cap: 3 fix attempts per failing gate. Never lower a gate to get green.
- "done" is not evidence; only the gates are.

## Bug fixes (red → green)

- Before touching a fix, add a test that reproduces the bug on current code, run it and show
  the red. Then fix, run the full suite, show green.
- If a reproduction is impossible, say so explicitly and write the reproduction steps into
  `done_when`.

## Report additions

- EXPECTED vs SAW for anything still red.
- DEAD ENDS: approaches tried and abandoned, one line each with the reason.
- Every file touched, every command run, and what remains unverifiable.
- Every contradiction or ambiguity in this brief — say so; do not resolve it silently.

## Acceptance gates (verbatim)

    node --test packages/providers apps/server apps/extension

## Authority

- No push — the orchestrator pushes after review. Commit locally on `main` only after the
  gates are green. Never rewrite history.
- Files you may touch: `apps/server/src/llm.ts`, `apps/server/src/server.ts`,
  `apps/server/test/llm.test.ts`, `apps/server/test/server.test.ts`,
  `apps/extension/grab.js`, `apps/extension/api.js`, `apps/extension/popup.html`,
  `apps/extension/popup.js`, `apps/extension/test/grab.test.js`,
  `apps/extension/test/api.test.js`, `README.md`, `docs/decisions.md`,
  `docs/briefs/009-simple-ui.md` (your report goes in `docs/briefs/009-simple-ui-report.md`).
- Leave untracked dev scripts (`*-smoke.ts`, `gen-*.ts`, `run-*.ts`) alone.
