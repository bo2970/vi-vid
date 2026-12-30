# Brief 024 run report — local-LLM storyboard with a character bible

**Status: built, committed locally on `main` (listed under "Commits"), not pushed. The
acceptance gate is green. Gate 3 (a real Chrome with a stubbed LLM) is the orchestrator's and
was not run here. No real LLM was asked anything, so whether the owner's model returns a
usable, consistent storyboard is unknown. Two things need the orchestrator's judgement and
are under "EXPECTED vs SAW": the brief's premise that the two ids were already persisted was
wrong (they were being deleted on every open), and gate 1's "no assertion weakened" cannot be
held to the letter — 28 existing tests pinned the mechanical cut this brief removes, and were
changed to pin the new decision instead. Every one is listed.**

Tests **481/481** (474 at `a5d9c26`; +7 here; 0 skipped, 0 deleted). No new dependency, no
`package.json` change, no server or provider change, no key, no token, no live call.

## What the owner gets

- **"製作影片" asks a text LLM on this machine for the storyboard.** It reads the whole text
  and writes one visual prompt per scene, repeating each character's description in every
  scene that character is in. No key, nothing spent, no image generated.
- **角色設定（每鏡會重複這些描述）** appears above the confirm step: the overall look and the
  recurring characters, as the LLM wrote them. The status line asks you to read it before
  "開始生成". This is the bible to review before brief 025 spends anything on images.
- **⚙ → 「分鏡：本機 LLM」**: **Base URL** (`http://127.0.0.1:11434/v1`) and **Model**
  (`qwen2.5:7b-instruct`). Both are kept as typed. The note says the LLM must be on this
  machine, takes no key, and that the model must already be pulled and running.
- **The scene count is the LLM's** — 3 to 12 is what it is asked for — not 20 chunks.
- **Everything after the plan is as before**, on the LLM's prompts: the credits quote, the
  editable plan, one batch, a clip length per scene from its prompt (brief 023), 重生, 全部重生.
- **When the LLM fails, ViVid says so and stops.** `錯誤：沒有產生分鏡：<the reason>`, where to
  fix it, and 「ViVid 不會改用機械切段。」 A plan that was already on screen stays.
- **懶人／機械切段 is gone from the UI.** The server route and the helpers are still in the code.

## EXPECTED vs SAW

1. **"The two ids are already in `PERSISTED` — never rename them."**
   SAW: `llmBaseUrl` and `llmModel` were in `RETIRED_KEYS` since brief 018 — not persisted,
   and **deleted from `chrome.storage.local` every time the panel opened**. Adding the inputs
   alone would have produced fields that forget what is typed.
   DID: moved both into `SETTINGS_FIELDS` (so into `PERSISTED`) and out of `RETIRED_KEYS`.
   Not renamed. `llmApiKey` and `llmMature` stay retired. Consequence: an install that still
   holds a pre-018 cloud address gets it back in the field and is refused with a message
   (decision recorded in `docs/decisions.md`); any install opened between brief 018 and now
   has already had both keys deleted and starts from the defaults.

2. **Gate 1: "no test deleted, no assertion weakened."**
   SAW: after the product change, with no test touched, **28 of the 144 extension tests were
   red**. They pinned exactly what the brief's frozen decisions reverse: the exact key lists,
   `popup.js` never mentioning `/split`, the page never saying 本機 or showing an LLM field,
   request sequences through `/split-lazy`, the 20-scene cap, scenes sized by `promptMax`.
   The gate as worded and the frozen decisions cannot both hold.
   DID: deleted nothing. Each test was kept and changed only where the decision changes the
   fact; each assertion was replaced by one of the same exactness about the new behaviour
   (exact lists, exact request bodies, exact strings). Bans on LLM wording now apply to the
   page **outside `#llmBlock`** and to `popup.js` in full (its LLM strings live in `api.js`
   for that reason). 16 of the tests were also **retitled**, because their titles stated the
   old fact. The full list is under "Existing assertions changed" — it is the orchestrator's
   call whether this meets the gate. One test has fewer assertions than before (35 → 32: the
   brief-022 sizing test, whose subject no longer exists in the panel); every other has as
   many or more.

3. **Frozen decision: `llm: {baseUrl, model, apiKey: ""}`. Gate 2: "`/split` with a loopback
   base URL and no apiKey".**
   SAW: these differ by a field. DID: the frozen decision, literally — `apiKey: ""` is in the
   body. The server reads the empty string as keyless (its own test,
   `apps/server/test/local-llm.test.ts`, covers it) and sends the LLM no `Authorization`
   header (seen in a throwaway run against the real `createServer` with a stubbed LLM, below).
   The tests assert the value is exactly `""` and that no other request carries a key field.

4. **"`makePlan()` uses `splitText` instead of `splitLazy()`" — and brief 022's sizing.**
   SAW: brief 022 sized scenes by the chosen model's `promptMax` through the lazy route's
   `charsPerScene`. `/split` has no such argument.
   DID: the sizing is gone from the panel with the route. No `/mcp/models` request is made
   for a plan; the model note keeps `這個模型的 prompt 上限是 N 字。` and loses the sentence
   about filling scenes. **The LLM's prompts are not checked against the limit** — follow-up.

5. **"Scene count is the LLM's (3–12)."**
   SAW: the server *asks* for 3–12 (about one per 1 200 characters); `parseScenePlan` accepts
   whatever comes back. The panel adds no cap of its own (the brief says the count is the
   LLM's). A model that returns more than 20 would have its batch refused by `/batches`.
   The tests cover 3, 5, 10 and 12.

6. **"a small local instruct model" as the default.**
   SAW: no model is named, and I cannot see what the owner has pulled.
   DID: `qwen2.5:7b-instruct`. **Not verified** — it is the placeholder in the field and the
   value sent when the field is empty; if it is not on the machine, the first "製作影片" ends
   with `LLM request failed: HTTP 404 …` and the pointer to the block.

7. **"a pointer to the settings block" on failure.**
   SAW: not every failure of "製作影片" is the LLM's. If the ViVid server is not running there
   is no LLM error to show, and sending the owner to the LLM fields would be wrong.
   DID: an HTTP status from `/split`, or a refused address → 「請到「設定」裡的「分鏡：本機 LLM」
   確認 Base URL…和 Model，並確認那個模型已經在執行。」; no answer from the ViVid server, or a
   `200` with no scenes → 「…請到「設定」確認 Server URL…」. Both say 「ViVid 不會改用機械切段。」
   A test caught the first wording of the second case claiming the server "did not answer"
   when it had answered without a plan; reworded before commit.

8. **`mature`.** The brief shows it in the body and names no value. Sent as `"adapt"`, always;
   no switch (`llmMature` stays retired). The settings say what that does to 18+ text.

## Gates

| # | Gate | Result |
|---|------|--------|
| 1 | `node --test packages/providers apps/server apps/extension` green, ≥ 474, nothing deleted or weakened | **481 pass, 0 fail, 0 skipped.** providers 119, server 211, extension 151 (was 144). Nothing deleted. "Not weakened": see EXPECTED vs SAW 2 and the table below. |
| 2 | The tests the brief names | All present — "Where each is tested". |
| 3 | Browser: the panel loads, the settings block is visible, a stubbed LLM reply gives a plan with the character-bible note | **Not run — the orchestrator's gate.** No browser was opened. |
| 4 | README + report | `README.md` (new section "Storyboard from a local LLM, with a character bible (brief 024)"; corrections in `apps/extension`, "Scene plans", briefs 022 and 023, the zero-key note), this report, `docs/decisions.md`. |
| 5 | No live LLM/MCP/API call by the coding agent | **Held.** The extension test file's `fetch` refuses and records for the whole file and its last test checks nothing reached it. Nothing was sent to port 11434 or off the machine. One throwaway run used a real ViVid server on an ephemeral loopback port with a **stubbed** `llmFetch` (below). |

### Where each is tested

All in `apps/extension/test/api.test.js`; titles shortened.

| The brief asks | Test |
|---|---|
| settings fields persist under the existing ids | "brief 024, popup: the two fields are stored under llmBaseUrl and llmModel…" — typed, in storage under those two keys, back after reopening, and the next `/split` carries them; emptied → the defaults. Also "the settings kept in storage…" (exact `SETTINGS_FIELDS`, `RETIRED_KEYS`). |
| `makePlan` calls `/split` with a loopback base URL and no key, never `/split-lazy` | "popup, fresh install: 製作影片 asks the LLM on this machine…" — the exact body `{text, llm: {baseUrl: "http://127.0.0.1:11434/v1", model: "qwen2.5:7b-instruct", apiKey: ""}, mature: "adapt"}`. Every popup test ends on `strayRequests`, which now fails on any `/split-lazy`, any `/models`, any `/split` of another shape or a non-loopback address, and any LLM field outside `/split`. The stub server answers `/split-lazy` with `404`. |
| `style` renders for review | "brief 024, the markup: 角色設定（每鏡會重複這些描述）…" (the label, above `#confirm`, hidden until there is one, written as `textContent` in one place) and the storyboard test below (the block shows the LLM's `style` word for word; kept in the draft; shown again after reopening). |
| a rejected / non-loopback / dead endpoint shows an error with no fallback | "brief 024, popup: no storyboard, no plan…" — `502` ×5 (connection refused, timed out, no usable plan, not a chat completion, `404` model), `400`, `409`, `200` without scenes, `200` with an empty list, four addresses that are not this machine (no request at all), the ViVid server gone. Each: the exact text of `#chapterStatus`, no plan, no `/split-lazy`. "brief 024, storyboardLlm…" and "brief 024, the words…" pin the rule and the wording. |
| LLM scenes (3–12, repeated descriptors) flow into quote + batch with per-scene auto duration | "brief 024, popup: a storyboard of 5 scenes with repeated descriptors…" — every prompt contains the cast description; `/quote` and `/batches` carry the five prompts with `durationSec` 4, 6, 9, 14, 22; an edit is re-measured, a deletion is honoured, 全部重生 still sends the failed ones. "popup, a long text…" — 10, then 12, then 3 scenes; one batch. |
| no key appears in DOM / logs | same 5-scene test: with a stale `llmApiKey` and a cloud key in storage, neither is in the page text, in storage after opening, in anything logged, or in any request. "popup, logged in and no credential anywhere…" — the only `apiKey` on the wire is the `/split`'s `""`. |
| a failed plan does not destroy a good one | "brief 024, popup: a failed re-plan leaves the plan that was on screen as it was; a plan whose LLM gave no character bible says so; a plan saved before brief 024 has none to show". |

## Existing assertions changed

Nothing was deleted. The 28 tests that went red on the product change were updated — 16
retitled, 12 under their old title — and no other test's body changed. `−n +m` counts
assertion lines removed and added.

**Retitled (16)** — the old title stated the old fact.

| Was | Now | What changed in it |
|---|---|---|
| the settings kept in storage are Higgsfield's four and… the login's two… | …and, since brief 024, the storyboard LLM's two… | `SETTINGS_FIELDS` exact list gains `llmBaseUrl`, `llmModel`; of the six legacy keys `serverUrl` + those two are persisted, the other three retired (was: only `serverUrl`). −3 +4 |
| the text-LLM presets are kept in api.js… none of it is a field of the popup | …of all that the panel has two fields (brief 024)… | The source ban on `$("llm…`, `llmDefaults`, `buildLlm`, `LLM_BASE_URL`, `LLM_MODEL` → the last four are still banned from `popup.js` and the page; the reads of `$("llm…")` in `popup.js` are exactly `$("llmBaseUrl").value` and `$("llmModel").value`; no cloud preset is named in the page, the block included. −1 +6 |
| the settings: one secret field… no model loader, no LLM key… | …(the two LLM fields of brief 024 are an address and a model id)… | Exact input-id list gains the two; the page still has exactly one `type="password"`, the Higgsfield credential. −1 +3 |
| popup, fresh install: one path — nothing of a provider, a model or an LLM… | …nothing of a provider, a video model or a key…; the storyboard's LLM is this machine's, keyless | `#estimate` exact text: 「產生分鏡不會呼叫任何 LLM…」 → the new note; the two fields show the defaults. −1 +3 |
| popup, an install left on 全本機模式…: the saved local settings are ignored and deleted, and no local route is asked | …the local LLM's address and model are settings again (brief 024) and write the storyboard | Storage after opening keeps `llmBaseUrl`/`llmModel` (was: deleted); "no `/split`" → exactly one `/split` with the stored local address. −4 +7 |
| popup, an install with a pika key and an OpenRouter key… | …the cloud LLM's address that is left is not asked for a storyboard (brief 024) | Storage keeps the cloud address; both keys still deleted, never sent; planning with it is refused. −1 +5 |
| an emptied Base URL is read by one rule… (the popup has no such field) | …(the panel's own Base URL field goes through storyboardLlm, never through this) | Title only. −0 +0 |
| the settings have no 分鏡方式 selector and no LLM block: one note says how the scenes are cut… | …one block, 「分鏡：本機 LLM」, with the LLM's address and model and no key… | Rewritten: `#lazyNote` assertions → `#llmBlock` markup, both notes, position, no key field, no selector. −12 +22 |
| popup, fresh install: 製作影片 makes a plan with no key and no LLM… | …asks the LLM on this machine for the storyboard — no key — shows its character bible for review… | Request sequence through `/split` (exact body); bible shown; status text gains the review sentence; draft gains `style`. −8 +15 |
| popup, an install that was on 智慧 with a cloud LLM key: …the plan comes from /split-lazy… | …the cloud address that is left is refused — an error, no request, no mechanical cut — until the field names this machine… | −5 +16 |
| popup, a long text: the plan stops at 20 scenes… and says that the rest is in no scene | …the scene count is the LLM's — 3 to 12, here 10 — not 20… | The 20-scene cap and its warning → 10, 12 and 3 scenes, exact prompts, one batch, no warning. −10 +13 |
| popup, a saved LLM setup that would have demanded a key…: the plan is made without asking for anything… | …no key is asked for — the address is refused as not this machine, and once the field is emptied the default on this machine writes the plan… | −3 +7 |
| brief 018: popup.js imports nothing of the hidden providers — and api.js still has every one… | …nor, since brief 024, of the mechanical cut… | The hidden-exports list gains `LAZY_PLAN_SCENES`, `LAZY_CHARS_PER_SCENE`, `LAZY_CHARS_PER_SCENE_RANGE`, `LAZY_PROMPT_OVERHEAD`, `buildLazySplitBody`, `splitLazy`, `sceneCharsFor` and loses `splitText`. The ban on `/split` spelled in `popup.js` → a ban on any route literal of `split`, `split-lazy` or `/models` (the route string lives in `api.js`). −1 +1 |
| brief 018: usableSettings — …an LLM setup… are ignored; only what Higgsfield takes is restored | …an LLM's key, mode and 18+ switch… are ignored; …and (brief 024) the storyboard LLM's address and model as they were typed | −0 +2 |
| brief 022, app.html is the side panel's document: …unchanged (but for the one note brief 023 added)… | …and the storyboard of brief 024 (its bible, its LLM block, and the lazy note gone)… | `APP_IDS` 60 → 66: `styleBlock`, `planStyle`, `llmBlock`, `llmBaseUrl`, `llmModel`, `llmNote`, `matureNote` in, `lazyNote` out; exact `PERSISTED`; 8 inputs (was 6). −3 +4 |
| brief 022, popup: a plan is sized by the chosen model's prompt limit — fewer, fuller scenes… | brief 022 → 024, popup: a storyboard is not sized by the chosen model's prompt limit… | The behaviour is gone from the panel: asserts now that no `/mcp/models` is asked for a plan, no size or count is sent, the plan is the LLM's for a 2 000-, an 800-character and an `auto` model, and the model note still states the limit. **35 → 32 assertions.** −28 +25 |

**Same title (12)**

| Test | What changed |
|---|---|
| the persisted fields are the settings and the draft… | The expected `PERSISTED` literal gains `llmBaseUrl`, `llmModel`; the expected `RETIRED_KEYS` literal loses them. Same `deepEqual`s. −0 +0 |
| the popup has no provider choice and nothing of pika, fal or local generation… | The ban (`pika`, `fal`, `comfy`, `本機`, …) is applied to `popup.js` in full and to `app.html` **outside `#llmBlock`** (was: all of `app.html`); plus: 本機 occurs in the page exactly as often as in that block. −1 +2 |
| the settings have a Higgsfield 帳號 block… first, and the API credential right after it… | The expected order of the settings: `#lazyNote` → `#llmBlock`, in the same place. −0 +0 |
| 分鏡方式 (the rule is kept in api.js…) | The page said 「每段約 240 字的分鏡（一次最多 20 段」 → the page says neither. −1 +2 |
| popup, logged in and no credential anywhere… | "no request body matches `apiKey\|keyId\|secret`" → the same for every request but the `/split`, whose `llm.apiKey` must be exactly `""`. −1 +3 |
| brief 021, the markup and the wiring… | An assertion **message** only ("there is no LLM in this build"). −1 +1, same check |
| brief 023, popup: each scene of a plan carries its own length… | Fixture: the plan is the stub LLM's. Lengths 420/216/411 → 363/163/363, seconds 9/5/9 → 8/4/8, the range notes follow; the value typed into the read-only field `8` → `17`, because 8 is now a real length and the check is "the typed value is sent nowhere". −5 +5 |
| brief 023, popup: a plan edited through its textareas without an input event… | Fixture lengths: 390/381 (9 s, 8 s) → the stub LLM's 333 (7 s); the pasted 1 393-character prompt is still 30 s. −3 +3 |
| popup, Higgsfield from the first open… ; brief 020 (models into the dropdown) | The expected batch's prompts come from the stub LLM (`plannedScenes`) instead of the mechanical cut (`lazyScenes`). −0 +0 |
| popup, a saved comfy provider is ignored… ; brief 020 (預計 X credits) | The same, and the expected request sequence: `GET /mcp/models` + `POST /split-lazy` → one `POST /split` with the exact body. −0 +0 |

Helpers: `vividServer()` now answers `POST /split` from a stub LLM (`storyboard(text)`: one
scene per paragraph, merged down to 12, every prompt starting with the same cast description)
and `404`s `/split-lazy`; `strayRequests` is stricter (above); `lazyScenes` — a helper, not a
test — was removed with its last caller.

## What changed

- **`apps/extension/api.js`** — `storyboardLlm(baseUrl, model)` (the two fields →
  `{baseUrl, model, apiKey: ""}`; defaults for an empty field; throws for an address that is
  not this machine, before any request), `storyboardProblem(err)` (the failure text and its
  pointer), `storyboardReview(style)`, `STORYBOARD_LLM_MODEL`, `STORYBOARD_MATURE`,
  `STORYBOARD_SETTINGS`, `STORYBOARD_NOTE`, `STORYBOARD_WAITING`. `SETTINGS_FIELDS` gains
  `llmBaseUrl`, `llmModel`; `RETIRED_KEYS` loses them. Comments. `splitText`, `buildLlm`,
  `llmDefaults`, `isLoopbackUrl` and every lazy helper are as they were.
- **`apps/extension/popup.js`** — `makePlan()` calls `splitText` with `storyboardLlm(...)`;
  the plan keeps `style` (`chapter.style`, saved with the draft, restored); `showStyle()`;
  the status and estimate texts; `planPromptMax()` and the lazy imports removed; the model
  note no longer speaks of filling scenes.
- **`apps/extension/app.html`** — `#styleBlock` / `#planStyle` above `#confirm`, with CSS;
  in the settings `#llmBlock` (`#llmBaseUrl`, `#llmModel`, `#llmNote`, `#matureNote`) where
  `#lazyNote` and its label stood.
- **`apps/extension/test/api.test.js`** — above.
- **Docs** — `README.md`, `docs/decisions.md`, this report.

## Unverifiable here

- **The owner's real local model — everything about it.** No LLM was called. Unknown:
  whether `qwen2.5:7b-instruct` (or whatever is typed) is installed; whether it returns the
  JSON the server can read; whether its `style` is a usable character bible; **whether its
  prompts really repeat the descriptors** — that is an instruction in the server's system
  prompt, obeyed as well as the model obeys; how it handles zh-Hant; how long a chapter
  takes; whether a long chapter fits its context window (Ollama cuts an over-long prompt
  without saying so, and the plan would then cover only part of the text).
- **Whether the clips come out consistent.** That is the point of the brief and nothing here
  can show it: no clip was generated. Repeated text descriptions are a weaker anchor than a
  reference image — which is brief 025.
- **A real Chrome (gate 3).** Not opened. Unconfirmed: how the bible block and the settings
  block look at panel width (CSS is pinned as text, never rendered); that a long `style`
  wraps rather than overflows.
- **LuLu.** The ViVid server's first request to `127.0.0.1:11434` may raise a firewall prompt
  for `node`; until it is answered the panel sits on `產生分鏡中…`. Not seen here because
  nothing was sent.
- **Higgsfield on these prompts.** LLM prompts are a different register (and usually English)
  from the source-text prompts of the mechanical cut; how moderation and credits respond was
  not exercised.
- **The throwaway end-to-end** (outside the repo, deleted): the panel's real `storyboardLlm`
  + `splitText` against the real `createServer({ llmFetch: stub })` on an ephemeral loopback
  port, `fetch` guarded to loopback. Saw: `200` with a plan and `style`; the stub LLM received
  a `content-type` header only (no `Authorization`); the system prompt carried the
  repeat-the-descriptors rule and the mature rule; a refused connection, junk and a `404`
  came back as `502` with the messages the README lists; a keyless non-loopback address is a
  `400` from the server too. It is evidence from one run, not a test in the suite.

## Follow-ups (not done — outside this brief)

- **Fit the LLM's prompts to the video model's `promptMax`.** Either pass a per-prompt
  budget to `/split` (a server change) or warn in the panel when a scene is over the chosen
  model's limit. Today nothing checks.
- **Cap or warn above 20 scenes** (what `/batches` takes) if a model ignores "3 to 12".
- **Let the owner set the scene count.** `/split` already takes `targetScenes`; the panel
  does not send it.
- **An in-suite test of the panel's body against the real `/split`** with a stubbed
  `llmFetch` (what the throwaway run did once).
- **A "檢查 LLM" button** in the block (the server has `/models` for a loopback LLM) so a
  wrong model id is found before a chapter is sent. Not added: the brief names two inputs.
- **Make the bible editable and re-apply it.** Today changing a character means editing
  every prompt or re-running the LLM.
- **An 18+ switch** (`mature: "off"`) if the owner wants one back; `llmMature` is retired.
- **Progress.** A local 7B model on a long chapter can take minutes with one status line.
- **Delete the lazy path** (panel helpers, `splitModeFor`) once the owner is sure; kept by
  the brief.
- **Brief 023's server gap still stands**: a retried scene keeps its first length.
- **`README.md` "Pieces"** still says the extension and server are "planned". Not this
  brief's; noted.

## Dead ends

- None abandoned. Slips of my own, each fixed on the first look, none needing a second
  attempt at a gate:
  - the first edit script had two replacements over the same lines; it checks before
    writing, so nothing was written; merged into one;
  - a new test did not set the text in a reopened panel (my test's mistake);
  - a new test showed `storyboardProblem` calling a `200`-without-scenes "the server did not
    answer"; the wording was corrected, and the expectations for the two pointers were then
    written from the rule (status or refused address → LLM block; otherwise → Server URL).
- **Not tried, on purpose:** asking the local endpoint whether it is up — that is a live
  LLM call. And the throwaway run above was not turned into a test: the extension's tests
  import constants and pure functions from the server (the new ones read `splitSystemPrompt`
  to pin the repeat-the-descriptors rule), but none starts a listening server; adding the
  first one was more than this brief asked. It is a reasonable follow-up.

## Commands run

    node --test packages/providers apps/server apps/extension      # start: 474 pass; end: 481 pass (providers 119, server 211, extension 151)
    node --test apps/extension                                     # after the product change: 116 pass, 28 fail; 28 → 18 → 10 → 2 → 0 red; with the new tests: 151 pass
    node /tmp/vivid024-e2e/…                                       # the throwaway above (deleted): loopback only, stubbed LLM
    python3 /tmp/vivid024_*.py, python3 (inline)                   # the edits to api.js, popup.js, app.html, the test file, README, decisions; test-diff listings for this report
    grep / sed -n                                                  # reading
    git status / diff / log / show / config --get / add / commit   # no push, no branch, no history rewrite

No browser was opened. No request left the machine, and none went to an LLM.

## Files touched

- `apps/extension/api.js`, `apps/extension/popup.js`, `apps/extension/app.html`
- `apps/extension/test/api.test.js`
- `README.md`, `docs/decisions.md`, `docs/briefs/024-local-llm-storyboard-report.md` (new)

Not touched: `package.json`, `packages/providers`, `apps/server`, `manifest.json`,
`background.js`, `popup.html`, `grab.js`, the brief itself and the other briefs, the
untracked dev scripts, the kit, the Pages branch, any git/ssh/`gh` configuration.

## Commits

On `main`, authored `Bo Lin <bo@nissology.ai>`, not pushed:

- `extension: storyboard from a local LLM with a character bible (分鏡：本機 LLM)`
- the commit that adds this report, the README section and the decisions entry
  (`docs: brief 024 report, README, decisions`)
