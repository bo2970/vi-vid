# Diffusers.js — source notes (2026-12-16)

Reference from the owner: https://x.com/xiaohu/status/2133032386518736907
Primary source: https://huggingface.co/blog/diffusersjs

Hugging Face released a **preview** JavaScript library that runs diffusion models locally in
the browser via WebGPU — no inference server, no API key; prompts and outputs stay on device.

- 8 model families: image = Qwen-Image 2.1, FLUX.3 Klein, Ideogram 4.6, DreamLite, Bonsai Image,
  Kandinsky ImageSR 2.0; **video = Wan 2.1 only**; music = ACE-Step 1.5.
- Loads HF Hub weights in their published formats: safetensors, GGUF, MLX, bitsandbytes NF4 —
  no conversion step. 257 optimized WebGPU kernels (`@huggingface/kernels`) at launch.
- npm: `@huggingface/diffusers@preview`; API mirrors Python diffusers (`from_pretrained`, LoRA,
  schedulers, CPU offload, seeded generators), awaited; `await pipe.dispose()` frees GPU memory.
  Preview API may change — pin an exact version.
- Requires WebGPU, Chrome/Edge recommended; `chrome://flags/#enable-unsafe-webgpu` improves speed.
  First run downloads several GB and caches them. Example repo sizes from the launch table:
  DreamLite 3.6 GB, Wan 2.1 1.3B ≈ 6.7 GB, FLUX.3 Klein GGUF 13.1 GB, ACE-Step XL Turbo 10.8 GB.
  No official minimum VRAM published.
- Vendor claims only: no independent benchmark here; compatibility/speed must be measured.

## Relevance to ViVid

The owner's direction: let a user paste a Hugging Face model link, detect local specs, judge
compatibility, then feed text in and generate video as usual. This is a possible alternative to
the MLX/FastVideo Python path documented in `2026-12-12-video-gen-experiments.md` — note that
our measured models (FastMetal-5B / Wan2.2 TI2V-5B QAD, H3 Trim INT6) are **not** in the
Diffusers.js preview family list, so this is a different stack, not a drop-in replacement.
Assessment lives in the orchestrator log `~/agent-logs/vivid-012-diffusersjs-discussion-001.json`.
