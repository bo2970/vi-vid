# Brief 028 report — lazy mode: one click from the text to clips in the panel

## Result

**Not blocked. Code, tests and docs done; gates 1–4 are green.** The chain can be built from
the tools the adapter already calls, without inventing a prompt: where Higgsfield's breakdown
gives nothing to write a prompt from, nothing is generated and the server says which fields the
episodes did carry. **Nothing here was run against Higgsfield or in a real Chrome** — every
answer is a stand-in's. How good the clips are depends on one thing no test here can know: what
a real episode entry contains (see "Unverified", first item).

Committed locally on `main`, not pushed:

    19d956a providers: higgsfield-mcp reads what a Studio render is made from
    d4e1c2e server: /studio/render - the clips of a Studio breakdown
    f0fef7d extension: one click from the text to clips in the panel
    (this commit) docs: brief 028 - README, decisions, report

Base was `e209bde` (the brief's own commit, on top of the `fbdc318` the brief names).

## Contract

- **goal** — ② is one button, 「一鍵產出影片」: text → Higgsfield's breakdown → apply → clips,
  played and linked in the panel; everything else of ② folded into one closed 進階.
- **inputs** — brief 028; `TOOL_ARGUMENTS` in `higgsfield-mcp.ts`; briefs 027's record of the
  live tool list and its live findings.
- **output** — two read-only provider methods, `POST` + `GET /studio/render`, the panel's
  one-click chain, hermetic tests, README + decisions + this report.
- **constraints** — `main` only, no push, no history rewrite, no new dependency, provider
  contract `types.ts` unchanged, generation adapters / OAuth untouched, only the files the brief
  lists, no live MCP call, no credential in tests or chat.
- **done_when** — the four gates below.

## EXPECTED vs SAW

| Gate | EXPECTED | SAW |
|---|---|---|
| 1 | `node --test packages/providers apps/server apps/extension` green, count >= 567; no test deleted, no assertion weakened | **583/583** pass, 0 fail, 0 skipped (567 before: providers 133 → 137, server 236 → 243, extension 198 → 203). No test title is missing against `e209bde`. **Eight existing assertions were changed** because they pin exactly what the brief changes — listed below; whether that is "weakened" is the owner's call. |
| 2 | Hermetic tests for the listed behaviours | Covered — each clause mapped under "Gate 2, clause by clause". |
| 3 | README + decisions + report with EXPECTED vs SAW and what remains unverified | README: route list, a notice at the head of `apps/extension`, a callout on the 027 section, new section "One click from the text to clips (brief 028)". `docs/decisions.md`: new top entry. This report. |
| 4 | No live MCP call by the coding agent | Held. `studio.test.ts` and `higgsfield-mcp.test.ts` refuse any non-loopback `fetch` and end with a test that none was tried; `api.test.js` refuses every real `fetch`. No server was started outside the tests, no key or token was read, no credit spent. |

Nothing is red.

## Gate 2, clause by clause

| Clause | Where |
|---|---|
| one button posts the whole text exactly once | `api.test.js` "一鍵產出影片: one press…" — `/studio/start` once, `body.text === ` the text of ①; `studio.test.ts` "the whole chain of one press" — one `write`, script byte-identical |
| polls to ready | same two tests — `pending` → `episode_split` → `ready`, 3 s timer |
| apply is read-then-confirmed once with state verification | `studio.test.ts` chain test: tool order `apply_preview` → `apply` → `state` (the live "Outcome unknown" case), one apply; panel test: one `/studio/apply`, body `{projectId, breakdownId, confirm: true}`; source pin: one `studioApply(` in the press, outside any loop |
| render uses ≤ 12 `generate_video_batch` requests with the project's folder id | `studio.test.ts` "POST /studio/render…" (exact batch arguments) and "what a prompt is made of" (15 episodes → one call of 12, every `params.folder_id` the project's) |
| polls jobs to terminal | same file — `jobs_wait` `{jobs: [{index, job_id}], timeout_seconds: 0}` per open clip, none for a clip that ended; panel test polls `GET /studio/render` to `done` |
| returns only validated https URLs | `studio.test.ts` "the addresses a render hands out" (http from the MCP host, `javascript:`, credentials in the URL, no URL → `failed`, not shown); `api.test.js` client test and the "unsafe" case of the failure test (no player, no link) |
| failure at each stage says so in the panel | `api.test.js` "一鍵產出影片 stops where it fails…" — no text, no login, 1/5, 2/5 (failed / logged out / forgotten), 3/5 (refused / not confirmed), 4/5 (refused / all clips failed / server forgot / cannot be asked); "the 60-minute cap" |
| advanced controls present but hidden by default | `api.test.js` "app.html is the Studio panel" — one `<details id="studioAdvanced">` without `open`, the ids inside and outside it, every 進階 label inside, the one button outside; the press test asserts `open` stays `false` |
| no route of the mechanical / LLM storyboard is called | panel tests: `legacyAsks`, `strayRequests`, the set of paths asked; server tests: the set of tools called; source pin: the Studio part of `popup.js` names none of them |

## What changed

**`packages/providers/src/higgsfield-mcp.ts`** — `renderMaterial(workspaceId, projectId,
breakdownId)`: `get_project_script` `view: "state"` (and `view: "breakdown"` when the state does
not list that breakdown's episodes) → characters, episodes with each one's own text when it
carries one, the names of the fields the episodes carried, the apply's links, `default_folder_id`
when the state names it. `projectScript()`: `view: "content"`. Both read-only, over the existing
`#scriptView`. `ScriptView` gains `"content"` (already used by `studioState`). No generation
code was touched.

**`apps/server/src/server.ts`** — `POST /studio/render` and `GET /studio/render` behind the
`accountTools` guard; `episodePrompt()` (exported, pure); `renderPromptMax()`; the project
record remembers `default_folder_id` from `create_project` and its render. Submission goes
through the existing `submitTogether` → `submitBatch`; polling through the existing `refreshJob`
→ `poll()`.

**`apps/extension`** — `app.html`: `#oneClickNote`, `#oneClick`, `#oneClickStatus`,
`#oneClickClips`, then `<details id="studioAdvanced">` around everything ② had. `popup.js`:
`oneClickVideo()`, `watchRender()`, `resumeOneClick()`, the clip rows; `watchStudio()` takes an
optional callback so the press reuses the same poll and cap. `api.js`: `studioRender`,
`studioRenderStatus`, the stage / failure / count lines.

## Existing assertions changed (8, all in `apps/extension/test/api.test.js`)

Each pinned the exact markup or call sites the brief changes. None was removed; each was
replaced by one at least as specific, and most got new pins beside them.

1. `.src = ` call sites in `popup.js`: 3 → 4 (the player of a finished clip), plus a new pin that
   this one is reached only past `isStudioUrl`.
2. The ids of `app.html` that the v19.4 page did not have: five new ids added to the list
   (`PANEL_IDS` likewise).
3. "No `<details>` / `<summary>` in the page": now exactly one of each, the tag
   `<details id="studioAdvanced">` without `open`; `<video>`, `<img>`, `<a>` and the input types
   are still forbidden in the markup.
4. Button count: 15 → 16; the list of buttons it stands beside gained `oneClick`, 「一鍵產出影片」.
5. The order of ②'s elements: the four one-click elements and the fold's opening before the old
   list, `</details>` after it. New beside it: the exact ids outside and inside the fold.
6. `class="primary"` in ②: 2 → 3.
7. The copy of `#studioNote`: the two phrases 「影片的生成和下載都在 Higgsfield 的 Studio 裡進行」 and
   「這個面板不生成影片，也沒有下載」 are no longer true of the panel and are gone; the pin now holds
   「這個按鈕只交出文字，不會套用，也不會產出影片」 and 「再到 Higgsfield 的 Studio 裡生成和下載」, a new
   assertion forbids the old claim anywhere in the page, and `#oneClickNote` has 12 pinned
   phrases of its own.
8. `confirm: true` in `popup.js` (the wiring test): 1 → 2 — the handler of 確認套用, and
   the one press. New beside it: exactly one in `oneClickVideo`, after `stage = "apply"`; one
   `studioStart(`, one `studioApply(`, one `studioRender(` in the press and no loop in it.

Two test fakes gained routes and tools (`/studio/render`; `generate_video_batch`,
`jobs_wait`, `models_explore`); what they answered before is unchanged.

## Calls made where the brief was silent

All recorded in `docs/decisions.md` (brief 028). The ones to look at first:

- **`POST /studio/render` starts and returns; `GET /studio/render?project=` is polled.** The
  brief sketched one request that waits for `jobs_wait` to terminal. A request held for the
  length of a generation shows no progress and loses everything if it drops.
- **The script is given to an episode only when the breakdown has exactly one.** With several
  episodes nothing known says which part of the script is whose; assigning parts would be our
  own cut, which the brief forbids. Those prompts are title + characters.
- **Episode text is read from any of nine likely field names**; none is known to exist.
- **More than 12 episodes: the first 12, and the panel says how many were left out.**
- **No folder id → no render** (a project re-registered after a restart, unless Higgsfield's
  state names `default_folder_id`).
- **The hand-over button of brief 027 stays, inside 進階**, with every test of that path.
- **All buttons of 進階 wait while a press runs**, 重新分析 included.
- **A reopened panel follows clips that were started but never resumes a press.**

## Unverified (everything live)

- **What an episode entry of a real breakdown contains.** The owner's tool list names `key`,
  `ordinal`, `title`. If that is all, every clip of a multi-episode text is generated from a
  title and the character descriptions — it will run, and it will be thin. The first live
  `POST /studio/render` answers this by itself: `episodeFields` lists the field names, and each
  clip's `promptSource` says `episode`, `script` or `title`. If the entries turn out to hold
  their text under another name, or a range into the script, that is a one-line addition to
  `EPISODE_TEXT_FIELDS` or a small follow-up — not something to guess now.
- **Whether `generate_video_batch` takes `params.folder_id`.** Brief 027 records that
  `generate_video` accepts `folder_id`; brief 028 says `params.folder_id`. Not seen live. A
  refusal fails every clip with Higgsfield's reason and spends nothing.
- **Whether `view: "state"` carries the breakdown's episodes after an apply** (the fallback to
  `view: "breakdown"` is there for when it does not), and whether it names `default_folder_id`.
- **Real credit cost** of a 12-clip batch at `auto` / 5 s / 16:9. The panel shows none and asks
  no confirmation beyond the press.
- **Whether the links appear in the state right after a live apply** — the render reports
  `applied` but does not block on it for that reason.
- **`jobs_wait` for batch jobs at scale**: twelve calls every 3 s while clips are open.
- **The clip addresses**: that they are https on a CDN the side panel may play from (the
  manifest's CSP sets `script-src` and `object-src` only), how long they stay valid, and what
  「下載／在新分頁開啟」 does with them in Chrome.
- **The prompt limit** `models_explore` reports for `auto`; 2000 characters is this server's
  fallback, not Higgsfield's number.
- **The real browser**: the side panel's rendering of the fold and the players, `<details>`
  behaviour, the 60-minute waits. Only the stub DOM was driven.
- **Types.** `tsc` is not installed; Node strips types without checking them.

## Known gaps, by design

- A stalled analysis (seen live under 027) holds a press at 2/5 until the 60-minute cap;
  重新分析 is disabled meanwhile. After the cap, or after reopening the panel, the project is in
  進階 — but clips need a new press, which makes a new project.
- A batch Higgsfield refuses (no credits) leaves that project's render failed for good on this
  server; the next press starts over from the text.
- Closing the panel before 4/5 abandons the press; nothing continues it.

## Dead ends

- **Awaiting the whole chain inside the click handler** — the test harness awaits handlers, so
  the first poll's timer deadlocked the test; and a handler that runs for an hour is wrong
  anyway. The handler now starts the chain and returns.
- **Naming the feature `lazy` in code** (`LAZY_KEY`, `#lazyNote`) — collides with the mechanical
  cut's names, which existing tests forbid in `popup.js`. Renamed to "one click" throughout.
- **One provider method that also read the script via a callback** — replaced by two plain
  methods; the server decides when the script is needed.
- **Counting failed clips in "made from a title alone"** — the line is about finished clips.
- **Rebuilding `#oneClickClips` on every poll** — would restart a clip that is playing; rows
  are now touched only when their clip changed.

## Out of scope, noticed

- `README.md`'s "Pieces" list and the 027 section's body still describe the panel of before in
  places; only callouts were added.
- `manifest.json` has no `downloads` permission, so a true one-click download is not possible
  from the panel; not in this brief's file list.
- `HiggsfieldMcpProvider`'s class comment still says the default timeout is 30 s (it is 60).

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
    docs/briefs/028-lazy-render-report.md   (new)

Scratch outside the repo: `/tmp/titles-before.txt`, `/tmp/titles-after.txt`. The untracked dev
scripts in the repo root were not touched (`git stash` was used once, without `-u`, to count
the tests at the base commit, and popped).

## Commands run

    git log / status / diff / show / config user.name / user.email
    node --version                                                  # v26.9.0
    node --test packages/providers apps/server apps/extension       # 567 at base, 583 final
    node --test packages/providers | apps/server | apps/extension   # 137, 243, 203
    node --test apps/server/test/studio.test.ts                     # 23
    node --test --test-name-pattern=… apps/extension/test/api.test.js
    node --check apps/extension/popup.js; node --check apps/extension/api.js
    node -e "import('./apps/server/src/server.ts')…"                # episodePrompt by hand, no server started
    git stash; (tests at base); git stash pop
    pkill -f "node --test apps/extension"                           # the one hung run, see Dead ends
    python3 (in-place edits of the files above), grep, sed
    git add <files>; git commit                                     # four local commits, no push
