import type { Job, ProviderCapabilities, VideoProvider, VideoRequest } from "./types.ts";

export interface PikaOptions {
  /** Pika API key. Default: `process.env.PIKA_API_KEY`. */
  apiKey?: string;
  /** Injectable for hermetic tests. Default: `globalThis.fetch`. */
  fetch?: typeof fetch;
  /** API base URL. Default `https://api.dev.pika.art`. */
  baseUrl?: string;
}

/**
 * Name of the start-image input, per model. `imageUrl` is sent as `image` (what Pika's own
 * models call it) unless the model is listed here.
 * This map is the extension point: add a line when a model wants a different key.
 */
export const PIKA_IMAGE_KEYS: Record<string, string> = {};

/**
 * Name of the clip-length input, per model. `durationSec` is sent as `duration_s` unless the
 * model is listed here.
 */
export const PIKA_DURATION_KEYS: Record<string, string> = {
  "pika/pika-h3-flex/text-to-video": "duration",
  "pika/pika-h3-flex/image-to-video": "duration",
  "bytedance/seedance-2.5/text-to-video": "duration",
};

/** What the adapter keeps in `Job.raw`. Nothing here is needed to poll: the job id is enough. */
interface PikaRaw {
  /** The input body sent on submit. */
  submit?: unknown;
  /** Last job object seen: each status body, or the submit response when it was a rejection. */
  status?: unknown;
}

interface PikaReply {
  ok: boolean;
  httpStatus: number;
  text: string;
  /** Parsed body, or `undefined` when the body is not JSON. */
  json: unknown;
}

/**
 * Pika API adapter (`api.dev.pika.art`, an aggregator: Pika's own models plus third-party
 * ones), over the media jobs API with plain `fetch`.
 *
 * Polling only: no webhooks, no uploads, no idempotency keys, no cancel, no retries.
 *
 * Cost is reported once Pika has settled the job's billing; until then `costUsd` stays unset,
 * and polling the finished job again picks it up.
 */
export class PikaProvider implements VideoProvider {
  readonly id = "pika";
  readonly capabilities: ProviderCapabilities = {
    textToVideo: true,
    imageToVideo: true,
    reportsCost: true,
  };

  #apiKey: string;
  #fetch: typeof fetch;
  #baseUrl: string;

  constructor(opts: PikaOptions = {}) {
    const apiKey = opts.apiKey ?? process.env.PIKA_API_KEY;
    if (!apiKey) {
      throw new Error("PIKA_API_KEY is not set");
    }
    this.#apiKey = apiKey;
    this.#fetch = opts.fetch ?? globalThis.fetch;
    this.#baseUrl = (opts.baseUrl ?? "https://api.dev.pika.art").replace(/\/+$/, "");
  }

  async submit(req: VideoRequest): Promise<Job> {
    const input = toPikaInput(req);
    const url = `${this.#baseUrl}/v1/media/${req.model.replace(/^\/+/, "")}`;
    const reply = await this.#call("POST", url, input);
    if (!reply.ok) {
      throw httpError("POST", url, reply);
    }
    const body = asRecord(reply.json);
    if (!body) {
      throw unexpected("submit response", url, reply);
    }
    const raw: PikaRaw = { submit: input };

    // A rejected submit (no balance, rate limit, bad input) still answers with a job object:
    // that is the job failing, not the transport.
    if (isPresent(body.error) || body.status === "failed") {
      const jobId = typeof body.id === "string" ? body.id : "";
      const error = describe(body.error);
      return { provider: this.id, jobId, status: "failed", error, raw: { ...raw, status: body } };
    }
    if (typeof body.id !== "string" || body.id === "") {
      throw unexpected("submit response", url, reply);
    }
    if (body.status !== "queued" && body.status !== "running") {
      throw unexpected(`submit status ${JSON.stringify(body.status)}`, url, reply);
    }
    return { provider: this.id, jobId: body.id, status: body.status, raw };
  }

  /** Exactly one status GET per call. */
  async poll(job: Job): Promise<Job> {
    if (!job.jobId) {
      throw new Error("pika: job has no jobId — it was rejected at submit and cannot be polled");
    }
    const url = `${this.#baseUrl}/v1/media/jobs/${encodeURIComponent(job.jobId)}`;
    const reply = await this.#call("GET", url);
    const body = asRecord(reply.json);
    if (!reply.ok || !body) {
      throw httpError("GET", url, reply);
    }
    const raw: PikaRaw = { ...asRecord(job.raw), status: body };

    if (body.status === "queued" || body.status === "running") {
      return { ...job, status: body.status, raw };
    }

    // Terminal from here on. A job that ended without a clip may still have been charged.
    const costUsd = settledCostUsd(body.billing);
    const done: Job = costUsd === undefined ? { ...job, raw } : { ...job, costUsd, raw };

    if (body.status === "completed") {
      const videoUrl = asRecord(asRecord(body.output)?.video)?.url;
      if (typeof videoUrl !== "string" || videoUrl === "") {
        return { ...done, status: "failed", error: "completed without a video URL" };
      }
      return { ...done, status: "succeeded", videoUrl };
    }
    if (body.status === "failed") {
      return { ...done, status: "failed", error: describe(body.error) };
    }
    if (body.status === "cancelled") {
      // The contract has no cancelled status.
      return { ...done, status: "failed", error: "cancelled" };
    }
    throw new Error(`pika: unexpected status ${JSON.stringify(body.status)} for job ${job.jobId}`);
  }

  async fetch(job: Job): Promise<Uint8Array> {
    if (job.status !== "succeeded" || !job.videoUrl) {
      throw new Error(`job ${job.jobId} is not finished (status: ${job.status})`);
    }
    // No API key header: the clip sits on a media URL, and the key is not for it.
    const doFetch = this.#fetch;
    const res = await doFetch(job.videoUrl, { method: "GET" });
    if (!res.ok) {
      throw new Error(`pika: GET ${job.videoUrl} → HTTP ${res.status}`);
    }
    return new Uint8Array(await res.arrayBuffer());
  }

  /** One authenticated API call. Throws only when the request itself fails to go through. */
  async #call(method: "GET" | "POST", url: string, body?: unknown): Promise<PikaReply> {
    const headers: Record<string, string> = {
      "X-API-Key": this.#apiKey,
      Accept: "application/json",
    };
    const init: RequestInit = { method, headers };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const doFetch = this.#fetch;
    const res = await doFetch(url, init);
    const text = await res.text();
    return { ok: res.ok, httpStatus: res.status, text, json: parseJson(text) };
  }
}

/**
 * Map the generic request onto a Pika model input. `providerOptions` goes in last and wins;
 * a key it sets to `undefined` drops that field.
 */
function toPikaInput(req: VideoRequest): Record<string, unknown> {
  const imageKey = Object.hasOwn(PIKA_IMAGE_KEYS, req.model) ? PIKA_IMAGE_KEYS[req.model] : "image";
  const durationKey = Object.hasOwn(PIKA_DURATION_KEYS, req.model) ? PIKA_DURATION_KEYS[req.model] : "duration_s";
  const mapped: Record<string, unknown> = {
    prompt: req.prompt,
    [imageKey]: req.imageUrl,
    [durationKey]: req.durationSec,
    resolution: req.resolution,
    aspect_ratio: req.aspectRatio,
    generate_audio: req.generateAudio,
    seed: req.seed,
    ...req.providerOptions,
  };
  return Object.fromEntries(Object.entries(mapped).filter(([, value]) => value !== undefined));
}

/**
 * The charge in USD, once billing has settled. `pending` and `unavailable` are not charges
 * yet, so they report nothing. `charge_micro_usd` is in millionths of a dollar.
 */
function settledCostUsd(billing: unknown): number | undefined {
  const record = asRecord(billing);
  const micro = record?.charge_micro_usd;
  if (record?.state !== "settled" || typeof micro !== "number" || !Number.isFinite(micro)) {
    return undefined;
  }
  return micro / 1_000_000;
}

/** Turn a Pika `error` value (`{ code, message }`) into one line: `"<code>: <message>"`. */
function describe(error: unknown): string {
  if (typeof error === "string" && error !== "") {
    return error;
  }
  if (!isPresent(error)) {
    return "failed without an error";
  }
  const record = asRecord(error);
  const parts = [record?.code, record?.message].filter((part) => typeof part === "string" && part !== "");
  return parts.length > 0 ? parts.join(": ") : JSON.stringify(error);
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

function snippet(text: string): string {
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

function httpError(method: string, url: string, reply: PikaReply): Error {
  return new Error(`pika: ${method} ${url} → HTTP ${reply.httpStatus}: ${snippet(reply.text)}`);
}

function unexpected(what: string, url: string, reply: PikaReply): Error {
  return new Error(`pika: unexpected ${what} from ${url}: ${snippet(reply.text)}`);
}
