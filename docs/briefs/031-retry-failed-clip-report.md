# Brief 031 report — edit the prompt of a failed clip and retry only that clip

## Result

**Not blocked. Code, tests, the real-Chrome stub smoke and the docs are done; gates 1–4 are
green.** The row of a clip that failed now shows the prompt it was made from in a text field,
with a small 「修改後重試這一集」 and a note that every retry spends Higgsfield credits. Pressing
sends that one clip again — one `generate_video`, into the project's own folder, with the same
login. No new project, no second apply, no other clip touched. When the retried clip succeeds
the merged film is taken off the page (「已修改，請重新合併」) and 「重新合併」 asks the existing
stitch route for it again; when it fails, the reason is beside the row, the edit stays in the
field, and the film stays.

**Three things to know:**

1. **Nothing was run against Higgsfield.** No MCP call was made. What the live `generate_video`
   answers for a single clip with a `folder_id`, whether that clip lands in the Studio project,
   and what a retry costs are not known. See "Unverified".
2. **One rule of brief 028 is reversed, as the brief asks.** Until now "a prompt is kept nowhere
   and answered nowhere". The server now keeps each clip's prompt in memory and answers it —
   only for a clip that failed. One existing assertion said the opposite and was rewritten;
   see "Existing assertions changed".
3. **Two design calls go beyond the brief's wording** and are recorded in `docs/decisions.md`:
   the retry route answers at once and the existing `GET /studio/render` poll carries the clip
   to its end (rather than one request held open for minutes); and the film is invalidated
   when the retried clip **succeeds**, not when the retry is pressed (a retry that fails leaves
   the film exactly the film of the finished clips). The owner may overrule either.

Committed locally on `main`, not pushed:

    a9a167c server: a failed clip is sent again with a corrected prompt
    e18a009 extension: a failed clip's row holds its prompt and a retry
    (this commit) docs: brief 031 - README, decisions, report

Base was `da97bbb` (the brief's own commit, on top of the `d363c15` the brief names).
`a9a167c` was run on its own in a scratch copy (`git archive`): 615 passing.

## Contract

- **goal** — a failed clip of a one-click render can be corrected and sent again on its own;
  nothing else is regenerated; a film that no longer matches its clips is not shown as the film.
- **inputs** — brief 031; the `/studio/render` record, `renderView`, `renderPromptMax`,
  `refreshJob` and the stitch code of brief 030 in `apps/server/src/server.ts`; the adapter's
  `submit()` (`generate_video`) and `poll()` (`jobs_wait`); the panel's one-click chain and
  `mergeClips`; `~/.hermes/cache/scratch/verify-stitched-render-030.py`.
- **output** — `POST /studio/render/retry`; `prompt`/`promptMax`/`edited` on a failed clip; the
  panel's retry row and re-merge state; hermetic tests; a real-Chrome stub smoke; README +
  decisions + this report.
- **constraints** — `main` only, no push, no history rewrite, no new dependency, provider
  contract and adapters unchanged, only the files the brief lists, `stitch.ts` unchanged, no
  live MCP call, no credential in tests or chat.
- **done_when** — the four gates below.

## EXPECTED vs SAW

| Gate | EXPECTED | SAW |
|---|---|---|
| 1 | `node --test packages/providers apps/server apps/extension` green, count >= 610; no test deleted, no assertion weakened without listing it | **619/619** pass, 0 fail, 0 skipped (610 before: providers 138 → 138, server 259 → 264, extension 213 → 217). No test title is missing against `da97bbb` (compared mechanically for both test files). Existing assertions that changed are listed below. |
| 2 | Hermetic tests for the seven listed behaviours | Covered — each clause mapped under "Gate 2, clause by clause". Checked by breaking the code: 18 mutations, all caught. |
| 3 | Real-Chrome stub smoke: the textarea/button on a failed clip, a successful retry, the merged-film invalidation | Run in Chrome for Testing with the unpacked extension and a stubbed server: **28/28 checks pass**, on the first run and again on the final extension code. See "The real-Chrome smoke". |
| 4 | README + decisions + report, including that retries cost credits and what is unverified live | README: the route list, a notice at the head of `apps/extension`, new section "A failed clip, corrected and sent again (brief 031)", one line in brief 030's limits. `docs/decisions.md`: new top entry. This report. |

Nothing is red.

## Gate 2, clause by clause

Server tests are in `apps/server/test/studio.test.ts`, panel tests in
`apps/extension/test/api.test.js`; all titles begin with "brief 031".

| Clause | Where |
|---|---|
| The prompt returned is the one used | server "POST /studio/render/retry: the prompt answered for a failed clip is the one it was sent with…": the failed clip's `prompt` equals, to the character, `requests[1].params.prompt` of the `generate_video_batch` call; clips that succeeded carry none. |
| Retry targets only the given failed clip and uses the project's folder | same test: exactly one tool call follows the request, `generate_video`, with `{model: "auto", prompt: <edit>, duration: 5, aspect_ratio: "16:9", folder_id: "folder-<project>"}`; the other clips keep their jobs and addresses. "the limit and the folder are the render's own": a loaded project (brief 029) is retried into the folder its render went to. |
| A succeeded retry keeps other clips and invalidates the stitch | same first test: after the retried job completes, clips 1 and 3 are deep-equal to before, `GET /studio/render/video` is `409`, and the next stitch is a new film of three clips (not `resumed`). Panel "修改後重試這一集…": the film's `blob:` is revoked, 「已修改，請重新合併」 + 「重新合併」 stand in its place, and the merge is not asked for by itself. |
| A failed retry keeps the edited prompt and reports the reason | server "a retry that fails keeps the edited prompt and says why…": refused by Higgsfield at once (`200`), failed while being made, and a call that got no answer (`502`) — each time the clip is `failed` with the new reason and the latest edit, the film stays, and a fourth attempt succeeds. Panel "a retry that does not come off…". |
| Prompts are capped and plain text | server "retryPrompt: …" and the refusals in the first test (`400` for a non-string, an empty one, a control character, 2001 characters); "the limit and the folder…": a render written to a limit of 60 refuses 61 and takes 60, also after the account's list changed. Panel: the prompt is the field's `value`, `maxlength` is the server's limit, a prompt with `<img onerror>` makes no element; `popup.js` has no `innerHTML`. |
| A retry on a succeeded/unknown clip is refused | first server test: `409` for clips 0 and 2 (succeeded), `404` for clip 7, `409` for a clip still being made, `409` for another breakdown, `404` for an unknown project — and no tool was called for any of them. |
| No new project or apply is called | every server test counts `create_project` (1), `generate_video_batch` (1) and finds no `apply`, `apply_preview` or `list_projects`; the panel tests count `POST /studio/start`, `/studio/apply`, `/studio/render` (1 each). |

Beyond the list: a second request for a clip whose retry is on its way is refused and two
different failed clips are retried side by side; a stitch overtaken by a retry that succeeded
keeps nothing; a retry outlived by its login writes nothing; an episode no prompt could be made
for can be given one; a clip that finished at an address that is not shown can be retried; a
retry during a press starts no second poll; a reopened panel retries the kept project; the
60-minute cap of a retry's wait is said; no field and no button for a server that sends no
prompt.

## Mutation checks

Each change was made, the relevant test file run, and the change reverted
(`/tmp/mutate031.py`). All 18 were caught.

| Broken on purpose | Result |
|---|---|
| Retry sends a made-up `folder_id` | 3 server tests fail |
| A succeeded clip may be sent again | first server test fails |
| The film is never let go of | first server test fails |
| No guard against a second retry on its way | "one press is one generation" fails |
| The edited prompt is not kept (taken retry) | 2 server tests fail |
| The edited prompt is not kept (lost call) | "a retry that fails…" fails |
| Every clip is answered with its prompt | 4 server tests fail, two of them brief 028's |
| No limit on an edited prompt | 3 server tests fail |
| A stitch overtaken by a retry is kept | "one press is one generation" fails |
| A clip still being made may be sent again | first server test fails |
| Panel: the row does not wait | 3 panel tests fail |
| Panel: the stale film stays on the page | 2 panel tests fail |
| Panel: every clip keeps its prompt | client test fails |
| Panel: a row refused twice in the same words is not rebuilt | "a retry that does not come off…" fails — **missed at first**; a case was added (see "Dead ends") |
| Panel: a second poll beside the press | "where a retry is offered…" fails |
| Panel: the whole panel waits for a retry | 3 panel tests fail |
| Panel: the merge is made by itself after a retry | 2 panel tests fail |
| Panel: the request carries another field | 3 panel tests fail |

## What changed

**Server (`apps/server/src/server.ts`)**

- `POST /studio/render/retry {projectId, breakdownId, index, prompt}` — account-only (in
  `TOOL_ROUTES`, same guard as every `/studio/*` route). `400` unknown field, no `breakdownId`,
  an `index` that is no whole number from 0, a prompt that is no plain text within the limit;
  `404` unknown project or a clip the render does not have; `409` no render of that breakdown,
  a clip that succeeded or is still being made, or a retry of that clip already on its way.
  Otherwise one `tools.submit()` (`generate_video`) with the model, length and format of the
  render's batch, the corrected prompt and `folder_id` = the folder the render's clips went to.
  `201` + the render when Higgsfield took it (clip `queued`, new job, `edited: true`); `200`
  when it refused at once (clip `failed`, new reason); `502` when the call got no answer (clip
  `failed`, outcome unknown, not repeated). The clip keeps the edited prompt in all three.
- The render keeps `folderId` and `promptMax`; each clip keeps `prompt`. `renderView` answers
  `prompt` and `promptMax` for a clip that is `failed` as the panel sees it, and `edited: true`
  for a clip that was sent again. `withoutPrompt` still drops the adapter's own copy.
- `retryPrompt()` (exported): a string, `\r\n`/`\r` → `\n`, trimmed, not empty, no control
  character but `\n` and `\t`, no longer than the render's limit — refused, never cut.
- The film: `StudioStitch` records which clips it was cut from; `heldStitch()` lets go of a
  film that is not the film of the clips finished now. Used by the stitch route, the video
  route and the status route; `stitchRender` discards a cut that was overtaken.
- No change to `stitch.ts`, `packages/providers`, OAuth, the picker or the apply.

**Panel (`apps/extension/{api.js,popup.js,app.html}`)**

- `api.js`: `studioRetry`, `canRetry`, `retryPromptProblem`, `describeRetryFailure`,
  `describeRetryEnd`, `finishedClipsKey`, the lines and labels; `readRender` keeps
  `prompt`/`promptMax` of a failed clip and `edited`; `describeClip` says 「重試排隊中／製作中／
  重試失敗」 for an edited clip; `describeOneClickResult` no longer counts an edited clip as
  made from a title alone.
- `popup.js`: `retryParts()` builds the field, the button and the note into a failed row;
  `retryClip()` sends one request while only that row waits; `followRetry()` reuses
  `watchRender`; `showRemerge()` takes the stale film off and offers 「重新合併」 through
  `mergeClips`. `watchRender` marks which run is being polled so a retry during a press starts
  no second poll. The fold over the rows stays open while a clip can be corrected, and the
  finished line says where to look.
- `app.html`: three CSS rules. No markup, no new id, no new button in the page.

## The real-Chrome smoke

`~/.hermes/cache/scratch/verify-retry-clip-031.py` (from the 030 script), run with
`~/.hermes/bin/uv run --offline --no-project --with playwright==1.65.0`. Chrome for Testing,
the unpacked extension, every request to the server answered by a stub; the film is the real
2 s MP4 of brief 030. Log: `~/.hermes/cache/scratch/retry-031/smoke.log`. The last run was on
the extension code of `e18a009`.

| # | EXPECTED | SAW |
|---|---|---|
| the press | done with one failed clip, the hint where to correct it, the film of the two merged | same |
| the rows | under the film's fold, which is open; only the failed row has a field and a button | same |
| the failed row | the server's prompt as the field's value, `maxlength="2000"`, 「修改後重試這一集」 (not a primary button), on screen | same |
| the note | says a retry spends Higgsfield credits, touches only this clip, makes no project | same |
| buttons outside 進階 | one primary, 「一鍵產出影片」; the retry button is inside a clip row | same |
| before any press of it | 1 project, 1 apply, 1 batch, 0 retries | same |
| while the server is asked | this row's field and button disabled, the row says 「正在把這一集重新送給 Higgsfield…」; the one button and the other rows are not disabled (seen by a `MutationObserver`) | same |
| the request | `{projectId, breakdownId, index: 1, prompt: <as typed>}` and nothing else | same |
| taken | the row says 「已修改 prompt，重試排隊中…」, no field; the other rows and the film as they were | same |
| **a retry that fails** | 「2. 夜雨 — 重試失敗：the model gave up」, the edit in the field — typed with `<b id="x031">` in it, and no such element exists — and pressable again | same |
| the film after a failed retry | still one player and one link; nothing offered to merge again; line 「重試結束（3 支影片：2 支完成、1 支失敗）」 | same |
| asked by it | `POST /studio/render/retry`, `GET /studio/render` — no project, apply, batch or merge | same |
| **a retry that succeeds** | the clip is a row like the others, a player on its own https address, no field; rows out of the fold | same |
| **the merged film invalidated** | no player, no link; 「已修改，請重新合併」 with 「重新合併」, on screen above the rows | same |
| asked by it | the retry and a read; stitches still 1 — nothing merged by itself | same |
| 重新合併 | `POST /studio/render/stitch {projectId, breakdownId}`, `GET /studio/render/video`, once each | same |
| the film again | one player and link on the panel's `blob:`; plays 2.0 s, 160×120, advances, no media error | same |
| rows after it | folded again, closed | same |
| panel reopened | `GET /studio/render, POST /studio/render/stitch, GET /studio/render/video`; no retry, nothing made; no field or button left | same |
| counted | 1 project, 1 apply, 1 batch, 2 retries | same |
| leaks, errors | nothing left the stub; no page error | same |

No miss in either run.

## Existing assertions changed

No test was deleted. Listed in full:

**`apps/server/test/studio.test.ts`, test "brief 028, POST /studio/render: …"**

- **Weakened, because the brief reverses the rule it held.** Before:
  `h.seen.some((text) => text.includes("Characters:")) === false` — "a prompt is kept nowhere
  and answered nowhere". Now: exactly the two answers that show the failed clip carry a prompt,
  once each, and it is that clip's prompt, not the other's. The assertion that **no log line**
  carries a prompt or a title is unchanged.
- The expected shape of the failed clip gains `prompt` and `promptMax: 2000`; a new assertion
  beside it holds that the clip that succeeded has neither.

**`apps/server/test/studio.test.ts`, shared helpers** (extensions, not changes): the route list
of the account-guard test gains the new route; the fake Higgsfield gains a `generate_video`
tool and two quirks (`duringGenerate`, `generateStatuses`).

**`apps/extension/test/api.test.js`, test "brief 030, a merge belongs to the look that asked
for it…"**

- The count of `await mergeClips(` in `popup.js` goes **2 → 3**: the third caller is the
  「重新合併」 button the brief asks for. Three assertions were added beside it that pin that
  caller to a click handler, once at a time, guarded by the run counter. Still one
  `studioStitch(` and one `studioStitchedVideo(` in the file.

**`apps/extension/test/api.test.js`, shared helper**: the stand-in server gains
`/studio/render/retry` (a `404` unless a test scripts it — a server of before).

Every other existing assertion passes untouched, including the ones that hold `app.html` to 17
buttons, one text area, one fold, no player, and no 合併 or 重生 anywhere in the page.

## Calls made

Recorded in `docs/decisions.md` (top entry); the owner may overrule any.

- The retry route answers at once; `GET /studio/render` carries the clip to its end.
- The film is let go of when the retried clip succeeds, not when the retry is pressed.
- Re-merge is a button; reopening the panel still merges on its own (brief 030).
- The prompt is answered only for a clip that failed.
- A prompt over the limit is refused, not cut; the limit is the render's own.
- A clip that finished at an address that is not shown counts as failed for a retry.
- An episode no prompt could be made for can be retried with a prompt the owner writes.
- A call that got no answer is not repeated.
- A second request for a clip whose retry is on its way is `409`; different clips run side by side.
- No field and no button for a server that sends no prompt.
- `app.html` gains CSS only.
- A clip made from an edited prompt is not counted as made from a title alone.
- The fold over the rows stays open while a clip can be corrected.

## Unverified

- **Everything against a live account.** No MCP call was made. Not known: what `generate_video`
  answers for one clip with a `folder_id` (the fake answers as the adapter's own fixtures do:
  `results[0].id` and `wait_args`); whether a clip made this way appears in the Studio project
  beside the batch's clips; what Higgsfield says when it refuses a prompt; what a retry costs.
  To see it: let a real press end with a failed clip, correct its prompt, press
  「修改後重試這一集」, and read the row and the server's log line for
  `POST /studio/render/retry` (`201`, `200`, `409` or `502`).
- **The panel against the real server in Chrome.** The smoke used a stub; the real route was
  exercised by the Node tests.
- **Two panels on one render.** The server refuses a second retry of a clip that is on its way;
  how a second open panel looks while the first one retries was not run.
- **How the field reads with a real prompt** (up to 2000 characters or the account's limit).
  It starts 72 px tall and can be dragged taller.

## Known gaps

- **Retries need the server and login that made the clips.** The prompts are in memory with
  the render; after a logout, a new login or a restart there is nothing to retry.
- **Only the words can be changed** — not the model, the length or the format. No "retry all".
- **A retry whose request is in flight when the panel is closed still happens** on the server;
  the reopened panel shows the clip as it stands.
- **After the 60-minute cap of a retry's wait** the panel stops asking and says so; reopening
  looks again.
- **`promptSource` of an edited clip is still what it was first written from**; `edited: true`
  is what says the prompt is the owner's.

## Dead ends

- Holding `POST /studio/render/retry` open until the clip ended (a literal reading of "poll it
  to terminal"): not built — minutes per request, lost with a closed panel, and a sleep loop in
  the server that hermetic tests could not run without a new option. The existing status poll
  does the same asking.
- Invalidating the film at the moment the retry is pressed: not built — a retry that fails
  would have destroyed a film that was still correct.
- Putting `promptMax` at the top of the render answer: it would have changed the exact shape
  an existing brief 028 assertion compares; it is on the failed clip, beside the prompt.
- Test fixture: the fake's prompt limit is keyed `max`, not `max_length` — the first run of
  one new server test failed on that (the fixture's mistake, not the code's).
- First mutation run missed "a row refused twice in the same words is not rebuilt": the test's
  first refusal also flipped `edited`, which rebuilt the row anyway. A second refusal in the
  same words was added; the mutation is caught now.

## Out of scope, noticed

1. **The extension's version and the kit were not bumped.** The brief calls the current build
   v24; `manifest.json` is not on the list of files this brief may touch. Packaging v25 is the
   orchestrator's.
2. **The note above 「一鍵產出影片」 (`#oneClickNote`) does not mention retries.** The cost note is
   in the failed row, where the brief asks for it; the page's copy was left as it is.
3. **A found defect, fixed inside this brief's files**: a clip that succeeded after an edited
   retry was still counted in the finished line as "prompt only Higgsfield's title and
   characters". Found by a new panel test before any commit; `describeOneClickResult` now
   leaves edited clips out, with a test.
4. The two items left open by brief 030 (the dormant `/batches/{id}/stitch` without `-xerror`;
   a clip's size checked only after it is read whole) are unchanged.
5. Untracked files at the repo root (`fal-smoke.ts`, `gen-fic-scene.ts`, `gen-full.ts`,
   `pika-smoke.ts`, `run-batch.ts`, `run-split.ts`, `server-smoke.ts`, `verify-download.ts`)
   were there before and were left alone.

## Files touched

In the repo, all on the brief's list:

- `apps/server/src/server.ts`, `apps/server/test/studio.test.ts`
- `apps/extension/api.js`, `apps/extension/popup.js`, `apps/extension/app.html`,
  `apps/extension/test/api.test.js`
- `README.md`, `docs/decisions.md`, `docs/briefs/031-retry-failed-clip-report.md`

Not touched: `apps/server/src/stitch.ts`, `packages/providers`, `apps/extension/manifest.json`,
`docs/briefs/031-retry-failed-clip.md`.

Outside the repo (scratch, mine): `~/.hermes/cache/scratch/verify-retry-clip-031.py`,
`~/.hermes/cache/scratch/retry-031/` (`smoke.log`, `smoke-run1.log`), screenshots
`vivid-retry-031-{failed-row,retrying,failed-again,stale,remerged}.png`, the Chrome profile
`pw-ext-profile-031`; in `/tmp`: `mutate031.py`, `mut.keep`, `studio.test.ts.keep`,
`titles.before`, `titles.after`. `~/.hermes/cache/scratch/verify-stitched-render-030.py` and
`stitch-030/film.mp4` were read, not changed.

## Commands run

- `node --test packages/providers apps/server apps/extension` — the gate: 610 before, 615 at
  `a9a167c` (scratch copy), **619** at `e18a009` and with the docs.
- `node --test apps/server`, `node --test apps/server/test/studio.test.ts`,
  `node --test apps/extension`, and `--test-name-pattern="brief 031"` runs while working.
- `python3 /tmp/mutate031.py` — the 18 mutation checks, three times: 17/18, then 18/18 after the added case, and 18/18 again on the final code.
- `git archive HEAD | tar -x` into a scratch directory, and the gate there.
- `~/.hermes/bin/uv run --offline --no-project --with playwright==1.65.0 python verify-retry-clip-031.py`
  — two runs: 28/28, 28/28.
- `git show HEAD:<file>` (test titles before/after), `git status`, `git diff --stat`,
  `git log`, `git add` + `git commit` for the commits above. No `git push`.
