# Brief 026 — WebGPU storyboard as the zero-setup default

## Owner decision

「higgsfield 沒有分段功能嗎？能用WebGPU嗎？不要增加用戶的困難」 — the owner rejected the
Ollama-style setup as user friction. Higgsfield DOES have script breakdown, but only as a Studio
project workflow (`create_project` → `update_project_script(action:"start_breakdown")` →
`get_project_script`, which returns `characters`/`episodes`); it is not a direct text→scenes call
and applying it needs user approval and may spend credits. That path stays a documented alternative.
The owner previously approved trying WebLLM in the browser. So: **WebGPU/WebLLM becomes the
default storyboard engine; no install, no key, no server LLM.** The existing local-LLM `/split`
path becomes an optional advanced choice, never the default. Mechanical `/split-lazy` stays dead.

## Frozen decisions

- **Engine**: WebLLM with `Qwen2.5-1.5B-Instruct-q4f16_1-MLC` (or the smallest current q4f16
  Qwen2.5 id from the pinned WebLLM version). First use downloads roughly 1 GB of weights into the
  browser cache; later uses are offline. The panel must show download/load progress and never claim
  the model is ready before `CreateMLCEngine` resolves. Quality is lower than a 7B local model —
  say so in the UI note, don't oversell.
- **MV3 wiring**: bundle `@mlc-ai/web-llm` into the extension as a vendored browser bundle
  (`apps/extension/vendor/…`) with its license; no remote script (CSP), no Node/server dependency,
  no `package.json` change. Add the CSP exception needed for WASM (`'wasm-unsafe-eval'` on
  `extension_pages`) and run the engine in an offscreen document or a worker allowed by MV3 —
  verify the exact offscreen reason against Chrome's current API instead of guessing it. The side
  panel remains the UI; messages between panel and engine use `chrome.runtime.sendMessage`.
- **Prompt/parse reuse**: port the existing `SPLIT_SYSTEM_PROMPT` rules (character bible in
  `style`, repeated descriptors per scene, `mature:"adapt"`, JSON-only answer) into the browser
  engine, and parse with the same tolerance (code fences, prose around JSON, missing titles).
  Output must match the current plan shape consumed by 024/025: `{style, characters:[{name,
  description}], scenes:[{title, prompt, characters:[name]}]}`. No cinematic lazy suffix.
- **UI**: `makePlan()` calls the WebGPU engine by default. Add one small `#splitEngine` select with
  「瀏覽器 WebGPU（推薦、免安裝）」and「本機 LLM（進階）」; the second uses the existing `/split`
  settings. On WebGPUUnsupported/load failure show a concrete error and a pointer to the advanced
  option — **never fall back to `/split-lazy`**. Keep the character-bible review, character-image
  button, per-scene duration, batch and bulk retry unchanged.
- No change to the server, providers, `/auth`, `/mcp/tools` shapes, Higgsfield spend rules or
  provider contract. No live model download, generation or call by the coding agent — hermetic
  tests with an injected fake engine only.

## Contract

- **goal**: pressing 製作影片 works on a fresh install with zero setup: the storyboard is produced
  by a small model in the browser, and existing character-image flow stays intact.
- **inputs**: repo `~/vivid` `main` (v18 at `217a727`, 499 tests green), this brief, the earlier
  WebLLM feasibility notes (≈1 GB download, MV3 CSP `wasm-unsafe-eval`, offscreen document).
- **output**: local commits on `main`, no push; orchestrator verifies/pushes/rebuilds the kit.
- **constraints**: work on `main`, no branch/history rewrite/**no push**; commits authored
  `Bo Lin <bo@nissology.ai>`; no Node/server dependency, no `package.json` change.
- **done_when**:
  1. `node --test packages/providers apps/server apps/extension` green, count >= 499; no test
     deleted, no assertion weakened.
  2. Tests with a fake engine: default engine is WebGPU; prompt carries the character-bible rules;
     tolerant parsing yields the current plan shape; progress events reach `#chapterStatus`;
     failures show the no-fallback message; `#splitEngine=local` still calls `/split`; the vendored
     bundle and license exist and are referenced locally; CSP contains `wasm-unsafe-eval`.
  3. Orchestrator: browser check that the panel loads, the engine selector is present, and a
     stubbed engine reply renders a plan — no 1 GB download in CI.
  4. README + decisions + report with EXPECTED vs SAW, unverifiable fields (real WebGPU support
     on the owner's Chrome, real model quality, real download size), and follow-ups.
  5. No live model download or provider call by the coding agent.

## Exits / scope control

- Same failure twice with the same output → stop and report EXPECTED vs SAW. Max 3 fix attempts
  per gate; never lower a gate. Add a failing test before a bug fix.
- No independent reviewer, no mutation testing.
- If the vendored bundle cannot be produced without a build tool, STOP and report options rather
  than adding a remote script or a server dependency.
- Out-of-scope problems go in the report.

## Acceptance gate (verbatim)

    node --test packages/providers apps/server apps/extension

## Authority

- Files you may touch: `apps/extension/{manifest.json,app.html,popup.js,api.js,offscreen.html,offscreen.js}`
  and new `apps/extension/vendor/*`, `apps/extension/test/*.js`, `README.md`, `docs/decisions.md`,
  `docs/briefs/026-webgpu-storyboard.md` and its `-report.md`. Leave the server, providers, other
  briefs, the kit, untracked dev scripts and the Pages branch alone. No push.
