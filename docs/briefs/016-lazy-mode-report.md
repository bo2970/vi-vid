# Brief 016 run report — lazy mode: text → scenes with no LLM key

**Status: built, committed locally on `main` (four commits, listed under "Commits"), not
pushed. Gates 1–5 are green on the evidence below. Nothing is red.**

Tests **336/336** (311 before, +25 new, 0 skipped). Two existing tests were extended, both in
`apps/extension/test/api.test.js`, both listed under "Existing tests touched". Zero new
dependencies; no `package.json` changed; `/split`, the `Job` shape and the batch contract are
untouched.

**The one thing to decide before relying on it:** `/split-lazy` caps at 24 scenes as frozen,
but one `POST /batches` takes 20, and the batch contract was not this brief's to change. The
popup therefore makes lazy plans of 20. See "Contradictions" 1.

**And the one thing nobody has seen yet:** a clip made from a lazy prompt. No live call, no
key, no spend — so whether "raw paragraph + shot description" gives good video on Wan 3.0 is
unknown. See "Unverifiable".

As the brief asked: no independent reviewer round, no mutation testing.

## What changed

- **`apps/server/src/lazy-split.ts`** (new) — synchronous, no imports but a type.
  - `cleanText()` — strips what HTML leaves in pasted text: `<script>` / `<style>` blocks and
    comments with their content, tags (a block tag or `<br>` becomes a line break), character
    references (`&nbsp;`, `&#x3002;`; an unknown name stays as written), zero-width and
    control characters, runs of spaces, full-width indents. Words are never touched.
    `a < b and c > d` and `AT&T;` survive.
  - `chunkText(text, charsPerScene, maxChunks)` — paragraphs (blank-line separated) are packed
    whole while they fit; a paragraph that does not fit closes the chunk at the paragraph
    break and is itself packed sentence by sentence (`。！？!?`, a full stop before a space or a
    closing quote, a line break; closing quotes/brackets stay with their sentence); only a
    sentence longer than a whole chunk is cut — after a comma or space in the second half of
    the room, else at the limit, never between the halves of a surrogate pair.
    Invariant, tested: no chunk is longer than `charsPerScene`, and uncapped, the chunks hold
    the whole cleaned text in order.
  - Tiny chunks: a chunk under a sixth of the limit (40 of 240) is not closed at a paragraph
    break — it takes sentences of the next paragraph. See "Contradictions" 4 for the two cases
    where it still stands alone.
  - `lazySplit(text, {maxScenes, charsPerScene})` → `{style: "", scenes: [{title, prompt}]}`.
    `prompt` = the chunk, a blank line, `LAZY_SHOT_SUFFIX` (one English sentence: cinematic
    5-second shot, one take, slow camera move, natural lighting, shallow depth of field, no
    subtitles / captions / on-screen text). `title` = the start of the chunk's first line
    (16 characters, then `…`). `maxScenes` is clamped to 1–24, `charsPerScene` to 40–2000.
  - Everything is linear in the text: no regex with a nested or lazy quantifier over the whole
    text; unclosed `<script>` / `<!--` openers are looked for a closer once per kind.
- **`apps/server/src/server.ts`** — route `POST /split-lazy` (`405` for other methods).
  `text` as for `/split` (1–100 000 characters, not blank); `maxScenes` a positive integer
  (more than 24 is not an error — the cap holds); `charsPerScene` an integer 40–2000; `400`
  otherwise, and `400` when the text is nothing but markup. It reads no `llm`, no `apiKey`,
  calls nothing, and is not tied into the local-LLM memory orchestration (it loads no model).
  `apps/server/src/llm.ts` was allowed but did not need a change.
- **`apps/extension/api.js`** — `SPLIT_LAZY` / `SPLIT_LLM` / `SPLIT_MODES`, `splitModeFor(saved)`
  (the fresh-vs-existing rule), `buildLazySplitBody(text)` → `{text, maxScenes: 21}` (one
  argument: no LLM setting can reach it), `splitLazy()` → `{style, scenes (≤ 20), truncated}`,
  `LAZY_PLAN_SCENES = 20`, `LAZY_CHARS_PER_SCENE = 240`; `SETTINGS_FIELDS` gains `splitMode`.
- **`apps/extension/popup.html`** — `分鏡方式` select (`懶人（免 key）`, selected; `智慧（LLM）`),
  a `lazyNote` that says what lazy mode does and what happens to 18+ text, and one wrapper
  `llmFields` (hidden as shipped) around the LLM base URL, presets, model, key field and
  `18+ 段落處理`. The plain-text-keys note moved below that wrapper. The provider select is
  untouched.
- **`apps/extension/popup.js`** — `restore()` picks the mode (`splitModeFor`) and writes it
  down on first open; `updateKeys()` hides `llmFields`, `llmKeyField` and `llmLocalNote` in
  lazy mode; `makePlan()` branches — lazy: `splitLazy(serverUrl(), buildLazySplitBody(text))`,
  reading no LLM field; LLM: as before. The main view says
  `產生分鏡不會呼叫任何 LLM，也不花錢；…` in lazy mode, and after a plan that ran out of
  scenes: `懶人模式一次最多 20 段：文字比較長，後面的部分沒有排進分鏡（可以分次貼上）。`
  `全本機模式` sets 分鏡方式 to 智慧 (its button text promises scene plans from the local LLM).
- **`README.md`**, **`docs/decisions.md`** — see gate 4.

## Gates

| # | Gate | EXPECTED | SAW |
|---|---|---|---|
| 1 | `node --test packages/providers apps/server apps/extension` | green, ≥ 311; tests only added / minimally extended; no `package.json` change | `tests 336, pass 336, fail 0, skipped 0`; two existing tests extended (below); `git diff --stat` over the three `package.json` files empty |
| 2 | chunker and route proofs | each item below has a test | all present and green — table below |
| 3 | popup | selector present; lazy default on a fresh install; LLM key hidden in lazy mode; no LLM key sent from lazy mode | one markup test, four popup tests on the stub DOM, three `api.js` tests — green |
| 4 | docs | README + decisions + this report | written |
| 5 | no live call | none | none: tests contact only `127.0.0.1` ports they opened; nothing else was run |

Gate 2, item by item (`S` = `apps/server/test/lazy-split.test.ts`, 17 tests;
`E` = `apps/extension/test/api.test.js`, +8):

| Required proof | Where |
|---|---|
| Paragraph / sentence boundary chunking | S "paragraphs are packed whole…", "a paragraph longer than the limit is cut between sentences…", "only a sentence that is longer than the limit is cut…", "no chunk is over the limit, and nothing of the text is lost or reordered" |
| Hard cap 24 scenes | S "at most 24 scenes whatever is asked for…" (25, 100, 10⁶, ∞, NaN → 24); route: "maxScenes and charsPerScene shape the plan; 24 scenes is the ceiling" |
| Tiny-chunk merge | S "a tiny chunk is merged into what follows…" |
| HTML artifact stripping | S "cleanText: what HTML left in the text is stripped…" |
| Empty / whitespace text rejected | S "validates its input → 400…" (17 bodies, incl. markup-only text); E popup: blank text is an error on screen, no request |
| Long chapter (> 50k chars) does not hang | S "a long chapter does not hang…": 12 shapes of 50k–100k characters (prose, no boundary, only line breaks, unclosed tags / scripts / comments, `<` runs, `&` runs…), each under 1 s. Measured here: ~17 ms for three 100k-class inputs together |
| Scene plan shape identical to `/split` | S "answers in exactly the shape of /split…": both routes called on one server, shapes and key order compared, same content type |
| Keyless request accepted, no LLM URL hit | S "→ 200 with a scene plan: no key in the request, and nothing is called…": `llmFetch` and `llmUnload` counted (0), global `fetch` recorded (only the test's own request). S "reads no key…": a key sent along is not used, not answered, not logged |
| Existing flow unchanged | S "a lazy plan goes through the existing flow unchanged: /split-lazy → /batches → poll → stitch…" (mock provider registered as `higgsfield`, stand-in ffmpeg) |

Gate 3, item by item:

| Required proof | Where |
|---|---|
| 分鏡方式 selector present | E "the settings have a 分鏡方式 selector — 懶人（免 key）first…" |
| Lazy default on a fresh install; existing installs keep the LLM | E "分鏡方式: 懶人 for a fresh install, 智慧 for an install that already stored anything…"; popup "fresh install: 懶人 is the default…"; popup "an install with a cloud LLM key: it stays on 智慧 until switched…" |
| LLM key hidden in lazy mode | the same two popup tests (`llmKeyField.hidden`, `llmFields.hidden`, before and after opening the settings, after choosing a provider, after reopening) |
| No LLM key sent from lazy mode | E "buildLazySplitBody: the text and a scene count, nothing else…"; popup "…the key never leaves — not to /split, not to /split-lazy": a stored OpenRouter key, every request of two sessions scanned for it; `/split` is not called at all until the user switches back |
| Works for any provider incl. Higgsfield | popup "fresh install…": the lazy plan goes to `/batches` with `provider: "higgsfield"` and its credential; pika in the two others |

## Existing tests touched

Both in `apps/extension/test/api.test.js`:

1. "the persisted fields are the six legacy keys, the settings and the draft…" — the expected
   list gains `"splitMode"` (one line), as it gained `"higgsfieldKey"` in brief 015.
2. "popup, fresh install: a scene plan is made with no key anywhere…" (brief 014) — two lines
   added at the top that choose 智慧 before anything else. The test asserts that a fresh
   install's `製作影片` goes to `/split` with the local LLM; this brief freezes the opposite
   default. Its assertions are unchanged. See "Contradictions" 2.

## EXPECTED vs SAW

Nothing is red. What did not go as first written, during the run:

- **Two of my new server tests failed on their first run — the expectations were wrong, not
  the code.** (a) `cleanText` on the HTML sample: EXPECTED one leading line break and five
  between two paragraphs; SAW two and four — I had miscounted the tags (`<div><h1>` is two
  breaks; `</p>`, script, style, `<p>` is four). (b) the route test: EXPECTED the 16-character
  opening paragraph as a scene of its own; SAW it packed with the next paragraph (16 + 1 + 194
  ≤ 240) — which is the packing rule working. Both expectations were recounted by hand and
  corrected; no behaviour was changed to get green.
- **Three existing extension tests failed after the popup change**, as designed or by my
  wording: the two under "Existing tests touched", and "…nothing of the translation", which
  forbids `翻譯` anywhere in the popup — my lazy note said 「不翻譯」. Reworded to
  「保留原文的語言，不改寫」; that test is untouched.

## Contradictions in the brief

1. **Cap 24 vs one batch of 20 — open, an owner decision.** "Cap `maxScenes` at 24" and "the
   existing batch/confirm/stitch flow works unchanged" and "no change to the batch contract"
   cannot all hold for a 21–24-scene plan: `POST /batches` answers
   `400 scenes must be an array of 1 to 20 scenes` (asserted in the flow test, so the fact is
   on record). Built: the route caps at 24 as frozen; the popup asks for a plan of 20.
   Options: raise `MAX_BATCH_SCENES` to 24 (20% more spend per click, a batch-contract
   change), or lower the lazy cap to 20. Recommendation: lower the cap to 20 — one number,
   and the cheaper one.
2. **"Fresh installs default to lazy" vs brief 014's fresh-install test**, which asserts the
   opposite. Resolved in favour of this brief (it is the newer frozen decision); the old test
   now selects 智慧 first.
3. **"Scene plan shape identical to `/split`" vs telling the user the text was cut off.** A
   `truncated` field would break the shape. Built instead: the popup asks for 21 scenes and
   keeps 20 — a 21st coming back is exact proof the text went on. Shape untouched.
4. **"Merge tiny chunks into the next one" vs "never cut a sentence if a boundary exists" vs
   "a hard character limit".** The limit and the sentence rule win. A tiny chunk stands alone
   when (a) the very next sentence does not fit beside it (a 3-character heading before a
   239-character sentence), or (b) it is the end of the text (`（本章完）` becomes a scene; the
   user can delete it in the plan).
5. **"Existing installs keep their current LLM setup" has no marker to go by.** Built: an
   install with *anything* in `chrome.storage.local` is existing → 智慧; an empty one → 懶人;
   the result is stored on first open so it cannot flip later. An existing install that never
   stored a thing is indistinguishable from a fresh one and becomes 懶人.
6. **Unspecified, decided here:** text past the cap is dropped (the first N chunks, not a
   sample across the chapter); `maxScenes` above 24 is clamped, not a `400`; `charsPerScene`
   is 40–2000; "tiny" is a sixth of the limit; the suffix is English and fixed (the "keep the
   source language" rule is applied to the chunk); "HTML artifacts" is the list under
   `cleanText` above; `style` is `""`.
7. **Brief says inputs are "v9 at `a362bc8`"**; work started from `1fd992e` (the brief's own
   commit on top of it). No effect.

## DEAD ENDS

Approaches weighed and dropped before they were built — nothing here was written and reverted
(the one thing that was, the 「不翻譯」 wording, is under "EXPECTED vs SAW").

- **Guessing truncation in the popup from lengths** (`text.length > 20 × 240`): misses the
  common case — chunks end on sentence boundaries and run under-full, so a 4 500-character
  chapter is cut off without tripping it. Replaced by the 21-scene probe.
- **A `truncated` field (or a response header) from the server**: breaks "shape identical" /
  needs header plumbing in `api.js`'s `call()`. Not built.
- **Naming `nsfw` in the popup's lazy note**: an existing test forbids the word in the
  extension sources (brief 014's "no uncensored model is named"). The note says 內容審核
  instead; the README uses the API's own status name.
- **Whole-text regexes for paragraphs and script blocks** (`\n\s*\n`, `<script[\s\S]*?</script>`):
  quadratic on adversarial input (many unclosed openers). Not used; line splitting and a
  one-closer-search-per-kind scan instead.

## Unverifiable in this run

- **Clip quality from lazy prompts.** No provider was called. A raw paragraph of prose plus
  one English shot sentence is not what any video model's prompt guide describes; it may
  work well, or the model may fix on dialogue text. First live batch will tell.
- **Higgsfield's prompt length limit**, if it has one: a lazy prompt is up to 240 + ~185
  characters. Not documented in what this repo has recorded; not checked live.
- **"Not billed" for a moderated clip** is repeated from brief 015 / the brief, not observed.
- **The real popup in Chrome.** The popup tests run `popup.js` on the stub DOM of the existing
  suite: wiring, not rendering. Nobody has looked at the settings view with the new selector.
- **The sub-second bound** is measured on this machine only (about 17 ms for 300k characters).

## Follow-ups (not done — outside this brief)

- Decide 24 vs 20 ("Contradictions" 1).
- The server's test page (`GET /`, `testpage.ts`) has no lazy option: not in the allowed files.
- 補充說明 is ignored by chapter plans; in lazy mode it would be the natural place for a style
  line or character description prepended to every prompt — the nearest thing to `style`
  without an LLM.
- "Continue from where the plan stopped" for long chapters, instead of pasting the rest.
- README's "Pieces" section still calls the extension and server "planned".
- Brief 018 (WebGPU small-model storyboarding) and "OAuth 為主" are untouched.
- The orchestrator still has to verify, push and rebuild the kit.

## Files touched

- new: `apps/server/src/lazy-split.ts`, `apps/server/test/lazy-split.test.ts`,
  `docs/briefs/016-lazy-mode-report.md`
- changed: `apps/server/src/server.ts`, `apps/extension/api.js`, `apps/extension/popup.html`,
  `apps/extension/popup.js`, `apps/extension/test/api.test.js`, `README.md`, `docs/decisions.md`
- not touched: `apps/server/src/llm.ts`, `docs/briefs/016-lazy-mode.md`, every `package.json`,
  briefs 012/014/015, `docs/research/`, `scripts/`, the untracked dev scripts in the repo root.

## Commands run

- `node --test packages/providers apps/server apps/extension` — before (311/311), after each
  step, and last on the committed tree (336/336).
- `node --test apps/server/test/lazy-split.test.ts`, `node --test apps/extension` — while building.
- One throwaway script in `/tmp` printing the chunker's output for a sample passage and its
  timing; deleted.
- `git status`, `git diff`, `git log`, `git config user.name` / `user.email` (read only),
  `git add <paths>`, `git commit` ×4. No `git push`, no branch, no history rewrite.
- No network command of any kind.

## Commits

    server: /split-lazy - a keyless scene plan cut from the text
    extension: 分鏡方式 - lazy mode (no LLM key) is the default of a fresh install
    docs: lazy mode - README and decisions
    docs: brief 016 report - lazy mode
