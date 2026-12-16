# Research imported from `~/video-lab` (2026-12-15)

The owner asked for the contents of `~/video-lab/` to be included in this project. Both notes
are kept verbatim so the measurements and repro commands survive with the repo.

- `2026-12-12-video-gen-experiments.md` — **directly relevant to ViVid**. Local video
  generation on a locked 36 GB M4 Max over SSH/KVM: FastMetal-5B-QAD (Wan 2.2 TI2V 5B INT8,
  3 denoising steps), MiniMax-H3 FastH3-Trim INT6 (8 steps, native audio), and Qwen4-35B-A3B
  3-bit for storyboarding. Includes wall-clock timings, peak memory, quality findings, repro
  commands and the novel→video end-to-end runs.
- `ipad-init-findings.md` — **adjacent BLE-KVM hardware track**. Kept for completeness of the
  imported folder; it is not part of ViVid's product path.
- `diffusersjs-2026-12-16.md` — the owner's later reference: HF's browser/WebGPU preview library
  and the "paste HF link → compatibility check" idea. Video in the preview = Wan 2.1 only.

## What this means for the product

- Local weights = **no prompt moderation**; useful for the 18+ adaptation case, but the operator
  owns the content responsibility (the cloud BYOK path still follows provider policies).
- **FastMetal-5B**: ~11 s compute per finished second (832×480×81 f in 36–44 s, including model
  load), ~18 GB model, fits easily in 36 GB. Volume tool. Weak point: cross-shot attribute
  consistency (shot 1's raincoat rendered yellow, shot 3 red) → first-frame anchoring via
  `--image` and/or fixed seed per character.
- **H3 Trim INT6**: 5.17 s clip with native audio in ~10.4 min (8 steps), 33 GB on disk, phased
  placement fits 36 GB; better prompt adherence and cinematography. Director's-cut tier. `--vsa`
  is an untested speed lever.
- **Qwen4 3-bit**: 76 tok/s, 24.6 GB peak; works for storyboard JSON but its alignment appended
  a canned refusal after an explicit source text — frame prompts as "cinematic shot list,
  atmosphere register" (the current `mature: adapt` rule already does this).
- Cloud BYOK (Pika/fal) remains the shipped path. Local generation is a planned alternative
  provider behind the same `Job` contract — see `docs/briefs/011-local-model-track.md`.
