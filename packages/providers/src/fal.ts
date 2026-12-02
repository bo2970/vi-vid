import type { Job, ProviderCapabilities, VideoProvider, VideoRequest } from "./types.ts";

export interface FalOptions {
  /** fal.ai API key. Default: `process.env.FAL_KEY`. */
  apiKey?: string;
  /** Injectable for hermetic tests. Default: `globalThis.fetch`. */
  fetch?: typeof fetch;
  /** Queue API base URL. Default `https://queue.fal.run`. */
  baseUrl?: string;
}

/**
 * Name of the start-image input, per model. fal has no common name for it — each model picks
 * its own — so `imageUrl` is sent as `image_url` unless the model is listed here.
 * This map is the extension point: add a line when a model wants a different key.
 */
export const FAL_IMAGE_KEYS: Record<string, string> = {
  "fal-ai/kling-video/v3/pro/image-to-video": "start_image_url",
};

/**
 * Models whose input schema declares `duration` as a string enum ("5"), not a number.
 * `durationSec` is sent as a number unless the model is listed here.
 */
export const FAL_STRING_DURATION: ReadonlySet<string> = new Set([
  "fal-ai/kling-video/v3/pro/text-to-video",
  "fal-ai/kling-video/v3/pro/image-to-video",
]);

/** What `poll()` needs to find the job again; lives in `Job.raw`. */
interface FalHandle {
  statusUrl: string;
  responseUrl: string;
  /** The input body sent on submit. */
  submit?: unknown;
  /** Last status body seen. */
  status?: unknown;
  /** Result body, once fetched. */
  result?: unknown;
}

interface FalReply {
  ok: boolean;
  httpStatus: number;
  text: string;
  /** Parsed body, or `undefined` when the body is not JSON. */
  json: unknown;
}

/**
 * fal.ai adapter, over the queue API (`queue.fal.run`) with plain `fetch`.
 *
 * Polling only: no webhooks, no streaming, no cancel. No retries either — the fal queue
 * already retries transient runner failures itself.
 *
 * Cost is not reported (`reportsCost: false`): the queue API carries none, and the Platform
 * API's per-request billing lookup needs a billing-scoped key rather than `FAL_KEY`.
 */
export class FalProvider implements VideoProvider {
  readonly id = "fal";
  readonly capabilities: ProviderCapabilities = {
    textToVideo: true,
    imageToVideo: true,
    reportsCost: false,
  };

  #apiKey: string;
  #fetch: typeof fetch;
  #baseUrl: string;

  constructor(opts: FalOptions = {}) {
    const apiKey = opts.apiKey ?? process.env.FAL_KEY;
    if (!apiKey) {
      throw new Error("FAL_KEY is not set");
    }
    this.#apiKey = apiKey;
    this.#fetch = opts.fetch ?? globalThis.fetch;
    this.#baseUrl = (opts.baseUrl ?? "https://queue.fal.run").replace(/\/+$/, "");
  }

  async submit(req: VideoRequest): Promise<Job> {
    const input = toFalInput(req);
    const url = `${this.#baseUrl}/${req.model.replace(/^\/+/, "")}`;
    const reply = await this.#call("POST", url, input);
    if (!reply.ok) {
      throw httpError("POST", url, reply);
    }
    const body = asRecord(reply.json);
    const jobId = body?.request_id;
    const statusUrl = body?.status_url;
    const responseUrl = body?.response_url;
    if (typeof jobId !== "string" || typeof statusUrl !== "string" || typeof responseUrl !== "string") {
      throw new Error(`fal: unexpected submit response from ${url}: ${snippet(reply.text)}`);
    }
    const raw: FalHandle = {
      statusUrl: withScheme(statusUrl),
      responseUrl: withScheme(responseUrl),
      submit: input,
    };
    return { provider: this.id, jobId, status: "queued", raw };
  }

  /** One status check per call; fetches the result too once the request has completed. */
  async poll(job: Job): Promise<Job> {
    const handle = handleOf(job);

    const statusReply = await this.#call("GET", handle.statusUrl);
    const status = asRecord(statusReply.json);
    if (!statusReply.ok || !status) {
      throw httpError("GET", handle.statusUrl, statusReply);
    }
    const raw: FalHandle = { ...handle, status };

    if (status.status === "IN_QUEUE") {
      return { ...job, status: "queued", raw };
    }
    if (status.status === "IN_PROGRESS") {
      return { ...job, status: "running", raw };
    }
    if (status.status !== "COMPLETED") {
      throw new Error(`fal: unexpected status ${JSON.stringify(status.status)} for job ${job.jobId}`);
    }
    // A failed request reports COMPLETED too; the error is what tells them apart.
    if (isPresent(status.error)) {
      return { ...job, status: "failed", error: describe(status.error), raw };
    }

    const resultReply = await this.#call("GET", handle.responseUrl);
    const result = resultReply.json;
    const detail = asRecord(result)?.detail;
    if (!resultReply.ok) {
      // A failed generation answers the result GET with an error status and `{ detail }`:
      // that is the job failing, not the transport.
      if (!isPresent(detail)) {
        throw httpError("GET", handle.responseUrl, resultReply);
      }
      return { ...job, status: "failed", error: describe(detail), raw: { ...raw, result } };
    }

    const videoUrl = findVideoUrl(result);
    if (!videoUrl) {
      const error = isPresent(detail) ? describe(detail) : "fal: completed, but the result has no video URL";
      return { ...job, status: "failed", error, raw: { ...raw, result } };
    }
    return { ...job, status: "succeeded", videoUrl, raw: { ...raw, result } };
  }

  async fetch(job: Job): Promise<Uint8Array> {
    if (job.status !== "succeeded" || !job.videoUrl) {
      throw new Error(`job ${job.jobId} is not finished (status: ${job.status})`);
    }
    // No Authorization header: the clip sits on a media host, and the key is not for it.
    const doFetch = this.#fetch;
    const res = await doFetch(job.videoUrl, { method: "GET" });
    if (!res.ok) {
      throw new Error(`fal: GET ${job.videoUrl} → HTTP ${res.status}`);
    }
    return new Uint8Array(await res.arrayBuffer());
  }

  /** One authenticated queue API call. Throws only when the request itself fails to go through. */
  async #call(method: "GET" | "POST", url: string, body?: unknown): Promise<FalReply> {
    const headers: Record<string, string> = {
      Authorization: `Key ${this.#apiKey}`,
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

/** Map the generic request onto a fal model input. `providerOptions` goes in last and wins. */
function toFalInput(req: VideoRequest): Record<string, unknown> {
  const imageKey = Object.hasOwn(FAL_IMAGE_KEYS, req.model) ? FAL_IMAGE_KEYS[req.model] : "image_url";
  const mapped: Record<string, unknown> = {
    prompt: req.prompt,
    [imageKey]: req.imageUrl,
    duration: toFalDuration(req),
    resolution: req.resolution,
    aspect_ratio: req.aspectRatio,
    generate_audio: req.generateAudio,
    seed: req.seed,
    ...req.providerOptions,
  };
  return Object.fromEntries(Object.entries(mapped).filter(([, value]) => value !== undefined));
}

function toFalDuration(req: VideoRequest): number | string | undefined {
  if (req.durationSec === undefined) {
    return undefined;
  }
  return FAL_STRING_DURATION.has(req.model) ? String(req.durationSec) : req.durationSec;
}

/** Recover the status/result URLs that `submit()` stored on the job. */
function handleOf(job: Job): FalHandle {
  const raw = asRecord(job.raw);
  if (typeof raw?.statusUrl !== "string" || typeof raw?.responseUrl !== "string") {
    throw new Error(`fal: job ${job.jobId} has no raw.statusUrl / raw.responseUrl — was it submitted by FalProvider?`);
  }
  return { ...raw, statusUrl: withScheme(raw.statusUrl), responseUrl: withScheme(raw.responseUrl) };
}

/** fal sometimes returns queue URLs without a scheme (`queue.fal.run/...`). */
function withScheme(url: string): string {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `https://${url.replace(/^\/+/, "")}`;
}

/** `video.url` when the model follows the usual shape, else the first `url` string anywhere. */
function findVideoUrl(result: unknown): string | undefined {
  const video = asRecord(asRecord(result)?.video);
  if (typeof video?.url === "string" && video.url !== "") {
    return video.url;
  }
  return firstUrl(result);
}

function firstUrl(node: unknown): string | undefined {
  if (node === null || typeof node !== "object") {
    return undefined;
  }
  if (!Array.isArray(node)) {
    const url = (node as Record<string, unknown>).url;
    if (typeof url === "string" && url !== "") {
      return url;
    }
  }
  for (const child of Object.values(node)) {
    const found = firstUrl(child);
    if (found) {
      return found;
    }
  }
  return undefined;
}

/** Turn a fal `error` / `detail` value (a string, or a list of `{ msg }` entries) into one line. */
function describe(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => describe(asRecord(item)?.msg ?? item)).join("; ");
  }
  return JSON.stringify(value);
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

function httpError(method: string, url: string, reply: FalReply): Error {
  return new Error(`fal: ${method} ${url} → HTTP ${reply.httpStatus}: ${snippet(reply.text)}`);
}
