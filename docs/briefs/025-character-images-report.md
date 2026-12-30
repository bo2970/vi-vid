# Brief 025 run report — Higgsfield character images, attached per scene

**Status: built, committed locally on `main` (listed under "Commits"), not pushed. The
acceptance gate is green. Gate 3 (a real Chrome) is the orchestrator's and was not run here.
Nothing was sent to Higgsfield: no image was generated, no credit spent, so the two tool
answers the feature stands on are the brief's "live tool facts" and nothing I observed. The
one that matters most is under "EXPECTED vs SAW" 1: if `generate_image` does not answer with
the finished image in the same call, every character fails — possibly after being charged.
Try one character before eight.**

Tests **499/499** (481 at `da22946`; +18 here; 0 skipped, 0 deleted). No new dependency, no
`package.json` change, no key, no token, no live call.

## What the owner gets

- **角色圖（可選）** under the character bible: each character the LLM named, its one-sentence
  look, and the scenes it is in.
- **產生角色圖（N）**: Higgsfield draws one reference image per character, one after the other,
  with the login's credits. A thumbnail appears beside each that worked; one that failed says
  why and has none. When all have one the button reads 重新產生角色圖（N）.
- **"開始生成" then sends every scene with the images of the characters in it** — the server
  turns each name into the media id it holds and puts it in that scene's `medias`.
- **It is optional.** A plan with no images generates exactly as before, by login or by
  credential. Without a login the button opens the settings and spends nothing.
- **A note says what it costs in kind, not in number**: Higgsfield credits, 費用以 Higgsfield
  帳單為準, ViVid 不會替你加購. No price is shown for images (none is asked for, none invented).
- **Images last as long as the login on the server**: a logout, a new login or a server
  restart forgets them. The panel then says so and generates without them.

## EXPECTED vs SAW

Nothing is red. These are the places where the brief and what I found, or could check, differ.

1. **"`generate_image` … its answer is `results[].results[].rawUrl`."**
   SAW: nothing — no live call is allowed, and no recorded answer of this tool is in the repo.
   The analogous `generate_video` answer has an empty nested `results` while the job is
   queued and is polled with `job_status`; whether `generate_image` finishes inside the call
   is not in the brief's facts.
   DID: exactly what the brief records. One call, `results[0].results[0].rawUrl` read, nothing
   else tried. If the answer has no such field the character fails with
   `unexpected generate_image answer (no results[0].results[0].rawUrl): <field names> — an
   image may or may not have been made: check the Higgsfield account before generating it
   again`. **No wait-and-poll was guessed.** If the real tool is asynchronous this needs a
   follow-up brief with the recorded answer — and each attempt before that may cost credits.

2. **Frozen answer shape `{characters: [{name, mediaId, imageUrl}]}` vs brief 020's rule.**
   SAW: brief 020's tests carry the comment that a media id never comes to the browser
   (`/character` answers `{present, type, bytes}` only). This brief freezes `mediaId` in the
   answer.
   DID: the frozen shape — the POST answers `mediaId`. The panel's client keeps
   `{name, imageUrl}` and drops the id; nothing in `popup.js`, `api.js` or `app.html` stores
   or sends one (pinned by test), and `GET /characters/images` answers none. A media id in a
   caller's hands is also useless here: no route takes one. The orchestrator may prefer to
   drop `mediaId` from the answer altogether.

3. **"require https and the same URL-safety rules the video adapter already uses."**
   SAW: the video adapter's rule (`isDownloadable`) also allows plain `http` from the MCP
   endpoint's own host, and does not look at credentials or length.
   DID: stricter, since this address is passed to a tool and to the browser: `https:` only, a
   host, no `user:pass@`, no whitespace or control character, at most 2 048 characters.

4. **Gate 1: "no assertion weakened."**
   SAW: one existing test went red on the product change — the pinned list of ids in
   `app.html` (four new ids).
   DID: the list was extended and its count moved 66 → 70; still exact. Two more existing
   tests were made to cover more, not less. All three are under "Existing assertions changed".

5. **"`splitSystemPrompt` … each scene carries `"characters": ["name", …]`."**
   SAW: an existing test holds the prompt to 17 lines and to its exact last line
   (`"scenes": [{"title": "...", "prompt": "..."}, ...]}`).
   DID: the test is untouched. The prompt asks for the per-scene array in a rule line
   ("Give every scene a "characters" array too…") and shows the top-level list in the JSON
   example; **the example scene does not show the array**. A model that copies the example
   may leave it out — which is why a scene without the array falls back to the characters its
   prompt names. Changing the example line means changing that pin; left for the orchestrator.

6. **"`estimate_image_cost` exists; use it for a quote only if cheap to add."**
   SAW: its arguments and answer are not in the brief's facts.
   DID: not called. No number is shown for images. Follow-up 2.

7. **"`/generate` can accept the same names."**
   DID: by login, `request.characters` is looked up like a scene's. By key the route ignores
   it, as it ignores any field it does not know — unlike `/batches` by key, which answers
   `400`. Not changed: `/generate`'s key path is outside what the brief touches.

## Gates

| # | Gate | Result |
|---|------|--------|
| 1 | `node --test packages/providers apps/server apps/extension` green, ≥ 481, nothing deleted or weakened | **499 pass, 0 fail, 0 skipped.** providers 122 (was 119), server 220 (was 211), extension 157 (was 151). Nothing deleted. "Not weakened": EXPECTED vs SAW 4. |
| 2 | The tests the brief names | All present — "Where each is tested". |
| 3 | Browser: the panel loads, the plan shows the character controls, no secret in DOM/log | **Not run — the orchestrator's gate.** No browser was opened. |
| 4 | README + decisions + report | `README.md` (new section "Character images from Higgsfield, attached per scene (brief 025)"; the routes list, `apps/extension` step 2 and two lines of the brief 024 section), `docs/decisions.md`, this report. |
| 5 | No live call by the coding agent | **Held.** Every test file touched refuses any `fetch` that leaves the machine and its last test checks that none tried. No new test file was added. Nothing was sent to Higgsfield, and no script outside `node --test` was run against any server. |

### Where each is tested

Titles shortened. P = `packages/providers/test/higgsfield-mcp.test.ts`, L =
`apps/server/test/llm.test.ts`, S = `apps/server/test/app-tools.test.ts`, E =
`apps/extension/test/api.test.js`.

| The brief asks | Test |
|---|---|
| LLM parse keeps optional characters / scene names; old replies still parse | L "parseScenePlan: the characters and each scene's names are kept — and a reply without them parses exactly as it did"; L "…a scene that says nothing about who is in it gets the listed characters its prompt names"; L "the system prompt asks for the characters… and keeps every line it was held to"; L "POST /split answers with the characters… and with exactly { style, scenes } when it did not" |
| `/characters/images` needs a login | S the existing route-guard tests, through the `ROUTES` list (401 without a login, 403 off this machine, 501 without the tools), plus `DELETE` → 405 |
| …validates counts / lengths | S "POST /characters/images: generate_image then media_import_url per character…" — 0 and 9 characters, non-objects, non-strings, an extra field (`mediaId`, `imageUrl`, `prompt`), name over 80, description over 1000, a repeated name: each a `400` with no tool called |
| …uses `generate_image` then `media_import_url` | same test: the exact arguments of both calls and their order, per character; P "generateImage: one generate_image call with model auto…"; P "importImage: media_import_url with { url, type: "image", filename }…" |
| …rejects non-https / odd URLs | P the two tests above (`http:`, `file:`, `data:`, `javascript:`, credentials, whitespace, over-long, not a string — nothing imported); S "an image that fails is one character without an image… an address that is not plain https is not imported" |
| …never invents an id on failure | S same test: `generate_image` refused, an answer without the field, `media_import_url` refused or answering without an id → `{name, error}`, nothing held for that name, a scene naming it is a `400`, the others still made; all failing → `502`; P "importImage… one is never made up"; P "generateImage: a call that gets no answer is not sent again" |
| …clears on logout / relogin | S "character images go with the login: gone after a logout, not there for the next login, not kept when the login changes on the way (`409`) — and a scene regenerated later does not send them" |
| scene names become `medias[]` per scene | S "a scene names its characters and gets their images: medias per scene…" — the `generate_video` arguments of each scene, with and without `account.image`, on `/batches`, `/generate` and `/quote` |
| unknown names are 400 | same test (`未知的角色`), on all three routes; nothing submitted |
| client media ids / URLs are refused | same test: a media id or a URL written as a name, and every field of `SCENE_MEDIA_FIELDS` on a scene; by key, `characters` is a `400` |
| UI button + thumbnails appear | E "the markup and the wiring: 角色圖（可選）…"; E "popup: the LLM's characters are listed; 產生角色圖（N）… thumbnails appear, the quote and the batch then name each scene's characters; a failed one keeps none; a new plan starts without any" |
| a no-image plan still generates | E "popup: a plan generates without any image — by login or by credential, with characters listed or not — and 產生角色圖 without a login opens the settings…"; E "popup: reopened, the thumbnails come back from the server — and when it no longer holds them… sends no name, and still generates" |
| (the rules and clients behind the panel) | E "the rules: the plan's characters and each scene's names…"; E "the clients: makeCharacterImage posts one { name, description } and keeps the image's address and nothing else…" |
| (the 32-image bound) | S "the server holds the images of at most 32 characters: the one made longest ago goes first" |

Four one-off checks that the new tests can fail (each a temporary edit, restored from a copy
outside the repo, not committed; not mutation testing): letting `isImageUrl` accept non-https
→ 3 red; not clearing the images in `forgetAccount()` → 1 red; not appending the thumbnail →
2 red; not pruning names the server no longer holds → 1 red.

## Existing assertions changed

Nothing was deleted; no existing test was retitled.

| Test | What changed |
|---|---|
| E "brief 022, app.html is the side panel's document…" (the pinned id list `APP_IDS`) | Four ids added after `planStyle`: `castBlock`, `castList`, `makeCast`, `castStatus`; the count 66 → 70. Still an exact list. This is the only existing assertion whose expected value changed. |
| S the `ROUTES` list the guard tests iterate | Gained `GET /characters/images` and `POST /characters/images`, so the existing 401 / 403 / 501 assertions now run on them too. |
| S the existing method-guard test | One assertion added: `DELETE /characters/images` → 405. |

The fake MCP server of `app-tools.test.ts` gained two tools (`generate_image`,
`media_import_url`) and three switches (`image`, `duringImage`, `imported`); its existing tools
answer as before.

## What changed

- **`apps/server/src/llm.ts`** — `PlanCharacter`; `Scene.characters?`, `ScenePlan.characters?`;
  limits `MAX_PLAN_CHARACTERS` 8, `MAX_CHARACTER_NAME_CHARS` 80,
  `MAX_CHARACTER_DESCRIPTION_CHARS` 1000. The system prompt asks for the list and for each
  scene's names. `parseScenePlan` cleans both (whitespace, caps, case-insensitive duplicates,
  names not in the list dropped) and adds the keys only when there is something in them.
- **`packages/providers/src/higgsfield-mcp.ts`** — `generateImage(prompt)` and
  `importImage(url, fileName)` on `HiggsfieldMcpProvider`, through the same `#callTool` as
  everything else (token scrubbing, timeouts, refusal handling); `isImageUrl`; a dropped
  `generate_image` call is an unknown outcome, never re-sent.
  `HIGGSFIELD_MCP_MAX_IMAGE_PROMPT_CHARS` (4000) is exported from this file only.
- **`apps/server/src/server.ts`** — `/characters/images` (`POST`, `GET`) among the
  account-only routes; the `name → {mediaId, imageUrl}` map, cleared in `forgetAccount()`;
  `characterSheetPrompt`; `readScenes` returns each scene's request **and** its medias,
  refuses media-ish fields, and takes `characters` only with a lookup (by login);
  `forProvider` merges the settings' image and the scene's and no longer passes on an
  incoming `providerOptions`; `/quote` groups by clip length and number of images; `/split`
  answers `characters` when there are any.
- **`apps/extension/api.js`** — the cast rules and clients (`castPlan`, `castButton`,
  `sceneCast`, `makeCharacterImage`, `heldCharacterImages`, `describeCastResult`, …);
  `buildQuoteBody` carries each scene's names.
- **`apps/extension/app.html`** — the `#castBlock` between the bible and the confirm step.
- **`apps/extension/popup.js`** — renders the block and thumbnails, `makeCast`, `syncCast`,
  names kept with the draft, names sent with a batch by login.

## Unverifiable here

- **Everything about the live tools**: that `generate_image` accepts `{params: {model:
  "auto", prompt}}` and answers synchronously with `results[0].results[0].rawUrl`; that
  `media_import_url` answers a `media_id` at once (and not a job); how long either takes —
  the panel says 「每張可能要一兩分鐘」, which is a guess.
- **Actual credits** per image, and whether clips with references cost more.
- **Real image quality**, and whether a "reference sheet" (several views in one image) is the
  right thing to give a video model, compared with a single portrait.
- **Whether `generate_video` takes several `medias`**, how many, with which models, and
  whether `role: "image"` is the right role for a character reference with `auto`. A scene
  with three characters and the settings' image sends four.
- **Whether faces actually stay consistent** across clips — the point of the brief.
- **Whether `rawUrl` expires.** The thumbnail is loaded from it by the panel for as long as
  the server holds it; if it is a signed, short-lived address the thumbnails break after a
  while (the media id is unaffected).
- **Types.** There is no `tsc` on this machine; the TypeScript was run (type-stripped) and
  read, not type-checked.
- **A real Chrome**: layout of the block and thumbnails in the side panel, and that the
  extension's CSP lets the `https` thumbnails load (the manifest sets no CSP of its own, which
  by MV3's default allows remote images — read, not run).
- **A real LLM**: whether the owner's model returns the `characters` list and the per-scene
  arrays, and how well the name-in-prompt fallback does when it does not (e.g. a prompt that
  says "the old man" and never the name → that scene gets no image).

## Follow-ups

1. **Record one real `generate_image` and one real `media_import_url` answer** (the owner's
   run, one character) into fixtures, and fix the adapter to them if they differ — most of all
   if the image is a job to wait for.
2. **An image quote** from `estimate_image_cost`, once its schema is in a brief — shown before
   the click, in credits.
3. **Show the per-scene array in the system prompt's JSON example** (needs the 17-line / last
   line pin moved deliberately).
4. **Let the owner fix a character**: edit a description, regenerate one image, or drop one
   character's image without making a new plan. Today it is all or a new plan.
5. **Editing a scene's prompt does not change who is attached to it**; there is no per-scene
   control for that.
6. **Drop `mediaId` from the POST answer** if the orchestrator sides with brief 020's rule.
7. **Re-export `HIGGSFIELD_MCP_MAX_IMAGE_PROMPT_CHARS`** from `packages/providers/src/index.ts`
   if anything outside the adapter needs it (that file was not in this brief's authority).
8. **`/generate` by key ignores `request.characters`** where `/batches` by key refuses it.
9. **The test page (`GET /`)** knows nothing of character images (not in authority).
10. **Images do not survive a server restart**, by the brief's own rule; if paying again after
    every restart is a nuisance, that rule is the thing to revisit.

## Dead ends

- **Putting the per-scene `characters` array in the prompt's final JSON example** — breaks the
  existing pin on the prompt's last line and line count; moved to a rule line instead.
- **Letting `readScenes` put `providerOptions.medias` on the request and pass it through
  `forProvider`** — it would have re-opened a path for `providerOptions` on login requests
  (the brief 019 fix). The medias travel beside the request (`SceneInput`) and `forProvider`
  builds `providerOptions` itself.
- **Having the panel remember image addresses and names as the truth** — the server forgets on
  logout/restart and a remembered name would be a `400` on "開始生成". Replaced by asking
  `GET /characters/images`.
- **One POST for all characters from the panel** — nothing to show for minutes and one failure
  hides which images exist; one request per character instead.
- **A new test file for the route** — not needed, and a new file needs its own fetch guard
  before a first run; the tests went into the files that already have one.

## Commands run

- `node --test packages/providers apps/server apps/extension` — baseline 481/481; after the
  server-side code 481/481; after the panel code 150/151 in the extension (the id list), then
  493/493; final **499/499**, run again after the docs.
- `node --test packages/providers`, `node --test apps/server/test/llm.test.ts`,
  `node --test apps/server/test/app-tools.test.ts`, `node --test apps/extension` — while
  writing each part, and once each for the per-package counts.
- The four temporary-edit checks above (`cp` to and from `/tmp`, then the affected test file).
- `git status`, `git diff`, `git log`, `git add` of the listed files, `git commit`.
- Reading only: `grep`, `sed -n`, `wc`, `which tsc` (not found). `python3` for text
  replacement in `README.md` and `docs/decisions.md`.
- Not run: `git push`, any browser, any request to Higgsfield or to an LLM, `npm` anything.

## Files touched

- `packages/providers/src/higgsfield-mcp.ts`, `packages/providers/test/higgsfield-mcp.test.ts`
- `apps/server/src/llm.ts`, `apps/server/src/server.ts`
- `apps/server/test/llm.test.ts`, `apps/server/test/app-tools.test.ts`
- `apps/extension/api.js`, `apps/extension/app.html`, `apps/extension/popup.js`
- `apps/extension/test/api.test.js`
- `README.md`, `docs/decisions.md`, `docs/briefs/025-character-images-report.md` (new)

Not touched: `docs/briefs/025-character-images.md`, `packages/providers/src/index.ts`,
`package.json`, `manifest.json`, other providers, `scripts/`, the untracked dev scripts in the
repo root.

## Commits

On `main`, local only, authored `Bo Lin <bo@nissology.ai>`:

- `providers, server, extension: Higgsfield character images attached per scene (角色圖)`
- `docs: brief 025 report, README, decisions`
