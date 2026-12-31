# Brief 029 — loaded project: one-click render reuses it

## Owner question and decision

Owner asked 「為啥不能載入專案生成」. Root cause, confirmed in the code:

1. `list_projects` answers `default_folder_id`, but our picker discarded it.
2. `POST /studio/adopt` therefore stored a project with no `defaultFolderId`, and
   `/studio/render` deliberately refuses such a project (409), because `generate_video_batch`
   must write into a folder.
3. `oneClickVideo()` always calls `/studio/start`, so a loaded project was never used.

Owner did not answer the choice prompt; default to the recommended, fewest-buttons behaviour:
**when a Studio project has been loaded (via the picker in 進階, or auto-adopted after a server
restart), the same 一鍵產出影片 button renders that project instead of creating a new one.**
Still no extra button in the default panel. Still no re-upload, no new project, no apply twice.
Generation still costs credits at Higgsfield.

## Required behaviour

- Provider `studioProjects()` also returns `defaultFolderId` when the `list_projects` entry carries
  `default_folder_id` (a string id); otherwise empty string. Keep the read-only `list_projects`
  call and its current arguments unchanged.
- The panel's picker passes that id through `studioAdopt`; server `/studio/adopt` accepts the
  optional `defaultFolderId` field and stores it on the project record. It must still reject a
  project that is not known to Higgsfield for the logged-in account.
- `oneClickVideo()` checks the held project before stage 1:
  - If a held project has a `readyBreakdownId`/`breakdownId` and is still known to the server, it
    skips `/studio/start` entirely, does not post the text, and proceeds from the apply stage.
    The status wording must say it is using the loaded project, not that it is creating one.
  - If no project is held, today's behaviour stays: `/studio/start` once with the whole text.
  - If the held project's breakdown is not ready, say so clearly and point to 進階; never silently
    start a new project with the text.
- A repeat press on the same loaded project must not spend twice: the server's existing
  `resumed` render check and one-render-per-breakdown guard stay authoritative.
- `/studio/render` still refuses a project with no folder id; with the picker now carrying it,
  an ordinary loaded project can render without re-uploading. Keep that 409 as the honest failure
  for a project whose folder truly cannot be found.
- The 進階 controls and every existing route stay. No new top-level button; no return to Studio.

## Contract

- Repo `~/vivid` `main`, HEAD `08da499`. Work on `main`, no branches, no history rewrite, **no push**.
  Commit author `Bo Lin <bo@nissology.ai>`. No new Node dependency; no change to
  `packages/providers/src/types.ts`; no live MCP call, no credential.
- Touch only: `packages/providers/src/higgsfield-mcp.ts` + test,
  `apps/server/src/server.ts` + `apps/server/test/studio.test.ts`,
  `apps/extension/{api.js,popup.js,app.html}` + `apps/extension/test/api.test.js`,
  `README.md`, `docs/decisions.md`, `docs/briefs/029-loaded-project.md` and `-report.md`.
- Do not touch the kit, untracked root scripts, other briefs, other providers, OAuth or the
  generation adapters.

## Done when

1. `node --test packages/providers apps/server apps/extension` green, count >= 583. No test
   deleted, no assertion weakened without listing it in the report.
2. Hermetic tests prove: picker keeps `default_folder_id`; adopt stores it; one click with a held
   project makes **no** `/studio/start` call and posts no text; one click with no held project
   still posts the whole text once; a held project with an unready breakdown is reported, not
   replaced; render on a loaded project uses the stored folder id; a repeat press returns the
   existing render.
3. A real-Chrome stub smoke is run against the extension (reuse
   `~/.hermes/cache/scratch/verify-one-click-028.py` as a starting point; scripts in that scratch
   dir are not part of the repo). Record EXPECTED vs SAW in the report.
4. README + decisions + report: what is verified with stubs, what still needs a live account.

## Exits

Same failure twice with the same output -> stop and report EXPECTED vs SAW; max 3 fix attempts;
no lowered gate. If the real `list_projects` turns out not to have `default_folder_id` (only the
published description says it does), that is a blocked report, not permission to guess a folder.

## Acceptance gate (verbatim)

    node --test packages/providers apps/server apps/extension
