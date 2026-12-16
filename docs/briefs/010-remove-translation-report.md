# Brief 010 run report — remove translation, back to two cards

**Status: DONE and committed locally on `main` (not pushed). Gates 1, 2, 4, 5 green with
evidence below; gate 3 (browser) is described for the orchestrator to run — it was not run
here; gate 6 honoured (no live call, no key used).**

Tests **175/175** (200 before: −30 translation tests, +5 new). Zero new dependencies, no
manifest or package change, no secret in any tracked file. Nothing is red.

## What changed

- **Server** (`llm.ts`, `server.ts`)
  - `translateText`, `translateSystemPrompt`, `TRANSLATE_LANGUAGES`, `isTargetLang`,
    `MAX_TRANSLATE_CHARS`, `LlmRefusalError` and the `Translation` / `TargetLang` types are gone.
  - `POST /translate` is gone: the handler, its entry in the list of POST paths and its
    dispatch. Every method on `/translate` now answers `404 {"error":"not found"}`, like any
    unknown path.
  - Kept: `chatCompletion` (still what `splitScenes` calls), `readLlm` (the `llm` validation
    `/split` uses) and `ServerOptions.llmTimeoutMs`. `splitScenes` behaves as before.
- **Extension** (`api.js`, `popup.html`, `popup.js`)
  - The ② 翻譯 card and its ten ids are gone; 製作影片 is card ②. Two cards in total.
  - Gone from the client: `segmentText`, `translateText`, `translateSegments`,
    `translationProgress`, `joinTranslation`, `looksTooShort`, `TARGET_LANGS`,
    `DEFAULT_TARGET_LANG`, the segment constants and `UPDATE_SERVER_MESSAGE`.
  - Gone from the popup: the translation state, render, run, retry, copy and its draft
    (`translationDraft`); the `targetLang` dropdown and the `defaultTargetLang` setting.
  - `PERSISTED` is now the 6 legacy keys + `provider`, `model`, `duration`, `resolution` +
    `mainText`, `notes`, `quickSingle`. No storage key was renamed.
  - New: `RETIRED_KEYS = ["translationDraft", "defaultTargetLang"]`; the popup deletes those
    two from `chrome.storage.local` when it opens (see ambiguity 3).
  - Copy: the LLM-key notices no longer mention 翻譯; the two mode notes say 文字 where they
    said 原文 (ambiguity 8).
- **Docs**: `README.md` (no `/translate`, two steps, no default-language setting);
  `docs/decisions.md` (new 2026-12-16 entry recording the removal and its reason).

## Gates

| # | Gate | Result |
|---|------|--------|
| 1 | `node --test packages/providers apps/server apps/extension` | **green**: `tests 175, pass 175, fail 0, skipped 0` |
| 2 | `/translate` → 404, gone from the POST list, `splitScenes` and llm tests intact | **green** — test + real server, below |
| 3 | Browser verification | **not run here** — steps below, for the orchestrator |
| 4 | Persisted-field test | **green** — `the persisted fields are the six legacy keys, the settings and the draft — nothing of the translation` |
| 5 | Docs | **done** — `README.md`, `docs/decisions.md` (2026-12-16 entry) |
| 6 | No live smoke | **honoured** — no key read, no outbound request |

### Gate 1 — the count, test by test

Removed (30), every one a translation test:

- `apps/server/test/llm.test.ts` (16): the 7 `translateText` / translation-prompt tests and the
  9 `POST /translate` tests (200, validation, 413, cut-off, refusal, HTTP errors, timeout,
  redirect, POST-only).
- `apps/server/test/server.test.ts` (2): `/translate` preflight + routing, `/translate` origin.
- `apps/extension/test/api.test.js` (12): target languages, 3 × `segmentText`,
  3 × `translateText`, 3 × `translateSegments`, too-short reply, `joinTranslation` /
  `translationProgress`.

Added (5):

- server: `/translate is not a route any more: 404 for every method, and the LLM is never called`
- server: `POST /split: an LLM that never answers → 502 after the timeout, and the call is aborted`
  (ambiguity 5)
- extension: `the persisted fields are the six legacy keys, the settings and the draft — nothing of the translation`
- extension: `the popup has exactly two cards, 抓出文本 and 製作影片, and nothing of the translation`
- extension: `the client has no translation left: /translate is never requested`

Edited (1): in `the six storage keys of earlier versions are still persisted, under the same
names`, `"defaultTargetLang"` left the list of settings fields. Nothing else in a surviving
test changed; the 19 pre-009 llm tests are byte-for-byte as they were. No test is skipped.

### Gate 2 — evidence

- Red before, green after: with the pre-change `apps/server/src` restored, the new 404 test
  failed with `actual: 200, expected: 404`; with the change it passes.
- The real server (`PORT=18799 node apps/server/src/main.ts`, loopback only):
  `POST /translate → 404`, `GET /translate → 404`, `GET /health → 200`, `GET /split → 405`.
- The new extension tests are red on the old extension code as well (the suite fails to load:
  `RETIRED_KEYS` is not exported there).

### Gate 3 — browser verification (for the orchestrator)

Server running (`node apps/server/src/main.ts`), extension reloaded from `apps/extension`.

1. Open the popup. **Expect** exactly two cards, numbered 1 and 2, titled 抓出文本 and
   製作影片. No 翻譯 heading, button, read-only textarea, 複製譯文 or language dropdown.
2. Click ⚙. **Expect** Server URL + 檢查連線, 影片 API key and 文字 LLM API key (both
   password fields, with 已儲存 ••••xxxx / 清除 once filled), 18+ 段落處理, 進階（模型）.
   **Expect no** 預設翻譯語言. The note under the LLM key reads 「整章分鏡用；「快速單支」不需要。」
3. 快速單支 with only a video key: clear the LLM key, 完成, paste a short text, tick 快速單支,
   製作影片. **Expect** a clip and 下載影片, and no trip to the settings for an LLM key.
   (Spends one pika clip, ≈ $0.03 at 3 s / 480p.)
4. 整章: untick 快速單支, 製作影片 without an LLM key. **Expect** the settings to open on the
   LLM key with 「整章分鏡需要文字 LLM 的 API key…」. Enter it, 完成, 製作影片 again →
   `N 段・預估 ≈$X` → 分鏡（可編輯） opens and edits → 開始生成 → stitched video → 下載影片.
   (Spends LLM + video credit; the owner's call whether to run it.)
5. Restore: type a text and 補充說明, change a setting, close and reopen the popup.
   **Expect** all of it back; with a plan or a running batch, that too.
6. Retired storage: in the popup's DevTools console, before reopening an install that used
   the translation card, `await chrome.storage.local.get(["translationDraft","defaultTargetLang"])`
   may show values; after opening this version once it returns `{}`. The six legacy keys are
   untouched.

## EXPECTED vs SAW

Nothing is red. No gate failed at any point, so no fix attempts were spent.

## Ambiguities and contradictions in the brief (and how each was resolved)

1. **"its path is gone from the preflight/POST list" vs how preflight works here.** The server
   answers `OPTIONS` with `204` for *every* path before it looks at the path — it did before
   brief 009 too (`OPTIONS /nowhere → 204`). There is no per-path preflight list to remove
   `/translate` from; it is gone from the one list there is (the POST paths). So
   `OPTIONS /translate` still answers `204`, and the `POST` that would follow gets `404`.
   Not changed: making preflight path-aware is a behaviour change outside this brief.
2. **"the two default-target-language settings".** Only one was a setting
   (`defaultTargetLang`, persisted). The other target-language control was the card's own
   dropdown (`targetLang`, never persisted). Both are removed.
3. **"no … persisted draft fields … left behind" vs "no translation code paths".** An install
   that used the card has `translationDraft` (the page text and its translation) and
   `defaultTargetLang` in `chrome.storage.local`, and after this change nothing would ever
   clear them. I chose to delete them on opening, which costs one constant (`RETIRED_KEYS` in
   `api.js`) and one line in `popup.js` — and means those two names still appear in the
   client. If the orchestrator would rather have zero mentions, remove the constant, the
   line and the three assertions that name them; stale entries then stay until the extension
   is removed.
4. **"Keep the shared `chatCompletion` helper".** Kept, but its reply lost the three fields
   only translation read (`finishReason`, `refusal`, `costUsd`); it now returns `{ content }`.
   Leaving them would have been untested, unread code. `/split` did not surface an LLM cost
   before and still does not.
5. **`ServerOptions.llmTimeoutMs` and `readLlm`.** Both arrived with brief 009 and neither is
   in the Remove list; both are kept. The only test of `llmTimeoutMs` was a `/translate` one,
   so rather than leave the option untested I ported that test to `/split` (one new test).
   If the option should go instead, it is three lines in `server.ts` plus that test.
6. **"The count may drop … only because translation tests were removed".** It dropped by 30
   for that reason and rose by 5 for new tests, and one surviving test lost one list item
   (`defaultTargetLang`). Listed in full under gate 1.
7. **"Remove … translation prose in README/decisions" vs a decision log.** `docs/decisions.md`
   is a dated record. I added a 2026-12-16 entry for the removal, deleted the 2026-12-15
   "Translation is an optional reading output" entry, and rewrote the 2026-12-15 popup entry
   to describe what still stands (retitled; it says the middle function was removed the next
   day). The owner's verbatim quote in that entry still names 翻譯 — I did not alter a quote.
   So the log was edited, not only appended to; git history has the original wording.
8. **Copy not named in the brief.** The mode notes said 「只用原文的前 2000 字…」 and
   「先把原文拆成分鏡…」; 原文 only made sense next to a 譯文, so both now say 文字.
9. **Brief 009 and its report** still describe translation. They are history and outside
   the files I may touch; left as they are.
10. **Version skew.** A three-card popup (2026-12-15) pointed at this server shows
    「請更新 server：這個 server 還沒有翻譯功能」 for its 翻譯 card — wrong advice now, but only
    for that mismatched pair; the rest of that popup works. The README says to update both.
11. **"Commits authored `Bo Lin <bo@nissology.ai>`".** They are (repo git config). Each also
    carries the `Co-Authored-By` trailer, as the brief 009 commits do.

## DEAD ENDS

None: nothing was tried and abandoned. Two alternatives were considered and not taken —
removing `llmTimeoutMs` (ambiguity 5) and leaving stale storage alone (ambiguity 3).

## Files touched

- `apps/server/src/llm.ts`, `apps/server/src/server.ts`
- `apps/server/test/llm.test.ts`, `apps/server/test/server.test.ts`
- `apps/extension/api.js`, `apps/extension/popup.html`, `apps/extension/popup.js`
- `apps/extension/test/api.test.js`
- `README.md`, `docs/decisions.md`
- `docs/briefs/010-remove-translation-report.md` (this file)

Not touched: `apps/extension/grab.js`, `manifest.json`, `packages/providers`, the untracked
dev scripts (none of them mentions translation), the kit outside the repo.

## Commands run

- `node --test packages/providers apps/server apps/extension` — baseline 200/200, final 175/175
- `node --test apps/server`, `node --test apps/extension` — while working
- `git stash push -- apps/server/src` → run the new 404 test (red: `actual: 200`) →
  `git stash pop`; the same for the extension sources (red: suite cannot load). The stash is
  empty again; no history was touched.
- `node --check apps/extension/popup.js`
- `PORT=18799 node apps/server/src/main.ts` + `curl` against `127.0.0.1:18799` (loopback only), then stopped
- `git show` / `git diff` / `git log` / `grep` for reading; Python one-offs for the edits
  and for a cross-check that every `$("id")` in `popup.js` exists exactly once in `popup.html`
- `git add` + `git commit` (three commits, local)

## Unverifiable here

- **Gate 3 in a real browser.** The popup was not opened in Chrome: `popup.js` is checked
  only statically (syntax, every referenced id present once, no leftover import, no
  translation string) — not by running it. A runtime mistake that static checks cannot see
  would show up at step 1 of the browser steps.
- **The storage cleanup on a real install** (step 6): `chrome.storage.local.remove` with the
  two retired keys is asserted to be in `popup.js`, not observed deleting anything.
- **Live generation** (steps 3–4) — deliberately not run, per gate 6.
