import { randomUUID } from "node:crypto";

import type { Job, JobStatus, ProviderCapabilities, VideoProvider, VideoRequest } from "./types.ts";

/**
 * Local generation through ComfyUI's HTTP API (brief 013): Wan2.2 TI2V-5B on the machine that
 * runs ComfyUI — for the owner, a DGX Spark. No API key, no charge.
 *
 * What is different from the cloud adapters:
 *
 * - **One job at a time.** The DGX Spark has one unified memory pool and no clean
 *   out-of-memory: when the pool runs out the box freezes. So this adapter keeps its own FIFO
 *   and hands ComfyUI the next prompt only when ComfyUI is idle — a job that has to wait is
 *   `queued` here and has not been sent anywhere yet.
 * - **A memory guard.** Before a prompt is sent, `GET /system_stats` must report at least
 *   `minFreeBytes` free; otherwise the job is refused (`failed`, with the numbers).
 * - **State lives in the instance.** The queue is this object's memory: use ONE instance per
 *   ComfyUI, and expect a restart of the process to forget the jobs that were waiting.
 */

/** The only model id: it names the built-in workflow below. */
export const COMFY_MODEL = "wan2.2-ti2v-5b";
export const COMFY_DEFAULT_BASE_URL = "http://127.0.0.1:8188";
/**
 * Free memory a prompt needs before it is sent, by default: 32 GiB.
 * NOT MEASURED — a cautious guess (the three model files are ~17 GB on disk, plus sampling and
 * VAE decode). Tune it after the first real run on the Spark.
 */
export const COMFY_DEFAULT_MIN_FREE_BYTES = 32 * 1024 ** 3;

/**
 * Hard limits on what one prompt may ask for, whatever the request says: the model's native
 * 720p frame, its 5 s clip, and a sane step count. A bigger job is how the box freezes.
 */
export const COMFY_LIMITS = { maxPixels: 1280 * 704, maxFrames: 121, maxSteps: 60 } as const;
/** Jobs that may wait their turn at once, by default: two full batches. At ~14 min a clip that is already most of a day. */
export const COMFY_DEFAULT_MAX_QUEUED = 40;

/** One node of a ComfyUI workflow in API format; a link to another node is `[nodeId, outputIndex]`. */
export interface ComfyNode {
  class_type: string;
  inputs: Record<string, unknown>;
  _meta?: { title?: string };
}
/** A ComfyUI workflow in API format ("Export (API)" in the ComfyUI menu): node id → node. */
export type ComfyWorkflow = Record<string, ComfyNode>;

/**
 * CONFIGURABLE TEMPLATE — the built-in Wan2.2 TI2V-5B text-to-video workflow, in API format.
 *
 * Node types, input names and the three file names were checked against public sources on
 * 2026-12-16: ComfyUI's official template `video_wan2_2_5B_ti2v.json` (Comfy-Org/workflow_templates)
 * and the node definitions in the ComfyUI repository (master, and the `v0.28.2` tag NVIDIA's
 * DGX Spark playbook pins). It has NOT been run: nothing here was executed against a real
 * ComfyUI. If ComfyUI rejects it — the rejection names the node and the input — export your own
 * workflow in API format and pass it as `ComfyOptions.workflow` (server: `COMFY_WORKFLOW_FILE`).
 *
 * Two departures from the official template, both from brief 013: 30 steps (the template has
 * 20) and the output prefix `video/vivid`. The start-image input (`LoadImage`) is left out:
 * this adapter is text-to-video only.
 *
 * The files, as the official template places them under `ComfyUI/models/`:
 * `diffusion_models/wan2.2_ti2v_5B_fp16.safetensors`, `vae/wan2.2_vae.safetensors` and
 * `text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors` — the fp8 text encoder, not an int8 one.
 */
export const WAN22_TI2V_5B_WORKFLOW: ComfyWorkflow = {
  "37": {
    class_type: "UNETLoader",
    inputs: { unet_name: "wan2.2_ti2v_5B_fp16.safetensors", weight_dtype: "default" },
  },
  "38": {
    class_type: "CLIPLoader",
    inputs: { clip_name: "umt5_xxl_fp8_e4m3fn_scaled.safetensors", type: "wan", device: "default" },
  },
  "39": { class_type: "VAELoader", inputs: { vae_name: "wan2.2_vae.safetensors" } },
  "48": { class_type: "ModelSamplingSD3", inputs: { model: ["37", 0], shift: 8 } },
  "6": { class_type: "CLIPTextEncode", inputs: { clip: ["38", 0], text: "" } },
  "7": {
    class_type: "CLIPTextEncode",
    inputs: {
      clip: ["38", 0],
      // The official template's negative prompt, verbatim.
      text: "色调艳丽，过曝，静态，细节模糊不清，字幕，风格，作品，画作，画面，静止，整体发灰，最差质量，低质量，JPEG压缩残留，丑陋的，残缺的，多余的手指，画得不好的手部，画得不好的脸部，畸形的，毁容的，形态畸形的肢体，手指融合，静止不动的画面，杂乱的背景，三条腿，背景人很多，倒着走",
    },
  },
  "55": {
    class_type: "Wan22ImageToVideoLatent",
    inputs: { vae: ["39", 0], width: 1280, height: 704, length: 121, batch_size: 1 },
  },
  "3": {
    class_type: "KSampler",
    inputs: {
      model: ["48", 0],
      seed: 0,
      steps: 30,
      cfg: 5,
      sampler_name: "uni_pc",
      scheduler: "simple",
      positive: ["6", 0],
      negative: ["7", 0],
      latent_image: ["55", 0],
      denoise: 1,
    },
  },
  "8": { class_type: "VAEDecode", inputs: { samples: ["3", 0], vae: ["39", 0] } },
  "57": { class_type: "CreateVideo", inputs: { images: ["8", 0], fps: 24 } },
  "58": {
    class_type: "SaveVideo",
    // `format` and `codec` as plain strings: required combos on v0.28.2, and still accepted on
    // master (where `format` became a dynamic combo and the top-level `codec` a legacy input).
    inputs: { video: ["57", 0], filename_prefix: "video/vivid", format: "auto", codec: "auto" },
  },
};

// ---- Time estimate ----------------------------------------------------------------------------

/**
 * Warm wall time on a DGX Spark (GB10) at 1280×704, frozen by brief 013: 49 frames ≈ 330 s,
 * 121 frames (5 s) ≈ 848 s. Two points from public benchmarks, not measured by this project —
 * everything derived from them is an estimate.
 */
export const COMFY_BENCHMARK = {
  width: 1280,
  height: 704,
  fps: 24,
  points: [
    { frames: 49, seconds: 330 },
    { frames: 121, seconds: 848 },
  ],
} as const;

export interface ComfyTimeEstimate {
  /** Always 估計: this is a guess from two benchmark points, never a measurement. */
  label: "估計";
  /** Estimated wall time of one clip, model already loaded. The first clip also loads the model. */
  seconds: number;
  frames: number;
  basis: string;
}

/**
 * The frame count for a clip of `durationSec` seconds at `fps`: Wan wants 4k+1 frames, and
 * TI2V-5B makes at most 121 (5 s at 24 fps). No duration → the full 121.
 */
export function comfyFrames(durationSec?: number, fps: number = COMFY_BENCHMARK.fps): number {
  if (durationSec === undefined || !Number.isFinite(durationSec) || durationSec <= 0) {
    return COMFY_LIMITS.maxFrames;
  }
  const frames = Math.round((durationSec * fps) / 4) * 4 + 1;
  return Math.min(COMFY_LIMITS.maxFrames, Math.max(5, frames));
}

/**
 * Estimated warm seconds for `frames` frames at 1280×704: the line through the two benchmark
 * points, and below the first point a straight scale-down of it (the line would go negative).
 */
export function estimateComfySeconds(frames: number): number {
  const [low, high] = COMFY_BENCHMARK.points;
  if (!Number.isFinite(frames) || frames <= 0) {
    return 0;
  }
  if (frames <= low.frames) {
    return Math.round((low.seconds * frames) / low.frames);
  }
  const perFrame = (high.seconds - low.seconds) / (high.frames - low.frames);
  return Math.round(low.seconds + (frames - low.frames) * perFrame);
}

/** The estimate for one clip of `durationSec` seconds, labelled 估計. */
export function estimateComfyTime(durationSec?: number): ComfyTimeEstimate {
  const frames = comfyFrames(durationSec);
  return {
    label: "估計",
    seconds: estimateComfySeconds(frames),
    frames,
    basis: "DGX Spark (GB10), Wan2.2 TI2V-5B, 1280×704, warm — brief 013 benchmark figures",
  };
}

// ---- The adapter ------------------------------------------------------------------------------

export interface ComfyOptions {
  /** ComfyUI's address. Default `http://127.0.0.1:8188`. */
  baseUrl?: string;
  /** Injectable for hermetic tests. Default: `globalThis.fetch`. */
  fetch?: typeof fetch;
  /** Free memory (bytes) ComfyUI must report before a prompt is sent. Default 32 GiB; `0` switches the guard off. */
  minFreeBytes?: number;
  /** How many jobs may wait their turn; a `submit()` beyond that is refused. Default 40. */
  maxQueued?: number;
  /** The workflow to patch and send, in API format. Default: `WAN22_TI2V_5B_WORKFLOW`. */
  workflow?: ComfyWorkflow;
  /** Give up on one API call after this long. Default 30 s. */
  timeoutMs?: number;
  /** Give up on downloading a finished clip after this long. Default 5 min. */
  downloadTimeoutMs?: number;
  /**
   * How often the queue moves on by itself — so the next job starts when the previous one ends
   * even if nobody polls. Default 5 s; `0` leaves it to `submit()` and `poll()`.
   */
  pumpIntervalMs?: number;
}

/** A file ComfyUI saved, as its history names it. */
interface ComfyFile {
  filename: string;
  subfolder: string;
  type: string;
}

/** What goes into a prompt, after the request and the workflow's own values are combined. */
interface Params {
  prompt: string;
  negativePrompt?: string;
  width: number;
  height: number;
  frames: number;
  fps: number;
  steps: number;
  cfg: number;
  shift?: number;
  seed: number;
}

/** Where the patched values live in a workflow. */
interface Slots {
  sampler: string;
  positive: string;
  negative?: string;
  latent: string;
  video?: string;
  shift?: string;
}

/** One job, as this adapter remembers it. */
interface Entry {
  id: string;
  status: JobStatus;
  /** The prompt to send; dropped once ComfyUI has it. */
  graph?: ComfyWorkflow;
  /** ComfyUI's id for the prompt, once it has been sent. */
  promptId?: string;
  error?: string;
  /** Set when the job failed because ComfyUI could not be asked at all. */
  transport?: Error;
  output?: ComfyFile;
  params: Omit<Params, "prompt" | "negativePrompt">;
}

interface ComfyReply {
  ok: boolean;
  httpStatus: number;
  text: string;
  /** Parsed body, or `undefined` when the body is not JSON. */
  json: unknown;
}

const PROVIDER_OPTION_KEYS = ["width", "height", "frames", "fps", "steps", "cfg", "shift", "negativePrompt"];
const VIDEO_FILE = /\.(mp4|webm|mov|mkv)$/i;
/** Finished jobs remembered for a later `poll()`; beyond this the oldest are forgotten. */
const MAX_REMEMBERED = 200;
const GIB = 1024 ** 3;

export class ComfyProvider implements VideoProvider {
  readonly id = "comfy";
  readonly capabilities: ProviderCapabilities = {
    textToVideo: true,
    imageToVideo: false,
    // Local generation costs nothing per clip: every finished job reports `costUsd: 0`.
    reportsCost: true,
  };

  #baseUrl: string;
  #fetch: typeof fetch;
  #minFreeBytes: number;
  #maxQueued: number;
  #workflow: ComfyWorkflow;
  #slots: Slots;
  #timeoutMs: number;
  #downloadTimeoutMs: number;
  #pumpIntervalMs: number;

  #entries = new Map<string, Entry>();
  /** Jobs not sent to ComfyUI yet, oldest first. */
  #waiting: string[] = [];
  /** The one job ComfyUI has, until it is known to have ended. */
  #active: string | undefined;
  /** Tail of the chain that keeps `#advance()` from running twice at once. */
  #lock: Promise<void> = Promise.resolve();
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(opts: ComfyOptions = {}) {
    this.#baseUrl = checkBaseUrl(opts.baseUrl ?? COMFY_DEFAULT_BASE_URL);
    this.#fetch = opts.fetch ?? globalThis.fetch;
    this.#minFreeBytes = opts.minFreeBytes ?? COMFY_DEFAULT_MIN_FREE_BYTES;
    if (!Number.isFinite(this.#minFreeBytes) || this.#minFreeBytes < 0) {
      throw new Error("comfy: minFreeBytes must be a number of bytes, 0 or more");
    }
    this.#maxQueued = opts.maxQueued ?? COMFY_DEFAULT_MAX_QUEUED;
    if (!Number.isInteger(this.#maxQueued) || this.#maxQueued < 1) {
      throw new Error("comfy: maxQueued must be a whole number, 1 or more");
    }
    this.#workflow = opts.workflow ?? WAN22_TI2V_5B_WORKFLOW;
    this.#slots = findSlots(this.#workflow);
    this.#timeoutMs = opts.timeoutMs ?? 30_000;
    this.#downloadTimeoutMs = opts.downloadTimeoutMs ?? 300_000;
    this.#pumpIntervalMs = opts.pumpIntervalMs ?? 5_000;
  }

  /**
   * Queue one clip. Resolves at once: `queued` (waiting its turn, or just sent), or `failed`
   * when ComfyUI refused it (too little memory, a workflow it rejects). Throws when the request
   * is not one this adapter can run, when the queue is full, or when ComfyUI could not be
   * reached for a job whose turn it was.
   */
  async submit(req: VideoRequest): Promise<Job> {
    const params = toParams(req, this.#workflow, this.#slots);
    if (this.#waiting.length >= this.#maxQueued) {
      throw new Error(`comfy: the local queue is full (${this.#waiting.length} clips waiting) — let some finish first`);
    }
    const { prompt: _prompt, negativePrompt: _negativePrompt, ...kept } = params;
    const entry: Entry = {
      id: randomUUID(),
      status: "queued",
      graph: buildGraph(this.#workflow, this.#slots, params),
      params: kept,
    };
    this.#forgetOld();
    this.#entries.set(entry.id, entry);
    this.#waiting.push(entry.id);
    try {
      await this.#pump();
    } catch {
      // The job ahead of this one could not be refreshed: this one simply keeps waiting.
    }
    if (entry.transport) {
      this.#entries.delete(entry.id);
      throw entry.transport;
    }
    this.#schedule();
    return this.#view(entry);
  }

  /**
   * Refresh a job. Also moves the queue on, so polling any job starts the next one when its
   * turn has come. Throws only when ComfyUI cannot be asked about this very job.
   */
  async poll(job: Job): Promise<Job> {
    const entry = this.#entries.get(job.jobId);
    if (!entry) {
      if (isTerminal(job.status)) {
        return job;
      }
      const error = `comfy: unknown job ${job.jobId} — the queue lives in memory and does not survive a restart`;
      return { ...job, status: "failed", error, costUsd: 0 };
    }
    if (!isTerminal(entry.status)) {
      try {
        await this.#pump();
      } catch (err) {
        if (this.#active === entry.id) {
          throw err;
        }
        // A failure to refresh the job ahead says nothing about this one: it is still waiting.
      }
      this.#schedule();
    }
    return this.#view(entry);
  }

  /**
   * Drop a job that is still waiting its turn: it becomes `failed` and is never sent. A job
   * ComfyUI already has runs to its end — this does not interrupt it. Resolves to whether the
   * job was dropped. Not part of the provider contract: callers check that it is there.
   */
  cancel(job: Job): Promise<boolean> {
    // Behind the same lock as the queue itself, so a job is never dropped half-way through being sent.
    const run = this.#lock.then(() => {
      const at = this.#waiting.indexOf(job.jobId);
      const entry = this.#entries.get(job.jobId);
      if (at === -1 || !entry) {
        return false;
      }
      this.#waiting.splice(at, 1);
      entry.status = "failed";
      entry.error = "comfy: cancelled before it was sent to ComfyUI";
      entry.graph = undefined;
      return true;
    });
    this.#lock = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  async fetch(job: Job): Promise<Uint8Array> {
    if (job.status !== "succeeded" || !job.videoUrl) {
      throw new Error(`job ${job.jobId} is not finished (status: ${job.status})`);
    }
    const viewUrl = `${this.#baseUrl}/view?`;
    if (!job.videoUrl.startsWith(viewUrl)) {
      throw new Error(`comfy: job ${job.jobId} points outside this ComfyUI (${this.#baseUrl})`);
    }
    const res = await this.#request("GET", job.videoUrl, undefined, this.#downloadTimeoutMs);
    if (!res.ok) {
      throw new Error(`comfy: GET ${job.videoUrl} → HTTP ${res.status}`);
    }
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await res.arrayBuffer());
    } catch (err) {
      throw this.#transportError("GET", job.videoUrl, err, this.#downloadTimeoutMs);
    }
    if (bytes.byteLength === 0) {
      throw new Error(`comfy: GET ${job.videoUrl} returned an empty file`);
    }
    return bytes;
  }

  // ---- The queue ------------------------------------------------------------------------------

  /** Move the queue on, never twice at once: concurrent callers line up behind each other. */
  #pump(): Promise<void> {
    const run = this.#lock.then(() => this.#advance());
    this.#lock = run.catch(() => {});
    return run;
  }

  /** While work remains, look again a little later — without keeping the process alive for it. */
  #schedule(): void {
    if (this.#pumpIntervalMs <= 0 || this.#timer !== undefined) {
      return;
    }
    if (this.#active === undefined && this.#waiting.length === 0) {
      return;
    }
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#pump()
        .catch(() => {})
        .then(() => this.#schedule());
    }, this.#pumpIntervalMs);
    this.#timer.unref?.();
  }

  /** Refresh the job ComfyUI has; once it has ended, send the next one whose turn it is. */
  async #advance(): Promise<void> {
    if (this.#active !== undefined) {
      const entry = this.#entries.get(this.#active);
      if (entry && !isTerminal(entry.status)) {
        await this.#refresh(entry);
        if (!isTerminal(entry.status)) {
          return;
        }
      }
      this.#active = undefined;
    }
    while (this.#active === undefined && this.#waiting.length > 0) {
      const entry = this.#entries.get(this.#waiting[0]);
      if (!entry) {
        this.#waiting.shift();
        continue;
      }
      const outcome = await this.#dispatch(entry);
      if (outcome === "busy") {
        return;
      }
      this.#waiting.shift();
      if (outcome === "sent") {
        this.#active = entry.id;
      }
    }
  }

  /**
   * Send `entry` to ComfyUI if ComfyUI is idle and has the memory. `busy`: someone else's
   * prompt is there, try again later. `failed`: the entry says why.
   */
  async #dispatch(entry: Entry): Promise<"sent" | "failed" | "busy"> {
    try {
      // ComfyUI would queue a second prompt behind the first by itself — but then the memory
      // check below would be measuring a machine that is in the middle of someone else's job.
      const queue = asRecord(await this.#getJson("/queue"));
      if (!queue) {
        throw new Error(`comfy: unexpected answer from ${this.#baseUrl}/queue`);
      }
      if (listLength(queue.queue_running) + listLength(queue.queue_pending) > 0) {
        return "busy";
      }

      if (this.#minFreeBytes > 0) {
        const refusal = memoryRefusal(await this.#getJson("/system_stats"), this.#minFreeBytes);
        if (refusal !== undefined) {
          entry.status = "failed";
          entry.error = refusal;
          entry.graph = undefined;
          return "failed";
        }
      }

      const url = `${this.#baseUrl}/prompt`;
      const reply = await this.#call("POST", url, { prompt: entry.graph });
      const body = asRecord(reply.json);
      // ComfyUI validates the workflow before queueing it; a 400 with an `error` is the job
      // being rejected (a missing model file, an unknown node), not the transport failing.
      if (reply.httpStatus === 400 && isPresent(body?.error)) {
        entry.status = "failed";
        entry.error = describeRejection(body);
        entry.graph = undefined;
        return "failed";
      }
      if (!reply.ok) {
        throw httpError("POST", url, reply);
      }
      if (typeof body?.prompt_id !== "string" || body.prompt_id === "") {
        throw new Error(`comfy: unexpected submit response from ${url}: ${snippet(reply.text)}`);
      }
      entry.promptId = body.prompt_id;
      entry.graph = undefined;
      return "sent";
    } catch (err) {
      entry.status = "failed";
      entry.error = errorText(err);
      entry.transport = err instanceof Error ? err : new Error(errorText(err));
      entry.graph = undefined;
      return "failed";
    }
  }

  /** Ask ComfyUI where the prompt of `entry` stands. Throws when it cannot be asked. */
  async #refresh(entry: Entry): Promise<void> {
    const promptId = entry.promptId ?? "";
    const done = await this.#history(promptId);
    if (done) {
      return applyHistory(entry, done);
    }
    const queue = asRecord(await this.#getJson("/queue"));
    if (hasPrompt(queue?.queue_running, promptId)) {
      entry.status = "running";
      return;
    }
    if (hasPrompt(queue?.queue_pending, promptId)) {
      entry.status = "queued";
      return;
    }
    // In neither list: it finished between the two questions, or ComfyUI lost it.
    const late = await this.#history(promptId);
    if (late) {
      return applyHistory(entry, late);
    }
    entry.status = "failed";
    entry.error = "comfy: ComfyUI no longer has this prompt (was it restarted, or its queue cleared?)";
  }

  /** The history record of a finished prompt, or `undefined` while it has none. */
  async #history(promptId: string): Promise<Record<string, unknown> | undefined> {
    const all = asRecord(await this.#getJson(`/history/${encodeURIComponent(promptId)}`));
    if (!all) {
      throw new Error(`comfy: unexpected answer from ${this.#baseUrl}/history/${promptId}`);
    }
    return asRecord(all[promptId]);
  }

  #view(entry: Entry): Job {
    const raw: Record<string, unknown> = { request: entry.params, estimate: estimateFor(entry.params) };
    if (entry.promptId !== undefined) {
      raw.promptId = entry.promptId;
    }
    const job: Job = { provider: this.id, jobId: entry.id, status: entry.status, raw };
    if (entry.status === "succeeded" && entry.output) {
      raw.output = entry.output;
      const query = new URLSearchParams({
        filename: entry.output.filename,
        subfolder: entry.output.subfolder,
        type: entry.output.type,
      });
      job.videoUrl = `${this.#baseUrl}/view?${query}`;
    }
    if (entry.error !== undefined) {
      job.error = entry.error;
    }
    if (isTerminal(entry.status)) {
      job.costUsd = 0;
    }
    return job;
  }

  /** Keep the memory bounded: finished jobs beyond the last few hundred are forgotten. */
  #forgetOld(): void {
    for (const [id, entry] of this.#entries) {
      if (this.#entries.size < MAX_REMEMBERED) {
        break;
      }
      if (isTerminal(entry.status) && id !== this.#active) {
        this.#entries.delete(id);
      }
    }
  }

  // ---- HTTP -----------------------------------------------------------------------------------

  async #getJson(path: string): Promise<unknown> {
    const url = `${this.#baseUrl}${path}`;
    const reply = await this.#call("GET", url);
    if (!reply.ok || reply.json === undefined) {
      throw httpError("GET", url, reply);
    }
    return reply.json;
  }

  /** One API call, body read. Throws only when the request itself fails to go through. */
  async #call(method: "GET" | "POST", url: string, body?: unknown): Promise<ComfyReply> {
    const res = await this.#request(method, url, body, this.#timeoutMs);
    let text: string;
    try {
      text = await res.text();
    } catch (err) {
      throw this.#transportError(method, url, err, this.#timeoutMs);
    }
    return { ok: res.ok, httpStatus: res.status, text, json: parseJson(text) };
  }

  /**
   * One request to ComfyUI: no credentials (it has none), a deadline, and no redirects — a 3xx
   * is an error, so a misconfigured address cannot send prompts or downloads somewhere else.
   */
  async #request(method: "GET" | "POST", url: string, body: unknown, timeoutMs: number): Promise<Response> {
    const headers: Record<string, string> = { Accept: "*/*" };
    const init: RequestInit = { method, headers, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const doFetch = this.#fetch;
    let res: Response;
    try {
      res = await doFetch(url, init);
    } catch (err) {
      throw this.#transportError(method, url, err, timeoutMs);
    }
    if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
      throw new Error(`comfy: ${method} ${url} → HTTP ${res.status}: redirects are not followed`);
    }
    return res;
  }

  #transportError(method: string, url: string, err: unknown, timeoutMs: number): Error {
    if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
      return new Error(`comfy: ${method} ${url} timed out after ${timeoutMs} ms`);
    }
    return new Error(`comfy: cannot reach ComfyUI at ${this.#baseUrl} (${method} ${url}): ${errorText(err)}`);
  }
}

// ---- Request → prompt ---------------------------------------------------------------------------

/** Find the nodes this adapter patches. Throws when the workflow is not one it can drive. */
function findSlots(workflow: ComfyWorkflow): Slots {
  const record = asRecord(workflow);
  const ids = record ? Object.keys(record) : [];
  for (const id of ids) {
    const node = asRecord(workflow[id]);
    if (typeof node?.class_type !== "string" || !asRecord(node.inputs)) {
      throw new Error(`comfy: workflow node ${id} is not { class_type, inputs } — is this an API-format export?`);
    }
  }
  const ofType = (type: string) => ids.filter((id) => workflow[id].class_type === type);
  const samplers = ofType("KSampler");
  if (samplers.length !== 1) {
    throw new Error(`comfy: the workflow must have exactly one KSampler node (found ${samplers.length})`);
  }
  const sampler = samplers[0];
  const inputs = workflow[sampler].inputs;

  const positive = linkedNode(workflow, inputs.positive);
  if (positive === undefined || typeof workflow[positive].inputs.text !== "string") {
    throw new Error("comfy: the KSampler's `positive` input must come from a node with a `text` input");
  }
  const negativeId = linkedNode(workflow, inputs.negative);
  const negative = negativeId !== undefined && typeof workflow[negativeId].inputs.text === "string" ? negativeId : undefined;

  const latent = linkedNode(workflow, inputs.latent_image);
  const size = latent === undefined ? undefined : workflow[latent].inputs;
  if (latent === undefined || !["width", "height", "length"].every((key) => typeof size?.[key] === "number")) {
    throw new Error("comfy: the KSampler's `latent_image` input must come from a node with width, height and length");
  }
  for (const key of ["seed", "steps", "cfg"]) {
    if (typeof inputs[key] !== "number") {
      throw new Error(`comfy: the KSampler node has no numeric \`${key}\``);
    }
  }
  const video = ofType("CreateVideo").find((id) => typeof workflow[id].inputs.fps === "number");
  const shift = ofType("ModelSamplingSD3").find((id) => typeof workflow[id].inputs.shift === "number");
  return { sampler, positive, negative, latent, video, shift };
}

/** The id of the node a link (`[nodeId, outputIndex]`) points at, if it is in the workflow. */
function linkedNode(workflow: ComfyWorkflow, link: unknown): string | undefined {
  if (!Array.isArray(link) || (typeof link[0] !== "string" && typeof link[0] !== "number")) {
    return undefined;
  }
  const id = String(link[0]);
  return Object.hasOwn(workflow, id) ? id : undefined;
}

/**
 * Combine the request with the workflow's own values. The workflow is the source of the
 * defaults; the request's duration and aspect ratio, then `providerOptions`, override them.
 * `resolution` and `generateAudio` do not apply: the workflow fixes the frame, and the model is silent.
 */
function toParams(req: VideoRequest, workflow: ComfyWorkflow, slots: Slots): Params {
  if (typeof req.model !== "string" || req.model.trim() !== COMFY_MODEL) {
    throw new Error(`comfy: unknown model ${JSON.stringify(req.model)} (expected "${COMFY_MODEL}")`);
  }
  if (typeof req.prompt !== "string" || req.prompt.trim() === "") {
    throw new Error("comfy: prompt must be a non-empty string");
  }
  if (req.imageUrl !== undefined) {
    throw new Error("comfy: image-to-video is not supported — this adapter is text-to-video only");
  }
  const options = req.providerOptions ?? {};
  for (const key of Object.keys(options)) {
    if (!PROVIDER_OPTION_KEYS.includes(key)) {
      throw new Error(`comfy: unknown providerOptions.${key} (expected: ${PROVIDER_OPTION_KEYS.join(", ")})`);
    }
  }
  const sampler = workflow[slots.sampler].inputs;
  const latent = workflow[slots.latent].inputs;

  // The frame the workflow was built for; 9:16 turns it upright, 16:9 lays it down.
  let width = latent.width as number;
  let height = latent.height as number;
  if (req.aspectRatio !== undefined) {
    if (req.aspectRatio !== "16:9" && req.aspectRatio !== "9:16") {
      throw new Error(`comfy: aspectRatio must be "16:9" or "9:16" (got ${JSON.stringify(req.aspectRatio)})`);
    }
    const [long, short] = [Math.max(width, height), Math.min(width, height)];
    [width, height] = req.aspectRatio === "9:16" ? [short, long] : [long, short];
  }
  width = integer("width", options.width ?? width, 256, 4096);
  height = integer("height", options.height ?? height, 256, 4096);
  if (width % 32 !== 0 || height % 32 !== 0) {
    throw new Error(`comfy: width and height must be multiples of 32 (got ${width}×${height})`);
  }
  if (width * height > COMFY_LIMITS.maxPixels) {
    throw new Error(`comfy: ${width}×${height} is more than the 1280×704 frame this adapter allows`);
  }

  const fps = integer("fps", options.fps ?? (slots.video ? workflow[slots.video].inputs.fps : COMFY_BENCHMARK.fps), 1, 60);
  if (req.durationSec !== undefined && !(Number.isFinite(req.durationSec) && req.durationSec > 0)) {
    throw new Error("comfy: durationSec must be a positive number of seconds");
  }
  const wanted = options.frames ?? (req.durationSec === undefined ? latent.length : comfyFrames(req.durationSec, fps));
  const frames = integer("frames", wanted, 5, COMFY_LIMITS.maxFrames);
  if ((frames - 1) % 4 !== 0) {
    throw new Error(`comfy: frames must be 4k+1 — 49, 73, 97, 121 (got ${frames})`);
  }

  const params: Params = {
    prompt: req.prompt,
    width,
    height,
    frames,
    fps,
    steps: integer("steps", options.steps ?? sampler.steps, 1, COMFY_LIMITS.maxSteps),
    cfg: numberIn("cfg", options.cfg ?? sampler.cfg, 0, 30),
    seed: req.seed === undefined ? Math.floor(Math.random() * 2 ** 48) : integer("seed", req.seed, 0, Number.MAX_SAFE_INTEGER),
  };
  if (options.shift !== undefined) {
    if (!slots.shift) {
      throw new Error("comfy: providerOptions.shift needs a ModelSamplingSD3 node in the workflow");
    }
    params.shift = numberIn("shift", options.shift, 0, 100);
  }
  if (options.negativePrompt !== undefined) {
    if (typeof options.negativePrompt !== "string" || !slots.negative) {
      throw new Error("comfy: providerOptions.negativePrompt must be a string, for a workflow with a negative prompt node");
    }
    params.negativePrompt = options.negativePrompt;
  }
  return params;
}

/** A copy of the workflow with the values of this job written into it. */
function buildGraph(workflow: ComfyWorkflow, slots: Slots, params: Params): ComfyWorkflow {
  const graph = structuredClone(workflow);
  graph[slots.positive].inputs.text = params.prompt;
  if (params.negativePrompt !== undefined && slots.negative) {
    graph[slots.negative].inputs.text = params.negativePrompt;
  }
  Object.assign(graph[slots.latent].inputs, { width: params.width, height: params.height, length: params.frames });
  Object.assign(graph[slots.sampler].inputs, { seed: params.seed, steps: params.steps, cfg: params.cfg });
  if (slots.video) {
    graph[slots.video].inputs.fps = params.fps;
  }
  if (slots.shift && params.shift !== undefined) {
    graph[slots.shift].inputs.shift = params.shift;
  }
  return graph;
}

/** The estimate that goes with a job — only for the frame the benchmark was measured at. */
function estimateFor(params: Entry["params"]): ComfyTimeEstimate | undefined {
  const pixels = params.width * params.height;
  if (pixels !== COMFY_BENCHMARK.width * COMFY_BENCHMARK.height) {
    return undefined;
  }
  return { ...estimateComfyTime(), frames: params.frames, seconds: estimateComfySeconds(params.frames) };
}

function integer(name: string, value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`comfy: ${name} must be a whole number from ${min} to ${max} (got ${JSON.stringify(value)})`);
  }
  return value;
}

function numberIn(name: string, value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw new Error(`comfy: ${name} must be a number from ${min} to ${max} (got ${JSON.stringify(value)})`);
  }
  return value;
}

/** A ComfyUI address: http(s), no credentials, no query, no fragment. Trailing slashes are dropped. */
function checkBaseUrl(value: string): string {
  const problem = "comfy: baseUrl must be an http:// or https:// URL without credentials, query or fragment";
  if (typeof value !== "string") {
    throw new Error(problem);
  }
  const trimmed = value.trim().replace(/\/+$/, "");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error(problem);
  }
  const plain = url.username === "" && url.password === "" && !trimmed.includes("?") && !trimmed.includes("#");
  if ((url.protocol !== "http:" && url.protocol !== "https:") || !plain) {
    throw new Error(problem);
  }
  return trimmed;
}

// ---- ComfyUI's answers --------------------------------------------------------------------------

/**
 * Why a prompt may not start, or `undefined` when there is room. The figure is the first
 * device's `vram_free` — on a unified-memory machine that is the one pool — and the system's
 * `ram_free` when ComfyUI lists no device. No figure at all is a refusal too.
 */
function memoryRefusal(stats: unknown, minFreeBytes: number): string | undefined {
  const record = asRecord(stats);
  const devices = record?.devices;
  const device = asRecord(Array.isArray(devices) ? devices[0] : undefined);
  const system = asRecord(record?.system);
  const need = `${gib(minFreeBytes)} GiB`;
  const hint =
    "A machine with unified memory (DGX Spark) does not fail cleanly when it runs out: it freezes. " +
    "Stop whatever else holds memory (NVIDIA's playbook: sudo sh -c 'sync; echo 3 > /proc/sys/vm/drop_caches'), then generate again.";

  const deviceFree = finite(device?.vram_free);
  const free = deviceFree ?? finite(system?.ram_free);
  if (free === undefined) {
    return `comfy: refusing to start — ComfyUI's /system_stats reports no free-memory figure, and at least ${need} must be free. ${hint}`;
  }
  if (free >= minFreeBytes) {
    return undefined;
  }
  const where = deviceFree === undefined ? "system RAM" : typeof device?.name === "string" ? device.name : "the GPU";
  return `comfy: refusing to start — only ${gib(free)} GiB free on ${where}, and at least ${need} must be free. ${hint}`;
}

/** Take a finished prompt's history record into the entry: succeeded with a file, or failed with a reason. */
function applyHistory(entry: Entry, record: Record<string, unknown>): void {
  const status = asRecord(record.status);
  if (status?.status_str === "error" || status?.completed === false) {
    entry.status = "failed";
    entry.error = describeExecution(status?.messages);
    return;
  }
  const file = findVideo(record.outputs);
  if (!file) {
    entry.status = "failed";
    entry.error = "comfy: the prompt finished without a video file (does the workflow end in a SaveVideo node?)";
    return;
  }
  entry.status = "succeeded";
  entry.output = file;
}

/**
 * The saved video among a history record's outputs. `SaveVideo` lists it under `images`
 * (with `animated`); other save nodes use other keys, so every list of every node is searched.
 */
function findVideo(outputs: unknown): ComfyFile | undefined {
  for (const node of Object.values(asRecord(outputs) ?? {})) {
    for (const list of Object.values(asRecord(node) ?? {})) {
      for (const item of Array.isArray(list) ? list : []) {
        const file = asRecord(item);
        if (typeof file?.filename !== "string" || !VIDEO_FILE.test(file.filename)) {
          continue;
        }
        if (file.type !== undefined && file.type !== "output") {
          continue; // a preview in the temp folder is not the clip
        }
        const subfolder = typeof file.subfolder === "string" ? file.subfolder : "";
        return { filename: file.filename, subfolder, type: "output" };
      }
    }
  }
  return undefined;
}

/** One line for a failed run, from the history's `[event, data]` messages. */
function describeExecution(messages: unknown): string {
  const list = Array.isArray(messages) ? messages : [];
  const find = (event: string) => asRecord(list.find((item) => Array.isArray(item) && item[0] === event)?.[1]);
  const failure = find("execution_error");
  if (failure) {
    const type = typeof failure.node_type === "string" ? failure.node_type : "node";
    const text = typeof failure.exception_message === "string" ? failure.exception_message.trim().split("\n")[0].trim() : "";
    return snippet(`comfy: ${type} (node ${String(failure.node_id)}) failed: ${text || String(failure.exception_type)}`);
  }
  if (find("execution_interrupted")) {
    return "comfy: the prompt was interrupted in ComfyUI";
  }
  return "comfy: ComfyUI reported an error without details";
}

/** One line for a prompt ComfyUI refused: the error, then what it says about each node. */
function describeRejection(body: Record<string, unknown> | undefined): string {
  const parts: string[] = [];
  const error = asRecord(body?.error);
  const head = [error?.message, error?.details].filter((part) => typeof part === "string" && part !== "");
  parts.push(head.length > 0 ? head.join(": ") : typeof body?.error === "string" ? body.error : "rejected");
  for (const [id, value] of Object.entries(asRecord(body?.node_errors) ?? {})) {
    const node = asRecord(value);
    for (const item of Array.isArray(node?.errors) ? node.errors : []) {
      const reason = asRecord(item);
      const text = [reason?.message, reason?.details].filter((part) => typeof part === "string" && part !== "");
      parts.push(`node ${id} (${String(node?.class_type)}): ${text.join(": ")}`);
    }
  }
  return snippet(`comfy: ComfyUI rejected the workflow — ${[...new Set(parts)].join("; ")}`, 600);
}

/** Whether a `/queue` list (entries are `[number, promptId, ...]`) has the prompt. */
function hasPrompt(list: unknown, promptId: string): boolean {
  return Array.isArray(list) && list.some((item) => Array.isArray(item) && item[1] === promptId);
}

function listLength(list: unknown): number {
  return Array.isArray(list) ? list.length : 0;
}

function isTerminal(status: JobStatus): boolean {
  return status === "succeeded" || status === "failed";
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function gib(bytes: number): string {
  return (bytes / GIB).toFixed(1);
}

function isPresent(value: unknown): boolean {
  return value !== undefined && value !== null && value !== "";
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function errorText(err: unknown): string {
  return err instanceof Error && err.message !== "" ? err.message : String(err);
}

function snippet(text: string, limit = 300): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function httpError(method: string, url: string, reply: ComfyReply): Error {
  return new Error(`comfy: ${method} ${url} → HTTP ${reply.httpStatus}: ${snippet(reply.text)}`);
}
