# Brief 028 — lazy mode: one click from text to playable video

## Owner decision (verbatim intent)

「用戶就是要可以在插件裡直接產出，不要這麼多按鈕。要可以直接產出影片，什麼套用分鏡什麼的可以放在進階，預設就是懶人模式。還要跳到 studio操作太麻煩了」

Current v21 panel has too many controls and ends with 「在 Studio 開啟」. That must change.

## Frozen product shape

- **Default ② is ONE button**: 「一鍵產出影片」. Pressing it with the text from ① does the whole
  chain with no further questions: hand the full text to Higgsfield Studio, wait for its breakdown,
  apply it (the press is the owner's approval — read apply_preview first, verify with state, never
  blindly repeat), generate the video clips, and show them in the panel with play/download links.
- **No jump to Studio in lazy mode.** The 「在 Studio 開啟」 link, 其他專案, 重新分析, 套用分鏡,
  確認套用, and the character/episode review lists all move into a **single collapsed 進階**
  section (`<details id="studioAdvanced">`), closed by default. They keep working, they are not
  deleted. The one button stays visible while advanced is open.
- Progress must say which stage it is in (建立專案／Higgsfield analyzing／套用／generating／完成),
  with elapsed time. Reuse the existing 3 s `/studio/status` poll and the 60-minute cap.
- Results: a list of clips with a direct playable/downloadable https URL from Higgsfield. The panel
  never holds a token. Use the existing `isDownloadable`/CDN rules; never show a raw unvalidated URL.
- **Never reintroduce mechanical splitting.** Do not use `/split-lazy`, fixed-length chunks, or our
  1.5B/WebGPU storyboard. The breakdown is Higgsfield's; prompts come from its episodes/characters.
- If the live tools cannot produce clips without guessing prompts, **stop and report** which tool or
  field is missing — do not ship a button that only pretends to generate. A proof-of-concept with a
  hermetic fake MCP is mandatory; no live call, no spend, no credential in tests or chat.

## Suggested implementation shape (owner already approved the intent)

- Server `POST /studio/render {projectId, breakdownId}` (account-only): after `/studio/status` says
  `ready`, read `get_project_script(view:"state")` + `view:"content"`, take Higgsfield's episode
  list and character bible, build one prompt per episode (episode title + the recurring character
  descriptions + the original script material that belongs to that episode — no fixed-length slicing;
  prefer any episode text/brief the tool actually returns), call `generate_video_batch` (≤12
  requests, `params.folder_id` = the project's `default_folder_id`), then `jobs_wait` to terminal,
  and answer `[{index, jobId, status, url}]`. Reuse the existing `queueBatch`/`poll` helpers where
  possible; do not invent a second video provider.
- The panel's 一鍵 button calls the existing `/studio/start`, polls to `ready`, calls the existing
  `/studio/apply` with `confirm:true`, then `/studio/render`, then renders the clips.
- Exact Higgsfield tool argument shapes are in `packages/providers/src/higgsfield-mcp.ts`
  (`TOOL_ARGUMENTS`) and the owner's live tool list; verify before using. If a field is uncertain,
  stop and report instead of guessing.
- Existing `/studio/*` routes, adopt, restart, picker, apply-verification and all dormant legacy
  code stay. Do not change the generation adapters, pricing UI (there is none), or the OAuth flow.

## Contract

- Repo `~/vivid` `main`, HEAD at `fbdc318`. Work on `main`, no branches, no history rewrite,
  **no push**. Commit author `Bo Lin <bo@nissology.ai>`. No new Node dependency. Normative provider
  contract `packages/providers/src/types.ts` unchanged.
- Files you may touch: `packages/providers/src/higgsfield-mcp.ts` + its test,
  `apps/server/src/server.ts` + `apps/server/test/studio.test.ts`,
  `apps/extension/{api.js,popup.js,app.html}` + `apps/extension/test/api.test.js`,
  `README.md`, `docs/decisions.md`, `docs/briefs/028-lazy-render.md` and `-report.md`.
  Leave the kit, Pages branch, untracked dev scripts, other briefs and other providers alone.

## Done when

1. `node --test packages/providers apps/server apps/extension` green, count >= 567; no test deleted
   and no assertion weakened.
2. Hermetic tests: one button posts the whole text exactly once; polls to ready; apply is read-then-
   confirmed once with state verification; render uses ≤12 `generate_video_batch` requests with the
   project's folder id, polls jobs to terminal, and returns only validated https URLs; failure at
   each stage says so in the panel; advanced controls are present but hidden by default; no route of
   the mechanical/LLM storyboard is called.
3. README + decisions + report with EXPECTED vs SAW and a clear list of what remains unverified
   (every live Higgsfield answer, real credit cost, whether episode prompts from the breakdown are
   rich enough).
4. No live MCP call by the coding agent.

## Exits / scope control

Same failure twice with the same output → stop and report EXPECTED vs SAW, no lowered gate. Max 3
fix attempts per gate. No independent reviewer, no mutation testing. If the tool schema cannot
support the chain, that is a **blocked** report, not permission to fake it.

## Acceptance gate (verbatim)

    node --test packages/providers apps/server apps/extension
