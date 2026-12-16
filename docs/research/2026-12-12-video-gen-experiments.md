# KVM → full task on Mac Studio: install + run an uncensored video model

## Round 3: Qwen4-35B-A3B LLM on the same 36 GB box (works)

- Model anatomy: 35B MoE / 3B active **+ 20B n-gram "Engram" embedding + 2B MTP** —
  that n-gram table is why "4-bit" MLX repos are 32.2 GB on disk. 36 GB can't hold
  that + KV at defaults; `mlx-community/Qwen4-35B-A3B-3bit-text` (24.3 GB) can.
- Neither mlx-lm 0.32.2/0.32.3-dev nor mlx-vlm knows `model_type: qwen4_moe`
  (unsloth's `mlx_qwen4_moe.py` patch claims success but plugin discovery still
  rejects it; mlx-vlm direct load = 2268-param name mismatch).
- **Working route** (architecture parity per unsloth PR #21281: qwen4_moe is
  qwen4_exp with identical config keys/tensor names):
  1. `uv pip install "mlx-lm @ git+https://github.com/ml-explore/mlx-lm.git"` (has qwen4_exp)
  2. symlink the snapshot dir, rewrite `config.json` `model_type` -> `qwen4_exp`
  3. `mlx_lm.load()` + generate (temp 0.7/top_p 0.8/top_k 20 per Qwen4 card)
- Measured M4 Max 36 GB, 3bit: **76.4 tok/s generation**, 17 tok/s prefill (43-tok
  prompt), **peak mem 24.6 GB**, zh-Hant output coherent. No sysctl changes needed.
- Uncensored LLM variants (Qwen4-35B-A3B-Uncensored/abliterated, millions of DL) are
  GGUF/llama.cpp territory — MLX ones are 4-bit (32 GB, over budget); if wanted,
  route = llama.cpp/Unsloth-Desktop mmap+Engram SSD offload, not MLX.

2026-12-12 night run. Goal (product question): can the dongle take a locked,
offline Mac Studio all the way to "environment installed, model downloaded,
video generated" with no human at the keyboard?

## Round 2 (same night): FastMetal-5B-QAD + novel→story pipeline

- `FastVideo/FastMetal-5B-QAD` (18 GB, ungated): DMD2-distilled Wan2.2 TI2V-5B,
  **INT8 pre-quantized, 3 denoising steps**. Needs `git clone hao-ai-lab/FastVideo`
  (model-card link `FastVideo/FastVideo` is 404) + `uv pip install -e .` in the venv.
  Use `examples/inference/basic/mlx_wan22_generate.py --fast` — NOT
  `mlx_wan_prompt_to_video.py` (that one is the Wan2.1 sampler and rejects the
  48-channel TI2V checkpoint outright).
- Measured on 36 GB M4 Max: 832×480×**81 frames** in **36–44 s** per shot
  (incl. model load) — ~6.5× faster than 20-step mlx-video (233 s for 41 frames).
  ~11 s compute per second of finished footage at this tier.
- **Story pipeline demo** (original micro-fiction → 3 shot prompts → 3 clips →
  ffmpeg concat on the agent laptop): 10.1 s film generated in ~2 min. Findings:
  no prompt moderation anywhere; but **cross-shot attribute consistency is the
  weak point** — shot 1 rendered the raincoat YELLOW, shot 3 correctly RED.
  Mitigation next round: TI2V first-frame anchoring (feed shot N's last frame
  into shot N+1 via `--image`) and/or fixed seed per character.
- Mac Studio has no ffmpeg/brew — pull mp4s and concat/inspect locally.

## Timeline (Pi clock, UTC)

| t | segment | wall |
|---|---------|------|
| 17:14:17 | T0: wake (5×Shift) → click (960,985) → type pw + Enter | **16 s** |
| 17:14:33 | capture → desktop verified (first-try login) | +8 s |
| 17:15:16 | T2: type `networksetup -setairportpower en1 on && ... -setairportnetwork en1 Waterlabs_admin <PSK>` (Terminal was already frontmost from restored session) | |
| 17:15:36 | T3: ping .116 + mDNS OK — **online** | **20 s** |
| 17:16–17 | SSH probe: M4 Max **36 GB**, macOS 26.6.2, 610 Gi free, no brew/uv → install uv + py3.12 venv | ~2 min |
| 17:17→17:22 | `hf snapshot_download Anes1032/Wan2.2-TI2V-5B-mlx-q8` — **18 GB in 4:40** (~66 MB/s, office fiber) | |
| 17:22:42 | generation start (mlx-video, 832×480, 41 f, 20 steps, seed 7) | |
| 17:26:35 | `✓ /tmp/wan_demo.mp4` — **total 233.5 s** (denoise 180.3 s @9.0 s/step + VAE 29.3 s tiled) | |

**Locked screen → generated video: ~12.5 min**, of which the KVM-dependent
part (login + network bootstrap) was 36 s. After the network was up everything
ran over SSH; KVM's role is exactly the product thesis: cross the login wall
without a human.

## Findings

- **36 GB is comfortable for Wan 2.2 TI2V-5B q8**: RSS peaked **5.5 GB**
  during denoise (q8 + tiled decode). 720p/81f should also fit; 14B-class
  (I2V-A14B q8, ~42 GB) does NOT fit on this box.
- **No content moderation**: the kissing-in-bed prompt ran with zero refusal
  or softening — local weights, local inference, nothing to censor against.
  Wan base alignment shows up only as style bias (rendered tungsten amber
  instead of requested "morning sunlight").
- Quality at 5B/20 steps: usable mood/B-roll stills; faces fuse at contact
  points, hands noodle — will warp in motion (5B ceiling, not a Mac issue).
- `huggingface_hub 2.7`: `[cli]` extra is gone, `snapshot_download` is the way;
  uv standalone py3.12 avoided the missing-CLT problem (no brew on this box).
- Old observation reconfirmed: macOS restores the previous Terminal session
  after login — keystrokes land in a live shell immediately, no Spotlight
  step needed if a Terminal was open at last logout.
- Desktop had `Darkbloom-Enroll.mobileconfig` — an MDM enrollment profile on
  Kether's box; unrelated, untouched, but noted.

## Repro

```
uv venv --python 3.12 ~/venvs/video
uv pip install "mlx-video @ git+https://github.com/Blaizzy/mlx-video.git" huggingface_hub
python -m huggingface_hub ... snapshot_download("Anes1032/Wan2.2-TI2V-5B-mlx-q8")
python -m mlx_video.models.wan_2.generate --model-dir <snapshot> \
  --prompt "..." --width 832 --height 480 --num-frames 41 --steps 20 --output-path out.mp4
```

## Round 4 (same box, separate from KVM work): MiniMax-H3 / FastH3-Trim INT6 — WORKS

- `FastVideo/FastVideo-FastH3-Trim-8-Step-MLX-INT6` (33 GB disk; DiT 15.4 + NVFP4 TE 15.3 + video/audio VAEs).
  README literally targets "the 36 GiB Mac" with phased placement + metal_wired_limit_gib=27.
- Needs: hao-ai-lab/FastVideo main branch clone (pip install -e ., mlx_runtime included) + ANY
  ffmpeg on PATH (no brew here → `uv pip install imageio-ffmpeg` then symlink its bundled binary
  to ~/.local/bin/ffmpeg; preflight checks `ffmpeg` presence before generation).
- Run: `examples/inference/basic/mlx_fasth3.py --model-root <snap> --mlx-checkpoint <snap>/transformer
  --prompt ... --height 480 --width 832 --num-frames 124 --steps 8`.
- Measured M4 Max 36GB, 5.17 s clip @480p **with native audio track** (165k samples, 32 kHz):
  generate_s 621.8 = TE 56.9 + weights 13.2 + **denoise 545 (68 s/step × 8)** + video decode 69.7 + mux 0.3.
  Peak RSS per phase: TE 14.3 GiB / denoise 17.7 GiB / decode 9.8 GiB — matches README claim, never near 36.
  VSA sparse attention available (checkpoint_vsa_capable=true) but default off — --vsa is the speed lever.
- Quality vs Wan-5B-tier: prompt adherence better (RED raincoat correct — the exact thing shot-1 of the
  3-shot Wan story film got wrong), lighting/cinematography notably stronger, hands/small-animals still weak.
- Speed: ~2 min per second of footage (8 steps). FastMetal-5B ≈ 11 s/finished-sec; H3 Trim ≈ 120 s.
- Community uncensored/acceleration ecosystem for H3 is GGUF/ComfyUI-only (INT4 96万DL, SINGULARITY 110萬) —
  MLX path = this official Trim; local inference itself = no moderation regardless.

## Novel→video end-to-end on the user's own text (卑微的尘土 excerpt)

- Pipeline: Qwen4-35B-A3B 3bit (local) → 4-shot storyboard JSON → FastMetal-5B clips
  (4×36–44 s, batch ~3 min) → local ffmpeg concat → 13.5 s film. Total wall ~9 min.
- Finding: **local LLM alignment still fires on explicit source text** — Qwen4 emitted
  the full 4-shot storyboard BUT appended a canned refusal paragraph after it. The
  storyboard was usable as-is; clips rendered with the suggestive-but-non-explicit
  prompt register (no genitalia/act language).
- Practical uncensored storyboarding on this box: GGUF abliterated Qwen4 + llama.cpp,
  or simply keep the agent-side framing ("cinematic shot list, atmosphere register")
  which Qwen4 complies with pre-refusal.

## H3 novel-adaptation run (same 4 scenes, Trim INT6, audio on)

- 4 shots × 5.17 s = **20.7 s film**, 10.4 min/shot steady (07:44→08:26). Native audio
  track per shot; concat carries it (copy-codec).
- Vision verdict on the film: shots 1-3 all "landed"; shot 4 "perfectly renders prompt"
  (kneeling man IN the window reflection — model literally composited the reflection
  cue). Atmosphere 9/10.
- Style notes: H3 nails the mood register the novel needs (warm amber under-desk vs
  cold teal skyline) — clearly a tier above Wan-5B for this genre. FastMetal remains
  the volume tool; H3 Trim the "director's cut" tool on 36 GB.
