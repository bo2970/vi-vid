# Brief 011 (planned — NOT dispatched) — local model generation track

Status: roadmap. Owner's direction: 「之後這個專案不止開發插件也要嘗試用本地端模型生成影片」.
Context imported from `~/video-lab/` into `docs/research/`. Do not start until brief 010
(translation removal) is verified and pushed, and the owner answers the open questions below.

## Goal (future implementation)

Add a `local` provider to `packages/providers` implementing the normative `Job` contract. Node
side stays zero-dependency: drive the existing MLX/FastVideo Python scripts as a subprocess
from the server, with hermetic tests that mock the subprocess. No model download or GPU work
in CI. Cloud BYOK remains the default; switching providers must not change the extension UI.

## Frozen context from the experiments (see `docs/research/`)

- Box: 36 GB M4 Max, no brew → `uv venv --python 3.12`, `imageio-ffmpeg` supplies ffmpeg.
- Fast tier: `FastVideo/FastMetal-5B-QAD` (Wan 2.2 TI2V 5B INT8, 3 steps) — 832×480×81 f in
  36–44 s/shot incl. load; ~11 s per finished second. Volume tool; cross-shot consistency is
  the weak point → first-frame anchoring (`--image`) and/or fixed seed.
- Quality tier: `FastVideo-FastH3-Trim-8-Step-MLX-INT6` — 5.17 s clip with native audio in
  ~10.4 min; 33 GB on disk; phased placement fits 36 GB; `--vsa` untested speed lever.
- Storyboard LLM: `Qwen4-35B-A3B-3bit-text` via mlx-lm with `model_type` rewritten to
  `qwen4_exp` — 76 tok/s, 24.6 GB peak; alignment appends a refusal to explicit text, so keep
  the cinematic-register framing.
- Local inference has no prompt moderation; the operator owns 18+ responsibility.

## Open questions for the owner (decide before implementation)

1. Which machine runs local inference — the locked Mac Studio via KVM, or the owner's own
   machine? The owner later said the **browser-local path (brief 012)** will run on an
   SSH-reachable **DGX Spark (Linux/NVIDIA)**, not necessarily a Mac; the host for this
   Node/MLX Python track is still open. Affects server placement and key/billing abstraction.
2. First tier: FastMetal (volume) or H3 Trim (quality + audio)?
3. UI: a hidden `local` provider in settings, or an explicit 本機模型 toggle in the 影片 card?
4. Who manages the 18–33 GB model download and storage?

## Acceptance gates when implemented

- Full suite green; count may drop only for a documented feature removal, never from skipped
  or weakened assertions. Job contract unchanged; zero new Node dependencies.
- Hermetic provider tests (mock subprocess), no secrets in fixtures.
- README + `docs/decisions.md` + a run report with EXPECTED vs SAW and DEAD ENDS.
- One live smoke on the 36 GB box, recording model, shots, seconds, peak memory and wall time.
