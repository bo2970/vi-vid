# Brief 014 — zero-key local stack: installer, HF-link model loading, local LLM splitting

## Owner direction (verbatim)

「好。露骨原文有沒有可以繞過的未審查版？」 — approval of the plan: fully local on the DGX Spark,
no API keys at all, one-click engine install, paste an HF video-model link and have the model
loaded locally, and use a local LLM for scene splitting. For explicit source text, the owner
wants the option of an unfiltered/uncensored local model; we do NOT hardcode one — the user can
supply any local model id and use the existing `mature: "off"` (faithful) mode.

## What exists now (v7, pushed at `73722ee`)

- `comfy` provider (ComfyUI HTTP API, Wan2.2 TI2V-5B fp16, serialized jobs, memory guard,
  40-job cap, time estimates); cloud pika/fal unchanged and still default.
- `/split` uses an OpenAI-compatible LLM (`llm: {apiKey, baseUrl, model}, mature`), but the popup
  requires `llmApiKey` and the server validation expects a key.
- 222 tests green. Node/server zero runtime dependencies; the extension has no third-party deps.
- Imported notes `docs/research/` measured Qwen4-35B-A3B 3-bit at 76 tok/s / 24.6 GB peak for
  storyboards; note its alignment can append a canned refusal to explicit text (mitigated by
  the cinematic/implied-moment prompt in `mature: "adapt"`).

## Frozen decisions

- **One machine, no LAN**: the extension, Node server, ComfyUI and the local LLM all run on the
  owner's DGX Spark. Server URL stays `http://127.0.0.1:8787`; no `HOST=0.0.0.0`, no token,
  no `http://*/*` permission, no SSH tunnel in the data path. SSH is only for administration.
- **Zero keys for the local path**: the popup must not require an LLM key when `llmBaseUrl` is
  loopback; the server must accept an omitted/empty `llm.apiKey` for a loopback base URL. A
  non-loopback LLM base URL still requires a key (cloud OpenRouter stays supported as an option).
  The `comfy` provider already needs no video key.
- **Model bootstrap by HF link**: paste a Hugging Face model URL → validate repo id → check
  against a maintained supported-family whitelist (initially Wan2.2 TI2V-5B fp16) → download
  weights to the configured ComfyUI models directory → make that model selectable. Downloads are
  large (10–33 GB) and must show progress/ETA and be cancellable; never silently re-download.
  Do not sum HF `siblings[].size` for the estimate (repo main branch can overstate by ~4×).
- **Default scene-splitting model = Qwen4-35B-A3B 3-bit**, chosen like the Wan2.2 video default.
  Evidence in `docs/research/2026-12-12-video-gen-experiments.md`: 76.4 tok/s, 24.6 GB peak,
  coherent zh-Hant, a usable 4-shot storyboard JSON. Known issue: on explicit source text it
  emitted the full plan and then appended a canned refusal; keep `mature: "adapt"` default and
  the cinematic-register framing, and allow any local model id + `mature: "off"` as an override.
  Runtime: Ollama-compatible `/v1` endpoint (fallback: llama.cpp server if only a GGUF exists) —
  verify availability on the Spark. The first Spark run must record refusal count and plan
  quality for three prompts: neutral, explicit, and a long chapter.
- **Uncensored models**: do not endorse, pin or download a specific "uncensored" model. Accept
  any local model id/base URL the user configures; `mature: "off"` skips the implied-moment
  rule. Document that local open weights have no provider moderation, and that the user owns
  the legal/ethical responsibility for the content.
- **Memory orchestration is mandatory**: GB10 has one 121.7 GiB pool and running out freezes the
  box. Before a `comfy` batch starts, unload the local LLM (Ollama `keep_alive: 0`, or the
  equivalent for llama.cpp/vLLM — configurable URL), then run video jobs one at a time with the
  existing memory guard. If the unload fails, fail the batch with a clear error rather than risk
  a freeze. After the batch, the LLM may be loaded again on the next `/split`.
- **Installer**: a single, documented script for Ubuntu aarch64 on DGX Spark that brings up
  ComfyUI (NVIDIA playbook/container), a local LLM server, our Node server and ffmpeg. It may
  be untested here — mark every unverifiable step in the report and never claim it was run.
  The owner runs it on the Spark; do not attempt to SSH or install anything from this run.

## Contract

- **goal**: on the Spark, install once, paste HF links, split with a local LLM, generate and
  stitch videos — with no API key anywhere in the flow.
- **inputs**: repo at `~/vivid` `main` (v7, 222 tests green), briefs 013/014, `docs/research/`.
- **output**: local commits on `main`, no push. Orchestrator verifies, pushes, rebuilds the kit,
  hands the owner a Spark install/run checklist.
- **constraints**: zero new Node/server runtime dependencies; hermetic tests (mock HF API,
  mocked local LLM, mocked ComfyUI); no secrets; no live download, no live generation, no SSH;
  work on `main`, no branches/history rewrite/**no push**; commits authored
  `Bo Lin <bo@nissology.ai>`.
- **done_when**:
  1. `node --test packages/providers apps/server apps/extension` green, count >= 222; new tests
     only, none removed/weakened/skipped; no `package.json` changed.
  2. Tests: loopback LLM base URL needs no key / non-loopback still does; `/split` works with a
     mocked OpenAI-compatible local server + `mature:"off"`; HF link parsing + whitelist +
     cancellation + progress events (mocked HTTP); model download writes to the configured
     directory and refuses a path escape; LLM unload hook called before a comfy batch, failure
     fails the batch; repeated batch does not double-download.
  3. Popup: no LLM key requirement for loopback base URL; settings shows local LLM Base URL /
     Model with a sensible default (`http://127.0.0.1:11434/v1`, model configurable); the local
     video path needs no key field at all.
  4. Installer script passes `bash -n`; it is documented as UNTESTED on real Spark hardware,
     with exact commands, expected disk/RAM, and rollback notes.
  5. Docs: README zero-key flow + Spark installer + HF-link loading + unfiltered-model caveat;
     `docs/decisions.md` (zero keys, local LLM, no hardcoded uncensored model); run report with
     EXPECTED vs SAW, DEAD ENDS, unverifiable fields.
  6. No live spend/download/generation, no key use, no outbound calls except public docs.

## Exits

- Same failure twice with the same output → stop; report EXPECTED vs SAW + what you tried.
- Hard cap: 3 fix attempts per failing gate. Never lower a gate to get green.
- "done" is not evidence; only the gates are.

## Bug fixes (red → green)

- Before touching a fix, add a test that reproduces the bug on current code, run it and show
  the red. Then fix, run the full suite, show green.
- If a reproduction is impossible, say so and write the reproduction steps into `done_when`.

## Report additions

- EXPECTED vs SAW for anything still red.
- DEAD ENDS: approaches tried and abandoned, one line each with the reason.
- Every file touched, every command run, and what remains unverifiable.
- Every contradiction or ambiguity in this brief — say so; do not resolve it silently.

## Acceptance gates (verbatim)

    node --test packages/providers apps/server apps/extension

## Authority

- No push — the orchestrator pushes after review. Commit locally on `main` only after the
  gates are green. Never rewrite history.
- Files you may touch: `apps/server/src/{llm.ts,server.ts,main.ts,model-loader.ts}`, new
  `apps/server/test/*.test.ts`, `apps/extension/{popup.html,popup.js,api.js,manifest.json}`,
  `apps/extension/test/api.test.js`, new `scripts/spark-install.sh`, `README.md`,
  `docs/decisions.md`, `docs/briefs/014-zero-key-local.md` (report:
  `docs/briefs/014-zero-key-local-report.md`).
- Leave brief 012 (superseded), research docs, untracked dev scripts and the kit alone.
