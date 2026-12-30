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

/** Clips one `generate_video_batch` call takes; `submitBatch()` cuts a longer list into groups of this size. */
export const HIGGSFIELD_MCP_BATCH_MAX = 12;
/** The largest reference image `uploadImage()` takes: 10 MB. */
export const HIGGSFIELD_MCP_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
/** The longest prompt `generateImage()` sends. A cap of this adapter's own — the tool's limit is not known here. */
export const HIGGSFIELD_MCP_MAX_IMAGE_PROMPT_CHARS = 4000;
/** The longest image URL that is passed on (`generateImage()`, `importImage()`). */
const MAX_IMAGE_URL_CHARS = 2048;

/**
 * How the tools besides `generate_video` and `jobs_wait` are called — the one place their
 * arguments are made. NOT VERIFIED against the live `tools/list`: brief 020 names the tools and
 * what they are for, not their schemas, and no live call is made from this repo's tests. The
 * shapes follow `generate_video` (a `params` object) where the brief says nothing. A shape the
 * server does not take is refused by it before anything is generated; the reason it gives ends
 * up in the error. Their answers are read leniently (`modelsOf`, `creditsOf`, `uploadOf`).
 */
const TOOL_ARGUMENTS = {
  /** Brief 020: `{ action: "list", type: "video" }`. */
  models_explore: (): Record<string, unknown> => ({ action: "list", type: "video" }),
  /** One entry per clip, each with the `params` `generate_video` would get. */
  /**
   * Live schema: `{requests:[{index, params}, …]}` (1–12), not `items`. The stable index is what
   * `jobs_wait` and the batch answer use to map results back to scenes.
   */
  generate_video_batch: (params: Record<string, unknown>[]): Record<string, unknown> => ({ requests: params.map((entry, index) => ({ index, params: entry })) }),
  /** The `params` of the clip a price is asked for. */
  estimate_video_cost: (params: Record<string, unknown>): Record<string, unknown> => ({ params }),
  balance: (): Record<string, unknown> => ({}),
  media_upload: (fileName: string, contentType: string): Record<string, unknown> => ({ filename: fileName, content_type: contentType }),
  /** Live schema requires `type:"image"`; a bare `media_id` is refused. */
  media_confirm: (mediaId: string): Record<string, unknown> => ({ type: "image", media_id: mediaId }),
  /** Brief 025, from the owner's live `/mcp/tools`: `{ params: { model: "auto", prompt } }`. The model is always `auto`. */
  generate_image: (prompt: string): Record<string, unknown> => ({ params: { model: HIGGSFIELD_MCP_MODEL, prompt } }),
  /** Brief 025, from the same list: `{ url, type: "image", filename }`; the answer carries `media_id`. */
  media_import_url: (url: string, fileName: string): Record<string, unknown> => ({ url, type: "image", filename: fileName }),
} as const;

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

/**
 * One video model of `models_explore`: its id, what Higgsfield says it is for (`""` when it says
 * nothing), and the longest prompt it takes, in characters — there only when the model says so.
 */
export interface HiggsfieldMcpModel {
  id: string;
  purpose: string;
  /** `max` of the model's `prompt` parameter: a whole number of characters, 1 or more. Not there when the model reports none. */
  promptMax?: number;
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

/** The MCP server has no tool of that name: the call was not carried out, and nothing was started. */
class ToolMissing extends Error {}

/**
 * Higgsfield through its MCP server, with the account that is logged in — no API key.
 *
 * - **Transport**: MCP over streamable HTTP. One session per token (`initialize`, then
 *   `notifications/initialized`), kept for the calls that follow; a session the server has
 *   forgotten (HTTP 404) is opened again, once. The contract's three methods call two tools:
 *   `generate_video` and `jobs_wait`. The methods beyond the contract call one each —
 *   `submitBatch()` `generate_video_batch`, `listModels()` `models_explore`, `estimateCredits()`
 *   `estimate_video_cost`, `balance()` `balance`, `generateImage()` `generate_image`,
 *   `importImage()` `media_import_url` — and `uploadImage()` `media_upload` and `media_confirm`.
 *   No other tool is ever called.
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
  /** The token for which the MCP server said it has no `generate_video_batch`: batches go one by one for it. */
  #noBatchTool: string | undefined;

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

  /**
   * Not part of the `VideoProvider` contract: several clips in one `generate_video_batch` call.
   * Resolves to one `Job` per request, in the order of `requests` — never fewer: a clip the tool
   * gave no job for is a `failed` job that says so. More than `HIGGSFIELD_MCP_BATCH_MAX` requests
   * go out in groups of that size, one call each, in order.
   *
   * - Every request is checked before anything is sent; one the tool cannot take throws, and
   *   nothing is generated. After that this never throws: a group whose call got no answer, or
   *   was refused, is that group's clips as `failed` jobs — the groups before it keep theirs.
   * - A clip is matched to its job by `index`: the entry of the tool's `wait_args.jobs` with the
   *   clip's position in its group, else the result that carries that `index`, else — when no
   *   result carries one and there is one result per clip — the result at that position.
   * - A group's call is made once, like `generate_video`: it has no idempotency key.
   * - An MCP server that has no such tool is not a batch provider: the clips are then submitted
   *   one by one with `generate_video`, as `submit()` does.
   */
  async submitBatch(requests: readonly VideoRequest[]): Promise<Job[]> {
    if (!Array.isArray(requests) || requests.length === 0) {
      throw new Error("higgsfield-mcp: submitBatch needs at least one request");
    }
    // Throws before anything is sent: a refused batch costs nothing.
    const all = requests.map((req, at) => {
      try {
        return toGenerateParams(req);
      } catch (err) {
        throw new Error(`${err instanceof Error ? err.message : String(err)} (request ${at + 1} of ${requests.length})`);
      }
    });
    const jobs: Job[] = [];
    for (let start = 0; start < all.length; start += HIGGSFIELD_MCP_BATCH_MAX) {
      const group = all.slice(start, start + HIGGSFIELD_MCP_BATCH_MAX);
      const made = await this.#submitGroup(group);
      if (made !== undefined) {
        jobs.push(...made);
        continue;
      }
      // No batch tool on this server: this group, and whatever follows it, one clip at a time.
      for (const req of requests.slice(start)) {
        try {
          jobs.push(await this.submit(req));
        } catch (err) {
          jobs.push({ provider: this.id, jobId: "", status: "failed", error: err instanceof Error && err.message !== "" ? err.message : "generate_video failed" });
        }
      }
      break;
    }
    return jobs;
  }

  /** One `generate_video_batch` call for `group`: a job per clip, or `undefined` when the server has no such tool. */
  async #submitGroup(group: Record<string, unknown>[]): Promise<Job[] | undefined> {
    const failed = (error: string, params: Record<string, unknown>, generate?: unknown): Job => ({
      provider: this.id,
      jobId: "",
      status: "failed",
      error,
      raw: { submit: params, generate },
    });
    let answer: ToolOutput & { token: string };
    try {
      const token = await this.#accessToken();
      if (this.#noBatchTool === token) {
        return undefined;
      }
      try {
        answer = await this.#callTool("generate_video_batch", TOOL_ARGUMENTS.generate_video_batch(group), this.#submitTimeoutMs);
      } catch (err) {
        if (err instanceof ToolMissing) {
          this.#noBatchTool = token;
          return undefined;
        }
        throw err;
      }
    } catch (err) {
      // Nothing is known about this group's clips: each is a failed job that says why (the message is free of the token).
      const error = err instanceof Error && err.message !== "" ? err.message : "generate_video_batch failed";
      return group.map((params) => failed(error, params));
    }
    const { token, output, isError, text } = answer;
    // What the answer says went wrong with the call as a whole — its `error`, not its text: that is the answer itself, as JSON.
    const said = quote(describe(output?.error), token);
    if (isError) {
      return group.map((params) => failed(said || quote(text.trim(), token) || "generate_video_batch was refused (Higgsfield gave no reason)", params, output));
    }
    // Live `generate_video_batch` answers with `jobs[]` ({index, job_id, status,…}); older mocks
    // and `generate_video` use `results[]` plus `wait_args.jobs`. Accept both.
    const results = (Array.isArray(output?.results) ? output.results : Array.isArray(output?.jobs) ? output.jobs : []).map(asRecord);
    const waits = asRecord(output?.wait_args)?.jobs ?? (Array.isArray(output?.jobs) ? output.jobs : undefined);
    const waitByIndex = new Map<number, Record<string, unknown>>();
    for (const entry of (Array.isArray(waits) ? waits : []).map(asRecord)) {
      if (entry && Number.isInteger(entry.index) && typeof entry.job_id === "string" && entry.job_id !== "" && !waitByIndex.has(entry.index as number)) {
        waitByIndex.set(entry.index as number, entry);
      }
    }
    const resultByIndex = new Map<number, Record<string, unknown>>();
    const indexed = results.some((result) => Number.isInteger(result?.index));
    results.forEach((result, at) => {
      // By the index a result names; by its place only when none names one and there is one result per clip.
      const index = indexed ? result?.index : results.length === group.length ? at : undefined;
      if (result && Number.isInteger(index) && !resultByIndex.has(index as number)) {
        resultByIndex.set(index as number, result);
      }
    });
    const batch = { size: group.length, request_id: output?.request_id, cost: output?.cost };
    return group.map((params, index) => {
      const wait = waitByIndex.get(index);
      const result = resultByIndex.get(index);
      const jobId = typeof wait?.job_id === "string" ? wait.job_id : typeof result?.id === "string" ? result.id : "";
      if (jobId === "") {
        const why =
          quote(describe(result?.error), token) ||
          said ||
          `generate_video_batch gave no job for this clip (${index + 1} of ${group.length}) — it may or may not have been started: check the Higgsfield account before generating it again`;
        return failed(why, params, result ?? output);
      }
      const handle: HiggsfieldMcpHandle = { wait: { index: Number.isInteger(wait?.index) ? (wait?.index as number) : index, job_id: jobId }, submit: params, generate: { ...batch, index, result } };
      return { provider: this.id, jobId, status: "queued", raw: handle };
    });
  }

  /**
   * Not part of the contract: the video models of `models_explore` (`action: "list"`), as
   * `{ id, purpose }`. Nothing is generated. Throws when the tool cannot be asked, refuses, or
   * answers with something that holds no list.
   */
  async listModels(): Promise<HiggsfieldMcpModel[]> {
    const { token, output, isError, text } = await this.#callTool("models_explore", TOOL_ARGUMENTS.models_explore(), this.#timeoutMs);
    if (isError) {
      throw new Error(`higgsfield-mcp: models_explore was refused: ${quote(describe(output?.error) || text.trim(), token) || "no reason given"}`);
    }
    const models = modelsOf(output, text, token);
    if (models === undefined) {
      throw new Error(`higgsfield-mcp: unexpected models_explore answer (no list of models): ${quote(output ? JSON.stringify(output) : text, token)}`);
    }
    return models;
  }

  /**
   * Not part of the contract: what `estimate_video_cost` says one clip of `req` costs, in
   * Higgsfield credits — not USD, and no price is made of it. Nothing is generated.
   */
  async estimateCredits(req: VideoRequest): Promise<number> {
    const params = toGenerateParams(req);
    return this.#credits("estimate_video_cost", TOOL_ARGUMENTS.estimate_video_cost(params), ESTIMATE_KEYS);
  }

  /** Not part of the contract: the credits the account has left, as `balance` reports them. */
  async balance(): Promise<number> {
    return this.#credits("balance", TOOL_ARGUMENTS.balance(), BALANCE_KEYS);
  }

  async #credits(name: string, args: Record<string, unknown>, keys: readonly string[]): Promise<number> {
    const { token, output, isError, text } = await this.#callTool(name, args, this.#timeoutMs);
    if (isError) {
      throw new Error(`higgsfield-mcp: ${name} was refused: ${quote(describe(output?.error) || text.trim(), token) || "no reason given"}`);
    }
    const credits = creditsOf(output ?? parseJson(text.trim()), keys);
    if (credits === undefined) {
      throw new Error(`higgsfield-mcp: unexpected ${name} answer (no number of credits): ${quote(output ? JSON.stringify(output) : text, token)}`);
    }
    return credits;
  }

  /**
   * Not part of the contract: hand Higgsfield a reference image and resolve to its `media_id` —
   * what `params.medias` names (`[{ value: media_id, role: "image" }]`; the tool takes no URL).
   * `media_upload` gives the place to put the bytes; they are PUT there — without the bearer,
   * over https only, no redirect followed — and `media_confirm` closes the upload.
   * Throws before anything is sent for what is not an image (`image/*`) or is empty or larger
   * than `HIGGSFIELD_MCP_MAX_IMAGE_BYTES`. The bytes are held only for the PUT; the upload URL —
   * it is signed, and so a secret of a kind — is in no error.
   */
  async uploadImage(bytes: Uint8Array, contentType: string, fileName = "reference"): Promise<string> {
    const type = typeof contentType === "string" ? contentType.split(";")[0].trim().toLowerCase() : "";
    if (!/^image\/[a-z0-9][a-z0-9.+-]*$/.test(type)) {
      throw new Error("higgsfield-mcp: the reference must be an image (image/*)");
    }
    if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
      throw new Error("higgsfield-mcp: the reference image is empty");
    }
    if (bytes.byteLength > HIGGSFIELD_MCP_MAX_IMAGE_BYTES) {
      throw new Error(`higgsfield-mcp: the reference image is larger than ${HIGGSFIELD_MCP_MAX_IMAGE_BYTES / (1024 * 1024)} MB`);
    }
    const name = /^[\w.-]{1,80}$/.test(fileName) ? fileName : "reference";
    const started = await this.#callTool("media_upload", TOOL_ARGUMENTS.media_upload(name, type), this.#timeoutMs);
    if (started.isError) {
      throw new Error(`higgsfield-mcp: media_upload was refused: ${quote(describe(started.output?.error) || started.text.trim(), started.token) || "no reason given"}`);
    }
    const upload = uploadOf(started.output);
    if (upload.url === undefined || upload.mediaId === undefined) {
      // The answer may hold the signed URL: its field names are said, not its values.
      throw new Error(`higgsfield-mcp: unexpected media_upload answer (no upload URL or no media id; it has: ${Object.keys(started.output ?? {}).join(", ").slice(0, 200) || "nothing"})`);
    }
    if (!isDownloadable(upload.url, this.#url)) {
      throw new Error("higgsfield-mcp: media_upload gave an upload URL that may not be used (https only)");
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#submitTimeoutMs);
    const doFetch = this.#fetch;
    try {
      let res: Response;
      try {
        // No Authorization header: the URL is the storage's own, and the token is not for it.
        res = await doFetch(upload.url, { method: "PUT", headers: { "Content-Type": type }, body: bytes, redirect: "manual", signal: controller.signal });
      } catch (err) {
        throw new Error(`higgsfield-mcp: the image could not be uploaded (${redact(noAnswer(controller, this.#submitTimeoutMs, err), started.token).split(upload.url).join("[upload URL]")})`);
      }
      await res.body?.cancel().catch(() => {});
      if (!res.ok) {
        throw new Error(`higgsfield-mcp: the image could not be uploaded (PUT → HTTP ${res.status})`);
      }
    } finally {
      clearTimeout(timer);
    }
    const confirmed = await this.#callTool("media_confirm", TOOL_ARGUMENTS.media_confirm(upload.mediaId), this.#timeoutMs);
    if (confirmed.isError) {
      throw new Error(`higgsfield-mcp: media_confirm was refused: ${quote(describe(confirmed.output?.error) || confirmed.text.trim(), confirmed.token) || "no reason given"}`);
    }
    const mediaId = uploadOf(confirmed.output).mediaId ?? upload.mediaId;
    if (!isMediaId(mediaId)) {
      throw new Error("higgsfield-mcp: media_confirm gave no usable media id (an id, not a URL)");
    }
    return mediaId;
  }

  /**
   * Not part of the contract (brief 025): one image from `generate_image` — `params: { model:
   * "auto", prompt }` — resolved to where Higgsfield serves it: `results[0].results[0].rawUrl`.
   * This spends the account's credits. The call is made once, like `generate_video`: it has no
   * idempotency key, so one that got no answer is not repeated.
   * Throws before anything is sent for a prompt that is empty or longer than
   * `HIGGSFIELD_MCP_MAX_IMAGE_PROMPT_CHARS`; throws when the tool refuses, and when its answer
   * holds no URL at that place or one that may not be passed on (`isImageUrl`: https only) —
   * no other URL of the answer is taken in its stead.
   */
  async generateImage(prompt: string): Promise<string> {
    if (typeof prompt !== "string" || prompt.trim() === "") {
      throw new Error("higgsfield-mcp: the image prompt must be a non-empty string");
    }
    if (prompt.length > HIGGSFIELD_MCP_MAX_IMAGE_PROMPT_CHARS) {
      throw new Error(`higgsfield-mcp: the image prompt is longer than ${HIGGSFIELD_MCP_MAX_IMAGE_PROMPT_CHARS} characters`);
    }
    const { token, output, isError, text } = await this.#callTool("generate_image", TOOL_ARGUMENTS.generate_image(prompt), this.#submitTimeoutMs);
    if (isError) {
      throw new Error(`higgsfield-mcp: generate_image was refused: ${quote(describe(output?.error) || text.trim(), token) || "no reason given"}`);
    }
    const first = Array.isArray(output?.results) ? asRecord(output.results[0]) : undefined;
    const image = Array.isArray(first?.results) ? asRecord(first.results[0]) : undefined;
    let url = image?.rawUrl;
    // A submitted image is often still `pending` (nano_banana_3 was): the answer carries its job
    // id, and `jobs_wait` is the tool that reports its result URL when it is finished.
    const status = typeof first?.status === "string" ? first.status : "";
    if ((typeof url !== "string" || url === "") && (QUEUED_STATUSES.includes(status) || RUNNING_STATUSES.includes(status)) && typeof first?.id === "string" && first.id !== "") {
      return await this.#waitImage(token, first.id);
    }
    if (typeof url !== "string" || url === "") {
      if (!first && isPresent(output?.error)) {
        throw new Error(`higgsfield-mcp: generate_image failed: ${quote(describe(output?.error), token)}`);
      }
      throw new Error(
        `higgsfield-mcp: unexpected generate_image answer (no results[0].results[0].rawUrl): ${quote(output ? JSON.stringify(output) : text, token)}` +
          " — an image may or may not have been made: check the Higgsfield account before generating it again.",
      );
    }
    if (!isImageUrl(url)) {
      // Passed on to `media_import_url` and shown by the browser: nothing but a plain https address is.
      throw new Error("higgsfield-mcp: generate_image gave an image URL that may not be used (https only, no credentials)");
    }
    return url;
  }

  /** Long-poll one pending image job through `jobs_wait` (15 s a call, at most 20 calls). */
  async #waitImage(token: string, jobId: string): Promise<string> {
    for (let waits = 0; waits < 20; waits += 1) {
      const { output, isError, text } = await this.#callTool(
        "jobs_wait",
        { jobs: [{ index: 0, job_id: jobId }], timeout_seconds: 15 },
        this.#timeoutMs,
      );
      if (isError || !output) {
        throw new Error(`higgsfield-mcp: jobs_wait failed for image ${jobId}: ${quote(describe(output?.error) || text.trim(), token) || "no reason given"}`);
      }
      const entry = (Array.isArray(output.jobs) ? output.jobs : []).map(asRecord).find((candidate) => candidate?.job_id === jobId);
      if (!entry) {
        throw new Error(`higgsfield-mcp: jobs_wait did not report image ${jobId}: ${quote(JSON.stringify(output), token)}`);
      }
      const status = typeof entry.status === "string" ? entry.status : "";
      if (QUEUED_STATUSES.includes(status) || RUNNING_STATUSES.includes(status)) {
        continue;
      }
      if (status === "completed") {
        const results = Array.isArray(entry.results) ? asRecord(entry.results[0]) : undefined;
        const url = typeof entry.result_url === "string" && entry.result_url !== "" ? entry.result_url : results?.rawUrl;
        if (typeof url !== "string" || url === "") {
          throw new Error(`higgsfield-mcp: image ${jobId} completed without a URL`);
        }
        if (!isImageUrl(url)) {
          throw new Error("higgsfield-mcp: generate_image gave an image URL that may not be used (https only, no credentials)");
        }
        return url;
      }
      throw new Error(`higgsfield-mcp: image ${jobId} ended as ${status}: ${quote(describe(entry.error), token) || "no reason given"}`);
    }
    throw new Error(`higgsfield-mcp: image ${jobId} was still not finished after 20 waits`);
  }

  /**
   * Not part of the contract (brief 025): have Higgsfield take an image from `url` into the
   * account's media (`media_import_url` with `{ url, type: "image", filename }`) and resolve to
   * its `media_id` — what `params.medias` names. The URL is fetched by Higgsfield, never by this
   * adapter. Throws before anything is sent for a URL that is not a plain https one; throws when
   * the tool refuses or answers without a usable id — an id is never made up.
   */
  async importImage(url: string, fileName = "reference.png"): Promise<string> {
    if (!isImageUrl(url)) {
      throw new Error("higgsfield-mcp: the image URL may not be imported (https only, no credentials)");
    }
    const name = /^[\w.-]{1,80}$/.test(fileName) ? fileName : "reference.png";
    const { token, output, isError, text } = await this.#callTool("media_import_url", TOOL_ARGUMENTS.media_import_url(url, name), this.#submitTimeoutMs);
    if (isError) {
      throw new Error(`higgsfield-mcp: media_import_url was refused: ${quote(describe(output?.error) || text.trim(), token) || "no reason given"}`);
    }
    const mediaId = uploadOf(output).mediaId;
    if (!isMediaId(mediaId)) {
      // The answer may repeat the image URL: its field names are said, not its values.
      throw new Error(`higgsfield-mcp: unexpected media_import_url answer (no media id; it has: ${Object.keys(output ?? {}).join(", ").slice(0, 200) || "nothing"})`);
    }
    return mediaId;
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
    const answer = toolOutput(result);
    // The same, said as a tool result: "Unknown tool: <name>" and nothing else.
    if (answer.isError && answer.output === undefined && new RegExp(`^unknown tool:? ["'\`]?${name}["'\`]?\\.?$`, "i").test(answer.text.trim())) {
      throw new ToolMissing(`higgsfield-mcp: ${what} failed: the MCP server has no such tool`);
    }
    // What the tool said is kept in `Job.raw`, and a job is logged and answered: the token is cut out of it here, once.
    return { token, ...answer, output: asRecord(scrub(answer.output, token)) };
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
        const text = `higgsfield-mcp: ${what} failed (${clean(String(failure.code)).slice(0, 40)}): ${said}`;
        // "Method not found", or the "unknown tool" some servers answer as invalid params: the tool is not there.
        const missing = failure.code === -32601 || (failure.code === -32602 && /unknown tool|tool\b.*\bnot found/i.test(said));
        throw missing && what.startsWith("tools/call ") ? new ToolMissing(text) : new Error(text);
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

/** Where an answer of `estimate_video_cost` may keep its figure, most likely first; then where `balance` may. */
const ESTIMATE_KEYS: readonly string[] = ["credits", "cost", "total_credits", "total_cost", "estimated_credits", "estimated_cost", "estimate", "total", "price", "amount"];
const BALANCE_KEYS: readonly string[] = ["balance", "credits", "credits_balance", "available_credits", "available", "remaining", "total", "amount"];

/**
 * The number of credits in a tool answer: the answer itself when it is a number, else the first
 * of `keys` that holds one — a number, a string that is one, or an object that holds one in
 * turn (two levels down at most). `undefined` when there is none, or it is negative or not finite.
 */
function creditsOf(value: unknown, keys: readonly string[], depth = 0): number | undefined {
  if (typeof value === "number" || (typeof value === "string" && /^\s*\d+(\.\d+)?\s*$/.test(value))) {
    const credits = Number(value);
    return Number.isFinite(credits) && credits >= 0 ? credits : undefined;
  }
  const record = asRecord(value);
  if (!record || depth > 2) {
    return undefined;
  }
  for (const key of keys) {
    if (Object.hasOwn(record, key)) {
      const credits = creditsOf(record[key], keys, depth + 1);
      if (credits !== undefined) {
        return credits;
      }
    }
  }
  return undefined;
}

/**
 * The models in an answer of `models_explore`: the first list found under `models`, `items`,
 * `results`, `data` or `list` (or the answer itself, when its text is a JSON list). An entry is
 * an id, or an object with one (`id`, else `model`, `name`, `slug`) and what it is for
 * (`purpose`, else `description`, `summary`, `title`). The longest prompt it takes is the `max`
 * of the entry of its `parameters` list that is named `prompt` (`promptMaxOf`); a model that
 * reports none has no `promptMax`. An entry without a usable id is left out; an id is listed
 * once. `undefined` when the answer holds no list at all.
 */
function modelsOf(output: Record<string, unknown> | undefined, text: string, token: string): HiggsfieldMcpModel[] | undefined {
  let list: unknown[] | undefined;
  for (const key of ["models", "items", "results", "data", "list"]) {
    if (Array.isArray(output?.[key])) {
      list = output[key] as unknown[];
      break;
    }
  }
  if (!list) {
    const parsed = output === undefined ? parseJson(text.trim()) : undefined;
    if (!Array.isArray(parsed)) {
      return undefined;
    }
    list = parsed;
  }
  const models: HiggsfieldMcpModel[] = [];
  for (const entry of list) {
    const record = asRecord(entry);
    const id = typeof entry === "string" ? entry : [record?.id, record?.model, record?.name, record?.slug].find((value) => typeof value === "string");
    if (typeof id !== "string" || !isModelId(id.trim()) || models.some((model) => model.id === id.trim())) {
      continue;
    }
    const purpose = [record?.purpose, record?.description, record?.summary, record?.title].find((value) => typeof value === "string" && value.trim() !== "");
    const promptMax = promptMaxOf(record?.parameters);
    models.push({
      id: id.trim(),
      purpose: typeof purpose === "string" ? redact(purpose, token).replace(/\s+/g, " ").trim().slice(0, 200) : "",
      ...(promptMax === undefined ? {} : { promptMax }),
    });
  }
  return models;
}

/**
 * The longest prompt a model of `models_explore` takes: the `max` of the first entry of its
 * `parameters` list whose `name` is `"prompt"`, rounded down. `undefined` when the model lists
 * no such parameter, or a `max` that is not a number of at least 1 — never a guess.
 */
function promptMaxOf(parameters: unknown): number | undefined {
  if (!Array.isArray(parameters)) {
    return undefined;
  }
  const max = parameters.map(asRecord).find((parameter) => parameter?.name === "prompt")?.max;
  return typeof max === "number" && Number.isFinite(max) && max >= 1 ? Math.floor(max) : undefined;
}

/** A model id as a request may name it: visible ASCII, no spaces, at most 100 characters. */
function isModelId(value: string): boolean {
  return /^[\x21-\x7e]{1,100}$/.test(value);
}

/** A media id as `params.medias` names it: an id — visible ASCII, at most 200 characters — and never a URL. */
function isMediaId(value: unknown): value is string {
  return typeof value === "string" && /^[\x21-\x7e]{1,200}$/.test(value) && !/^[a-z][a-z0-9+.-]*:\/\//i.test(value);
}

/**
 * What an answer of `media_upload` or `media_confirm` says: where the bytes go (`upload_url`,
 * else `uploadUrl`, `put_url`, `presigned_url`, `signed_url`, `url`) and the media's id
 * (`media_id`, else `mediaId`, `id`) — at the top, or one level down under `media`, `upload`,
 * `result` or `data`.
 */
function uploadOf(output: Record<string, unknown> | undefined): { url?: string; mediaId?: string } {
  const places = [output, ...["media", "upload", "result", "data"].map((key) => asRecord(output?.[key]))];
  const first = (keys: string[]): string | undefined => {
    for (const place of places) {
      for (const key of keys) {
        const value = place?.[key];
        if (typeof value === "string" && value !== "") {
          return value;
        }
      }
    }
    return undefined;
  };
  const mediaId = first(["media_id", "mediaId", "id"]);
  return { url: first(["upload_url", "uploadUrl", "put_url", "presigned_url", "signed_url", "url"]), mediaId: isMediaId(mediaId) ? mediaId : undefined };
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

/** A sentence for a call whose outcome is unknown — only `generate_video`, its batch and `generate_image` start something that is billed. */
function unknownOutcome(what: string): string {
  return what === "tools/call generate_video" || what === "tools/call generate_video_batch" || what === "tools/call generate_image"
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

/**
 * Whether `value` is an image address that may be passed on — to `media_import_url`, and to the
 * browser that shows it: a plain `https:` URL and nothing else. Held to more than a clip's URL
 * (`isDownloadable`): no plain http even from the MCP host, no credentials in it, no white space
 * or control character, and not longer than `MAX_IMAGE_URL_CHARS`.
 */
function isImageUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > MAX_IMAGE_URL_CHARS || /[\s\x00-\x1f\x7f]/.test(value)) {
    return false;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.protocol === "https:" && url.hostname !== "" && url.username === "" && url.password === "";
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

/** The same for a whole answer: every text in it, and every key, without the token. */
function scrub(value: unknown, token: string): unknown {
  if (token === "") {
    return value;
  }
  if (typeof value === "string") {
    return redact(value, token);
  }
  if (Array.isArray(value)) {
    return value.map((entry) => scrub(entry, token));
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [redact(key, token), scrub(entry, token)]));
  }
  return value;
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
