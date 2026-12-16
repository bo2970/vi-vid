# Brief 010 — remove translation, back to two cards

## Owner's decision (verbatim)

「算了 翻譯拿掉好了 感覺網頁都已經有翻譯的功能了」

This deliberately reverses part of brief 009. The product now has **two** functions:
**① 抓出文本 → ② 製作影片**. Translation is removed from the UI, the client, the server and
the docs — not merely hidden. Reason: web pages/browsers already provide translation.

## Contract

- **goal**: a clean two-card popup with the settings view intact; no translation code paths,
  UI, API route, persisted draft fields or docs left behind.
- **inputs**: repo at `~/vivid` `main`, commit `751f4ab` (v5: three cards + `/translate`,
  200 tests green), brief 009 and its report.
- **output**: local commits on `main`, no push. The orchestrator reviews, pushes and rebuilds
  the kit.
- **constraints**:
  - Zero new dependencies; no build step; zero secrets in the repo; tests hermetic.
  - **Keep** the paragraph-preserving grab, the shared `chatCompletion` helper in `llm.ts`
    (still used by `splitScenes`), the 6 legacy `chrome.storage.local` key names, the gear
    settings view, 快速單支, scene-plan editing, batch/stitch/download, and the 19 existing
    llm tests unchanged in meaning.
  - **Remove**: the ② 翻譯 card and all its DOM ids, translation client functions, draft
    persistence, `/translate` route + preflight entry, translation-specific tests, the two
    default-target-language settings, and translation prose in README/decisions.
  - Card ③ 製作影片 is renumbered to ②. All ids that are storage keys keep their names.
  - Work on `main`; no branches, no history rewrite, **no push**; commits authored
    `Bo Lin <bo@nissology.ai>`.
- **done_when** (all, with exact commands):
  1. `node --test packages/providers apps/server apps/extension` — green. The count may drop
     from 200, but **only** because translation tests were removed with the feature; no unrelated
     test may be deleted or weakened, and no new failure may be skipped.
  2. `POST /translate` → 404; its path is gone from the preflight/POST list; `splitScenes` still
     works and all remaining llm tests pass (behaviour-preserving refactor kept).
  3. Browser verification (describe steps; the orchestrator runs them): exactly two cards titled
     抓出文本 / 製作影片; no translation text/button/textarea or target-language dropdown in
     either view; settings still shows both password keys, server URL, 18+ and advanced (but no
     default-target-language field); 快速單支 with only a video key still works; 整章 → 分鏡 →
     開始生成 → 下載 still works; settings/draft restore after reopen still works.
  4. A test asserts the persisted-field list contains the 6 legacy keys and no translation
     fields, and that every persisted id exists exactly once in `popup.html`.
  5. Docs updated: `README.md` and `docs/decisions.md` no longer describe translation as a
     feature; the decision to remove it (browsers translate) is recorded with its date.
  6. No live smoke — nothing new needs a key; do not spend the owner's OpenRouter/pika credit.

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
  `apps/extension/api.js`, `apps/extension/popup.html`, `apps/extension/popup.js`,
  `apps/extension/test/api.test.js`, `README.md`, `docs/decisions.md`.
  Your report goes in `docs/briefs/010-remove-translation-report.md`.
- Leave untracked dev scripts (`*-smoke.ts`, `gen-*.ts`, `run-*.ts`) and the kit outside the
  repo alone.
