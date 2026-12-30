# Brief 025 — generate character images with Higgsfield and attach them per scene

## Owner decision

「分鏡和角色設定等等的也不是說不花 higgsfield 的錢，如果有這個功能且效果更好那當然是可以」
+「先分析腳本，找出人物，用 higgsfield 先產圖（banana 之類的）再帶入」. Brief 024 (shipped,
`067b8ba`, 481 tests) already plans through a local LLM and shows the character bible. Now spend
Higgsfield image credits to give each character a face and pass it into every scene where the
character appears.

Live tool facts (owner's `/mcp/tools` artifact — never guess):
- `generate_image` takes `{params:{model:"auto", prompt:"…"}}`; its answer is
  `results[].results[].rawUrl` (an HTTPS image URL).
- `media_import_url` takes `{url, type:"image", filename}` and returns `media_id` — the value
  `generate_video`'s `medias[].value` expects.
- `estimate_image_cost` exists; use it for a quote only if cheap to add, never invent USD.

## Frozen decisions

- **Structured characters from the local LLM.** Extend `apps/server/src/llm.ts` (`ScenePlan`,
  `Scene`, `splitSystemPrompt`, `parseScenePlan`) so the JSON also carries
  `"characters":[{"name":"…","description":"…"}]` and each scene carries
  `"characters":["name",…]`. Keep the existing rule that each scene prompt repeats the look
  descriptors. Missing fields stay optional — old LLM replies and existing tests keep working.
- **New account-only route `POST /characters/images`** `{characters:[{name, description}]}`:
  for each character (max 8, description <= 1000 chars, strings only), call MCP `generate_image`
  with `model:"auto"` and a prompt asking for a clean character reference sheet using the given
  description; take `results[0].results[0].rawUrl`, require https and the same URL-safety rules
  the video adapter already uses, call `media_import_url`, and keep `name → mediaId` in the
  server's **memory only**, cleared with the login (`forgetAccount`). Answer
  `{characters:[{name, mediaId, imageUrl}]}`. A generation failure of one character must not
  invent a media id for it. No new Node dependency.
- **Per-scene attach.** Extend `readScenes` so a scene may carry `characters:["name",…]`; look each
  name up in the session map and build `providerOptions.medias` (`{value:mediaId, role:"image"}`)
  for that scene. Unknown name → clear 400; never accept a client-supplied media id or URL.
  Existing one global `account.image` behaviour stays. `/generate` accepts the same names.
  This is the only shape the client may send; no arbitrary `providerOptions` passthrough for
  logins (brief 019's injection fix stays).
- **UI**: in the plan (side panel), show the characters from the LLM with their descriptions and
  a 「產生角色圖（N）」 button; after it succeeds show small thumbnails and let generation start.
  If no images were made, generation still works (text-only character descriptors). Show a note
  that this spends Higgsfield credits; no auto-purchase, no key field. No new settings field.
- Keep the local-LLM plan, per-scene auto duration, model-cap sizing, bulk retry, side panel,
  `/split-lazy` code and all provider contracts otherwise unchanged. No live MCP/API call by the
  coding agent, no key, no spend in this run.

## Contract

- **goal**: one click turns the LLM's character list into Higgsfield reference images and feeds
  each into the scenes where that character appears, so faces stay consistent across the cut.
- **inputs**: repo `~/vivid` `main` (v17+024 at `067b8ba`, 481 tests green), this brief.
- **output**: local commits on `main`, no push; orchestrator verifies/pushes/rebuilds the kit.
- **constraints**: work on `main`, no branch/history rewrite/**no push**; commits authored
  `Bo Lin <bo@nissology.ai>`; no new dependency, no `package.json` change.
- **done_when**:
  1. `node --test packages/providers apps/server apps/extension` green, count >= 481; no test
     deleted, no assertion weakened.
  2. Tests: LLM parse keeps optional characters/scene names and old replies still parse;
     `/characters/images` needs a login, validates counts/lengths, uses `generate_image` then
     `media_import_url`, rejects non-https/odd URLs, never invents an id on failure, clears on
     logout/relogin; scene names become `medias[]` per scene; unknown names get 400; client media
     ids/URLs are refused; UI button + thumbnails appear and a no-image plan still generates.
  3. Orchestrator: browser check of the panel with a stubbed server; no live image spend here.
  4. README + decisions + report with EXPECTED vs SAW, unverifiable fields (real image quality,
     actual credits), and follow-ups.
  5. No live call by the coding agent.

## Exits / scope control

- Same failure twice with the same output → stop and report EXPECTED vs SAW. Max 3 fix attempts
  per gate; never lower a gate. Add a failing test before a bug fix.
- No independent reviewer, no mutation testing.
- Out-of-scope problems go in the report, not into this change.

## Acceptance gate (verbatim)

    node --test packages/providers apps/server apps/extension

## Authority

- Files you may touch: `packages/providers/src/higgsfield-mcp.ts`,
  `packages/providers/test/higgsfield-mcp.test.ts`, `apps/server/src/{server.ts,llm.ts}`,
  `apps/server/test/*.ts`, `apps/extension/{popup.js,app.html,api.js}`,
  `apps/extension/test/*.js`, `README.md`, `docs/decisions.md`,
  `docs/briefs/025-character-images.md` and its `-report.md`. Leave other briefs, other
  providers, `scripts/`, the kit, untracked dev scripts and the Pages branch alone. No push.
