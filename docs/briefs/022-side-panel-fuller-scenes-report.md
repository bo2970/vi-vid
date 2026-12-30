# Brief 022 run report — side panel UI + fuller, content-sized scenes

**Status: built, committed locally on `main` (listed under "Commits"), not pushed. The
acceptance gate is green. Nothing is red. Gate 3 (a real Chrome, the real side panel) is the
orchestrator's and was not run here.**

Tests **466/466** (454 at v15; +5 from the two commits of the first run, +7 here; 0 skipped,
0 deleted). No new dependency, no `package.json` change, no key, no token.

This milestone took two runs. The first (brief 022) was killed by the orchestrator's 600 s
foreground timeout after committing the provider and the server half (`51d6569`, `f677aac`)
and leaving the extension half uncommitted, with the suite red. The second (brief 022b, this
report) kept that working tree, finished it, repaired the suite and wrote the docs. What the
first run did between its two commits and its end is not visible to this run — see
"Unverifiable here".

## What the owner gets

- **The icon opens ViVid beside the page.** A click on the toolbar icon opens `app.html` in
  Chrome's side panel; a second click closes it. No popup, no separate tab. The panel is the
  same two cards and the same settings (⚙), laid out for a panel about 400 px wide.
- **抓取 reads the tab next to the panel.** Whatever tab is showing — the panel follows tab
  switches and page changes. The first grab from a site makes Chrome ask once whether ViVid
  may read that site. `chrome://` pages and the like give 「找不到要抓取的頁面」.
- **A scene holds as much text as the model's prompt takes.** With a login, the chosen
  model's prompt limit is read from Higgsfield (through the server) and each scene is filled
  to it, less the fixed shot description: a 2 000-character model → scenes of 1 815; 10 000 →
  9 815; 800 → 615. A 6 000-character chapter that was 20 scenes *and cut off* at 240 a scene
  is 4 full scenes for a 2 000-character model. Nothing is typed, nothing is hardcoded.
- **Unchanged:** 每段秒數 (5 s), at most 20 scenes per plan with the same warning, one
  `POST /batches`, credits, 重生／全部重生. Without a login, or for a model that reports no
  limit, the plan is cut at 240 a scene as before.

## Gates

| # | Gate | Result |
|---|------|--------|
| 1 | `node --test packages/providers apps/server apps/extension` green, ≥ 454, nothing deleted or weakened | **466 pass, 0 fail, 0 skipped.** providers 119, server 211, extension 136 (129 → 136). No test deleted. Nine existing extension tests had expectations changed to the new behaviour — each listed under "Existing assertions changed". |
| 2 | The tests the brief names | All present — see "Where each is tested". |
| 3 | Browser: the icon opens the panel beside a page; ⚙; no horizontal scroll at panel width; a grab from the panel against a local stub page; a plan with the new sizes | **Not run — the orchestrator's gate.** No browser was opened. What the tests can and cannot say is under "Unverifiable here". |
| 4 | README + decisions + report | `README.md` (new section "The side panel, and scenes sized by the model (brief 022)", and corrections in the server routes, the extension intro, "Scene plans" and the brief 020 steps), `docs/decisions.md` (new entry, newest first), this file. |
| 5 | No live MCP/API call by the coding agent | **Held for the 022b run.** The extension test file replaces `fetch` with one that refuses and records for the whole file, and its last test checks nothing tried; the server and provider test files keep their loopback-only guards. No script other than the test suite was run. For the first run, see "Unverifiable here". |

### Where each is tested

Extension tests are in `apps/extension/test/api.test.js` (names start with `brief 022`
unless said); server tests in `apps/server/test/`; provider tests in
`packages/providers/test/higgsfield-mcp.test.ts`.

| The brief asks | Test |
|---|---|
| manifest has `side_panel.default_path`, no `action.default_popup`, `sidePanel`/`tabs`, a service worker | "the manifest: the icon opens the side panel — app.html — and no popup…" (exact `action`, `side_panel`, `permissions`, `background`; `popup.html` named nowhere in the manifest); also "the manifest grants only this machine up front…" |
| `setPanelBehavior` called with `openPanelOnActionClick: true` | "background.js: the service worker tells Chrome…": `background.js` is run against a stub `chrome` — one call on start, one more on `onInstalled`, one on `onStartup`, each with exactly `{openPanelOnActionClick: true}`; a Chrome that rejects, and one with no `sidePanel` at all, do not break the worker; the source has no fetch/storage/tabs/messaging/import |
| panel CSS has a narrow-width rule | "app.html is the side panel's document…": exactly one `@media (max-width: N px)` with N ≥ 400, containing the single-column, wrapping and max-width rules; the main textarea taller in it; flex children may shrink; no fixed `width`/`min-width` in px anywhere except the 20 px step badge; `nowrap` only on a button's label |
| grab queries the active tab and requests host permission before scripting | "the side panel grabs from the tab beside it…": `popup.js` driven on the stub DOM — `chrome.tabs.query({active: true, currentWindow: true})` on load; on 抓取 the recorded order is `permissions.request({origins: ["https://novel.example/*"]})` **then** `executeScript` in tab 7; after `onActivated` / `onUpdated` (address change, load complete) the next grab goes to the new tab by its host; an unrelated `onUpdated` does not re-query |
| …with the no-scriptable-tab message | same test: `chrome://extensions/` → 「找不到要抓取的頁面…」, nothing asked, nothing run, and the noted tab is not read instead. Permission refused (or the request throwing) → 「Chrome 沒有允許 ViVid 讀取這個網站…」, no script run. `pageTarget` unit test: 11 unscriptable addresses → `blocked`, wildcard hosts included |
| the old source-tab fallback still works | "brief 020 (a fallback since brief 022), app.html with no page beside it grabs from the tab the launcher was opened on…" (the brief 020 test, kept); and in the panel test: no active tab, or `app.html` in a tab of its own → script runs in the noted tab 41 with no permission asked; no noted tab → the message |
| app.html ids/storage keys unchanged | "app.html is the side panel's document…": the 59 ids of v15 as an exact ordered list; `PERSISTED` exact; `chapterDraft`, `singleJob`, `sourceTab`; 6 inputs / 2 textareas / 2 selects as before (no new field) |
| `/mcp/models` exposes `promptMax` from `parameters[]` | provider: "brief 022, listModels: a model's promptMax is the max of its `prompt` parameter…"; server (`app-tools.test.ts`): "brief 022, GET /mcp/models carries each model's promptMax…" (first run, `51d6569` / `f677aac`) |
| split body uses `promptMax − suffix`, falls back to no `charsPerScene` | "sceneCharsFor and buildLazySplitBody…" (2000 → 1815, 10 000 → 9815, 800 → 615; the popup's 185 and 40–52 000 equal the server's; twelve non-limits → no size, and a body built from one has no `charsPerScene` key at all; every finished prompt ≤ the limit); "accountModels and promptMaxFor…"; and the popup-driven "a plan is sized by the chosen model's prompt limit…" (exact `/split-lazy` bodies for a model with a limit, without one, `auto`, and logged out → 401) |
| a long text with a large cap makes fewer, fuller scenes than with 240 | popup: same test — 6 058 characters: 20 scenes (cut off) at 240 vs 4 scenes of 1999/1994/1994/782 characters for a 2 000-character model, 1 scene for 10 000; server (`lazy-split.test.ts`): "brief 022, a larger cap makes fewer, fuller scenes of the same text…" |
| tiny tail scenes merge | server: "brief 022, chunkText fills a chunk before the next one opens…" (a short tail joins the sentence before it; a closing line joins the last scene when it fits and only then) |
| duration stays 5 s | popup test: `#duration` is `5` and the `/quote` body for the sized plan is `durationSec: 5` per scene; `app.html` test: the field's default is still `value="5"` |
| 20-scene truncation reports | popup test: 16 158 characters for an 800-character model → `charsPerScene: 615`, 20 scenes kept, status = the sized note + 「一次最多 20 段…」; the pre-existing "popup, a long text: the plan stops at 20 scenes…" still holds at 240 |

## EXPECTED vs SAW

Nothing is red. Where what was built differs from the brief to the letter:

- **`auto` → the default's limit.** EXPECTED (brief): `auto` uses "the default's" `promptMax`.
  SAW: the server's default *is* `auto` (`{default: "auto"}`); Higgsfield picks the model, so
  no one limit exists to read. BUILT: `auto` uses the smallest `promptMax` any listed model
  reports (or that of a list entry named `auto`, if the list ever has one). Consequence the
  owner should know: one 800-character model in the account's list makes every `auto` plan
  615-character scenes. Recorded in `docs/decisions.md` for the owner to confirm or overturn.
- **`promptMax − LAZY_SHOT_SUFFIX.length`.** EXPECTED: subtract the suffix (183). SAW: the
  server joins text and suffix with a blank line, so that leaves a full prompt at 2002 of
  2000 (pinned by a server test and an extension test). BUILT: subtract
  `LAZY_PROMPT_OVERHEAD` = 185.
- **`refreshTools()` remembers the limit.** EXPECTED: the limit is remembered when the
  settings load the model list. BUILT: that, and one `GET /mcp/models` before each
  `POST /split-lazy` — otherwise a plan made without opening the settings would never be
  sized. Brief 022b names this call as intentional. The server answers it from its 5-minute
  cache, so it is not an extra call to Higgsfield per plan.
- **Optional host permissions.** EXPECTED: "request the optional host permission for that
  tab's origin". SAW: the manifest listed only `http://*/*` as optional, so an `https://` page
  could not be requested. BUILT: `https://*/*` added to `optional_host_permissions`.
  `host_permissions` (what is granted up front) is unchanged.
- **Gate 1 says 454 tests at `084f357`.** SAW at the start of this run: 459 tests, 450 pass,
  9 fail (the two commits of the first run had added 5). Now 466 / 466.

## Existing assertions changed

Nine tests were red at the start of this run; each was updated to the intended behaviour, none
deleted. Every removed assertion has a replacement that pins the new value at least as tightly.

| Test | Was | Now |
|---|---|---|
| the manifest grants only this machine up front… | optional hosts `["http://*/*"]`; permissions `storage, activeTab, scripting`; no `background` | optional hosts + `https://*/*`; permissions + `sidePanel`, `tabs`; `background` is exactly `{service_worker: "background.js"}` |
| popup, fresh install: one path… | after the click: `/split-lazy`, `/auth/status` | `GET /mcp/models` first, then the same two; the split body is still exactly `{text, maxScenes: 21}` |
| popup, a saved comfy provider is ignored… | exact request sequence | the same sequence with `GET /mcp/models` before `POST /split-lazy` |
| the settings have no 分鏡方式 selector… | source: `splitLazy(serverUrl(), buildLazySplitBody(text))` | source: `planPromptMax()` → `buildLazySplitBody(text, promptMax)` → `splitLazy(serverUrl(), body)`, and one call site of `buildLazySplitBody` |
| popup, a long text: the plan stops at 20 scenes… | scene 20 `startsWith("第20幕。")` | scenes 1 and 20 by exact value, the whole plan equal to the server chunker's, and 第22幕 in no scene. (Fill-to-cap moved the short heading sentences: see "Follow-ups".) |
| the settings have a Higgsfield 帳號 block… | permissions `storage, activeTab, scripting` | + `sidePanel`, `tabs` |
| brief 020, the manifest: the action still opens popup.html… (renamed "brief 022, the manifest: the icon opens the side panel…") | `action` = `{default_popup: "popup.html"}`; no `background` | `action` = `{default_title: "ViVid"}`, no `default_popup`, `popup.html` nowhere in the manifest; `side_panel`, `background`, permissions exact; the launcher file still there |
| brief 020, the full page grabs from the tab the launcher was opened on… (renamed "…(a fallback since brief 022)…") | source: the one `chrome.tabs.query` is inside `startLauncher` | the behaviour assertions unchanged; source: the one `chrome.tabs.query` is inside `findPageTab`, the launcher notes the tab through it, and `grabTabId` tries the active tab before the noted one |
| brief 020, popup: logged in, the confirm step shows 預計 X credits… | after the click: `/split-lazy`, `/auth/status`, `/quote`, `/credits` | `GET /mcp/models` first, then the same four, bodies unchanged |

## What changed

In this run (`73ad2e3` and the docs commit):

- `apps/extension/manifest.json` — `side_panel`, `background.service_worker`, `sidePanel` +
  `tabs`, `https://*/*` optional, `action` without a popup.
- `apps/extension/background.js` (new) — `setPanelBehavior({openPanelOnActionClick: true})`
  on start, install and browser start; guarded so a Chrome without `chrome.sidePanel` does not
  kill the worker (the test was red against the unguarded version:
  `TypeError: Cannot read properties of undefined (reading 'setPanelBehavior')`).
- `apps/extension/app.html` — one `@media (max-width: 480px)` block, `min-width: 0` on
  flexible row children, `overflow-wrap: anywhere` on the body; the note under 抓取 and the
  分鏡 note say what is now true. No id added, removed or renamed.
- `apps/extension/api.js` — `LAZY_CHARS_PER_SCENE_RANGE`, `LAZY_PROMPT_OVERHEAD`,
  `sceneCharsFor`, `buildLazySplitBody(text, promptMax)`, `accountModels` keeps `promptMax`,
  `promptMaxFor`, `pageTarget`.
- `apps/extension/popup.js` — `findPageTab` / `followPageTab` / `grabTabId`, `allowHost`
  (the server-host request generalised), `planPromptMax`, the model note and the plan status
  line naming the limit.
- `apps/extension/test/api.test.js` — the nine updates above; the stub `chrome` gained
  `permissions`, `tabs.onActivated` / `onUpdated` and a changeable active tab; seven new tests.

From the first run, already committed: `51d6569` (`promptMax` in the provider), `f677aac`
(fill-to-cap chunker, 52 000 ceiling, `LAZY_PROMPT_OVERHEAD`, `promptMax` on `/mcp/models`).

## Unverifiable here

- **The live prompt cap of each Higgsfield model.** No `models_explore` call was made. The
  parser reads `parameters[]` → the entry named `prompt` → `max`, as the brief describes the
  live schema; whether every real model reports it there, in characters, is unconfirmed. If
  a model reports nothing, the plan silently stays at 240 a scene — look at the note under
  the model select (it names the limit when one was read) to tell which case you are in.
- **Whether Higgsfield counts the cap in the units this code counts.** Scene length is
  JavaScript string length (UTF-16 units). If Higgsfield counts bytes or tokens, a full
  Chinese scene could still be refused.
- **A real side-panel click.** Not opened in any browser. Unconfirmed: that the icon opens
  the panel; that `chrome.permissions.request` is accepted as a user gesture from a click
  inside the panel (the code calls it before any other `await` in the click for this reason);
  that Chrome's prompt appears and its grant lets `executeScript` run; the layout at panel
  width (the CSS is pinned as text, never rendered); that `tabs.onUpdated` fires as assumed.
- **Chrome older than 114** has no side panel: the worker stays alive but the icon then does
  nothing. No `minimum_chrome_version` was added (not in the brief).
- **What the first run did on the network.** It ended without a report. Its two commits and
  its working tree contain no key and no live URL beyond the existing defaults, and its test
  files carry the fetch guards — but whether it ran anything else is not something this run
  can see.
- **The plan sizes on screen (gate 3, "a plan shows the new scene sizes")** — covered by the
  popup-driven test with the server's real chunker, not by a browser.

## Follow-ups (not done — outside this brief)

- **A heading can end the scene before it.** Filling a scene before the next opens means a
  short opening sentence of the next paragraph (`第2幕。`, a chapter title) joins the scene it
  fits into, and its own paragraph starts the next scene without it. That is the frozen
  "merge adjacent pieces while they fit" rule working as written, and it is what the changed
  long-text test now pins; if the owner would rather a heading stay with its paragraph, the
  chunker needs a rule for it (server, with its own tests).
- **`auto` and a small-limit model** — see EXPECTED vs SAW. An alternative is to size `auto`
  by nothing (240) or to ask the owner for a default model; it is the owner's call.
- **Text past 20 scenes** still needs a second paste; automatic multi-batch was excluded.
- **`activeTab`** is still in the manifest and unused by the panel; it can go when the
  launcher code does.
- **`popup.html` and `startLauncher`** are dead in the product (kept on the brief's order).
- **The account note in the settings** still says 「登入會在新分頁開啟…」 and 「每次最多 12 段」 —
  both still true — but several notes were written for a wide page and read long in a narrow
  panel; a copy pass would help.
- **`minimum_chrome_version: "114"`** would make the side-panel requirement explicit.

## Dead ends

- None abandoned in this run. Two of my own new assertions were wrong on their first run and
  were corrected against the code and the committed page, not the other way round: the input
  count (I wrote 7; v15 has 6 and so does this) and the wiring of ⚙ (it toggles the view, not
  only opens it). No gate needed a second fix attempt.

## Commands run

    node --test packages/providers apps/server apps/extension      # start: 459 tests, 9 fail; end: 466 pass
    node --test apps/extension                                     # while editing
    node --test --test-name-pattern="brief 022, background.js" apps/extension   # red against the unguarded worker, green after
    node --check apps/extension/background.js
    node /tmp/vivid-num.mjs      # a throwaway outside the repo: scene counts from the server's own lazySplit, for the test's expected values
    git status / diff / log / show / add / commit                  # no push, no branch, no history rewrite

No server was started, no browser was opened, no request left the machine.

## Files touched

- `apps/extension/manifest.json`, `apps/extension/background.js` (new),
  `apps/extension/app.html`, `apps/extension/api.js`, `apps/extension/popup.js`
- `apps/extension/test/api.test.js`
- `README.md`, `docs/decisions.md`, `docs/briefs/022-side-panel-fuller-scenes-report.md` (new)

Not touched: `package.json`, `packages/providers`, `apps/server` (finished in the first run),
`popup.html`, `grab.js`, the other briefs, the untracked dev scripts, the kit, the Pages branch.

## Commits

On `main`, authored `Bo Lin <bo@nissology.ai>`, not pushed:

- `51d6569` providers: higgsfield-mcp models carry promptMax from models_explore parameters *(first run)*
- `f677aac` server: lazy scenes fill the cap; /mcp/models exposes promptMax *(first run)*
- `73ad2e3` extension: side panel beside the page; scenes sized by the model's prompt limit
- the commit that adds this report, the README and the decisions entry
  (`docs: brief 022 report, README, decisions`)
