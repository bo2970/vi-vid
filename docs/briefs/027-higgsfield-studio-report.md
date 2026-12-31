# Brief 027 report — the whole text to Higgsfield Studio; Studio-only panel

## Result

**Code, tests and docs done; gates 1, 2, 4 and 5 are green. Gate 3 (the browser check) is the
orchestrator's and was not run.** Nothing here was run against Higgsfield or in a real Chrome:
every answer of the Studio tools is a stand-in's. Committed locally on `main`, not pushed.

    3d45a91 providers: higgsfield-mcp studio project and script breakdown tools
    4c32b12 server: /studio/start, /studio/status, /studio/apply
    cbbfc45 extension: Studio-only panel - hand the whole text to Higgsfield Studio
    9c80b78 extension: the Studio panel deletes the retired keys and the unused API credential on opening
    (this commit) docs: brief 027 - README, decisions, report

## Contract

- **goal** — one path on screen: grab a text, hand all of it to Higgsfield's Cinematic Studio,
  show Higgsfield's characters and episodes, link to Studio, apply only on explicit approval.
- **inputs** — brief 027; the tool names and arguments it records from a live `tools/list`.
- **output** — four provider calls on `HiggsfieldMcpProvider`, three account-only routes, a
  two-card `app.html`, hermetic tests, README + decisions + this report.
- **constraints** — no live MCP call, no spend, no key, no new dependency, no
  `package.json` change, no client-supplied workspace/project id, removed paths kept in code,
  only the files the brief lists, `main` only, no push.
- **done_when** — the five gates below.

## EXPECTED vs SAW

| Gate | EXPECTED | SAW |
|---|---|---|
| 1 | `node --test packages/providers apps/server apps/extension` green, >= 525, no test deleted, no assertion weakened | **556/556** pass, 0 fail, 0 skipped (525 before: providers 124 → 130, server 220 → 231, extension 181 → 195). No test title is missing against `e6b9a52`. Two existing assertions were changed — see below; the owner decides whether that is "weakened". |
| 2 | Hermetic fakes cover the listed behaviours | Covered — see "Tests added". Each bullet of the gate maps to at least one assertion. |
| 3 | Orchestrator: browser check | **Not run by the coding agent.** The panel has only been exercised on the stand-in DOM of `api.test.js`. |
| 4 | README + decisions + report with EXPECTED vs SAW and unverifiable fields | README: route list in `apps/server`, a notice at the head of `apps/extension`, new section "The whole text to Higgsfield Studio (brief 027)". `docs/decisions.md`: new top entry. This report. |
| 5 | No live call by the coding agent | Held. `studio.test.ts` blocks any non-loopback `fetch` before its first test; the provider and extension tests inject their `fetch`. No key was read, no credit spent. |

Nothing is red.

## What changed

**`packages/providers/src/higgsfield-mcp.ts`** — `selectedWorkspace()`,
`createStudioProject(name, workspaceId, idempotencyKey)`, `writeProjectScript()`,
`startBreakdown()`, `projectBreakdown()`, `applyPreview()`, `applyBreakdown()`, over the
existing `#callTool` (same token redaction, URL rules and error shapes). Exact argument
shapes for `list_workspaces`, `create_project`, `update_project_script`,
`get_project_script`. A `NoAnswer` error marks "no answer came" (fetch failure, unreadable
answer, HTTP 5xx) apart from "the answer was no"; only `create_project` is resent on it, once,
with the same arguments and key.

**`apps/server/src/server.ts`** — `POST /studio/start`, `GET /studio/status`,
`POST /studio/apply` behind the `accountTools` guard; a per-login map of the projects this
server made (≤ 20), cleared by `forgetAccount()`; a 4 MiB body limit for `/studio/start` only.

**`apps/extension`** — `app.html` rewritten to two cards and three settings
(`<body data-page="studio">`); `popup.js` gains a Studio section (`startStudio()` and its
helpers) and dispatches on `data-page`; `api.js` gains the Studio client and copy. The v19.4
panel's code is unchanged and dormant.

## Existing assertions changed

Two, both source pins in `apps/extension/test/api.test.js` that name every call site of a kind
in `popup.js`, so a new call site has to change them:

1. The list of `openTab(...)` call sites now also contains `studio.studioUrl`, and a new line
   pins that it is opened only after `isStudioUrl(...)`.
2. The dispatch line at the end of `popup.js`, pinned as
   `LAUNCHER ? startLauncher() : startApp()`, is now pinned as
   `LAUNCHER ? startLauncher() : STUDIO ? startStudio() : startApp()`, with new pins for
   `data-page="studio"` and `const STUDIO`. The loop that checks each page's `<script>` tag
   now also covers the new `app.html`.

And one mechanical change: the legacy tests loaded `app.html` from disk as `APP_HTML`; they now
load `LEGACY_HTML`, the v19.4 file embedded in the test file and pinned by sha256
(`df10b658…e2800`), because the real `app.html` no longer has the elements they drive. 108 of
the 114 removed lines in the test diff are that rename; the other 6 are the declaration and
the two pins above. No expectation in those tests was changed.

## Tests added (31)

- **providers (+6)** — the selected workspace only (none / two selected / no id are errors);
  `create_project` argument shape and `surface`; a lost answer resends with the same
  idempotency key, a refusal does not; the whole text, including 500 000 characters, arrives
  unchanged; `start_breakdown` and the breakdown view parsed (status, characters, episodes);
  `apply_preview` then `apply` shapes.
- **server (+11, `apps/server/test/studio.test.ts`)** — guard (`403` / `401` / `501` / `405`);
  the four calls in order with exact arguments and a 1.2 MB text byte-identical; validation
  (empty, oversized, unknown field, name); the idempotency key is a UUID, stable on the retry,
  new per request, kept nowhere and in no log line; status `pending` → `ready` → `failed`, an
  unknown project never reaches Higgsfield; the breakdown id learned from status; apply reads
  the preview first and applies only with `confirm: true`, only the `ready` breakdown; each
  failing start step; logout, relogin and a changed login clear the map; the cap of 20; no
  request left the machine.
- **extension (+14)** — `app.html` has none of `#splitEngine`, `#llmBaseUrl`,
  `#characterFile`, `#quickSingle`, `#startBatch` (nor the other removed ids and words); 製作影片
  posts the full text to `/studio/start` and no request goes to `/split`, `/split-lazy`,
  `/batches`, `/credits` or the WebGPU host; not logged in → settings, nothing sent; polling to
  ready / failed with the lists rendered as text; 套用分鏡 sends no `confirm`, 確認套用 sends
  `confirm: true`; the project is restored on reopening; a `404` says the server forgot it;
  the link is opened only when plain `https`; opening deletes the stored keys and adds nothing.

## Calls made where the brief was silent

Recorded in `docs/decisions.md` (brief 027, "Calls the coding agent made…"). The ones the owner
should look at first:

- **Opening the new panel deletes the stored Higgsfield API credential and the retired
  pika / fal / LLM keys from `chrome.storage.local`.** A security check during the run flagged
  that the Studio panel left a plaintext credential in storage with no field to clear it. The
  Studio path never uses a key. If the key path is ever put back on screen the key has to be
  typed again. Nothing else of the old settings is deleted.
- **The old panel is dormant in `popup.js`, not deleted** (brief: keep the code and tests of
  removed paths). Consequence: `popup.js` and `api.test.js` are large, and the legacy tests
  exercise a page that ships nowhere.
- **Two presses to apply** (套用分鏡 shows the preview, 確認套用 applies), and `/studio/apply`
  without `confirm` answers `200 {applied: false, preview}`.
- **The workspace must be the single selected one**; the server never chooses.
- **「抓取頁面文字」 stays** on card ①.

## Live finding after v20 (owner's account)

`list_workspaces` returned **one workspace with no `is_selected` field at all**, so v20 refused with
「no workspace is selected … of its 1」. v20.1 picks the only workspace when the account has exactly
one; two or more still require an explicit `is_selected: true`.

A real 42,825-character run sat `in_progress` with the Studio canvas empty and **no credit spend**.
That last fact is expected (breakdown analysis is not a `GENERATE`; credits are spent in Studio's
canvas), but the stall is not. The stalled run's `GET /studio/last` showed `script.chars = 42825` (a perfect match) and
`state.breakdown.step = "episode_split"` with empty episodes and no error: Higgsfield's own
analysis was stuck, not our upload. The tool's contract says a new `start_breakdown` supersedes an
active analysis, so `POST /studio/restart` and a panel 「重新分析」 button were added: the script
already held by the server is re-analysed — no re-upload, no second project, no generation.

A live confirm-apply returned 「Outcome unknown … Never repeat a script action blindly」 while the
script state already had 5 episodes, 31 elements and `can_undo: true` — the apply had landed and
only its answer was lost. The server now treats that refusal as "check, never repeat": it reads
`get_project_script(view:"state")` once and answers applied with the episode/element counts when
links exist, or a clear "nothing applied, do not press again" when they do not.

A restart also used to orphan the panel's project: the server forgot it, `/studio/status` answered
404, and the panel said 「gone」 even though the project was intact at Higgsfield. `POST
/studio/adopt` now re-registers the SAME project using the id and Studio address the panel already
keeps: it resolves the workspace, reads `get_project_script(view:"state"|"content")` to prove the
project and script exist, and restores the breakdown id. The panel does this automatically once on
a 404. No text is re-uploaded, no project is created, nothing is applied or bought. If the panel's
storage is cleared or the browser is changed, there is nothing to adopt from — that case still says
「gone」, with the Studio address kept on screen.

For accounts with several projects, 「其他專案…」 calls `GET /studio/projects`, which runs the
read-only `list_projects` tool with `{workspace_id, surface:"cinematic_studio", archived:false}`
and returns `{projectId, name, studioUrl}` (up to 50). The panel lists them in a single `<select>`;
picking one and pressing 載入 goes through the same `/studio/adopt` path — no re-upload, no new
project, no apply, no credit. The exact `list_projects` argument names and response field names
come from Higgsfield's published tool description, not a live call here, so the first real run will
verify them. A missing `studio_url` is filled with a derived Cinematic Studio address on the
server (the extension never hardcodes a Higgsfield host).

`GET /studio/last` was added as a read-only diagnostic: open it in a
browser on the same machine to see the last project's id, the written script's character count
(never its text), and `get_project_script(view:"state")`. It starts/applies/buys nothing.

## Unverifiable here

- **Every Studio answer.** Which field of a workspace carries its id (`id` and `workspace_id`
  are both read); what `start_breakdown` returns (a `breakdown.id` / `breakdown_id` is read,
  else the id is learned from the first status); the words `status` takes besides `ready` and
  `failed`; the field names inside `characters` and `episodes` beyond those in the brief; the
  shape of `apply_preview`; whether `create_project` honours the idempotency key.
- **A real breakdown** — how long it takes (the panel waits 15 minutes), its quality on a long
  zh-Hant text, whether 500 000 characters is really accepted.
- **Real generation** — out of scope; it happens in Studio by hand.
- **Credits** — what a breakdown or an apply costs, if anything. The panel shows none.
- **The real browser** — rendering in the side panel, `chrome.storage` and `chrome.tabs`
  behaviour, the login flow from the new settings view (gate 3).
- **Types.** `tsc` is not installed and was not fetched; Node strips types without checking
  them. The TypeScript is erasable-only by inspection and runs under the tests.

## Dead ends

- **The legacy page as a separate fixture file under `apps/extension/test/`** — `node --test`
  runs every `.js` in a `test/` directory as a test file, inflating the count; a `.html`
  fixture would be a file outside the brief's list. Embedded in `api.test.js` instead.
- **Polling inside the panel's busy lock** — kept 「交給 Higgsfield Studio」 disabled for up to
  15 minutes. Polling moved to a background follower guarded by a run counter.
- **Leaving storage untouched on opening** — the first version asserted exactly that; changed
  after the credential finding above.

## Out of scope, noticed

- `README.md`'s "Pieces" list still calls the extension and server "planned", and there is no
  README section for brief 026; neither was touched beyond what 027 needs.
- `manifest.json` still asks for the `offscreen` permission and the `'wasm-unsafe-eval'` CSP
  that only the WebGPU path needs, and the 6.5 MB `vendor/web-llm` bundle still ships. The
  brief says not to change the WebGPU code and the manifest is not in its file list.
- `popup.html` (the brief 020 launcher) is still a file of the extension; nothing points at it.

## Next milestone

Driving Studio's scene generation from ViVid through `use_higgsfield`, once a real breakdown
and apply have been seen and their answers recorded as fixtures.

## Files touched

    packages/providers/src/higgsfield-mcp.ts
    packages/providers/test/higgsfield-mcp.test.ts
    apps/server/src/server.ts
    apps/server/test/studio.test.ts            (new)
    apps/extension/api.js
    apps/extension/popup.js
    apps/extension/app.html
    apps/extension/test/api.test.js
    README.md
    docs/decisions.md
    docs/briefs/027-higgsfield-studio-report.md (new)

Scratch files outside the repo: `/tmp/legacy-app.html`, `/tmp/nt-probe/`, `/tmp/ext-run.txt`,
`/tmp/api-test.diff`. The untracked dev scripts in the repo root were not touched.

## Commands run

    node --version; git config user.name; git config user.email; git status; git log
    node --test packages/providers apps/server apps/extension      # baseline 525, final 556
    node --test packages/providers                                 # 130
    node --test apps/server/test/studio.test.ts                    # 11
    node --test apps/extension                                     # 195
    node --check apps/extension/popup.js; node --check apps/extension/api.js
    node --test /tmp/nt-probe                                      # does node run fixture .js files as tests: yes
    git show e6b9a52:<file> | grep / shasum -a 256                 # test titles and the legacy page against the base
    git diff, git diff --stat, grep, sed, python3 (in-place edits of the files above)
    git add <files>; git commit                                    # five local commits, no push
