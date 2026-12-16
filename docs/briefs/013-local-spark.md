# Brief 013 — local generation on DGX Spark (Wan2.2 TI2V-5B via ComfyUI)

## Owner decisions (verbatim)

- Model tier: 「Wan2.2 TI2V-5B fp16（720p 畫質較好，5s ≈14min）」.
- Placement: 「直接在 DGX Spark 上跑，插件的 Server URL 指向 Spark（推薦）」.
- Clarification: Diffusers.js was only inspiration — **do not integrate it**. Brief 012 is
  superseded. The goal is local-compute video generation in the plugin, platform-agnostic;
  the owner will run it on an SSH-reachable DGX Spark (GB10 / 128 GB unified memory / Ubuntu /
  CUDA 13).

## Frozen architecture

- Run the **existing Node server** on the DGX Spark. The extension's Server URL points to
  `http://<spark-ip>:8787`; the existing server accepts `chrome-extension://*` Origins, so no
  CORS change is needed. Add the minimum MV3 `host_permissions` for a LAN server (likely
  `http://*/*`) and document that prompts/text go to that URL. No provider API key needed for
  local generation, but `/split` still needs the user's LLM key (sent to that server).
- Add a **new provider adapter** (`comfy`) in `packages/providers` implementing the normative
  `Job` contract (`submit → poll → fetch`), talking to ComfyUI's HTTP API on the same box:
  `POST /prompt`, `GET /history/{id}`, `GET /view?filename=…&type=output`. Base URL configurable
  (default `http://127.0.0.1:8188`). `submit` may build the workflow from a checked-in JSON
  template using Wan2.2 TI2V-5B **fp16** native ComfyUI nodes at **1280×704, 121 frames @24 fps,
  ~30 steps**, with the fp8 text encoder (the public Spark playbooks use
  `umt5_xxl_fp8_e4m3fn_scaled` to fit memory). If you cannot verify an exact node name or
  filename from a public source, ship a clearly-marked configurable workflow template and list
  the unverifiable fields in the report — never invent them as facts.
- **One job at a time.** GB10 has a single 121.7 GiB unified-memory pool and there is no clean
  OOM: the box freezes. The adapter must serialize jobs (no parallel batch), and check
  ComfyUI `/system_stats` free memory before submitting, refusing with a clear error below a
  configurable threshold. Document the freeze risk and the fp8-not-int8 black-frame issue.
- Speed reality: ~848 s warm for a 5 s 1280×704 clip (49 frames ≈ 330 s warm). A whole chapter
  can therefore take hours. The ② 製作影片 confirmation must show an explicit **estimated wall
  time per clip and for N scenes** (not just a dollar cost), and keep the existing confirm-before-
  spend gate (here: confirm-before-hours). Cost display: `本機・$0 + 預估時間`.
- The cloud BYOK path (pika/fal) stays unchanged and remains the default; local is an explicit
  provider choice in settings. `Job` contract, `/generate`, `/split`, `/batches`, stitch and
  download endpoints keep working. Zero Node runtime dependencies: no new npm package for this
  milestone.
- No live generation, no model download and no key use from this run — the owner runs the real
  Spark trial.

## Contract

- **goal**: from the extension, choose the local `comfy` provider, point the server URL at the
  Spark, and generate/download a clip through the same text → split → batch → stitch flow, with
  honest time estimates and no OOM freeze.
- **inputs**: repo at `~/vivid` `main` (v6 + docs; 175 tests green), brief 013, the public Spark
  benchmarks/playbooks found in this session's web search (ComfyUI + Wan2.2 TI2V-5B warm
  timings, unified-memory freeze, fp8 vs int8).
- **output**: local commits on `main`, no push. The orchestrator verifies, pushes, rebuilds the
  kit, and hands the owner a Spark setup + trial checklist.
- **constraints**: hermetic tests (mocked ComfyUI HTTP), no network in tests, no secrets in repo,
  no `innerHTML` for page/model text; work on `main`, no branches/history rewrite/**no push**;
  commits authored `Bo Lin <bo@nissology.ai>`.
- **done_when**:
  1. `node --test packages/providers apps/server apps/extension` green, count >= 175; new tests
     only, none removed/weakened/skipped; zero new runtime deps.
  2. Hermetic `comfy` adapter tests: submit → queued → running → succeeded → fetch mp4; history
     errors, HTTP 4xx/5xx, timeout, missing output, 3xx not followed; serialized queue (never two
     in flight); `/system_stats` low-memory refusal; key/baseURL validation; costUsd = 0;
     time estimate from the frozen benchmark numbers, labelled 估計.
  3. Server: `/health` lists the new provider; `/generate {provider:"comfy"}` works through the
     same dispatch; `/batches` with local scenes runs sequentially (no parallel fan-out).
  4. Browser (describe steps; orchestrator runs): settings shows the local provider with no key
     field; main view still exactly two cards; the confirm step shows N scenes × estimated
     minutes; with a fake mocked server the flow reaches a download link. No real generation.
  5. Docs: README Spark setup (ComfyUI playbook, Wan2.2 TI2V-5B fp16 + fp8 text encoder, ~40 GB
     disk, point plugin URL, expect ~14 min per 5 s clip, memory guard, fp8 not int8, unified
     memory freeze warning); `docs/decisions.md` (local compute via ComfyUI on Spark, quality
     tier chosen, serialize jobs); run report with EXPECTED vs SAW, DEAD ENDS, unverifiable
     workflow fields.
  6. No live spend, no download, no key use.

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
- Files you may touch: `packages/providers/src/comfy.ts` (new), `packages/providers/src/index.ts`,
  `packages/providers/test/*` (new comfy test), `apps/server/src/server.ts`,
  `apps/server/src/main.ts`, `apps/server/test/server.test.ts`,
  `apps/extension/manifest.json`, `apps/extension/popup.html`, `apps/extension/popup.js`,
  `apps/extension/api.js`, `apps/extension/test/api.test.js`, `README.md`, `docs/decisions.md`,
  `docs/briefs/013-local-spark.md` (your report goes in `docs/briefs/013-local-spark-report.md`).
- Leave brief 012 and the research docs alone (012 is a superseded historical record). Leave
  untracked dev scripts and the kit outside the repo alone.
