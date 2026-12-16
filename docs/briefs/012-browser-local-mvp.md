# Brief 012 — browser-local generation MVP (Diffusers.js)

> **SUPERSEDED (2026-12-16) — do not implement.** The owner clarified: 「我不是想要整合Diffusers.js
> 而是它讓我有了這樣的靈感 在我們插件上用本地算力來進行生成影片」. Diffusers.js was inspiration,
> not an integration target. The real goal is **local-compute video generation in the plugin**,
> platform-agnostic, with real runs on the owner's DGX Spark. This brief is kept only as a record
> of the discarded approach; a new brief will replace it after the owner picks the model tier and
> where the generation server runs.

## Owner direction (historical)

「2吧？不一定會在macbook上跑，你做好之後我可以在 DGX spark 上跑」 — the owner chose the MVP
option of the Diffusers.js assessment. Real generation will be run by the owner on an
SSH-reachable **DGX Spark (Linux/NVIDIA)**, not necessarily a Mac.

Read first: `~/agent-logs/vivid-012-diffusersjs-discussion-001.json` (assessment) and
`docs/research/diffusersjs-2026-12-16.md` (source notes).

## Frozen decisions (do not re-litigate)

- This is a **new browser-side pipeline**, NOT the Node `local` provider of brief 011. The cloud
  path (`/generate`, `/split`, `/batches`, stitch) and the `Job` contract stay unchanged.
- MVP model whitelist has exactly ONE repo: `Wan-AI/Wan2.1-T2V-1.3B-Diffusers` (text-to-video,
  5 s, 480×832, no audio, no image-to-video). Estimated first download ≈ **6.7 GB** from the
  assessment — do NOT estimate by summing HF `siblings[].size` (the repo main branch reports
  28.9 GB but the working revision downloads 6.7 GB).
- Version pinned: `@huggingface/diffusers@0.0.1-preview.1` plus its pinned transitive deps
  (`@huggingface/jinja`, `@huggingface/kernels`, `@huggingface/tokenizers`). This is the
  **first third-party dependency in the extension** — the owner approved it by choosing the
  MVP; the Node/server side remains zero-dependency. Vendor/bundle it locally (no runtime CDN
  script — MV3 CSP forbids remote scripts) and record exact version, provenance and hash in a
  vendor README.
- **Gate 0 (STOP condition)**: if the library cannot be imported in an MV3 extension page
  without CSP/`eval`/WASM errors, STOP and report EXPECTED vs SAW plus the exact console error.
  Do not build the rest of the UI on a pipeline that cannot load. A localhost page served by
  the Node server is an acceptable fallback only if you document it and confirm it still uses
  the browser's WebGPU.
- Runs in an **extension-owned tab** (`chrome.tabs.create` to an extension page), never in the
  popup or a service worker. Platform-agnostic: no macOS/MLX/sysctl assumptions — DGX Spark,
  Linux and Windows must work wherever the browser exposes WebGPU.
- Verdict is three levels and must not overclaim: **不支援** (not in whitelist / no WebGPU /
  clearly insufficient storage — definitive), **可以試** (never write 適配), **已在本機實測**
  (only after a real trial; store measured seconds-per-step and total time in
  `chrome.storage.local`).
- Local mode = quick single clip only. Whole-chapter split/batch/stitch remains cloud. Cost
  display: **本機・$0 + 預估時間**; vendor timing numbers must be labelled 未實測 until a real
  trial records them.
- Main two-card popup stays as it is; local mode is entered from settings via a button/link
  「本機生成（實驗）→ 開啟本機分頁」.

## Contract

- **goal**: paste a Hugging Face link → honest compatibility verdict → (optional trial) →
  generate one short clip from the ① text locally → play/download, on any WebGPU machine.
- **inputs**: repo at `~/vivid` `main` (v6, 175 tests green), the assessment log and source
  notes above.
- **output**: local commits on `main`, no push. The orchestrator reviews, pushes, and rebuilds
  the kit.
- **constraints**:
  - Zero new Node/server dependencies; plain `.js` extension, no build step for first-party
    code (vendored library assets may be prebuilt).
  - No secrets, no network in tests; fixtures for HF API responses; no live generation or
    download from the agent.
  - Any new `host_permissions` (HF Hub, `cdn-lfs.huggingface.co`, `cas-bridge.xethub.hf.co`)
    must be the minimum needed and listed in the report; adding `unlimitedStorage` needs a
    reason.
  - Never use `innerHTML` for page-derived or model-derived text.
  - Work on `main`; no branches, no history rewrite, **no push**; commits authored
    `Bo Lin <bo@nissology.ai>`.
- **done_when**:
  1. `node --test packages/providers apps/server apps/extension` — green, count >= 175; new
     tests only, none removed/weakened/skipped.
  2. Gate 0 evidence: the extension tab imports the vendored library in a real Chrome, no CSP
     error; if it fails, stop and report instead of proceeding.
  3. Hermetic tests: HF link parsing (valid repo URL, `tree/main`, query string, garbage,
     non-HF host); verdict pure function with recorded HF API fixture + fake WebGPU adapter /
     storage quota; whitelist; time estimate from a recorded trial; UI state machine with a
     fake pipeline (idle → checking → 可以試 → generating → done/error); error paths.
  4. Browser check (describe steps; orchestrator runs): unpacked extension loads with the new
     permissions; local tab opens; adapter info renders; supported / unsupported / gated fixture
     links produce the three verdicts; no 6.7 GB download and no generation in this run.
  5. Docs: README (local experimental mode, 6.7 GB first download, WebGPU flag, HF link format,
     "kernels still fetched from Hub at runtime — not fully offline", DGX Spark checklist),
     `docs/decisions.md` (first dependency + DGX Spark as the owner's test box + why this is
     not brief 011's provider), and a run report with EXPECTED vs SAW and DEAD ENDS.
  6. No live spend: no key read, no provider call, no model download.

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
- Files you may touch: `apps/extension/manifest.json`, `apps/extension/popup.html`,
  `apps/extension/popup.js`, new files under `apps/extension/local/` and
  `apps/extension/vendor/` (vendored library + README), `apps/extension/test/*`,
  `README.md`, `docs/decisions.md`, `docs/briefs/012-browser-local-mvp.md` (your report goes
  in `docs/briefs/012-browser-local-mvp-report.md`).
- Leave the Node server, `packages/providers`, untracked dev scripts and the kit outside the
  repo alone.
