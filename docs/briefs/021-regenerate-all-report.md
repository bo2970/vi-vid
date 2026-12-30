# Brief 021 run report — 全部重生 (bulk retry of failed scenes)

**Status: built, committed locally on `main` (listed under "Commits"), not pushed. The
acceptance gate is green. Nothing is red. Gate 3 (a real browser, against a stubbed server) is
the orchestrator's and was not run here.**

Tests **454/454** (450 before, +4, 0 skipped, 0 deleted). No live MCP / OAuth / API call, no
key, no token, no spend. No new dependency, no new route, no new provider or tool call;
`package.json`, `types.ts`, `api.js`, the server, the providers, briefs 012–020 and the
untracked dev scripts are untouched. As the brief asked: no independent reviewer round, no
mutation testing.

## What the owner gets

- **全部重生（N）** under 「開始生成／重新生成全部」 in card ②, visible only while the batch has
  at least one scene that finished as `failed` and has a scene id. N follows the scenes as
  they change; the button is disabled while the batch is busy.
- One click: the textareas are taken first (`syncPrompts()`), then each failed scene is sent
  again in plan order with its current text — the same `regenerateScene(base, batchId,
  scene.id, {prompt})` that 重生 uses. `#chapterStatus` counts `重生 2/5…`. The batch is then
  watched **once** and re-stitched. Successful clips are not sent and keep their id, status
  and cost; the batch id does not change.
- Under the button, a note: a prompt refused for `ip_detected` will usually be refused again
  if resent unchanged — open 「分鏡」, rewrite that scene, then press 全部重生; ViVid does not
  rewrite it.
- A scene that could not be sent (empty prompt, or the server refused the request) stays
  failed, says `重生沒有送出：<reason>` under its own prompt, and the rest still go.

## Gates

| # | Gate | Result |
|---|------|--------|
| 1 | `node --test packages/providers apps/server apps/extension` green, ≥ 450, nothing weakened, no `package.json` change | **454 pass, 0 fail, 0 skipped.** extension 125 → 129; providers and server unchanged. No test deleted. One existing pin was extended because the brief changes what it pins — see "Existing assertion changed". `git status` shows no `package.json`. |
| 2 | The tests the brief names, in the existing extension harness | All present — see "Where each is tested". Run once against the pre-change `app.html` / `popup.js`: the 4 new tests and the extended pin were red (5 fail); with the change, green. |
| 3 | Browser: `#regenerateAll` shows after a plan with failed scenes and its label follows | **Not run — the orchestrator's gate.** What the tests can say is under "Unverifiable". |
| 4 | README + report | `README.md` (new paragraph "全部重生 (brief 021)" in the extension section, one sentence in step 2, one in "What you may see"), this file. |
| 5 | No live MCP/API call by the coding agent | Held. The extension test file replaces `fetch` with one that refuses for the whole file and its last test checks nothing tried; every popup under test talks to its own stub. |

### Where each is tested

All in `apps/extension/test/api.test.js`, four tests whose names start with `brief 021`.

| The brief asks | Test |
|---|---|
| hidden with no failed scenes | "…is hidden without a failed scene…": nothing planned; a plan with no batch; and, at the end of each popup test, a batch where everything succeeded |
| count N shown and visible with N failed | same test (`全部重生（1）` → `（2）` as a waiting scene fails; a failed scene **without an id** is not counted); "…one click sends every failed scene…" (`（3）` from a resumed batch, then `（1）`) |
| disabled while busy | same two tests: disabled while a fresh batch generates; during the loop the stub records, at each request, the button, 開始生成 and a scene's own 重生 all disabled; a second click while it runs sends nothing |
| successes keep their ids/status | "…one click…": `s1`, `s3` show `succeeded $0.4` throughout, are never requested, and the stored plan keeps the batch id and all five ids |
| each failed scene's current textarea text is sent | "…one click…": one textarea rewritten, two left; the three request bodies are exactly `{prompt: <what the textarea holds>}`. The rewritten textarea of a *succeeded* scene is not sent |
| one `regenerateScene` call per failed scene | "…one click…": exact request list per click; over the whole test `s2, s4, s4, s5` (s4 failed twice) and no `POST /batches`, `DELETE` or `/generate` |
| `watchBatch` reached once | "…one click…": all three POSTs are out before the batch is asked for at all, exactly one 3 s timer waits, and after it fires exactly one `GET /batches/{id}` and one stitch; "the markup and the wiring…" pins one `await watchBatch();` in the function, after the loop, none inside it |
| an error on one scene does not abort the rest | "…a scene that cannot be sent again…": `s2` answered `502`, `s4` still sent; `s5` has an empty prompt and is not sent; both say why under their own prompt, before and after the poll |
| the note about `ip_detected` is present | "the markup and the wiring…": the note's text in `app.html`, next to the button; `popup.js` only shows/hides it |
| no key/token in DOM or logs | "…one click…": with a credential saved, it is in no request, in nothing the page says (every declared element, every scene row, the result) and in nothing sent to a recording `console` |

## EXPECTED vs SAW

Nothing is red. Places where what was built is more specific than, or differs from, the brief
to the letter:

1. **"clear `#chapterResult` once".**
   SAW: cleared once — at the first scene the server accepts, not before the loop. When every
   request is refused the server replaced nothing and its stitched video is still valid, so
   the cut on screen is left alone.
2. **"Update each scene's `status/error/costUsd` from the answer" — and when there is no answer.**
   SAW: with an answer, exactly as `regenerate()` does. When the request is refused (the
   server's `502` "nothing was replaced", a `404`, a transport error) the scene's
   status/error are left as the server has them and a second line is added to that scene:
   `重生沒有送出：<reason>`. Writing the reason into `scene.error` instead would have been
   overwritten by the next poll. The line belongs to that bulk retry: it disappears when the
   next batch operation starts (it is tied to `chapter.run`, so no other function had to be
   touched to clear it).
3. **Empty textarea on a failed scene.** The brief does not say. `regenerate()` refuses an
   empty prompt before sending; the bulk retry does the same for that scene only
   (`重生沒有送出：prompt 是空的`) and carries on. So "one `regenerateScene` call per failed
   scene" holds for every failed scene that has a prompt.
4. **After the watch, when some scenes were not sent.** Not in the brief: the status line
   gets a second line, `N 段重生沒有送出：原因寫在各段下面`, in red, and the scene list is
   opened — otherwise 「完成：已合併 3/5 段」 would be all the owner sees with the list
   collapsed.
5. **Button style.** Full width like 開始生成 but not `class="primary"` (not bold): 開始生成
   stays the one primary action of the confirm box.

## Existing assertion changed

One, in "the popup has no provider choice…" (`apps/extension/test/api.test.js`): the exact
list of ids inside `#confirm` was `["planHeader", "creditsNote", "startBatch"]` and is now
`[…, "regenerateAll", "regenerateAllNote"]`. The brief puts the button "next to `startBatch`",
which is inside that box; the pin is still an exact list, two ids longer, with a comment.
The alternative that leaves the line untouched — placing the button after the scene list,
outside `#confirm` — would not be "next to `startBatch`". If the orchestrator reads "extend
only" as "no existing line may change", that is the one line to look at.

## What changed

- **`apps/extension/app.html`** (+3): `<button id="regenerateAll" hidden>` and
  `<div id="regenerateAllNote" class="note" hidden>` after `#startBatch` inside `#confirm`;
  one CSS rule.
- **`apps/extension/popup.js`** (+64, 1 line changed):
  - `failedScenes()` — batch exists, `status === "failed"`, has an id.
  - `regenerateAll()` — the loop described above; wired as
    `batchOp(regenerateAll)`.
  - `updateChapter()` — shows/hides/labels/disables the button and its note; the failed
    scene's status line may carry the `重生沒有送出` line (the one changed line).
  - `regenerate()`, `watchBatch()`, `applyBatch()`, `startBatch()`, `chapterOp()`,
    `batchOp()` are byte-for-byte as before (`git diff` shows no hunk in them).
- **`apps/extension/test/api.test.js`** (+347, 1 line changed): helpers `retryRoutes`,
  `savedBatch`, `sceneRow`, `pageText`, `keptConsole`; four tests. The third also drives one
  scene's own 重生 on the stub DOM — the popup had no test of that button before.
- **`README.md`**, **this report**.

## Unverifiable here

- **Gate 3, a real browser.** The tests drive the real `popup.js` on a stub DOM: evidence
  about the wiring, not about Chrome. Not seen: the button's actual look inside the blue
  confirm box, that the `hidden` attribute hides a `<button>` and the note under the page's
  CSS (no rule sets `display` on either, so it should), and the label changing live.
  To check with a stubbed server, no credits: any server on `127.0.0.1` answering
  `GET /health`, `GET /batches/{id}` (some scenes `failed` with an id), `POST
  /batches/{id}/scenes/{sid}` (→ `{id, status:"queued"}`) and `POST /batches/{id}/stitch`
  — the shape of `retryRoutes` in the test file — with `chapterDraft` in
  `chrome.storage.local` pointing at it, or simply a real plan started against a stub whose
  `POST /batches` answers some scenes as failed.
- **What Higgsfield does with a burst of retries.** The loop sends one request after another,
  each awaited; whether the account's queue takes N submits in a row (or answers `429` for
  some) was not, and must not be, tried here. A `429` is handled as in EXPECTED vs SAW 2.
- **That a resent `ip_detected` prompt is "usually" refused again** is the brief's statement,
  repeated in the note; nothing here measured it.
- **Billing of retries** — per Higgsfield's docs as already quoted in the README; not checked.

## Follow-ups (not done — outside this brief)

1. By login, a first batch goes out through `generate_video_batch` (12 to a call); the bulk
   retry goes scene by scene through the existing route, as the brief froze it. A server
   route that retries several scenes in one tool call would be fewer round trips and one
   moderation pass — a new route, so a brief of its own.
2. A failed scene without an id (`server did not return this scene`) can only be redone by
   重新生成全部, which redoes — and bills — everything. Rare; noted.
3. No per-scene marker says *which* failures are `ip_detected` beyond the error text; a
   "these N need editing" hint, or skipping unchanged `ip_detected` prompts, would need the
   reason as a field rather than a sentence.
4. The popup's single 重生 had no stub-DOM test before this brief; it now has one pass
   through it (third new test). Its empty-prompt refusal and its error path are still
   untested.
5. `settleCosts` keeps polling after every operation when a provider never reports a cost
   (Higgsfield by login) — existing behaviour, seen while reading; the bulk retry does not
   change it.

## Dead ends

- Putting the unsent reason into `scene.error`: the next `GET /batches/{id}` (the watch, or
  the quiet cost polls afterwards) writes the server's old reason back over it. Abandoned for
  the separate `unsent` line.
- Clearing that line from each place a scene changes (`regenerate`, `startBatch`,
  `resumeBatch`): would have touched functions the brief says to leave alone. Tied it to
  `chapter.run` instead.
- Placing the button outside `#confirm` to avoid touching the id pin: not "next to
  `startBatch`". Abandoned.

## Commands run

    node --test packages/providers apps/server apps/extension      # before: 450/450; after: 454/454
    node --test apps/extension                                     # while working
    # new tests against the pre-change sources (app.html, popup.js restored from HEAD, then put back): 5 red

## Files touched

`apps/extension/app.html`, `apps/extension/popup.js`, `apps/extension/test/api.test.js`,
`README.md`, `docs/briefs/021-regenerate-all-report.md`. (`docs/briefs/021-regenerate-all.md`
was already committed at `03f3ea4` and is unchanged.)

## Commits

Local on `main`, authored `Bo Lin <bo@nissology.ai>`, not pushed:

- `extension: 全部重生 - bulk retry of failed scenes`
- `docs: brief 021 report - README and run report`
