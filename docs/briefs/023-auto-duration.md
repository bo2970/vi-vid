# Brief 023 — clip duration follows each scene's text length

## Owner decision

「跟著段落字數自動決定秒數」 (chosen from the 進階 settings screenshot). The manual 「每段秒數」
field is confusing next to model-cap-driven scene sizing — make it automatic, per scene.

## Frozen decisions

- Add `durationForChars(chars)` to `apps/extension/api.js`, using the existing
  `HIGGSFIELD_LIMITS` (`minDurationSec:2`, `maxDurationSec:30`):
  `Math.min(30, Math.max(2, Math.ceil(chars / 48)))` — calibrated to the old default
  (240 chars → 5 s). Rounded integer seconds; no new dependency, no server change.
- **Per scene, not one global value.** After `splitLazy()` builds `chapter.scenes`, store each
  scene's `duration = durationForChars(scene.prompt.length)` (the lazy prompt already includes
  the cinematic suffix, which is why it counts). Recompute it from the textarea on `重生` /
  `全部重生` — the owner may edit a prompt before retrying.
- `startBatch()` passes `duration: scene.duration` to `buildBodyFor()` for that scene;
  `refreshCredits()` passes scenes carrying their own duration (extend `buildQuoteBody()` to
  prefer `scene.duration` over the global `fields.duration`); the single-clip path uses
  `durationForChars(prompt.length)` too. The server's per-scene `durationSec` in `/batches` is
  already supported — nothing there changes.
- **UI**: keep the `#duration` element id (it is a persisted storage key and many tests read it),
  but turn it into a read-only display labelled 「每段秒數（自動）」 with a short note
  「依每段字數決定，2–30 秒」. After a plan is made, show the actual range (min–max of
  `scene.duration`) in that field's note. Never let the owner hand-edit it; no new input field.
  Keep 解析度 unchanged and editable.
- `LAZY_CHARS_PER_SCENE` / prompt-cap sizing, provider routes, credits maths, the side panel,
  keys and the bulk-retry button are otherwise untouched. No live call or spend.

## Contract

- **goal**: clip length follows the text of each scene, within Higgsfield's 2–30 s range.
- **inputs**: repo `~/vivid` `main` (v16 at `000ad01`, 466 tests green), this brief.
- **output**: local commits on `main`, no push; orchestrator verifies/pushes/rebuilds the kit.
- **constraints**: work on `main`, no branch/history rewrite/**no push**; commits authored
  `Bo Lin <bo@nissology.ai>`. No new dependency, no `package.json` change.
- **done_when**:
  1. `node --test packages/providers apps/server apps/extension` green, count >= 466; no test
     deleted, no assertion weakened.
  2. Tests: `durationForChars(240)===5`, short text clamps to 2, 2000 chars clamps to 30, bad
     input does not produce a duration; a plan's scenes carry their own durations; `/batches`
     bodies and `/quote` bodies carry each scene's `durationSec` (not one global value); edited
     prompts are re-measured on retry; the single clip is measured too; the UI field is
     read-only and the range note updates after a plan.
  3. Orchestrator: browser loads the panel, the field cannot be edited, the note updates after a
     stubbed plan.
  4. README + report with EXPECTED vs SAW, unverifiable fields and follow-ups.
  5. No live MCP/API call by the coding agent.

## Exits / scope control

- Same failure twice with the same output → stop and report EXPECTED vs SAW. Max 3 fix attempts
  per gate; never lower a gate. Add a failing test before a bug fix.
- No independent reviewer, no mutation testing.
- Problems outside this scope go in the report, not into this change.

## Acceptance gate (verbatim)

    node --test packages/providers apps/server apps/extension

## Authority

- Files you may touch: `apps/extension/{api.js,popup.js,app.html}`, `apps/extension/test/*.js`,
  `README.md`, `docs/briefs/023-auto-duration.md` and its `-report.md`.
  Leave the server, providers, other briefs, the kit, untracked dev scripts and the Pages branch
  alone. No push.
