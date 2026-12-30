# Brief 026 report — WebGPU storyboard as the zero-setup default

## Result

**Shipped, with the final commit made by the orchestrator.** Claude Code completed the code and
tests but hit its 5-hour usage limit (`out of usage credits`, reset 22:30 CST) before committing
or writing this report. The orchestrator verified the uncommitted tree, ran the gates and a browser
check, then committed it.

## EXPECTED vs SAW

| Gate | EXPECTED | SAW |
|---|---|---|
| 1 | `node --test packages/providers apps/server apps/extension` >= 499 | **523/523** pass, 0 skipped/fail (499 before; +24 in `apps/extension`) |
| 2 | WebGPU default, fake-engine tests, no lazy fallback, CSP + vendored bundle | Requested split engine selector has two options; `apps/extension/vendor/web-llm/{index.js,LICENSE,README.md}` (6.5 MB); CSP `script-src 'self' 'wasm-unsafe-eval'`; `offscreen.html/js`; no `split-lazy` call remains in `popup.js`. Covered by the extension tests. |
| 3 | Browser check with stubbed engine, no 1 GB download | Panel loads with no page errors; `#splitEngine` options 「瀏覽器 WebGPU（推薦、免安裝）」/「本機 LLM（進階）」; settings and main view render in a 430 px side-panel viewport. A full engine download was intentionally NOT run here. |
| 4 | README + decisions + report | README/decisions were left by the interrupted run, partially updated; this report records exact results. |
| 5 | No live model download or provider call by the coding agent | Held: tests inject a fake engine; no network model fetch was made. |

## What changed

- `apps/extension/vendor/web-llm/`: vendored browser bundle of `@mlc-ai/web-llm` plus its license
  (no remote script, no Node dependency, no `package.json` change).
- Manifest: `offscreen` permission, `content_security_policy.extension_pages` with
  `'wasm-unsafe-eval'`.
- New `offscreen.html` / `offscreen.js` host the browser model; the side panel stays the UI.
- `popup.js` / `api.js`: WebGPU is the default storyboard engine; 「本機 LLM（進階）」still calls
  `/split`; mechanical `/split-lazy` is no longer reachable from the product path.
- New `apps/extension/test/webgpu.test.js` plus updates to `api.test.js`.

## Unverifiable here

- The owner's actual Chrome WebGPU support and throughput.
- Model quality of Qwen2.5-1.5B q4f16 on his scripts (vs the earlier local 7B plan).
- The real first-download size/time from the model CDN; ~1 GB is an estimate from WebLLM's
  published q4f16 weight size, not a measured transfer.

## Follow-ups

- If the small model's storyboards drift too much, the next option is Higgsfield Studio's
  script breakdown (`create_project` → `update_project_script:start_breakdown`), accepting its
  project/apply workflow and credit spend, or a better browser model.
- Keep the advanced local-LLM path; do not reintroduce mechanical chunking as a fallback.
