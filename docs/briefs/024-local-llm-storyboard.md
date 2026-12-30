# Brief 024 — local-LLM storyboard with a character bible (no Higgsfield image spend yet)

## Owner decision

「不要再機械式的分鏡了…各個分段兜在一起的時候人物都會變化」, then chose **本機 LLM（免 key）**
for 「分析腳本找出人物」. Phase 1 (this brief): local LLM reads the script and writes one visual
prompt per scene, repeating each character's descriptors — the owner reviews the character bible
before any Higgsfield image credit is spent. Phase 2 (brief 025, later): generate character images
with `generate_image` + `media_import_url` and attach them per scene.

## Frozen decisions

- **Do not change the server.** `POST /split` already asks for exactly this: its system prompt
  (`apps/server/src/llm.ts:77-90`) says to describe recurring characters once in `style` and
  repeat those descriptors in every scene where they appear; `readLlm` accepts a loopback
  `baseUrl` with an empty apiKey; `splitText()` and the `llmBaseUrl` / `llmModel` / `llmApiKey`
  storage ids already exist in `apps/extension/api.js`. Reuse them; do not add a new provider,
  endpoint, key field or dependency.
- **UI**: re-add a 「分鏡：本機 LLM」 block in the settings view with `#llmBaseUrl` and
  `#llmModel` inputs (default `http://127.0.0.1:11434/v1` + a small local instruct model), a short
  note that the endpoint must be on this machine (loopback only; no key) and that the model must
  already be running. The two ids are already in `PERSISTED` — never rename them.
- `makePlan()` uses `splitText(base, {text, llm:{baseUrl, model, apiKey:""}, mature})` instead of
  `splitLazy()`. Remove 「懶人／機械切段」 from the UI as an option — the owner rejected it. Keep
  the lazy helper functions and `/split-lazy` in code, unused by the product path.
- On success show `plan.style` above the scene list as 「角色設定（每鏡會重複這些描述）」 for review;
  the rest of the confirm flow, credits quote, batch generation, auto duration and bulk retry
  keep working with the LLM's scene prompts. Scene count is the LLM's (3–12), not 20.
- On failure (endpoint down, non-loopback URL, bad JSON, timeout) show a concrete error in
  `#chapterStatus` and a pointer to the settings block; **never silently fall back** to
  `/split-lazy`. No spend, no key, no live LLM call by the coding agent.
- No image generation in this brief. No change to `/batches`, credits, Higgsfield routes,
  side-panel chrome, `LAZY_*`, or the cinematic-suffix settings pending from brief 023's follow-up.

## Contract

- **goal**: the storyboard comes from a local LLM with an explicit, reviewable character bible.
- **inputs**: repo `~/vivid` `main` (v17 at `2934a32`, 474 tests green), this brief.
- **output**: local commits on `main`, no push; orchestrator verifies/pushes/rebuilds the kit.
- **constraints**: work on `main`, no branch/history rewrite/**no push**; commits authored
  `Bo Lin <bo@nissology.ai>`. No new dependency, no `package.json` change.
- **done_when**:
  1. `node --test packages/providers apps/server apps/extension` green, count >= 474; no test
     deleted, no assertion weakened.
  2. Tests: settings fields persist under the existing ids; `makePlan` calls `/split` with a
     loopback base URL and no apiKey and never `/split-lazy`; `style` renders for review; a
     rejected/non-loopback/dead endpoint shows an error with no fallback; LLM scenes (3–12,
     prompts with repeated descriptors) flow into quote + batch with per-scene auto duration;
     no key appears in DOM/logs.
  3. Orchestrator: browser loads the panel, settings block is visible, and a stubbed LLM reply
     produces a plan with the character-bible note.
  4. README + report with EXPECTED vs SAW, unverifiable fields (the owner's real local model),
     and follow-ups.
  5. No live LLM/MCP/API call by the coding agent.

## Exits / scope control

- Same failure twice with the same output → stop and report EXPECTED vs SAW. Max 3 fix attempts
  per gate; never lower a gate. Add a failing test before a bug fix.
- No independent reviewer, no mutation testing.
- Out-of-scope problems go in the report.

## Acceptance gate (verbatim)

    node --test packages/providers apps/server apps/extension

## Authority

- Files you may touch: `apps/extension/{app.html,popup.js,api.js}`, `apps/extension/test/*.js`,
  `README.md`, `docs/decisions.md`, `docs/briefs/024-local-llm-storyboard.md` and its
  `-report.md`. Leave the server, providers, other briefs, the kit, untracked dev scripts and the
  Pages branch alone. No push.
