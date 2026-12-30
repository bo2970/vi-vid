# Brief 023 run report — clip duration follows each scene's text length

**Status: built, committed locally on `main` (listed under "Commits"), not pushed. The
acceptance gate is green. Gate 3 (a real Chrome) is the orchestrator's and was not run here.
One thing the brief expects does not reach the generated clip on today's server — a retried
scene keeps its first length — and is reported under "EXPECTED vs SAW"; fixing it needs a
server change, which this brief forbids.**

Tests **474/474** (466 at `000ad01`; +8 here; 0 skipped, 0 deleted). No new dependency, no
`package.json` change, no server or provider change, no key, no token, no live call.

## What the owner gets

- **每段秒數 is automatic.** Each clip is as long as its scene's prompt asks for: one second
  per 48 characters, rounded up, never under 2 s or over 30 s.
  96 characters or fewer → 2 s · 240 → 5 s · 425 (a default lazy scene with its shot
  description) → 9 s · 1 000 → 21 s · 1 393 and more → 30 s.
- **Per scene.** A plan's scenes each get their own length; the quote (`預計 X credits`) and
  the batch are sent that way. Rewrite a prompt before "開始生成" and it is measured again.
- **快速單支** is measured the same way (the text that is sent, plus 補充說明).
- **The settings.** Under 進階 the field is 「每段秒數（自動）」, reads `自動`, and cannot be
  typed in. Under it: 「依每段字數決定，2–30 秒」, and once there is a plan
  「…。目前的分鏡：每段 5–9 秒」. 解析度 is unchanged and editable.

**Two things to know before the first real run:**

1. **Clips are longer, so plans cost more.** The old setting was 5 s for every clip. Now a
   default-size scene is 9 s, and a scene filled to a model's prompt limit (brief 022) is
   30 s whenever that limit is 1 393 characters or more. A 20-scene plan that was 100 s of
   video is 180 s at the default size and up to 600 s with model-sized scenes. The confirm
   step's credits quote is at the new lengths — it is the number to read.
2. **重生／全部重生 do not change a clip's length yet.** See the first item below.

## EXPECTED vs SAW

- **Retry at the re-measured length.** EXPECTED (brief): on 重生／全部重生 the duration is
  recomputed from the textarea, so an edited scene is generated at its new length. SAW:
  `POST /batches/{id}/scenes/{sceneId}` (`apps/server/src/server.ts`, `regenerateScene`)
  reads `input.prompt` only and builds the new request as `{ ...scene.request, prompt }` —
  the `durationSec` the scene was first sent with. The brief's "the server's per-scene
  `durationSec` in `/batches` is already supported" is true of `/batches` and not of this
  route. BUILT: the panel measures again and sends `{ prompt, durationSec }`; the server
  ignores the extra field today (it does not reject unknown fields — read in the code, not
  run). So the retry tests pin what the panel **sends**, not what the clip **is**. Until the
  server takes the field (a few lines there plus validation, with its own tests), a rewrite
  that should change the length needs "重新生成全部" — a new batch, which does carry it.
  This is not red in the gate; it is a gap between the brief's intent and the result.
- **When a scene is measured.** EXPECTED: after `splitLazy()`, and again on 重生／全部重生.
  BUILT: those, and also whenever the plan is brought back from storage, a prompt textarea
  fires `input`, or the prompts are synced before a quote or a batch. Otherwise a prompt
  edited before "開始生成" would have gone out with the length of the text it replaced.
- **The stored `duration`.** EXPECTED: keep the `#duration` id, "a persisted storage key".
  BUILT: the id and its place in `PERSISTED` are kept; the panel no longer restores it into
  the field or saves from it (the field would otherwise show a stale `12`, or store `自動`).
  What an earlier version stored stays in `chrome.storage.local`, unread. It is not retired
  — that is the owner's call (Follow-ups).
- **`durationForChars(0)`.** The brief's formula gives 2 for an empty text and that is what
  it returns; an empty prompt is refused before anything is sent, as before. "Bad input"
  is: not a number, `NaN`, ±`Infinity`, negative → `undefined`, and a request built with
  that carries no `durationSec` at all.
- **What is measured.** `prompt.length` as written in the brief — JavaScript string length,
  untrimmed. Trailing blank lines typed into a textarea count (48 of them is a second),
  though the server is sent the trimmed prompt.
- **Gate 1, "no assertion weakened".** 25 existing tests asserted the behaviour this brief
  replaces (5 s everywhere; the stored length restored and sent; the field typed into). Each
  was updated to the new value, none deleted — listed below so the orchestrator can judge.

## Gates

| # | Gate | Result |
|---|------|--------|
| 1 | `node --test packages/providers apps/server apps/extension` green, ≥ 466, nothing deleted or weakened | **474 pass, 0 fail, 0 skipped.** providers 119, server 211, extension 144 (136 → 144). No test deleted. 25 existing extension tests had expectations changed — "Existing assertions changed". |
| 2 | The tests the brief names | All present — "Where each is tested". |
| 3 | Browser: the panel loads, the field cannot be edited, the note updates after a stubbed plan | **Not run — the orchestrator's gate.** No browser was opened. |
| 4 | README + report | `README.md` (new section "Clip length follows the text (brief 023)"; corrections in the settings list, "Scene plans", the MCP section, the brief 022 section and the retry route), this file. |
| 5 | No live MCP/API call by the coding agent | **Held.** The extension test file's `fetch` refuses and records for the whole file and its last test checks nothing tried (green). Nothing but the test suite and two offline throwaways was run; no server was started. |

### Where each is tested

All in `apps/extension/test/api.test.js`; names start with `brief 023`.

| The brief asks | Test |
|---|---|
| `durationForChars(240) === 5`, short clamps to 2, 2000 clamps to 30, bad input gives no duration | "durationForChars: one second per 48 characters…" — literals on both sides of every boundary (96/97, 240/241, 1392/1393), 0–3000 all whole seconds in 2–30 and never decreasing, 15 non-counts → `undefined`, `48 === 240 / 5`, and a request built from a bad input has no `durationSec` key |
| a plan's scenes carry their own durations | "popup: each scene of a plan carries its own length…" — the server's real chunker cuts a text into prompts of 420 / 216 / 411 characters; the note reads 「每段 5–9 秒」 |
| `/quote` bodies carry each scene's `durationSec` | same test: the exact `/quote` body, `9, 5, 9`; "buildQuoteBody: a scene is quoted at its own length…" (the scene's own wins, the fields' one is only a fallback, an out-of-range length still throws); and the updated brief 020 and 022 popup tests |
| `/batches` bodies carry each scene's `durationSec`, not one global value | same test: after two prompts are edited the exact `/batches` body is `2, 21, 9` at the chosen resolution; every scene of every request equals the measure of its own prompt, and none carries the `8` typed into the field or the `12` in storage. "a plan edited … without an input event…" covers a textarea changed with no `input` event (390 → 9 s, 1 393 → 30 s) |
| edited prompts are re-measured on retry | "popup: 重生 and 全部重生 measure the prompt again…" — 重生 with a 500-character rewrite sends `durationSec: 11`; 全部重生 sends 30 for a 2 000-character rewrite and 2 for an untouched scene; shortened to 100 characters and retried, 3. **What is sent — see EXPECTED vs SAW.** |
| the single clip is measured too | "popup: the single clip is measured too…" — 240 → 5 s (with `12` in storage), a line → 2 s, + 補充說明 → 250 characters, 6 s; 5 000 characters → the 2 000 that are sent, 30 s |
| the UI field is read-only | "the markup and the wiring…" — `<label for="duration">每段秒數（自動）</label>`, `<input id="duration" type="text" value="自動" readonly>`, its note, one input in the fold and no new field, no `type="number"` left; `popup.js` never reads `$("duration")`, skips it in restore and in save; 解析度's select and its two uses unchanged. Popup-driven: typing into the field and firing `input`/`change` stores nothing and changes no request |
| the range note updates after a plan | "the note under 每段秒數（自動）…" (`describeDurations`), and in the popup tests: the rule before a plan, 「每段 5–9 秒」 after it, 「9–21」 and 「2–21」 as prompts are edited, 「17–30」 for a model-sized plan (brief 022 test), 「每段 2 秒」 for a restored plan |

## Existing assertions changed

25 tests were red after the change; each was updated to the new behaviour, none deleted.
Where a value was replaced, the new one is as exact as the old. Titles were reworded only
where the old title had become false.

| What changed | Tests |
|---|---|
| A single clip of "a cat walks in" (14 characters): `durationSec: 5` → `2` | Higgsfield from the first open; an install with a pika key… (was `3`, the stored length); a saved comfy provider…; Higgsfield 帳號: closing the settings…; brief 018 stale limits; logged in and no credential anywhere; a credential saved from before and a login; a server that cannot be asked about a login; brief 020 models in the dropdown; brief 020 not logged in; brief 020 character image |
| A batch's scenes: `durationSec: 5` each → the measure of each prompt (`secondsOf(prompt)`; the function is pinned by literals in its own test) | an install left on 全本機模式; Higgsfield from the first open; a saved comfy provider…; fresh install: 製作影片 makes a plan…; brief 018 a plan and a batch saved by a local run; logged in and no credential anywhere; brief 020 models in the dropdown |
| `/quote` scenes: `durationSec: 5` (and `8` after the field was changed) → the measure of each prompt; typing `8` into the field is kept in the test and now must change nothing and store nothing | brief 020 confirm step credits; brief 022 a plan is sized… (also now pins `[30, 30, 30, 17]` and the note) |
| `$("duration").value`: `"5"` / stored `"3"` / stored `"12"` → `"自動"`; the storage assertions beside them are unchanged (the old value is still there) | fresh install: one path; an install with a pika key…; Higgsfield from the first open; a Higgsfield install reopened (retitled); brief 018 stale limits (retitled); brief 022 a plan is sized… (retitled) |
| Markup: `<input id="duration" type="number" min="2" max="30" step="1" value="5">` → the read-only input, its note built from `HIGGSFIELD_LIMITS`, and no `type="number"` anywhere | the settings are Higgsfield's…; brief 022 app.html is the side panel's document |
| Ids: `durationNote` added after `duration` (60 ids, was 59; the fold holds `duration, durationNote, resolution`) | the text-LLM presets…; brief 022 app.html… (retitled) |
| Source: `buildQuoteBody(chapter.scenes, { duration: $("duration").value, ...accountFields() })` → `buildQuoteBody(chapter.scenes, accountFields())` | brief 020 the wiring |
| Source: `regenerateScene(base, id, scene.id, { prompt…` ×2 → `…, retryBody(` ×2 | brief 021 the markup and the wiring |
| Retry bodies: `{ prompt }` → `{ prompt, durationSec: 2 }` (all those prompts are under 97 characters) | brief 021 one click sends every failed scene…; brief 021 a scene that cannot be sent again… |

## What changed

- `apps/extension/api.js` — `CHARS_PER_SECOND` (48), `durationForChars`, `DURATION_NOTE`,
  `describeDurations`; `buildQuoteBody` prefers `scene.duration` over `fields.duration`.
  Comments on `SETTINGS_FIELDS` and `regenerateScene` say what is now true. `usableSettings`
  and `buildRequest` (the 2–30 validation) are untouched.
- `apps/extension/popup.js` — `measure(scene)` (the one place `scene.duration` is set),
  `showDurationNote()`, `retryBody(prompt)`; the single clip, the batch, the quote and both
  retries take their length from a prompt; `duration` is skipped in restore and in save.
- `apps/extension/app.html` — the read-only field with its label and note (`durationNote`,
  the one new id), a grey style for a read-only input, and the `.pair` rule widened to the
  `div` that now holds label, field and note.
- `apps/extension/test/api.test.js` — the updates above and eight new tests.
- `README.md`, this file.

## Unverifiable here

- **A real Chrome (gate 3).** Not opened. Unconfirmed: how the read-only field and its note
  look in the 進階 fold at panel width (the CSS is pinned as text, never rendered), and that
  `readonly` is all a browser needs — the tests check the attribute, and separately that a
  typed value changes nothing even where the stub lets one through.
- **What Higgsfield does with these lengths.** No clip was generated. 2–30 s is Wan 3.0's
  range; with a login the model is `auto` or one of the account's, and what each accepts
  (many take only a few fixed lengths) is Higgsfield's to say — a refused length comes back
  as that scene's error. Before brief 023 every clip asked for 5 s, so this was never
  exercised with 9, 17, 21 or 30.
- **Credits.** No quote was asked for. How the price grows with length is Higgsfield's.
- **Quote traffic.** The server asks `estimate_video_cost` once per distinct clip length
  (read in `apps/server/src/server.ts`, `quote`). A plan was one length, so one call; a plan
  of mixed lengths is up to one call per scene, on every refresh of the credits line. Not
  measured against the live service.
- **The retry body on the real server.** That an unknown `durationSec` is ignored and not
  refused was read in the route, not run (the extension tests use a stub server).

## Follow-ups (not done — outside this brief)

- **Server: take `durationSec` on `POST /batches/{id}/scenes/{sceneId}`.** Without it a
  retried scene keeps its first length. The panel already sends the field.
- **Per-model lengths.** If a model of the account takes only certain durations, the panel
  could clamp or round to them the way brief 022 reads `promptMax`; today it cannot know.
- **Show the seconds where the owner decides.** The range is in the settings, behind ⚙ and
  the 進階 fold — not on the confirm step, where the spend is approved. A total
  (「20 段・共 180 秒」) in the plan header, or each scene's seconds beside its title, would
  put it there. The brief asked for the note only, and no new field.
- **The quote does not follow typing.** Editing a prompt updates the note at once; the
  credits line is re-quoted when the plan is re-rendered or the settings are closed, as
  before. It mattered less when the length did not depend on the text.
- **Retire the stored `duration` key** (delete it on opening, like the keys of brief 018)
  once there is no wish to go back to a manual length.
- **`docs/decisions.md`** has no entry for this brief: it is not in the brief's list of
  files. The calls made are under "EXPECTED vs SAW".
- **Trimmed length.** Measuring the prompt as it is sent (trimmed) would stop trailing blank
  lines from adding seconds.

## Dead ends

- None abandoned. Two slips of my own, both in the tests and both fixed on the first look:
  the first pass of the 25 updates addressed some comment lines by a wrong line number (the
  script checks every line before writing, so nothing was written; redone with the numbers
  verified); and three of my new assertions were wrong on their first run and were corrected
  against the code, not the other way round — I compared against the providers'
  `HIGGSFIELD_LIMITS` (no `defaultDurationSec`) instead of the popup's, miscounted the
  mentions of `DURATION_ID` (5, not 4), and assumed the two-paragraph fixture gives two
  385-character prompts (the chunker gives 390 and 381: 9 s and 8 s). No gate needed a
  second fix attempt.

## Commands run

    node --test packages/providers apps/server apps/extension      # start: 466 pass; after the change: 441 pass, 25 fail; end: 474 pass
    node --test apps/extension                                     # while editing
    node --test --test-name-pattern="brief 023, …" apps/extension/test/api.test.js
    node /tmp/…/p.mjs   # two throwaways outside the repo (deleted): prompt lengths from the server's own lazySplit, for expected values — imports only, no network
    python3 (inline)    # the edits to api.js, popup.js, app.html, the test file and README
    git status / diff / log / config --get / add / commit          # no push, no branch, no history rewrite

No server was started, no browser was opened, no request left the machine.

## Files touched

- `apps/extension/api.js`, `apps/extension/popup.js`, `apps/extension/app.html`
- `apps/extension/test/api.test.js`
- `README.md`, `docs/briefs/023-auto-duration-report.md` (new)

Not touched: `package.json`, `packages/providers`, `apps/server`, `manifest.json`,
`background.js`, `popup.html`, `grab.js`, `docs/decisions.md`, the brief itself and the other
briefs, the untracked dev scripts, the kit, the Pages branch.

## Commits

On `main`, authored `Bo Lin <bo@nissology.ai>`, not pushed:

- `extension: clip length follows each scene's text (每段秒數 is automatic)`
- the commit that adds this report and the README section (`docs: brief 023 report, README`)
