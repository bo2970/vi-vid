# Brief 029 report — a loaded project: one-click render reuses it

## Result

**Not blocked. Code, tests, the real-Chrome stub smoke and the docs are done; gates 1–4 are
green.** Load a project in 進階 (其他專案… → 載入這個專案), press 「一鍵產出影片」: the panel makes no
`/studio/start` call and sends no text; the server applies the project's breakdown unless
Higgsfield's state shows it applied already, and generates its clips into the project's folder,
once.

**One thing to decide, and one thing nobody has seen:**

1. **"Loaded" is narrower here than the brief's wording.** A project is loaded when the owner
   picked it in the picker; it stays loaded across a reopened panel and a restarted server. A
   project the panel merely *remembers* from an earlier press — including one re-adopted after
   a restart — is **not** loaded: the press hands the text over, as in brief 028. The brief says
   "loaded (via the picker in 進階, or auto-adopted after a server restart)" and "if a held
   project …". Why not literally, and what the other reading costs, is under "Calls made",
   first item. **Owner's or orchestrator's call.**
2. **Nothing was run against Higgsfield.** Whether a real `list_projects` entry carries
   `default_folder_id` is still only the published description's word (the brief's exit
   condition). No live call was allowed, so it could not be checked. If the field is not there,
   nothing is guessed: the loaded project has no folder and its render answers `409`. How to
   see it in one request is under "Unverified".

Committed locally on `main`, not pushed:

    15f3180 providers: higgsfield-mcp keeps the folder list_projects names for a project
    3722650 server: a loaded Studio project keeps its folder and is not applied twice
    3a6fae5 extension: one click renders a loaded Studio project
    c86a412 server: the folder handed to /studio/adopt is the last resort
    (this commit) docs: brief 029 - README, decisions, report

Base was `25fba73` (the brief's own commit, on top of the `08da499` the brief names). The first
three were each run on their own in a scratch copy (`git archive`): 584, 590, 596 passing.

## Contract

- **goal** — a Studio project that was loaded is what 「一鍵產出影片」 renders: no new project, no
  text uploaded again, no second apply, no second batch.
- **inputs** — brief 029; the picker, `/studio/adopt`, `/studio/apply`, `/studio/render` and
  `oneClickVideo()` as brief 028 left them; `~/.hermes/cache/scratch/verify-one-click-028.py`.
- **output** — `defaultFolderId` from the provider's list through the panel to the project
  record; the one-click chain for a loaded project; hermetic tests; a real-Chrome stub smoke;
  README + decisions + this report.
- **constraints** — `main` only, no push, no history rewrite, no new dependency, `types.ts`
  untouched, only the files the brief lists, no live MCP call, no credential.
- **done_when** — the four gates below.

## EXPECTED vs SAW

| Gate | EXPECTED | SAW |
|---|---|---|
| 1 | `node --test packages/providers apps/server apps/extension` green, count >= 583; no test deleted, no assertion weakened without listing it | **597/597** pass, 0 fail, 0 skipped (583 before: providers 137 → 138, server 243 → 250, extension 203 → 209). No test title is missing against `25fba73`. Existing assertions that changed are listed below: each was extended, none loosened. |
| 2 | Hermetic tests for the seven listed behaviours | Covered — each clause mapped under "Gate 2, clause by clause". The panel tests were also checked by breaking the code: with the press ignoring `loaded`, 4 of them fail; with the picker dropping the folder, 1 fails. |
| 3 | A real-Chrome stub smoke against the extension, EXPECTED vs SAW recorded | Run in Chrome for Testing with the unpacked extension and a stubbed server: **19/19 checks pass** on the final code. The first complete run was 17/19 and found two real defects, both fixed — see "The real-Chrome smoke". |
| 4 | README + decisions + report: what is verified with stubs, what still needs a live account | README: the route list, a notice at the head of `apps/extension`, two corrections in the 028 section, new section "A loaded project: the same button renders it (brief 029)". `docs/decisions.md`: new top entry. This report. |

Nothing is red.

## Gate 2, clause by clause

| Clause | Where |
|---|---|
| picker keeps `default_folder_id` | `higgsfield-mcp.test.ts` "studioProjects keeps the folder list_projects names…" (an id is kept; missing, empty, a number, an object, not-an-id → `""`; the call and its arguments unchanged). `studio.test.ts` "GET /studio/projects". `api.test.js` "the client of a loaded project" and "the picker keeps the folder" — the adopt body is `{projectId, studioUrl, defaultFolderId}` |
| adopt stores it | `studio.test.ts` "POST /studio/adopt takes the folder the picker read…" — the batch's `folder_id` is the one handed to adopt; "…still registers only what Higgsfield knows for the login" — `400` for a folder that is not a plain id, `404` for a project Higgsfield does not answer for, `409` when the login changes on the way, and nothing registered in any of them |
| one click with a held project makes **no** `/studio/start` call and posts no text | `api.test.js` "一鍵產出影片 with a loaded project" — asked: `GET /auth/status`, `GET /studio/status`, `POST /studio/apply`, `POST /studio/render`; no request to `/studio/start`, no body with a `text` field or a word of the chapter; also with ① empty. `studio.test.ts` "the whole chain of one press on a loaded project" — the exact tool order, no `create_project`, no `write` |
| one click with no held project still posts the whole text once | `api.test.js` "with no project loaded the press is the press of before" — a panel that only remembers a project, after 改用上面的文字, after a hand-over in 進階: one `/studio/start`, `body.text ===` the text of ①. The brief 028 press test is unchanged and green |
| a held project with an unready breakdown is reported, not replaced | `api.test.js` "a loaded project that cannot be rendered is reported, not replaced" — still working, failed, cannot be taken back, another server: each line names 進階 and says no project was made and no text sent; no `/studio/start`, `/studio/apply` or `/studio/render`; once ready, the same press renders it |
| render on a loaded project uses the stored folder id | `studio.test.ts` "POST /studio/adopt takes the folder…", "whose word the folder is" (create_project's answer, else the state's, else the one handed to adopt), and the `409` when none is known |
| a repeat press returns the existing render | `studio.test.ts` — `200`, `resumed: true`, the same clips, one `generate_video_batch`, also after the project is adopted again three ways; one `apply` in all. `api.test.js` — the second press asks the server and shows what it holds, and the last line says so |

## What changed

**`packages/providers/src/higgsfield-mcp.ts`** — `studioProjects()` returns `defaultFolderId`
per project: the entry's `default_folder_id` when it is a plain id, else `""`. No other field is
taken for it. The `list_projects` call and its arguments are untouched.

**`apps/server/src/server.ts`**

- `POST /studio/adopt` takes `defaultFolderId` (a plain id; `400` otherwise) and keeps it on the
  project as `listedFolderId`.
- `POST /studio/render` picks the folder in this order: what `create_project` answered, what
  Higgsfield's state names, what adopt was handed. None → `409` as before; its message now says
  where a folder comes from.
- Adopting a project the server already holds keeps the record — its `create_project` folder
  and its render. Before, the record was replaced and the render lost with it.
- A project taken back through adopt is marked `adopted`; for it, a confirmed `/studio/apply`
  reads Higgsfield's state first and, when it shows an apply, sends nothing:
  `{applied: true, already: true, verified: "state", episodes, elements, preview: {}, studioUrl}`.
  Projects the server made itself are applied exactly as before.
- Adopt answers `409` when the login changes while it reads, and loaded projects count toward
  the 20 held per login.

**`apps/extension`**

- `api.js` — `studioProjects` keeps `defaultFolderId`; `studioAdopt` sends it only when it is a
  plain id; `studioApply` passes on `already`, `studioRender` passes on `resumed`; the lines for
  a loaded project (`load` stage, `describeLoadedNote`, `describeLoadedProblem`, …).
- `popup.js` — the picker marks the project loaded and keeps its folder id; `oneClickVideo()`
  branches before stage 1: a loaded project is looked at once (`loadedBreakdown()`) and the
  chain goes on from the apply; `unloadStudioProject()`; a restarted server gets the folder
  back with the re-adopt.
- `app.html` — `#loadedNote` above the button (hidden until a project is loaded; it then stands
  in for `#oneClickNote`), `#unloadProject` 「改用上面的文字」 in 進階 beside the picker, and two
  notes reworded. Outside 進階 there is still exactly one button.

## The real-Chrome smoke

`~/.hermes/cache/scratch/verify-loaded-project-029.py` (not in the repo), from the 028 script:
Chrome for Testing, the unpacked extension, `app.html` opened as a page, the ViVid server
answered by Playwright's router. Every request that was not the stub's would have been aborted
and listed; there was none. Run with
`uv run --offline --no-project --with playwright==1.65.0 python verify-loaded-project-029.py`.

| # | Step | EXPECTED | SAW (final run) |
|---|---|---|---|
| 0 | the panel opens | one button outside 進階, no loaded note, 進階 closed | as expected |
| 1 | 其他專案… → 載入這個專案 | adopt body `{projectId, studioUrl, defaultFolderId}`; only reads asked; the note names the project; storage has `loaded: true` and the folder id | as expected (4 checks) |
| 2 | 一鍵產出影片 | `auth/status`, `studio/status`, `apply`, `render`, then the poll; 0 starts, 0 bodies with text, 1 apply, 1 batch; first line `1/5 使用已載入的專案「第二章 夜雨」…`; the clip plays and links | as expected (5 checks) |
| 3 | the same button again | same four requests; still 0 starts, 1 apply, 1 batch; last line `5/5 完成（分鏡已經套用過，沒有再套用一次；沿用已經開始的影片，沒有再產出一次；1 支影片：1 支完成）` | as expected (3 checks) |
| 4 | the breakdown is `episode_split` | `1/5 使用已載入的專案 失敗：這個專案的分鏡還沒整理好…`, naming 進階 and 重新分析; nothing started, sent, applied or generated | as expected (2 checks) |
| 5 | 改用上面的文字, then the button | no request for letting go; then `/studio/start` once with the whole text | as expected (2 checks) |
| — | nothing left the stub; no page error | `[]`, `[]` | `[]`, `[]` |

**What the first complete run showed (17/19), and what was done:**

- EXPECTED a line `3/5 套用：…已經套用過…` on the repeat press. SAW none. The line was written
  and replaced in the same tick, so Chrome never painted it; the Node test saw it only because
  it records every assignment. Fixed: what was not done again is now part of the lines that
  stay (4/5 and 5/5).
- EXPECTED `「第二章 夜雨」` in the first line. SAW the name with its full-width space, while the
  note above the button showed it normalised. Fixed: one helper shows the name the same in
  every line.

Screenshots: `~/.hermes/cache/scratch/vivid-loaded-project-029{,-loaded,-repeat,-unready}.png`.

## Existing assertions changed

None was removed or loosened; each expected value was extended to the new truth.

1. `higgsfield-mcp.test.ts`, "studioProjects: picker reads ids/names…": both expected entries
   gain `defaultFolderId` (`"folder-one"`, `""`); the fake's first entry gains
   `default_folder_id`.
2. `studio.test.ts`, "GET /studio/projects": the same two additions.
3. `api.test.js`, "app.html is the Studio panel" — six pins, all for the two new elements:
   `PANEL_IDS` (+`loadedNote`, +`unloadProject`); the ids the v19.4 page did not have (+2); the
   button list (+`unloadProject` 「改用上面的文字」) and its count 16 → 17; the ids outside the fold
   (+`loadedNote`); the ids inside it (+`unloadProject`); the labels that must be in 進階 (+1).
   New beside them: outside the fold the only button is still `oneClick`.

Test fakes: `studio.test.ts`'s Higgsfield gained a `duringState` hook (its `view: "state"`
answer is otherwise unchanged). The panel's stub server was not changed.

## Calls made where the brief was silent — or differ from its wording

All recorded in `docs/decisions.md` (brief 029).

- **"Loaded" = picked in the picker; a remembered project is not loaded.** The panel stores the
  project of every press and never forgets it. Read literally ("if a held project has a
  breakdown and is still known to the server, skip `/studio/start`"), only the first press ever
  would send a text: the next chapter's press would render the previous chapter's project, and
  after a server restart — when the server has forgotten the render — it would spend again on
  yesterday's project while the new text was never sent. The brief 028 test "the panel
  reopened…" also pins that a press on a remembered, server-known project starts a new one.
  So a remembered project re-adopted after a restart is not loaded; a *picked* project
  re-adopted after a restart is, and gets its folder back.
  **Cost of the other reading:** one line in `watchStudio()`'s adopt branch (`studio.loaded =
  true`). But the panel never learns the folder of a project it made (`/studio/start` does not
  answer it), so such a press would end in the `409` unless Higgsfield's state names the folder.
- **A way back: 「改用上面的文字」 in 進階**, visible only while a project is loaded. One new
  control, not top-level.
- **The note above the button is replaced while a project is loaded**, not added to.
- **An unready breakdown is looked at once**; the press stops and says so. It does not wait.
- **No apply twice is the server's rule, read from Higgsfield's state**, for adopted projects.
- **Adopt keeps an existing record** (folder, render).
- **The folder handed to adopt is the last resort** (commit `c86a412`). The automated security
  review of the server change flagged that the route stored a caller-supplied folder id. It is
  now never used in place of `create_project`'s answer, and Higgsfield's state wins over it.
  Not done: reading `list_projects` again inside adopt to check it — the brief specifies the
  field is accepted and stored; the caller has already passed the account guard and can spend
  through `/studio/render` anyway; and a project that has moved off the list's first page would
  lose its folder. If the orchestrator wants the lookup instead, it is a contained change.
- **`/studio/start`'s answer was not changed** (no `defaultFolderId` added to it).

## Unverified (everything live)

- **`default_folder_id` in a real `list_projects` entry** — the brief's exit condition. To see
  it without spending anything: log in, then open
  `http://127.0.0.1:8787/studio/projects`. Each project shows `defaultFolderId`: an id, or
  `""`. All `""` → that is the blocked case; the render's `409` is then expected, and the
  remaining hope is that `view: "state"` names the folder (the server already uses it).
- **The id's form.** The panel and the server take letters, digits and `. _ : -`, up to 128
  characters. A UUID passes. Anything else is dropped, and the render ends in the `409`.
- **`generate_video_batch` into the folder of an existing project**, for an account's older
  projects — not seen.
- **What Higgsfield's state shows for a project applied in Studio itself** (links with
  episodes / elements / `can_undo`): the "already applied" check reads exactly that.
- **`apply_preview` and `apply` on a project this server did not create.**
- **Real project ids**: the picker lists only ids of UUID form (as before this brief).
- **The side panel itself.** The smoke drove `app.html` as a page in Chrome for Testing, not
  the docked side panel, and not the owner's Chrome profile.
- **Types.** `tsc` is not installed; Node strips types without checking them.

## Known gaps, by design

- **After a server restart a press on a loaded project generates again**: the render guard is
  in the server's memory, as in brief 028. The note above the button says "在 server 重新啟動之前".
- **A project applied and then analysed again is not applied a second time**: the state does
  not say which breakdown its links are of. Its clips are made from the breakdown that is
  ready now.
- **A loaded project with no folder is applied before the render refuses it** (`409`): the
  panel cannot know beforehand whether the state will name a folder.
- **A project loaded before this version** has no `loaded` mark in storage: pick it again.

## Dead ends

- **Any held project counts as loaded** — breaks the brief 028 press on a remembered project
  and traps every later chapter; see "Calls made".
- **A status line of its own for "already applied"** — never painted in Chrome; folded into
  the lines that stay.
- **Looking the folder up again inside `/studio/adopt`** — not what the brief specifies, and
  fragile against the list's first page; ordering the three sources was enough.
- **Smoke: waiting for an `<option>` to be visible** — Playwright never reports one visible in
  a closed select; waits for `attached` now.
- **Smoke: the system `python3`** — has no Playwright; `uv` with its cached 1.65.0, offline.

## Out of scope, noticed

- `/studio/restart` and `/studio/last` are still not in the README's route list (adopt and
  projects were added by this brief).
- `watchStudio()`'s comment says the panel asks for 15 minutes; the cap is 60.
- `/studio/adopt` does not refuse unknown body fields, unlike the other Studio routes.

## Files touched

    packages/providers/src/higgsfield-mcp.ts
    packages/providers/test/higgsfield-mcp.test.ts
    apps/server/src/server.ts
    apps/server/test/studio.test.ts
    apps/extension/api.js
    apps/extension/popup.js
    apps/extension/app.html
    apps/extension/test/api.test.js
    README.md
    docs/decisions.md
    docs/briefs/029-loaded-project-report.md   (new)

`docs/briefs/029-loaded-project.md` was not edited. Outside the repo:
`~/.hermes/cache/scratch/verify-loaded-project-029.py`, `pw-ext-profile-029/` and four
screenshots there; `/tmp/smoke-029.out`, `/tmp/studio.test.c1.ts`. The untracked dev scripts in
the repo root were not touched.

## Commands run

    git status / log / diff / show / config user.name / user.email
    node --version                                                  # v26.9.0
    node --test packages/providers apps/server apps/extension       # 583 at base, 597 final
    node --test packages/providers | apps/server | apps/extension   # 138, 250, 209
    node --test apps/server/test/studio.test.ts                     # 30
    node --check apps/extension/popup.js; node --check apps/extension/api.js
    git archive <commit> | tar -x -C /tmp/…; node --test …          # each code commit on its own
    cp / restore of popup.js and server.ts around three deliberate breaks (tests seen failing)
    uv run --offline --no-project --with playwright==1.65.0 python verify-loaded-project-029.py   # 4 runs: script fault, 17/19, 19/19, 19/19 on the final tree
    python3 (in-place edits of the files above), grep, sed
    git hash-object -w; git update-index --cacheinfo                # one hunk of a test file into the first commit
    git add <files>; git commit                                     # five local commits, no push
