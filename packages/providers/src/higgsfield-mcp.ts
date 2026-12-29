import type { Job, ProviderCapabilities, VideoProvider, VideoRequest } from "./types.ts";

/** The model the MCP tool picks for itself; what a request names when it has no preference. */
export const HIGGSFIELD_MCP_MODEL = "auto";

/**
 * What is sent for a field the request leaves out: `generate_video` takes `params.duration`
 * (an integer of seconds) and `params.aspect_ratio`. It has no resolution field.
 */
export const HIGGSFIELD_MCP_DEFAULTS = {
  durationSec: 5,
  aspectRatio: "16:9",
} as const;

/** The MCP revision this client asks for; the server answers with the one it will speak. */
export const HIGGSFIELD_MCP_PROTOCOL_VERSION = "2025-06-18";

const CLIENT_INFO = { name: "vivid", version: "0.0.0" };
const DEFAULT_TIMEOUT_MS = 30 * 1000;
/** `generate_video` is given longer: giving up on it leaves a generation nobody holds a handle to. */
const DEFAULT_SUBMIT_TIMEOUT_MS = 120 * 1000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
/** Redirects a clip download may take before it is given up on. */
const MAX_DOWNLOAD_REDIRECTS = 3;

/** `jobs_wait` statuses of a job that has not started. */
const QUEUED_STATUSES: readonly string[] = ["pending", "waiting", "queued"];
/** `jobs_wait` statuses of a job that is being worked on: the stages of Higgsfield's pipeline. */
const RUNNING_STATUSES: readonly string[] = ["dna", "script", "visuals", "vision", "flow", "ip_detect"];

export interface HiggsfieldMcpOptions {
  /** The MCP endpoint (streamable HTTP). Required — there is no default, so nothing is called by accident. */
  url: string;
  /**
   * The bearer token of the logged-in Higgsfield account, or a function that returns one. A
   * function is asked before every MCP call, so a token that is refreshed elsewhere is always
   * the current one. Required — there is no environment fallback.
   */
  accessToken: string | (() => string | Promise<string>);
  /** Injectable for hermetic tests. Default: `globalThis.fetch`. */
  fetch?: typeof fetch;
  /** Give up on one MCP request after this long. Default 30 s. */
  timeoutMs?: number;
  /** The same for the `generate_video` call. Default 120 s. */
  submitTimeoutMs?: number;
}

/** One entry of `jobs_wait`'s `jobs`: what `poll()` asks about. Lives in `Job.raw.wait`. */
interface WaitHandle {
  index: number;
  job_id: string;
}

/** What `poll()` needs to find the job again; lives in `Job.raw`. Never the token. */
interface HiggsfieldMcpHandle {
  wait: WaitHandle;
  /** The `params` sent to `generate_video`. */
  submit?: unknown;
  /** What `generate_video` answered (`results`, `cost` in credits, `adjustments`, `request_id`, …). */
  generate?: unknown;
  /** The last `jobs_wait` entry seen for this job. */
  status?: unknown;
}

/** What every request of a session carries besides the token. */
type SessionHeaders = Record<string, string>;

interface Session {
  /** The token the session was opened with: another token gets a session of its own. */
  token: string;
  ready: Promise<SessionHeaders>;
}

interface ToolOutput {
  /** The tool's structured answer: `structuredContent`, else the first text block that is a JSON object. */
  output: Record<string, unknown> | undefined;
  isError: boolean;
  /** The text blocks, joined: what the tool said in words. */
  text: string;
}

/** The server no longer knows the session a request named (HTTP 404): the request was not carried out. */
class SessionGone extends Error {}

/**
 * Higgsfield through its MCP server, with the account that is logged in — no API key.
 *
 * - **Transport**: MCP over streamable HTTP. One session per token (`initialize`, then
 *   `notifications/initialized`), kept for the calls that follow; a session the server has
 *   forgotten (HTTP 404) is opened again, once. Only two tools are ever called:
 *   `generate_video` and `jobs_wait`.
 * - **Auth**: `Authorization: Bearer <token>` on the MCP requests only — never on the download
 *   of the finished clip, and never to a redirect (none is followed). The token is not part of
 *   `Job.raw`, and is cut out of every error message and job error this adapter produces.
 * - **submit()**: `generate_video` with `params: { model, prompt, duration, aspect_ratio }`.
 *   The job id is `results[0].id`. The call is made once: the tool has no idempotency key, so a
 *   call that got no answer is not repeated — it may have been accepted. A call the tool refused
 *   (`isError`, or an `error` without a result) is a `failed` job with its reason, not a throw.
 * - **poll()**: `jobs_wait` for the one job, `timeout_seconds: 0` — it reports and returns.
 *   A generation that ended badly (`failed`, `nsfw`, `ip_detected`, `canceled`) is a `failed`
 *   job; `lookup_failed` is a throw, like any other failure to ask. A job that has ended is
 *   returned as it is, without a call: nothing about it can change.
 * - **Cost**: not reported (`reportsCost: false`). The tool answers in credits, not USD; the
 *   figure is kept in `Job.raw.generate` and no price is made of it.
 */
export class HiggsfieldMcpProvider implements VideoProvider {
  readonly id = "higgsfield-mcp";
  readonly capabilities: ProviderCapabilities = {
    textToVideo: true,
    imageToVideo: false,
    reportsCost: false,
  };

  #url: string;
  #accessToken: () => Promise<string>;
  #fetch: typeof fetch;
  #timeoutMs: number;
  #submitTimeoutMs: number;
  #session: Session | undefined;
  #nextId = 1;

  constructor(opts: HiggsfieldMcpOptions) {
    const url = typeof opts?.url === "string" ? opts.url.trim() : "";
    if (!/^https?:\/\/[^/\s]+/i.test(url)) {
      throw new Error("higgsfield-mcp: url must be the http:// or https:// URL of the MCP endpoint");
    }
    const source = opts.accessToken;
    if (typeof source !== "function" && (typeof source !== "string" || source === "")) {
      throw new Error("higgsfield-mcp: accessToken is missing — the bearer token of the logged-in account, or a function that returns it");
    }
    this.#url = url;
    this.#accessToken = async () => {
      const token = typeof source === "function" ? await source() : source;
      if (typeof token !== "string" || token === "") {
        throw new Error("higgsfield-mcp: there is no access token — log in with Higgsfield first");
      }
      return token;
    };
    this.#fetch = opts.fetch ?? globalThis.fetch;
    this.#timeoutMs = Math.max(1, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    this.#submitTimeoutMs = Math.max(1, opts.submitTimeoutMs ?? DEFAULT_SUBMIT_TIMEOUT_MS);
  }

  async submit(req: VideoRequest): Promise<Job> {
    // Throws before anything is sent: a refused request costs nothing.
    const params = toGenerateParams(req);
    const { token, output, isError, text } = await this.#callTool("generate_video", { params }, this.#submitTimeoutMs);
    const raw = { submit: params, generate: output };
    const said = describe(output?.error) || text.trim();
    if (isError) {
      // The tool ran and said no (a prompt it does not take, no credits left, …): the provider rejected the job.
      const error = quote(said, token) || "generate_video was refused (Higgsfield gave no reason)";
      return { provider: this.id, jobId: "", status: "failed", error, raw };
    }
    const first = Array.isArray(output?.results) ? asRecord(output.results[0]) : undefined;
    const jobId = typeof first?.id === "string" ? first.id : "";
    if (jobId === "") {
      if (isPresent(output?.error)) {
        return { provider: this.id, jobId: "", status: "failed", error: quote(said, token), raw };
      }
      throw new Error(
        `higgsfield-mcp: unexpected generate_video answer (no results[0].id): ${quote(output ? JSON.stringify(output) : text, token)}` +
          " — it may or may not have started a generation: check the Higgsfield account before generating again.",
      );
    }
    const handle: HiggsfieldMcpHandle = { wait: waitHandle(output, jobId), ...raw };
    // Whatever status the tool gave the new job, `poll()` reads the real one.
    return { provider: this.id, jobId, status: "queued", raw: handle };
  }

  /** At most one `jobs_wait` per call. A generation that ended badly is a `failed` job, not a throw. */
  async poll(job: Job): Promise<Job> {
    if (job.status === "succeeded" || job.status === "failed") {
      return job;
    }
    const handle = handleOf(job);
    const { token, output, isError, text } = await this.#callTool("jobs_wait", { jobs: [handle.wait], timeout_seconds: 0 }, this.#timeoutMs);
    if (isError || !output) {
      throw new Error(`higgsfield-mcp: jobs_wait failed for job ${job.jobId}: ${quote(describe(output?.error) || text.trim(), token) || "no reason given"}`);
    }
    const entries = (Array.isArray(output.jobs) ? output.jobs : []).map(asRecord);
    const entry = entries.find((candidate) => candidate?.job_id === handle.wait.job_id) ?? (entries.length === 1 ? entries[0] : undefined);
    if (!entry) {
      throw new Error(`higgsfield-mcp: jobs_wait did not report job ${job.jobId}: ${quote(JSON.stringify(output), token)}`);
    }
    const raw: HiggsfieldMcpHandle = { ...handle, status: entry };
    const reason = quote(describe(entry.error), token);
    const status = typeof entry.status === "string" ? entry.status : "";

    if (QUEUED_STATUSES.includes(status)) {
      return { ...job, status: "queued", raw };
    }
    if (RUNNING_STATUSES.includes(status)) {
      return { ...job, status: "running", raw };
    }
    switch (status) {
      case "completed": {
        const videoUrl = entry.result_url;
        if (typeof videoUrl !== "string" || videoUrl === "") {
          return { ...job, status: "failed", error: "completed without a video URL", raw };
        }
        if (!isDownloadable(videoUrl, this.#url)) {
          // The server fetches this URL itself: it must not be talked into fetching a file or a machine on its own network.
          return { ...job, status: "failed", error: "completed, but its video URL is not one that may be downloaded (https only)", raw };
        }
        return { ...job, status: "succeeded", videoUrl, raw };
      }
      case "failed":
        return { ...job, status: "failed", error: reason || "generation failed (Higgsfield gave no reason)", raw };
      case "nsfw":
        return { ...job, status: "failed", error: withReason("rejected by Higgsfield's content moderation (nsfw)", reason), raw };
      case "ip_detected":
        return { ...job, status: "failed", error: withReason("rejected by Higgsfield: protected intellectual property was detected (ip_detected)", reason), raw };
      case "canceled":
        // The contract has no cancelled status.
        return { ...job, status: "failed", error: withReason("canceled at Higgsfield", reason), raw };
      case "lookup_failed":
        // Higgsfield could not look the job up just now: nothing is known about the job itself.
        throw new Error(`higgsfield-mcp: jobs_wait could not look up job ${job.jobId} (lookup_failed)${reason ? `: ${reason}` : ""}`);
      default:
        if (status !== "" && output.all_terminal === false) {
          // A stage this adapter has no name for — and the tool itself says the job has not ended.
          return { ...job, status: "running", raw };
        }
        throw new Error(`higgsfield-mcp: unexpected status ${quote(String(JSON.stringify(entry.status)), token)} for job ${job.jobId}`);
    }
  }

  async fetch(job: Job): Promise<Uint8Array> {
    if (job.status !== "succeeded" || !job.videoUrl) {
      throw new Error(`job ${job.jobId} is not finished (status: ${job.status})`);
    }
    if (!isDownloadable(job.videoUrl, this.#url)) {
      throw new Error(`higgsfield-mcp: job ${job.jobId} has a video URL that may not be downloaded (https only)`);
    }
    // No Authorization header, no headers at all: the clip sits on a CDN, and the token is not for it.
    // Redirects are taken one at a time, each target held to the same rule as the URL itself.
    const doFetch = this.#fetch;
    let url = job.videoUrl;
    for (let redirects = 0; ; redirects += 1) {
      const res = await doFetch(url, { method: "GET", redirect: "manual" });
      const redirected = res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400);
      if (!redirected) {
        if (!res.ok) {
          throw new Error(`higgsfield-mcp: GET ${url} → HTTP ${res.status}`);
        }
        return new Uint8Array(await res.arrayBuffer());
      }
      const next = redirectTarget(res.headers.get("location"), url);
      await res.body?.cancel().catch(() => {});
      if (redirects >= MAX_DOWNLOAD_REDIRECTS || next === undefined || !isDownloadable(next, this.#url)) {
        throw new Error(`higgsfield-mcp: GET ${url} → HTTP ${res.status}: a redirect that is not followed (https only, at most ${MAX_DOWNLOAD_REDIRECTS})`);
      }
      url = next;
    }
  }

  /**
   * `tools/call` for `name`, in the session of the current token. Resolves to what the tool
   * answered and the token that was used (for redacting); throws when the call could not be
   * made or the server answered with an error of its own.
   */
  async #callTool(name: string, args: Record<string, unknown>, timeoutMs: number): Promise<ToolOutput & { token: string }> {
    const token = await this.#accessToken();
    const what = `tools/call ${name}`;
    const call = async (): Promise<Record<string, unknown>> => {
      const session = this.#open(token);
      try {
        const { result } = await this.#post(token, await session.ready, what, { id: this.#nextId++, method: "tools/call", params: { name, arguments: args } }, timeoutMs);
        return result as Record<string, unknown>;
      } catch (err) {
        if (err instanceof SessionGone && this.#session === session) {
          this.#session = undefined; // the next call opens a new one
        }
        throw err;
      }
    };
    let result: Record<string, unknown>;
    try {
      result = await call();
    } catch (err) {
      if (!(err instanceof SessionGone)) {
        throw err;
      }
      // The server forgot the session, so it did not run the call: a new session, and the call once more.
      try {
        result = await call();
      } catch (again) {
        throw again instanceof SessionGone ? new Error(`higgsfield-mcp: ${what} → HTTP 404: the MCP server does not keep the session it has just opened`) : again;
      }
    }
    return { token, ...toolOutput(result) };
  }

  /** The session of `token`: opened on first use, shared by the calls that come while it opens. */
  #open(token: string): Session {
    const current = this.#session;
    if (current && current.token === token) {
      return current;
    }
    const entry: Session = { token, ready: this.#initialize(token) };
    this.#session = entry;
    entry.ready.catch(() => {
      // It did not open: the next call tries again.
      if (this.#session === entry) {
        this.#session = undefined;
      }
    });
    return entry;
  }

  async #initialize(token: string): Promise<SessionHeaders> {
    const { result, headers } = await this.#post(
      token,
      {},
      "initialize",
      {
        id: this.#nextId++,
        method: "initialize",
        params: { protocolVersion: HIGGSFIELD_MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO },
      },
      this.#timeoutMs,
    );
    const session: SessionHeaders = {};
    const sessionId = headers.get("mcp-session-id");
    if (sessionId !== null && sessionId !== "") {
      session["Mcp-Session-Id"] = sessionId;
    }
    const version = result?.protocolVersion;
    if (typeof version === "string" && /^[\x21-\x7e]{1,40}$/.test(version)) {
      session["MCP-Protocol-Version"] = version;
    }
    await this.#post(token, session, "notifications/initialized", { method: "notifications/initialized" }, this.#timeoutMs);
    return session;
  }

  /**
   * POST one JSON-RPC message. A request (it has an `id`) resolves to its `result`; a
   * notification to no result. Every error is free of the token.
   */
  async #post(
    token: string,
    session: SessionHeaders,
    what: string,
    message: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<{ result: Record<string, unknown> | undefined; headers: Headers }> {
    const id = typeof message.id === "number" ? message.id : undefined;
    const clean = (text: string): string => redact(text, token);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const doFetch = this.#fetch;
    try {
      let res: Response;
      try {
        res = await doFetch(this.#url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            ...session,
          },
          body: JSON.stringify({ jsonrpc: "2.0", ...message }),
          // Never followed: a redirect would carry the bearer token somewhere else.
          redirect: "manual",
          signal: controller.signal,
        });
      } catch (err) {
        throw new Error(clean(`higgsfield-mcp: ${what} got no answer (${noAnswer(controller, timeoutMs, err)})${unknownOutcome(what)}`));
      }
      if (res.status === 404 && session["Mcp-Session-Id"] !== undefined) {
        await res.body?.cancel().catch(() => {});
        throw new SessionGone();
      }
      if (res.status === 401 || res.status === 403) {
        await res.body?.cancel().catch(() => {});
        const challenge = res.headers.get("www-authenticate");
        // The token is cut out first, then the text to length: a cut through a token would leave half of it unrecognized.
        const why = challenge ? `: ${quote(challenge, token)}` : "";
        throw new Error(`higgsfield-mcp: the MCP server did not accept the login for ${what} (HTTP ${res.status}${why}) — log in with Higgsfield again`);
      }
      if (id === undefined) {
        await res.body?.cancel().catch(() => {});
        if (!res.ok) {
          throw new Error(`higgsfield-mcp: ${what} → HTTP ${res.status}`);
        }
        return { result: undefined, headers: res.headers };
      }
      if (!res.ok) {
        const detail = quote(await readText(res).catch(() => ""), token);
        throw new Error(`higgsfield-mcp: ${what} → HTTP ${res.status}${detail ? `: ${detail}` : ""}`);
      }
      let reply: Record<string, unknown> | undefined;
      try {
        reply = (res.headers.get("content-type") ?? "").includes("text/event-stream") ? await readEventStream(res, id) : pick(parseJson(await readText(res)), id);
      } catch (err) {
        throw new Error(clean(`higgsfield-mcp: the answer to ${what} could not be read (${noAnswer(controller, timeoutMs, err)})${unknownOutcome(what)}`));
      }
      if (!reply) {
        throw new Error(`higgsfield-mcp: the answer to ${what} is not a JSON-RPC response${unknownOutcome(what)}`);
      }
      const failure = asRecord(reply.error);
      if (failure) {
        const said = typeof failure.message === "string" ? quote(failure.message, token) : "no message";
        throw new Error(`higgsfield-mcp: ${what} failed (${clean(String(failure.code)).slice(0, 40)}): ${said}`);
      }
      const result = asRecord(reply.result);
      if (!result) {
        throw new Error(`higgsfield-mcp: the answer to ${what} has no result${unknownOutcome(what)}`);
      }
      return { result, headers: res.headers };
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Map the generic request onto `generate_video`'s `params`: `{ model, prompt, duration,
 * aspect_ratio }`. The duration is a whole number of seconds. `resolution`, `generateAudio`
 * and `seed` have no field in the tool and are not sent. `providerOptions` goes in last and
 * wins; a key it sets to `undefined` drops that field.
 * Throws for what the tool cannot take: no model, no prompt, a start image, a duration that
 * is not a positive number.
 */
function toGenerateParams(req: VideoRequest): Record<string, unknown> {
  if (typeof req.model !== "string" || req.model.trim() === "") {
    throw new Error(`higgsfield-mcp: model must be a non-empty string (${JSON.stringify(HIGGSFIELD_MCP_MODEL)} lets Higgsfield choose)`);
  }
  if (req.imageUrl !== undefined) {
    throw new Error("higgsfield-mcp: this adapter is text-to-video only — imageUrl is not supported");
  }
  if (typeof req.prompt !== "string" || req.prompt.trim() === "") {
    throw new Error("higgsfield-mcp: prompt must be a non-empty string");
  }
  const duration = req.durationSec ?? HIGGSFIELD_MCP_DEFAULTS.durationSec;
  if (typeof duration !== "number" || !Number.isFinite(duration) || duration <= 0) {
    throw new Error(`higgsfield-mcp: duration must be a positive number of seconds (got ${JSON.stringify(duration)})`);
  }
  const mapped: Record<string, unknown> = {
    model: req.model.trim(),
    prompt: req.prompt,
    duration: Math.max(1, Math.round(duration)),
    aspect_ratio: req.aspectRatio ?? HIGGSFIELD_MCP_DEFAULTS.aspectRatio,
    ...req.providerOptions,
  };
  return Object.fromEntries(Object.entries(mapped).filter(([, value]) => value !== undefined));
}

/**
 * What to ask `jobs_wait` about: the entry of the `wait_args` that `generate_video` handed out
 * for this job (the one with its id, else the first), or — when it gave none —
 * `{ index: 0, job_id: results[0].id }`.
 */
function waitHandle(output: Record<string, unknown> | undefined, jobId: string): WaitHandle {
  const jobs = asRecord(output?.wait_args)?.jobs;
  const entries = (Array.isArray(jobs) ? jobs : []).map(asRecord).filter((entry) => typeof entry?.job_id === "string" && entry.job_id !== "");
  const entry = entries.find((candidate) => candidate?.job_id === jobId) ?? entries[0];
  if (!entry) {
    return { index: 0, job_id: jobId };
  }
  return { index: Number.isInteger(entry.index) ? (entry.index as number) : 0, job_id: entry.job_id as string };
}

/** Recover what `submit()` stored on the job; a job that carries only its id is asked about by that id. */
function handleOf(job: Job): HiggsfieldMcpHandle {
  const raw = asRecord(job.raw);
  const wait = asRecord(raw?.wait);
  if (wait && typeof wait.job_id === "string" && wait.job_id !== "") {
    return { ...raw, wait: { index: Number.isInteger(wait.index) ? (wait.index as number) : 0, job_id: wait.job_id } };
  }
  if (typeof job.jobId !== "string" || job.jobId === "") {
    throw new Error("higgsfield-mcp: this job has no id to ask about — was it submitted by HiggsfieldMcpProvider?");
  }
  return { ...raw, wait: { index: 0, job_id: job.jobId } };
}

/** What a `tools/call` result holds: the structured answer, whether the tool called it an error, and its words. */
function toolOutput(result: Record<string, unknown>): ToolOutput {
  const texts: string[] = [];
  for (const block of Array.isArray(result.content) ? result.content : []) {
    const item = asRecord(block);
    if (item?.type === "text" && typeof item.text === "string") {
      texts.push(item.text);
    }
  }
  let output = asRecord(result.structuredContent);
  for (const text of texts) {
    output ??= asRecord(parseJson(text));
  }
  return { output, isError: result.isError === true, text: texts.join("\n") };
}

/** A sentence for a call whose outcome is unknown — only `generate_video` starts something that is billed. */
function unknownOutcome(what: string): string {
  return what === "tools/call generate_video"
    ? " — it may or may not have been accepted, and it is not sent again: check the Higgsfield account before generating again"
    : "";
}

function withReason(error: string, reason: string): string {
  return reason ? `${error}: ${reason}` : error;
}

/** An `error` value of a tool answer as one line: a string, or the `message` of an object, else its JSON. */
function describe(value: unknown): string {
  if (typeof value === "string") {
    return value.trim();
  }
  if (!isPresent(value)) {
    return "";
  }
  const message = asRecord(value)?.message;
  return typeof message === "string" && message.trim() !== "" ? message.trim() : JSON.stringify(value);
}

/**
 * Whether the finished clip may be downloaded from `value`: over https from anywhere (the CDN
 * is Higgsfield's to choose), or from the MCP endpoint's own host. Not a `file:` URL, and not
 * plain http to some other machine — the download runs on the server, inside its network.
 * The same rule as the API-key adapter's; a redirect is held to it hop by hop (`fetch()`).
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

/** Why a request got no answer: the timeout (with what usually causes it here), else the cause Node hides behind "fetch failed". */
function noAnswer(controller: AbortController, timeoutMs: number, err: unknown): string {
  if (controller.signal.aborted) {
    return `no answer within ${Math.round(timeoutMs / 1000)} s — if a firewall prompt for node is waiting, answer it and try again`;
  }
  const message = (err instanceof Error ? err.message : String(err)) || "request failed";
  const cause = err instanceof Error ? (err.cause as { code?: unknown; message?: unknown } | undefined) : undefined;
  const detail = typeof cause?.code === "string" ? cause.code : typeof cause?.message === "string" ? cause.message : "";
  return detail !== "" && !message.includes(detail) ? `${message}: ${detail}` : message;
}

/** The body as text, up to `MAX_RESPONSE_BYTES`; more than that is not an answer this client reads. */
async function readText(res: Response): Promise<string> {
  let text = "";
  await readChunks(res, (chunk) => {
    text += chunk;
    return false;
  });
  return text;
}

/** Feed the decoded body to `onChunk` until it returns `true` or the body ends; the rest is cancelled. */
async function readChunks(res: Response, onChunk: (chunk: string) => boolean): Promise<void> {
  if (!res.body) {
    return;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        onChunk(decoder.decode());
        return;
      }
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) {
        throw new Error("the answer is larger than 4 MiB");
      }
      if (onChunk(decoder.decode(value, { stream: true }))) {
        return;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/**
 * Read a `text/event-stream` body until the JSON-RPC response to request `id` arrives. The
 * server may send its own requests and notifications first (they are skipped), and need not
 * close the stream afterwards — so the reading stops at the response, not at the end.
 */
async function readEventStream(res: Response, id: number): Promise<Record<string, unknown> | undefined> {
  const seen: { reply?: Record<string, unknown> } = {};
  /** Complete lines not yet made into an event, with `\n` endings. */
  let buffer = "";
  /** A `\r` at the very end of a chunk: whether it is half of a `\r\n` shows with the next chunk. */
  let carry = "";
  const take = (event: string): void => {
    const data: string[] = [];
    for (const line of event.split("\n")) {
      if (line.startsWith("data:")) {
        data.push(line.slice(line.startsWith("data: ") ? 6 : 5));
      }
    }
    if (data.length > 0) {
      seen.reply ??= pick(parseJson(data.join("\n")), id);
    }
  };
  await readChunks(res, (chunk) => {
    let text = carry + chunk;
    carry = text.endsWith("\r") ? "\r" : "";
    text = carry === "" ? text : text.slice(0, -1);
    buffer += text.replace(/\r\n?/g, "\n");
    let end = buffer.indexOf("\n\n");
    while (end !== -1 && !seen.reply) {
      take(buffer.slice(0, end));
      buffer = buffer.slice(end + 2);
      end = buffer.indexOf("\n\n");
    }
    return seen.reply !== undefined;
  });
  if (!seen.reply && buffer.trim() !== "") {
    take(buffer); // a last event the server did not end with a blank line
  }
  return seen.reply;
}

/** The JSON-RPC response to request `id` in `value`: a single message, or one of a batch. */
function pick(value: unknown, id: number): Record<string, unknown> | undefined {
  for (const candidate of Array.isArray(value) ? value : [value]) {
    const message = asRecord(candidate);
    if (message && message.id === id && (Object.hasOwn(message, "result") || Object.hasOwn(message, "error"))) {
      return message;
    }
  }
  return undefined;
}

/** Belt and braces: whatever a message quotes — a response body, a header — the token is cut out of it. */
function redact(text: string, token: string): string {
  return token === "" ? text : text.split(token).join("[redacted]");
}

/**
 * A text that came from outside, made fit to quote: the token cut out of it first, and only
 * then cut to length — a cut through the middle of a token would leave half of it unrecognized.
 */
function quote(text: string, token: string): string {
  return snippet(redact(text, token));
}

function isPresent(value: unknown): boolean {
  return value !== undefined && value !== null && value !== "";
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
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
