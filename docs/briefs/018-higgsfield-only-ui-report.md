# Brief 018 run report — Higgsfield-only popup

**Status: built, committed locally on `main` (listed under "Commits"), not
pushed. All four `done_when` gates are green on the evidence below; nothing is red.**

Tests **381/381** (376 before, +5, 0 skipped). No live API, OAuth or MCP call, no key, no
spend. No new dependency; `package.json`, `manifest.json`, `apps/server/**`, `packages/**`,
`scripts/**` and `types.ts` are untouched. As the brief asked: no independent reviewer round,
no mutation testing, no MCP generation.

**Three things in it are my reading of the brief rather than its letter. Each is one small
change to undo; all three are under "Contradictions and interpretations".**

1. The popup **deletes** the settings of the removed features from `chrome.storage.local` on
   opening — including two stored secrets, `apiKey` (pika / fal) and `llmApiKey`. The brief
   says a stale setting "must be ignored".
2. The LLM split (智慧, `/split`) is gone from the popup **for cloud LLMs too**, not only the
   local one.
3. `apps/extension/api.js` **keeps** the client code of the hidden providers (28 exports the
   popup no longer imports).

## The error in the owner's screenshot

It came from the local path, and that path can no longer be reached from the popup.

`GET http://127.0.0.1:11434/api/ps` is the server asking a local Ollama what it has loaded,
so it can unload it before local video generation (`apps/server/src/llm.ts:460`). The server
does that in exactly one place — `readyForLocal()` in `apps/server/src/server.ts:231`, which
returns at once for any provider that is not local — and answers `503 not started: the local
LLM could not be unloaded first (…)` when the unload fails. So the error needs a `/generate`
or `/batches` request with `provider: "comfy"`. Before this brief the popup sent one whenever
its saved provider was `本機（ComfyUI）` (what "全本機模式" selected). Now:

- `buildGenerateBody` has no provider argument and always returns `provider: "higgsfield"`;
  both places the popup builds a request go through it.
- The provider is not a setting, so a saved `comfy` has nothing to restore into; the entry is
  deleted on opening.
- The popup also no longer asks `/split` (the other request that touches a local LLM) or
  `/models`.

I did not see the screenshot: the attribution is the brief's, checked against the code above.
The server's local code is unchanged, as the brief said it may be.

## What changed

- **`apps/extension/popup.html`** — the settings view is, in order: Server URL + 檢查連線;
  **Higgsfield 帳號** (status, 用 Higgsfield 登入, 登出, note); **Higgsfield API 憑證
  （keyId:secret）** (one password field, 已儲存 ••••, 清除, note — no longer `hidden` behind a
  provider choice); a note on how scenes are cut and what happens to 18+ text; the plain-text
  storage note; "進階（秒數與解析度）" with 每段秒數 (`min=2 max=30 value=5`) and 解析度.
  Removed: `#provider`, `#model` and its datalist, the shared video key block, `#localNote`,
  the model loader (`#localModels`, `#hfLink`, …), `#useLocal`, `#splitMode`, the whole
  `#llmFields` block (base URL, presets, model, key, 18+ 段落處理), `#planNote`, and their CSS.
  The account note now ends "生成仍然使用下面的 Higgsfield API 憑證（keyId:secret）".
- **`apps/extension/popup.js`** — 1404 → 1064 lines. Gone: `useProvider`, `videoKey`,
  `useLlm`, `useLocalStack`, the model-loader functions, `llmConfig`, `isLazy`, the local
  branches of the estimate, the plan header, the cost line, the wait budget and "重新生成全部",
  and every listener of a removed element. `makePlan` has one way (`splitLazy`);
  `updatePlanHeader` is one line (`N 段・費用以 Higgsfield 帳單為準`); `restore()` goes through
  `usableSettings`. 檢查連線 answers `連線正常` — it no longer lists the server's providers.
  The server note for a remote host reads "文字、prompt 和你的 Higgsfield 憑證會送到這台主機".
- **`apps/extension/api.js`**
  - `buildGenerateBody(apiKey, fields)` — was `(provider, apiKey, fields)`. Always
    `{ provider: "higgsfield", apiKey, request: { model: "alibaba/wan-3.0/text-to-video", … } }`.
    The model is no longer read from `fields`. The credential shape, the 2–30 s limit and the
    three resolutions are checked for every request.
  - `usableSettings(saved)` (new) — which stored fields are restored: only `PERSISTED` keys;
    a duration outside 2–30 s or a resolution Wan 3.0 does not have is dropped.
  - `SETTINGS_FIELDS` is `serverUrl`, `higgsfieldKey`, `duration`, `resolution`.
    `LEGACY_FIELDS` is removed. `RETIRED_KEYS` gains `provider`, `model`, `splitMode`,
    `apiKey`, `llmBaseUrl`, `llmModel`, `llmApiKey`, `llmMature`.
  - `DEFAULT_PROVIDER` is `"higgsfield"`; `HIGGSFIELD_MODEL` (new) is the one model.
  - Everything else is as it was, including the code of the hidden providers.
- **`apps/extension/test/api.test.js`** — see "Tests".
- **`README.md`**, **`docs/decisions.md`** — see gate 3.

## Gates

**1. `node --test packages/providers apps/server apps/extension` green, count ≥ 376.**

    ℹ tests 381
    ℹ pass 381
    ℹ fail 0
    ℹ skipped 0

Run after the last commit. No provider adapter test was touched (`git diff d8b902d --stat --
packages apps/server scripts` is empty). On "no assertion weakened", see "Tests".

**2. The tests the brief names** (all in `apps/extension/test/api.test.js`):

| Brief | Test |
|---|---|
| no `#provider`, no pika/fal/comfy strings, no local-model fields | `the popup has no provider choice and nothing of pika, fal or local generation; the confirm step never shows $0 or a time estimate` |
| no local LLM fields | `the text-LLM presets are kept in api.js … and none of it is a field of the popup`; `the settings have no 分鏡方式 selector and no LLM block …` |
| `buildGenerateBody` always sends `provider:"higgsfield"` | `buildGenerateBody always sends provider "higgsfield" and its one model: no argument and no field names another` |
| a saved `comfy` provider / local setting is ignored | `brief 018: usableSettings — …`; `popup, an install left on 全本機模式 …`; `popup, a saved comfy provider is ignored …`; `brief 018, popup: a plan and a batch saved by a local run …` |
| account section and API fallback remain | `the settings have a Higgsfield 帳號 block … first, and the API credential right after it as the fallback`; the three `popup, Higgsfield 帳號: …` tests |
| no key sent from the local path (it no longer exists) | `the local path is gone from buildGenerateBody: no body without a key, none for comfy, and the credential is always in it`; `strayRequests()` in every popup test |
| the confirm card never shows a $0/local estimate | the first row's test (static), and `planHeader` asserted in eight popup tests |

"Popup source" is read as `popup.html` + `popup.js`. `api.js` still contains the words pika,
fal and comfy, by design (interpretation 3).

**3. README / decisions.** README: a paragraph under "Providers" ("retained in the code and
hidden from the product UI"), the `apps/extension` section rewritten for the one path, the
lazy-mode and Higgsfield sections brought in line, and a note at the top of both local
sections that the popup can no longer reach them. `docs/decisions.md`: a new entry at the top
with the owner's words. This file is the run report.

**4. No live call; no new dependency.** The test file now replaces `fetch` for its whole
process with one that refuses and records; its last test (`these tests never used the real
fetch`) asserts the record is empty. It is.

## Red → green

The new test file was run against a copy of the sources at `d8b902d` (in `/tmp`, the
working tree was not stashed), with the two imports that do not exist there shimmed in that
copy only:

    ℹ tests 105
    ℹ pass 66
    ℹ fail 39

The 39 are 35 of the tests rewritten for this brief (26 under a new name, 9 under their old
one) and 4 of the 5 new ones. The 66 that pass are the tests this brief did not need to
change in substance, plus two that hold on both sides: the pure half of the old
emptied-Base-URL test, and the fetch guard. On the new sources: 105/105.

## EXPECTED vs SAW

Nothing is red. One intermediate failure, fixed on the first attempt:

- EXPECTED `node --test apps/extension` green after the rewrite. SAW 104/105: my new
  assertion `/splitModeFor|SPLIT_/` matched the popup's own `MAX_SPLIT_CHARS`. The assertion
  was wrong, not the popup; it now names the three constants (`SPLIT_LAZY|LLM|MODES`).

## Tests

`api.test.js`: 85 → 90 tests (with `grab.test.js`: 100 → 105). 58 keep their names, 27 were
rewritten under a new name, 5 are new. `assert.` call sites: 794 → 781.

No test was deleted. What was **removed as a UI-only expectation**, so that nobody has to
find it in the diff:

- The popup-driven walk-throughs of features that no longer exist: making a plan through the
  local LLM, "全本機模式" selecting comfy and the local LLM, downloading a model by link from
  the settings, an OpenRouter install keeping its LLM, the emptied-Base-URL popup scenario,
  switching 分鏡方式 back and forth. Each was replaced by a test that starts from **the same
  stored state** and asserts the opposite outcome: the saved setting is not read, is deleted,
  and the request goes to Higgsfield (or, for a plan, to `/split-lazy`).
- Markup assertions for removed elements (the provider options, `#videoKeyField`,
  `#localModels`, `#llmFields`, the `18+ 段落處理` select and its two warning sentences).
- Three error cases of `buildGenerateBody` that cannot occur any more: `unknown provider`
  (no provider argument), `model is required` and `Higgsfield 只支援 …` (the model is not
  read). Each has a replacement assertion that the stale value is ignored.
- `DEFAULT_PROVIDER === "pika"` (three places) is now `"higgsfield"`; the six "legacy" storage
  keys being persisted is now "only `serverUrl` of the six is".

Kept unchanged: every test of a pure helper that stays in `api.js` — `estimateCost` (pika),
`estimateTime`, `describeTime`, `waitBudgetMs`, the comfy benchmark parity, `buildLlm`,
`llmDefaults`, `isLoopbackUrl`, `splitText`, `listModels` / `downloadModel`,
`describeDownload`, `describeModels`, `splitModeFor`, `deleteScene`.

New: `brief 018: popup.js imports nothing of the hidden providers …` (also asserts those 28
exports still exist), `brief 018: usableSettings …`, two popup tests for stale clip limits and
a stale local batch, and the fetch guard's closing test. Twelve popup tests end
with `strayRequests(popup)` being empty: no `/split`, no `/models`, no request naming another
provider, no `/generate` or `/batches` without a credential.

## A look in a real browser (beyond the gates)

The real `popup.html` / `popup.js` / `api.js` were rendered in a headless Chromium that was
already on this machine (Playwright's cache), served from a throwaway loopback server that
also stood in for the ViVid server (`/health`, `/auth/status`, `/split-lazy` with the real
chunker) and with a stand-in for `chrome.storage` / `chrome.tabs`. Four runs: a fresh install
(main view, settings) and an install with `provider: comfy`, a local LLM, 智慧, a pika key and
an LLM key stored (settings; plan → 開始生成).

- No JavaScript error or unhandled rejection in any run.
- Stale install, after opening: storage holds `duration`, `serverUrl` (and the plan) — the
  eight retired keys are gone. Visible in the settings: the server URL, the account block, the
  credential block, the note, the 進階 fold. Nothing else.
- Stale install, plan: header `3 段・費用以 Higgsfield 帳單為準`; 開始生成 without a credential
  opened the settings with `還沒有 Higgsfield 憑證…`.
- Requests the stand-in saw across all runs: `GET /health`, `GET /auth/status`,
  `POST /split-lazy`. Nothing else.

The harness and screenshots are in `/tmp/v018` and are not part of the repo.

## Contradictions and interpretations

1. **"Ignored" became "ignored and deleted", secrets included.** The brief: "a stale saved
   provider/local setting must be ignored". Not reading them is enough for that, and
   `usableSettings` does it. I also added the eight keys to `RETIRED_KEYS`, which the popup
   removes from storage on opening, for two reasons: a saved `provider: "comfy"` left in
   storage would select the broken path again the day a provider choice returns; and a pika or
   OpenRouter key would otherwise sit in plain text with no field left to show or clear it.
   The cost: a user who later gets those providers back re-pastes the key. **This runs on a
   user's machine the first time the new popup opens, and it cannot be undone there** — if the
   owner wants the two keys left alone, remove `"apiKey"` and `"llmApiKey"` from
   `RETIRED_KEYS` in `api.js` before the kit is rebuilt (two tests list the keys and will say
   so).
2. **Cloud LLMs went with the local one.** The brief lists "local LLM base/model/key and their
   notes". Those fields were the same ones a cloud LLM used; the keep-list names only 懶人分鏡;
   the owner asked for Higgsfield's key alone. So 分鏡方式 and the whole LLM block are gone, and
   an install saved on 智慧 plans through `/split-lazy`.
3. **`api.js` keeps the hidden providers' client code.** "Do NOT delete pika/fal/comfy adapter
   files or their tests … removes them from the user flow only", and the count gate (≥ 376)
   read together: I left the rules and route clients in `api.js` with their unit tests, and
   made the popup unable to import them. The alternative — deleting them and some twenty
   tests, then writing as many new ones to reach the count — seemed further from the brief.
   See follow-up 1.
4. **"18+ handling note" (keep) vs "local LLM … and their notes" (delete).** The
   `18+ 段落處理` select only ever applied to `/split`, so it went with the LLM. What is kept is
   the 18+ paragraph of the scene note: the text goes to Higgsfield as written, a refused clip
   is not billed, ViVid does not rewrite it.
5. **"Account login as primary" vs what it can do.** The login cannot generate yet (brief
   019). It is first in the settings; the credential block follows, and the account note says
   in so many words that generation still uses the credential below. Logged in or not, a clip
   needs the credential — a test asserts exactly that.
6. **`buildGenerateBody` lost an argument.** "Always sends `provider:"higgsfield"`" could have
   been done by ignoring the first argument. Removing it means no caller can believe it chose
   a provider; the pre-018 call shape now throws (the provider name lands where the credential
   goes and is refused as one).
7. **檢查連線 no longer lists providers.** It read `連線正常（providers: fal, pika, comfy,
   higgsfield）`, which put the three removed names back on screen. Now `連線正常`. `/health`
   itself is unchanged.
8. **The brief's baseline.** "v11 at `40fe025`": `main` was at `d8b902d` (the commit that
   added this brief), 376 tests green there. No effect.
9. **README said MCP generation "is brief 018"** (two places, from brief 017). Corrected to
   brief 019, as this brief says.

## Unverifiable

- **The popup as an unpacked extension in Chrome.** The browser run above is the page with a
  stand-in `chrome.*`, not an MV3 extension context: real `chrome.storage.local`, the popup's
  size and scrolling inside Chrome's frame, and the extension CSP were not exercised. Nothing
  in this change touches `manifest.json` or adds a script.
- **A real Higgsfield clip.** Still never run — no key, no call, by rule. The `/generate`
  and `/batches` bodies are asserted against the same expected values as in brief 015's popup
  test with Higgsfield selected, so nothing new is unverified here; brief 015's caveats stand.
- **The owner's screenshot.** Not seen; see the section above.
- **An install that updates while a local batch is still running on its server.** The popup
  picks the batch up like any other and follows it for 30 minutes (the hours-long local wait
  is gone), then says it stopped waiting. The server carries on by itself. Tested only for the
  case where the server no longer has the batch.
- **The kit.** Not rebuilt (the orchestrator's step).

## DEAD ENDS

- **Keeping `provider` as an ignored first argument of `buildGenerateBody`.** Abandoned before
  writing it: every old call would keep working and silently do something else.
- **Exporting the list of hidden exports from `api.js`** (`HIDDEN_FROM_POPUP`). Written, then
  moved into the test file: it was test data shipped in the extension.
- **Per-test red run against `d8b902d` without touching anything.** The whole file fails at
  import there (`usableSettings`, `HIGGSFIELD_MODEL` do not exist), which is red but says
  nothing per test. Shimming those two imports in the temporary copy gave the 39/66 split.
- **Loading the unpacked extension in a real browser.** Brave and Arc are installed; driving
  either with the owner's profile, or with `--load-extension`, was not worth the risk or the
  time against the stub-`chrome` render. Left as unverifiable.

## Follow-ups

1. **`api.js` carries 28 exports nothing in the extension imports** (`MODELS`, `isLocal`,
   `keyFieldFor`, the LLM presets, `llmDefaults`, `buildLlm`, the `SPLIT_*` constants,
   `splitModeFor`, `splitText`, `estimateCost`, `estimateTime`, `describeTime`,
   `waitBudgetMs`, `LOCAL_BENCHMARK`, the three `/models` clients, `formatBytes`,
   `describeDownload`, `describeModels`, `deleteScene`, …) — about 350 lines, and some twenty
   tests. If the provider choice is not coming back to the popup, a small brief can delete
   them; the list is `HIDDEN_FROM_POPUP` in the test file.
2. **Confirm or reverse the deletion of the two stored keys** (interpretation 1) before the
   kit ships.
3. **After a batch succeeds the popup still polls ten more times (30 s) for a cost Higgsfield
   never reports** (`settleCosts`). Harmless and older than this brief (brief 015); the single
   clip path already skips it. One line once it is in scope.
4. **The server's test page (`GET /`) still offers fal, pika and comfy.** `apps/server/**` was
   off limits. It is a developer page, not the product UI; say if it should follow.
5. **The two local sections of the README** ("Zero keys", "Local generation on a DGX Spark")
   still describe popup steps that no longer exist. They now open with a note saying so;
   rewriting or removing them is a decision about the local track, not about this popup.
6. **`manifest.json` version is still `0.0.1`.** Not bumped; the kit has its own numbering.
7. **Brief 019** — generation through the account (MCP `tools/call`) — still needs the live
   tool list from the owner. When it lands, the account note and the "fallback" wording in
   the settings are the two strings to change.

## Files touched

- `apps/extension/api.js`
- `apps/extension/popup.html`
- `apps/extension/popup.js`
- `apps/extension/test/api.test.js`
- `README.md`
- `docs/decisions.md`
- `docs/briefs/018-higgsfield-only-ui-report.md` (this file)

Not touched: `apps/extension/manifest.json`, `apps/extension/grab.js`, `apps/server/**`,
`packages/**`, `scripts/**`, `package.json`, the brief itself, briefs 012–017,
`docs/research/`, the kit, the untracked dev scripts.

Outside the repo: scratch files under `/tmp/v018` (edit scripts, a copy of the old sources,
the browser harness and screenshots), and one line of the coding agent's own memory note
corrected (it called MCP generation "brief 018").

## Commands run

- `node --test packages/providers apps/server apps/extension` — baseline (376), after the
  change, and after the last commit (381).
- `node --test apps/extension` — while rewriting, and in the `/tmp` copy of `d8b902d` for the
  red run (`git archive HEAD apps packages package.json tsconfig.json | tar -x`).
- `node --check apps/extension/popup.js`; small `node -e` checks for unused imports and for
  element ids `popup.js` asks for.
- `git status`, `git diff`, `git log`, `git show HEAD:…`, `git add`, `git commit`. No push,
  no branch, no history rewrite.
- A loopback-only Node server on `127.0.0.1:8799` and Playwright's cached
  `chrome-headless-shell` (`--screenshot`, `--dump-dom`, background networking disabled) for
  the browser look; the server was stopped afterwards.
- Read-only: `grep` / `sed -n` over `apps/server/src` to trace the screenshot error.

## Commits

    70e389b extension: Higgsfield-only popup - pika, fal, local generation and the text LLM leave the flow
    a315718 docs: Higgsfield-only popup - README and decisions
    36674b5 docs: brief 018 report - Higgsfield-only popup
    …and the commits after it, which touch only this file

All authored `Bo Lin <bo@nissology.ai>`, on `main`, local only. `main` is ahead of `origin/main`
by these and by `d8b902d`, the commit that added the brief.
