# Brief 031 — edit the prompt of a failed clip and retry only that clip

## Owner intent

Owner asked 「失敗的可以修改詞彙再送一是次嗎？」. In v24, a failed clip is terminal. Its prompt
was built server-side from Higgsfield's breakdown, never returned to the panel, and the only way
to try again is another whole press (new/loaded project, all episodes, full spend).

Decision: an edit-and-retry affordance appears **only inside a failed clip row** — no new primary
button. The owner can correct the wording and resend that one episode. Successful clips and the
stitched film are not regenerated; if they remain, keep them. If a stitch existed, invalidate it
and say the film must be re-merged (or re-merge automatically if safe and cheap).

## Required behaviour

- The server's render record keeps the exact prompt used for each clip and exposes it to the panel
  as `prompt` (plain text, length-capped, never HTML/script). Only failed clips need it in the UI,
  but the field may be present for all clips if that is simpler.
- New account-only route, e.g. `POST /studio/render/retry { projectId, breakdownId, index, prompt }`:
  - refuse unless the render exists, the breakdown matches, and the indexed clip is `failed`
    with no playable URL;
  - accept only a plain-text, bounded prompt (reuse the render prompt cap, no new field injection);
  - resubmit **only that clip** through the existing `generate_video` path with the same project's
    `folder_id` and the same account; poll it to terminal with the existing `jobs_wait` helper;
  - on success set that clip to `succeeded` with a validated https URL; on failure keep `failed`
    with the new error and keep the edited prompt so it can be corrected again;
  - never start a new project, never touch other clips, never apply again, never repeat a
    completed retry unless the owner presses again;
  - invalidate any existing stitched film for the render; the panel's merged player is replaced
    by a clear 「已修改，請重新合併」 state, with a small re-merge action reusing the existing
    `POST /studio/render/stitch` route (no new stitch implementation).
- Panel:
  - in each failed clip row show its prompt in a textarea plus a small 「修改後重試這一集」 button;
  - while retrying, disable only that row and say so in the row, not across the whole panel;
  - a retry that fails says why beside the row; a retry that succeeds shows the clip normally;
  - a clear note near the retry says each retry spends Higgsfield credits.
- Keep v23 loaded-project behaviour and v24 merged-film behaviour. No change to OAuth, providers'
  contract, generation adapters, picker, apply, or the collapsed 進階 structure.

## Contract

- Repo `~/vivid` `main`, HEAD `d363c15`. Work on `main`, no branches, no history rewrite,
  **no push**. Commit author `Bo Lin <bo@nissology.ai>`. No new Node dependency; no live MCP call;
  no credential in tests or chat.
- Touch only: `apps/server/src/server.ts` + `apps/server/test/studio.test.ts`,
  `apps/extension/{api.js,popup.js,app.html}` + `apps/extension/test/api.test.js`,
  `README.md`, `docs/decisions.md`, `docs/briefs/031-retry-failed-clip.md` and `-report.md`.
  Reuse `stitch.ts` and the existing render helpers.
- If a retry cannot be made without inventing a folder or a fake URL, stop and report EXPECTED vs
  SAW; do not ship a disabled-looking button.

## Done when

1. `node --test packages/providers apps/server apps/extension` green, count >= 610; no test
   deleted, no assertion weakened without being listed in the report.
2. Hermetic tests prove: the prompt returned is the one used; retry targets only the given failed
   clip and uses the project's folder; a succeeded retry keeps other clips and invalidates the
   stitch; a failed retry keeps the edited prompt and reports the reason; prompts are capped and
   plain text; a retry on a succeeded/unknown clip is refused; no new project or apply is called.
3. Real-Chrome stub smoke (reuse `~/.hermes/cache/scratch/verify-stitched-render-030.py`) shows the
   textarea/button on a failed clip, a successful retry, and the merged-film invalidation. Record
   EXPECTED vs SAW in the report.
4. README + decisions + report, including that retries cost credits and what is unverified live.

## Exits

Same failure twice with the same output -> stop and report EXPECTED vs SAW; max 3 fix attempts;
no lowered gate.

## Acceptance gate (verbatim)

    node --test packages/providers apps/server apps/extension
