import { randomUUID } from "node:crypto";

import type { Job, ProviderCapabilities, VideoProvider, VideoRequest } from "./types.ts";

/** The one endpoint this adapter drives: Alibaba Wan 3.0, text-to-video. Also its model id. */
export const HIGGSFIELD_MODEL = "alibaba/wan-3.0/text-to-video";
export const HIGGSFIELD_DEFAULT_BASE_URL = "https://api.higgsfield.ai";

/** What Wan 3.0 text-to-video accepts (brief 015). */
export const HIGGSFIELD_LIMITS = {
  minDurationSec: 2,
  maxDurationSec: 30,
  resolutions: ["480p", "720p", "1080p"],
} as const;

/**
 * What is sent for a field the request leaves out. Every field is always sent, so a clip never
 * falls back to the API's own defaults (its largest frame, with audio) by accident: the
 * smallest frame, no audio.
 */
export const HIGGSFIELD_DEFAULTS = {
  durationSec: 5,
  resolution: "480p",
  aspectRatio: "16:9",
  generateAudio: false,
} as const;

export interface HiggsfieldOptions {
  /** The credential, as one string: `KEY_ID:KEY_SECRET`. Required — there is no environment fallback. */
  apiKey?: string;
  /** Injectable for hermetic tests. Default: `globalThis.fetch`. */
  fetch?: typeof fetch;
  /** API base URL. Default `https://api.higgsfield.ai`. */
  baseUrl?: string;
  /** Extra attempts for a submit that got no HTTP answer at all, with the same `Idempotency-Key`. Default 2. */
  submitRetries?: number;
  /** Pause before each of those attempts. Default 500 ms. */
  retryDelayMs?: number;
}

/** What `poll()` needs to find the job again, and what a retry needs to stay one generation; lives in `Job.raw`. */
interface HiggsfieldHandle {
  status_url: string;
  cancel_url?: string;
  /** The `Idempotency-Key` this generation was submitted with. */
  idempotency_key: string;
  /** The input body sent on submit. */
  submit?: unknown;
  /** Last status body seen. */
  status?: unknown;
}

interface HiggsfieldReply {
  ok: boolean;
  httpStatus: number;
  text: string;
  /** Parsed body, or `undefined` when the body is not JSON. */
  json: unknown;
}

/**
 * Split a `KEY_ID:KEY_SECRET` credential at its first colon. Throws an `Error` that says what
 * is wrong with it — and never quotes any of it.
 */
export function parseHiggsfieldCredential(credential: unknown): { keyId: string; keySecret: string } {
  const expected = "expected KEY_ID:KEY_SECRET (the key id, a colon, the key secret)";
  if (typeof credential !== "string" || credential.trim() === "") {
    throw new Error(`higgsfield: the credential is missing — ${expected}`);
  }
  const value = credential.trim();
  const colon = value.indexOf(":");
  if (colon === -1) {
    throw new Error(`higgsfield: the credential has no colon — ${expected}`);
  }
  const keyId = value.slice(0, colon);
  const keySecret = value.slice(colon + 1);
  if (keyId === "") {
    throw new Error(`higgsfield: the credential has no key id before the colon — ${expected}`);
  }
  if (keySecret === "") {
    throw new Error(`higgsfield: the credential has no key secret after the colon — ${expected}`);
  }
  // Visible ASCII only: anything else cannot be an HTTP header value, and a line break would be worse than that.
  if (!/^[\x21-\x7e]+$/.test(value)) {
    throw new Error(`higgsfield: the credential contains a space or a character that is not plain ASCII — ${expected}`);
  }
  return { keyId, keySecret };
}

/**
 * Higgsfield API adapter (`api.higgsfield.ai`), for one model: Wan 3.0 text-to-video.
 *
 * - **Auth**: `Authorization: Key KEY_ID:KEY_SECRET`, on the API calls only — never on the
 *   download of the finished clip. The credential is kept in private fields, is not part of
 *   `Job.raw`, and is cut out of every error message this adapter produces.
 * - **Idempotency**: one UUID per `submit()`, made before the POST and sent as
 *   `Idempotency-Key`. A POST that got no HTTP answer (so nobody knows whether it was accepted)
 *   is repeated with the same key and the same body; the key is kept in `Job.raw`, and on the
 *   error when every attempt failed (`error.idempotencyKey`). A caller that retries that same
 *   generation itself passes it back as `providerOptions.idempotencyKey`. A `422` saying the
 *   key was already used with different parameters is an error — never a reason for a new key.
 * - **Cost**: not reported (`reportsCost: false`); the status payload carries none.
 *
 * Polling only: no webhooks, no cancel (`cancel_url` is kept in `Job.raw` for it).
 */
export class HiggsfieldProvider implements VideoProvider {
  readonly id = "higgsfield";
  readonly capabilities: ProviderCapabilities = {
    textToVideo: true,
    imageToVideo: false,
    reportsCost: false,
  };

  #authorization: string;
  /** Everything that must never show up in a message: the whole credential, then its parts. */
  #secrets: string[];
  #fetch: typeof fetch;
  #baseUrl: string;
  #submitRetries: number;
  #retryDelayMs: number;

  constructor(opts: HiggsfieldOptions = {}) {
    const { keyId, keySecret } = parseHiggsfieldCredential(opts.apiKey);
    this.#authorization = `Key ${keyId}:${keySecret}`;
    this.#secrets = [`${keyId}:${keySecret}`, keySecret, keyId];
    this.#fetch = opts.fetch ?? globalThis.fetch;
    this.#baseUrl = (opts.baseUrl ?? HIGGSFIELD_DEFAULT_BASE_URL).replace(/\/+$/, "");
    if (!/^https?:\/\/[^/\s]+/i.test(this.#baseUrl)) {
      throw new Error("higgsfield: baseUrl must be an http:// or https:// URL");
    }
    this.#submitRetries = Math.max(0, Math.floor(opts.submitRetries ?? 2));
    this.#retryDelayMs = Math.max(0, opts.retryDelayMs ?? 500);
  }

  async submit(req: VideoRequest): Promise<Job> {
    // Both can throw, and both do before anything is sent: a refused request costs nothing.
    const input = toHiggsfieldInput(req);
    const idempotencyKey = requestedIdempotencyKey(req) ?? randomUUID();
    const url = `${this.#baseUrl}/${HIGGSFIELD_MODEL}`;

    const reply = await this.#post(url, input, idempotencyKey);
    if (!reply.ok) {
      if (reply.httpStatus === 422 && /idempotency/i.test(reply.text)) {
        throw withKey(
          new Error(
            `higgsfield: Idempotency-Key ${idempotencyKey} was already used with different parameters (HTTP 422: ${this.#detail(reply)}). ` +
              "Nothing was submitted, and no new key was made: a new key would be a second, separately billed generation — " +
              "start one on purpose if that is what is wanted.",
          ),
          idempotencyKey,
        );
      }
      throw this.#httpError("POST", url, reply);
    }
    const body = asRecord(reply.json);
    const jobId = body?.request_id;
    const statusUrl = trustedUrl(body?.status_url, this.#baseUrl);
    if (typeof jobId !== "string" || jobId === "" || statusUrl === undefined) {
      throw withKey(
        new Error(
          `higgsfield: unexpected submit response from ${url} (no request_id, or a status_url that is not on the API's host): ${this.#redact(snippet(reply.text))}`,
        ),
        idempotencyKey,
      );
    }
    const raw: HiggsfieldHandle = { status_url: statusUrl, idempotency_key: idempotencyKey, submit: input };
    if (typeof body?.cancel_url === "string" && body.cancel_url !== "") {
      raw.cancel_url = body.cancel_url;
    }
    // A repeated key answers "queued" even for a request that has finished: `poll()` reads the real state.
    return { provider: this.id, jobId, status: "queued", raw };
  }

  /** Exactly one status GET per call. A generation that ended badly is a `failed` job, not a throw. */
  async poll(job: Job): Promise<Job> {
    const handle = handleOf(job, this.#baseUrl);
    const reply = await this.#call("GET", handle.status_url);
    const body = asRecord(reply.json);
    if (!reply.ok || !body) {
      throw this.#httpError("GET", handle.status_url, reply);
    }
    const raw: HiggsfieldHandle = { ...handle, status: body };
    const reason = typeof body.error === "string" && body.error.trim() !== "" ? this.#redact(body.error.trim()) : "";

    switch (body.status) {
      case "queued":
        return { ...job, status: "queued", raw };
      case "in_progress":
        return { ...job, status: "running", raw };
      case "completed": {
        const videoUrl = asRecord(body.video)?.url;
        if (typeof videoUrl !== "string" || videoUrl === "") {
          return { ...job, status: "failed", error: "completed without a video URL", raw };
        }
        if (!isDownloadable(videoUrl, this.#baseUrl)) {
          // The server fetches this URL itself: it must not be talked into fetching a file or a machine on its own network.
          return { ...job, status: "failed", error: "completed, but its video URL is not one that may be downloaded (https only)", raw };
        }
        return { ...job, status: "succeeded", videoUrl, raw };
      }
      case "failed":
        return { ...job, status: "failed", error: reason || "generation failed (Higgsfield gave no reason)", raw };
      case "nsfw": {
        const error = "rejected by Higgsfield's content moderation (nsfw) — not billed";
        return { ...job, status: "failed", error: reason ? `${error}: ${reason}` : error, raw };
      }
      case "canceled": {
        // The contract has no cancelled status.
        const error = "canceled before it started";
        return { ...job, status: "failed", error: reason ? `${error}: ${reason}` : error, raw };
      }
      default:
        throw new Error(`higgsfield: unexpected status ${this.#redact(String(JSON.stringify(body.status)))} for job ${job.jobId}`);
    }
  }

  async fetch(job: Job): Promise<Uint8Array> {
    if (job.status !== "succeeded" || !job.videoUrl) {
      throw new Error(`job ${job.jobId} is not finished (status: ${job.status})`);
    }
    if (!isDownloadable(job.videoUrl, this.#baseUrl)) {
      throw new Error(`higgsfield: job ${job.jobId} has a video URL that may not be downloaded (https only)`);
    }
    // No Authorization header, no headers at all: the clip sits on a CDN, and the credential is not for it.
    // Redirects are taken one at a time, each target held to the same rule as the URL itself.
    const doFetch = this.#fetch;
    let url = job.videoUrl;
    for (let redirects = 0; ; redirects += 1) {
      const res = await doFetch(url, { method: "GET", redirect: "manual" });
      const redirected = res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400);
      if (!redirected) {
        if (!res.ok) {
          throw new Error(this.#redact(`higgsfield: GET ${url} → HTTP ${res.status}`));
        }
        return new Uint8Array(await res.arrayBuffer());
      }
      const next = redirectTarget(res.headers.get("location"), url);
      await res.body?.cancel().catch(() => {});
      if (redirects >= MAX_DOWNLOAD_REDIRECTS || next === undefined || !isDownloadable(next, this.#baseUrl)) {
        throw new Error(
          this.#redact(`higgsfield: GET ${url} → HTTP ${res.status}: a redirect that is not followed (https only, at most ${MAX_DOWNLOAD_REDIRECTS})`),
        );
      }
      url = next;
    }
  }

  /**
   * The submit POST. An attempt that got no HTTP answer is ambiguous — the request may have
   * been accepted — so it is repeated with the same key and body, which the API treats as the
   * same generation. Any HTTP answer, whatever its status, ends the attempts.
   */
  async #post(url: string, input: Record<string, unknown>, idempotencyKey: string): Promise<HiggsfieldReply> {
    let failure: unknown;
    for (let attempt = 0; attempt <= this.#submitRetries; attempt += 1) {
      if (attempt > 0 && this.#retryDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.#retryDelayMs));
      }
      try {
        return await this.#call("POST", url, input, idempotencyKey);
      } catch (err) {
        failure = err;
      }
    }
    const attempts = this.#submitRetries + 1;
    throw withKey(
      new Error(
        `${errorText(failure)} — ${attempts} attempt${attempts === 1 ? "" : "s"}, all with Idempotency-Key ${idempotencyKey}. ` +
          "It may or may not have been accepted: retry with that same key (providerOptions.idempotencyKey), so it cannot be generated twice.",
      ),
      idempotencyKey,
    );
  }

  /** One authenticated API call. Throws only when no HTTP answer came back; the message is free of the credential. */
  async #call(method: "GET" | "POST", url: string, body?: unknown, idempotencyKey?: string): Promise<HiggsfieldReply> {
    const headers: Record<string, string> = {
      Authorization: this.#authorization,
      Accept: "application/json",
    };
    const init: RequestInit = { method, headers };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    if (idempotencyKey !== undefined) {
      headers["Idempotency-Key"] = idempotencyKey;
    }
    const doFetch = this.#fetch;
    try {
      const res = await doFetch(url, init);
      const text = await res.text();
      return { ok: res.ok, httpStatus: res.status, text, json: parseJson(text) };
    } catch (err) {
      throw new Error(this.#redact(`higgsfield: ${method} ${url} got no answer (${transportReason(err)})`));
    }
  }

  /** The API's own words for an HTTP error (`{ detail }`, a string or a list of `{ msg }`), else the start of the body. */
  #detail(reply: HiggsfieldReply): string {
    const detail = asRecord(reply.json)?.detail;
    return this.#redact(isPresent(detail) ? describe(detail) : snippet(reply.text));
  }

  #httpError(method: string, url: string, reply: HiggsfieldReply): Error {
    return new Error(this.#redact(`higgsfield: ${method} ${url} → HTTP ${reply.httpStatus}: ${this.#detail(reply)}`));
  }

  /** Belt and braces: whatever an error quotes — a response body, a URL — the credential is cut out of it. */
  #redact(text: string): string {
    let clean = text;
    for (const secret of this.#secrets) {
      clean = clean.split(secret).join("[redacted]");
    }
    return clean;
  }
}

/**
 * Map the generic request onto the Wan 3.0 input: `{ prompt, duration, resolution,
 * aspect_ratio, generate_audio, seed? }`. A seed of `0` means "no seed" and is left out.
 * `providerOptions` goes in last and wins; a key it sets to `undefined` drops that field.
 * Throws for what the endpoint cannot take — another model, a start image, a duration or a
 * resolution outside its limits.
 */
function toHiggsfieldInput(req: VideoRequest): Record<string, unknown> {
  if (req.model !== HIGGSFIELD_MODEL) {
    throw new Error(`higgsfield: unsupported model ${JSON.stringify(req.model)} — this adapter drives ${HIGGSFIELD_MODEL} only`);
  }
  if (req.imageUrl !== undefined) {
    throw new Error("higgsfield: this adapter is text-to-video only — imageUrl is not supported");
  }
  if (typeof req.prompt !== "string" || req.prompt.trim() === "") {
    throw new Error("higgsfield: prompt must be a non-empty string");
  }
  const { minDurationSec, maxDurationSec, resolutions } = HIGGSFIELD_LIMITS;
  const duration = req.durationSec ?? HIGGSFIELD_DEFAULTS.durationSec;
  if (typeof duration !== "number" || !Number.isFinite(duration) || duration < minDurationSec || duration > maxDurationSec) {
    throw new Error(`higgsfield: duration must be ${minDurationSec} to ${maxDurationSec} seconds (got ${JSON.stringify(duration)})`);
  }
  const resolution = req.resolution ?? HIGGSFIELD_DEFAULTS.resolution;
  if (!(resolutions as readonly string[]).includes(resolution)) {
    throw new Error(`higgsfield: resolution must be one of ${resolutions.join(", ")} (got ${JSON.stringify(resolution)})`);
  }
  // The idempotency key travels as a header (`requestedIdempotencyKey`), never in the body.
  const options: Record<string, unknown> = { ...req.providerOptions };
  delete options.idempotencyKey;
  const mapped: Record<string, unknown> = {
    prompt: req.prompt,
    duration,
    resolution,
    aspect_ratio: req.aspectRatio ?? HIGGSFIELD_DEFAULTS.aspectRatio,
    generate_audio: req.generateAudio ?? HIGGSFIELD_DEFAULTS.generateAudio,
    seed: req.seed === 0 ? undefined : req.seed,
    ...options,
  };
  return Object.fromEntries(Object.entries(mapped).filter(([, value]) => value !== undefined));
}

/**
 * `providerOptions.idempotencyKey`: the key of a generation that is being retried. It is a
 * header, not part of the body. The API takes 1–255 visible ASCII characters, no whitespace.
 */
function requestedIdempotencyKey(req: VideoRequest): string | undefined {
  const key = req.providerOptions?.idempotencyKey;
  if (key === undefined) {
    return undefined;
  }
  if (typeof key !== "string" || !/^[\x21-\x7e]{1,255}$/.test(key)) {
    throw new Error("higgsfield: providerOptions.idempotencyKey must be 1 to 255 visible ASCII characters without whitespace");
  }
  return key;
}

/** Recover what `submit()` stored on the job. The status URL is checked again: the credential goes with it. */
function handleOf(job: Job, baseUrl: string): HiggsfieldHandle {
  const raw = asRecord(job.raw);
  const statusUrl = trustedUrl(raw?.status_url, baseUrl);
  if (!raw || statusUrl === undefined || typeof raw.idempotency_key !== "string") {
    throw new Error(
      `higgsfield: job ${job.jobId} has no usable raw.status_url / raw.idempotency_key — was it submitted by HiggsfieldProvider?`,
    );
  }
  return { ...raw, status_url: statusUrl, idempotency_key: raw.idempotency_key };
}

/**
 * `value` when it is a URL the credential may be sent to: one on the API's own origin, or on
 * `higgsfield.ai` (any subdomain) over https. The docs say to use the URLs of the submit
 * response as they come — this keeps a response from pointing the key somewhere else.
 */
function trustedUrl(value: unknown, baseUrl: string): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  let url: URL;
  let base: URL;
  try {
    url = new URL(value);
    base = new URL(baseUrl);
  } catch {
    return undefined;
  }
  if (url.username !== "" || url.password !== "") {
    return undefined;
  }
  if (url.origin === base.origin) {
    return value;
  }
  const onHiggsfield = url.hostname === "higgsfield.ai" || url.hostname.endsWith(".higgsfield.ai");
  return url.protocol === "https:" && onHiggsfield ? value : undefined;
}

/**
 * Whether the finished clip may be downloaded from `value`: over https from anywhere (the CDN
 * is Higgsfield's to choose), or from the API's own host. Not a `file:` URL, and not plain
 * http to some other machine — the download runs on the server, inside its network.
 * A redirect of that download is held to the same rule, hop by hop (`fetch()`).
 */
function isDownloadable(value: string, baseUrl: string): boolean {
  let url: URL;
  let base: URL;
  try {
    url = new URL(value);
    base = new URL(baseUrl);
  } catch {
    return false;
  }
  if (url.protocol === "https:") {
    return true;
  }
  return url.protocol === "http:" && url.hostname === base.hostname;
}

/** Redirects a clip download may take before it is given up on. */
const MAX_DOWNLOAD_REDIRECTS = 3;

/** The absolute URL a `Location` header means, seen from `from`; `undefined` when there is none to follow. */
function redirectTarget(location: string | null, from: string): string | undefined {
  if (location === null || location === "") {
    return undefined;
  }
  try {
    return new URL(location, from).href;
  } catch {
    return undefined;
  }
}

/** Attach the idempotency key to an error, so a caller can retry the same generation. */
function withKey(error: Error, idempotencyKey: string): Error {
  return Object.assign(error, { idempotencyKey });
}

/** Why a `fetch` rejected: its message, and the cause Node hides behind "fetch failed". */
function transportReason(err: unknown): string {
  const message = errorText(err) || "request failed";
  const cause = err instanceof Error ? (err.cause as { code?: unknown; message?: unknown } | undefined) : undefined;
  const detail = typeof cause?.code === "string" ? cause.code : typeof cause?.message === "string" ? cause.message : "";
  return detail !== "" && !message.includes(detail) ? `${message}: ${detail}` : message;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Turn an API `detail` value (a string, or a list of `{ msg }` entries) into one line. */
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
