# Brief 021 — 全部重生 (bulk retry of failed scenes)

## Owner decision

「會有很多重生，搞一個全部重生吧」 — after a run with many `ip_detected` rejections the owner
faces one 重生 button per failed card. Add one bulk button in the generation view.

## Frozen decisions

- **Scope: failed scenes only.** A new button `#regenerateAll` in the ② section, next to
  `startBatch`, appears only while a batch exists and there is at least one terminal **failed**
  scene with a scene id. Its label carries the count: `全部重生（N）`. Successful clips are left
  untouched; the whole-plan redo already exists as `startBatch`'s 「重新生成全部」 and does not
  change.
- **Behaviour:** on click, `syncPrompts()` first (the per-scene textareas are editable — the owner
  may have rewritten a rejected prompt), then call the existing `regenerateScene(base, batchId,
  scene.id, {prompt})` for each failed scene in order. Show progress `重生 2/5…` in
  `#chapterStatus`. Update each scene's `status/error/costUsd` from the answer as today's
  `regenerate()` does; clear `#chapterResult` once (re-stitching invalidates the old cut). Call
  `watchBatch()` **once after the loop**, not once per scene. One operation at a time via
  `batchOp()` — the button is disabled while `chapter.busy`. A rejection of one scene must not
  stop the others; failures are shown per scene.
- **Icon/copy next to the button:** a short note that an identical prompt rejected for
  `ip_detected` will usually be rejected again — the owner should edit that scene's textarea
  before the bulk retry. No automatic rewriting (no LLM in this build).
- No new server route, no new dependency, no new provider/tool call, no change to
  `regenerate()`'s single-scene behaviour, no change to `types.ts` or `health`, no live call,
  no key, no spend. Higgsfield-only UI stays.

## Contract

- **goal**: one click retries every failed scene, keeping successes and the existing batch id.
- **inputs**: repo `~/vivid` `main` (v14 at `e7dbec4`, 450 tests green), this brief.
- **output**: local commits on `main`, no push; orchestrator verifies/pushes/rebuilds the kit.
- **constraints**: work on `main`, no branch/history rewrite/**no push**; commits authored
  `Bo Lin <bo@nissology.ai>`.
- **done_when**:
  1. `node --test packages/providers apps/server apps/extension` green, count >= 450; no
     assertions weakened, no `package.json` change.
  2. Tests in the existing extension harness: hidden with no failed scenes; count N shown and
     visible with N failed; disabled while busy; successes keep their ids/status; each failed
     scene's **current textarea text** is sent; one `regenerateScene` call per failed scene;
     `watchBatch` reached once; an error on one scene does not abort the remaining ones; the
     note about `ip_detected` is present; no key/token in DOM or logs.
  3. Browser/orchestrator: after a plan with deliberately failed scenes, `#regenerateAll` shows
     and its label updates as scenes change. Use a stubbed server — never live credits.
  4. README + report with EXPECTED vs SAW, unverifiable fields, follow-ups.
  5. No live MCP/API call by the coding agent.

## Exits / scope control

- Same failure twice with the same output → stop and report EXPECTED vs SAW. Max 3 fix attempts
  per gate; never lower a gate. Add a failing test before a bug fix.
- No independent reviewer, no mutation testing (owner's token-burn rule).
- Adjacent problems go in the report, not into this change.

## Acceptance gates (verbatim)

    node --test packages/providers apps/server apps/extension

## Authority

- Files you may touch: `apps/extension/{app.html,popup.js}`, `apps/extension/test/*.js` (extend
  only; no deletion), `README.md`, `docs/briefs/021-regenerate-all.md` and its `-report.md`.
- Leave server/providers, briefs 012–020, `docs/research/`, `scripts/`, the Pages branch, the kit
  and untracked dev scripts alone. No push.
