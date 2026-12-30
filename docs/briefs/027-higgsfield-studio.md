# Brief 027 — hand the whole text to Higgsfield Studio (script breakdown)

## Owner decision

「複雜的UI也都去掉吧…什麼本機LLM的…用不到的都砍」 → **Studio is the only product UI path.**
Keep the plumbing in code (tests, adapters, routes); remove the controls from the panel: the engine
selector, the whole WebGPU path, the local-LLM fields/notes, the model dropdown, credits/quote
display, the global character-reference upload, 快速單支, the editable scene plan, duration/
resolution, 重生/全部重生, our batch progress and stitch/download player. The user grabs text,
hands it to Studio, reviews its characters/episodes, opens Studio to generate and downloads there.
Settings keep only Server URL and Higgsfield login/logout (plus health status). This is an
additional mode in code but the only one on screen.

Live tool facts (owner's `/mcp/tools` artifact; never guess):
- `list_workspaces()` → workspaces with `is_selected`.
- `create_project(name, workspace_id, idempotency_key, surface:"cinematic_studio")` →
  `{project_id, workspace_id, studio_url, default_folder_id}`.
- `update_project_script(workspace_id, project_id, action)` where action is one of
  `{type:"write", content}` (up to 500 000 chars), `{type:"start_breakdown"}`,
  `{type:"apply", breakdown_id}`.
- `get_project_script(workspace_id, project_id, view:"state"|"breakdown", breakdown_id)` →
  `{script, breakdown:{id,status,characters,episodes…}, links}`; `status` reaches `ready`/`failed`.
  `view:"apply_preview"` shows what apply will create; apply needs explicit owner approval.
- `generate_video` / `generate_image` accept `folder_id` for placing results into a project.

## Frozen decisions

- **Server/provider**: add these calls to the existing `HiggsfieldMcpProvider` (one place for all
  tool argument shapes), with the same redaction/URL and error rules as the existing methods.
  No new Node dependency, no `package.json` change, no client-supplied workspace/project id.
- **Routes** (account-only, same `accountTools` guard as `/character` etc.):
  - `POST /studio/start` `{text, name?}` → resolve the selected workspace, create a
    `cinematic_studio` project with a server-generated idempotency key kept only until the call
    returns, write the full text (no chunking, no local storyboard), start the breakdown, answer
    `{projectId, workspaceId, studioUrl, breakdownId}`. Reject empty/oversized text with a clear
    message; never send our prompt suffix or character guesses.
  - `GET /studio/status?project=<id>` → poll `get_project_script(view:"breakdown")`, answer
    `{status, characters:[{name,description?}], episodes:[{key,ordinal,title}], breakdownId}`.
  - `POST /studio/apply` `{projectId, breakdownId, confirm:true}` → fetch `apply_preview`, show
    what it will create, then apply only with `confirm:true`; no auto-apply, no auto-purchase.
  All three store no text on disk; project ids stay in memory with the login and are cleared on
  logout/relogin.
- **UI (simplified)**: `app.html` has only ① 抓出文本, ② 製作影片 with one button
  「交給 Higgsfield Studio（全文）」, the Studio progress/status line, the returned character and
  episode lists for review, 「在 Studio 開啟」 (`studioUrl`) and an explicit 「套用分鏡」 button
  that calls `/studio/apply`. Generation and download happen in Higgsfield's Studio UI — say so
  plainly in the copy. There is no engine selector, no WebGPU/local-LLM controls, no model or
  credits display, no global character image field, no 快速單支, no editable scene list, no
  duration/resolution, no 重生, no batch progress/player. Settings keep Server URL and login.
  Keep the underlying code/tests for the removed paths intact but unreachable from the panel;
  do not delete routes or adapter methods just because their UI is gone.
- **Scope boundary**: do NOT try to drive Studio's internal scene-generation UI through
  `use_higgsfield` in this brief — that tool's action/page vocabulary needs a live account to
  discover. Record it in the report as the next milestone. Do not change `/batches`, credits,
  WebGPU code, bulk retry, or the character-image route.
- No live MCP call by the coding agent, no spend, no key, no new dependency.

## Contract

- **goal**: the owner can hand a whole chapter to Higgsfield and get its own storyboard and
  character bible, without our small model guessing them.
- **inputs**: repo `~/vivid` `main` (v19.4 at `4e49593`, 525 tests green), this brief, the live
  tool schemas above.
- **output**: local commits on `main`, no push; orchestrator verifies/pushes/rebuilds the kit.
- **constraints**: work on `main`, no branch/history rewrite/**no push**; commits authored
  `Bo Lin <bo@nissology.ai>`.
- **done_when**:
  1. `node --test packages/providers apps/server apps/extension` green, count >= 525; no test
     deleted, no assertion weakened.
  2. Tests with the project's hermetic MCP fakes: exact tool names/argument shapes above;
     selected workspace only; full text written unchanged; idempotency key stable on retry;
     breakdown polled to ready/failed with characters/episodes parsed; apply requires confirm and
     uses `apply_preview` first; routes refuse non-account callers and clear on logout;     the panel has no `#splitEngine` / `#llmBaseUrl` / `#characterFile` / `#quickSingle` / `#startBatch` controls
     remain in `app.html`; 製作影片 posts the full text to `/studio/start` and never calls
     `/split`, `/split-lazy` or the WebGPU host; apply needs confirm.
  3. Orchestrator: browser check of the panel with a stubbed server, no live Studio call.
  4. README + decisions + report with EXPECTED vs SAW and unverifiable fields (real Studio
     breakdown, real generation, credits).
  5. No live call by the coding agent.

## Exits / scope control

- Same failure twice with the same output → stop and report EXPECTED vs SAW. Max 3 fix attempts
  per gate; never lower a gate. Add a failing test before a bug fix.
- No independent reviewer, no mutation testing.
- Problems outside this scope go in the report, not into this change.

## Acceptance gate (verbatim)

    node --test packages/providers apps/server apps/extension

## Authority

- Files you may touch: `packages/providers/src/higgsfield-mcp.ts`,
  `packages/providers/test/higgsfield-mcp.test.ts`, `apps/server/src/server.ts`,
  `apps/server/test/*.ts`, `apps/extension/{api.js,popup.js,app.html}`,
  `apps/extension/test/*.js`, `README.md`, `docs/decisions.md`,
  `docs/briefs/027-higgsfield-studio.md` and its `-report.md`. Leave other briefs, other
  providers, `scripts/`, the kit, untracked dev scripts and the Pages branch alone. No push.
