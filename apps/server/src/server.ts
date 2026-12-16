import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import { join } from "node:path";

import { COMFY_MODEL, ComfyProvider, FalProvider, PikaProvider } from "../../../packages/providers/src/index.ts";
import type { ComfyOptions, Job, VideoProvider, VideoRequest } from "../../../packages/providers/src/index.ts";
import { splitScenes } from "./llm.ts";
import type { LlmConfig, MatureMode, ScenePlan } from "./llm.ts";
import { FfmpegMissingError, stitchClips } from "./stitch.ts";
import type { FfmpegRunner } from "./stitch.ts";
import { TEST_PAGE } from "./testpage.ts";

/** Builds an adapter that works with the caller's own API key (BYOK). A local provider gets `""`. */
export type ProviderFactory = (apiKey: string) => VideoProvider;

export interface ServerOptions {
  /** Provider id → adapter factory. Default: the fal and pika adapters, and the local `comfy` one. */
  providers?: Record<string, ProviderFactory>;
  /** Options for the built-in `comfy` adapter (ComfyUI's address, the memory guard, the workflow). Unused when `providers` is given. */
  comfy?: ComfyOptions;
  /**
   * Providers that generate on this machine instead of calling a paid API. They take no API
   * key (one that is sent is neither used nor kept), and a batch's scenes are polled one at a
   * time, never side by side. Default: `["comfy"]`.
   */
  localProviders?: readonly string[];
  /** Jobs kept in memory; the oldest is evicted (with its key) on overflow. Default 100. */
  maxJobs?: number;
  /** Batches kept in memory; the oldest is evicted (keys and stitched video included) on overflow. Default 20. */
  maxBatches?: number;
  /** Sink for request log lines (`METHOD path status ms`). Default `console.log`. */
  log?: (line: string) => void;
  /** `fetch` used for the scene-splitting LLM call. Default: the global `fetch`. */
  llmFetch?: typeof fetch;
  /** Give up on the scene-splitting LLM call after this long. Default: 120 s. */
  llmTimeoutMs?: number;
  /** Runs ffmpeg for stitching. Default: `ffmpeg` from PATH. */
  ffmpeg?: FfmpegRunner;
}

/** What the server remembers about one generation. Memory only: the key is needed to poll. */
interface JobRecord {
  job: Job;
  apiKey: string;
  providerId: string;
}

/** One scene of a batch. Its job is also in the job store under the scene id. */
interface SceneRecord {
  id: string;
  request: VideoRequest;
  record: JobRecord;
  /** Polls spent on a finished scene waiting for the provider to settle its cost. */
  costPolls: number;
}

/** A chapter's worth of scenes, generated with one provider and one key. Memory only. */
interface BatchRecord {
  providerId: string;
  apiKey: string;
  scenes: SceneRecord[];
  /** The stitched video, once `POST /batches/{id}/stitch` has run. */
  stitched?: Uint8Array;
  /** Bumped whenever a scene is replaced or removed; a stitch that raced with that is discarded. */
  revision: number;
}

/**
 * The adapters a server has when it is given none. The cloud ones are built per request, with
 * the caller's key; the local one is a single instance for the whole server — its queue is
 * what keeps local generation to one job at a time.
 */
function defaultProviders(comfy: ComfyOptions = {}): Record<string, ProviderFactory> {
  const local = new ComfyProvider(comfy);
  return {
    fal: (apiKey) => new FalProvider({ apiKey }),
    pika: (apiKey) => new PikaProvider({ apiKey }),
    comfy: () => local,
  };
}

const DEFAULT_LOCAL_PROVIDERS: readonly string[] = ["comfy"];

/** The model a batch uses when the request names none: the first suggestion of the test page. */
const DEFAULT_MODELS: Record<string, string> = {
  fal: "fal-ai/kling-video/v3/pro/text-to-video",
  pika: "pika/pika-h3-flex/text-to-video",
  comfy: COMFY_MODEL,
};

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_SPLIT_TEXT_CHARS = 100_000;
const MAX_BATCH_SCENES = 20;
/** Extra polls a succeeded scene gets while its cost is unsettled (pika bills a little after the clip is done). */
const MAX_COST_POLLS = 10;

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,DELETE,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

const JOB_PATH = /^\/jobs\/([^/]+)(\/video)?$/;
const BATCH_PATH = /^\/batches\/([^/]+)(?:\/(stitch|video))?$/;
const SCENE_PATH = /^\/batches\/([^/]+)\/scenes\/([^/]+)$/;

/**
 * The local generation API: a browser hands over its own provider key per request and the
 * server drives the adapters with it. Nothing listens until the caller calls `.listen()`.
 *
 * Provider keys live only in the in-memory job and batch records; an LLM key is used for its
 * one `/split` call and not kept at all. Keys are never logged, never persisted and never
 * sent back. A local provider (`comfy`) has no key: its record holds `""`.
 */
export function createServer(opts: ServerOptions = {}): http.Server {
  const providers = opts.providers ?? defaultProviders(opts.comfy);
  const localProviders = new Set(opts.localProviders ?? DEFAULT_LOCAL_PROVIDERS);
  const maxJobs = Math.max(1, opts.maxJobs ?? 100);
  const maxBatches = Math.max(1, opts.maxBatches ?? 20);
  const log = opts.log ?? ((line: string) => console.log(line));
  const llmFetch = opts.llmFetch ?? fetch;
  /** Insertion-ordered, so the first entry is the oldest job. */
  const jobs = new Map<string, JobRecord>();
  /** Insertion-ordered as well. */
  const batches = new Map<string, BatchRecord>();

  /** Hand `request` to the provider. Throws on a transport error; a rejected job is a result. */
  async function submitJob(providerId: string, apiKey: string, request: VideoRequest): Promise<JobRecord> {
    const job = await providers[providerId](apiKey).submit(request);
    return { job, apiKey, providerId };
  }

  function storeJob(id: string, record: JobRecord): void {
    jobs.set(id, record);
    while (jobs.size > maxJobs) {
      const oldest = jobs.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      jobs.delete(oldest);
    }
  }

  /**
   * A job nobody will ask about again (its scene was deleted or replaced, its batch evicted).
   * A provider that can drop work it has not started is told so — local generation would
   * otherwise spend minutes on a clip no one can reach. Best effort: never an error.
   */
  function abandonJob(record: JobRecord): void {
    if (isTerminal(record.job.status)) {
      return;
    }
    try {
      const provider = providers[record.providerId](record.apiKey) as VideoProvider & {
        cancel?: (job: Job) => unknown;
      };
      if (typeof provider.cancel === "function") {
        Promise.resolve(provider.cancel(record.job)).catch(() => {});
      }
    } catch {
      // The job is gone from this server either way.
    }
  }

  /** Poll the provider and keep the refreshed job. Throws on a transport error. */
  async function refreshJob(record: JobRecord): Promise<void> {
    // Terminal jobs are polled too: pika settles the cost after the clip is done. The one
    // exception is a job the provider rejected at submit without an id: there is nothing to ask.
    const pollable = !(record.job.status === "failed" && record.job.jobId === "");
    if (pollable) {
      record.job = await providers[record.providerId](record.apiKey).poll(record.job);
    }
  }

  /**
   * The `provider` and `apiKey` of a request body, or `undefined` after answering 400.
   * A local provider needs no key, and one that came along is dropped here.
   */
  function readCredentials(
    input: Record<string, unknown>,
    res: http.ServerResponse,
  ): { providerId: string; apiKey: string } | undefined {
    const providerId = input.provider;
    if (typeof providerId !== "string" || !Object.hasOwn(providers, providerId)) {
      sendJson(res, 400, { error: `unknown provider (expected one of: ${Object.keys(providers).join(", ")})` });
      return undefined;
    }
    if (localProviders.has(providerId)) {
      return { providerId, apiKey: "" };
    }
    const apiKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
    if (apiKey === "") {
      sendJson(res, 400, { error: "apiKey must be a non-empty string" });
      return undefined;
    }
    return { providerId, apiKey };
  }

  async function generate(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const input = await readJsonObject(req, res);
    if (!input) {
      return;
    }
    const credentials = readCredentials(input, res);
    if (!credentials) {
      return;
    }
    const { providerId, apiKey } = credentials;
    const request = asRecord(input.request);
    if (!request) {
      return sendJson(res, 400, { error: "request must be an object" });
    }
    if (!isNonEmptyString(request.model)) {
      return sendJson(res, 400, { error: "request.model must be a non-empty string" });
    }
    if (!isNonEmptyString(request.prompt)) {
      return sendJson(res, 400, { error: "request.prompt must be a non-empty string" });
    }

    let record: JobRecord;
    try {
      record = await submitJob(providerId, apiKey, request as unknown as VideoRequest);
    } catch (err) {
      return sendJson(res, 502, { error: redact(errorMessage(err), apiKey) });
    }

    const id = randomUUID();
    storeJob(id, record);
    const { costUsd: _costUsd, ...view } = jobView(id, record);
    sendJson(res, 201, view);
  }

  async function status(id: string, res: http.ServerResponse): Promise<void> {
    const record = jobs.get(id);
    if (!record) {
      return sendJson(res, 404, { error: "unknown job" });
    }
    try {
      await refreshJob(record);
    } catch (err) {
      return sendJson(res, 502, { error: redact(errorMessage(err), record.apiKey) });
    }
    sendJson(res, 200, jobView(id, record));
  }

  /** `download` asks for a save-as answer; the default plays inline. Same bytes either way. */
  async function video(id: string, res: http.ServerResponse, download: boolean): Promise<void> {
    const record = jobs.get(id);
    if (!record) {
      return sendJson(res, 404, { error: "unknown job" });
    }
    if (record.job.status !== "succeeded") {
      return sendJson(res, 409, { error: "not ready" });
    }
    let bytes: Uint8Array;
    try {
      bytes = await providers[record.providerId](record.apiKey).fetch(record.job);
    } catch (err) {
      return sendJson(res, 502, { error: redact(errorMessage(err), record.apiKey) });
    }
    // `id` is one of our own UUIDs here (the lookup above matched), so it is header-safe.
    send(res, 200, "video/mp4", bytes, download ? { "Content-Disposition": `attachment; filename="vivid-${id}.mp4"` } : {});
  }

  /** `POST /split`: one LLM call turns the text into a scene plan. The LLM key is not kept. */
  async function split(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const input = await readJsonObject(req, res);
    if (!input) {
      return;
    }
    const { text, targetScenes, mature } = input;
    if (!isNonEmptyString(text) || text.length > MAX_SPLIT_TEXT_CHARS) {
      return sendJson(res, 400, { error: `text must be a string of 1 to ${MAX_SPLIT_TEXT_CHARS} characters` });
    }
    const llm = readLlm(input, res);
    if (!llm) {
      return;
    }
    if (targetScenes !== undefined && !(Number.isInteger(targetScenes) && (targetScenes as number) > 0)) {
      return sendJson(res, 400, { error: "targetScenes must be a positive integer" });
    }
    if (mature !== undefined && mature !== "adapt" && mature !== "off") {
      return sendJson(res, 400, { error: 'mature must be "adapt" or "off"' });
    }
    let plan: ScenePlan;
    try {
      plan = await splitScenes(text, llm, llmFetch, {
        targetScenes: targetScenes as number | undefined,
        mature: mature as MatureMode | undefined,
        timeoutMs: opts.llmTimeoutMs,
      });
    } catch (err) {
      return sendJson(res, 502, { error: redact(errorMessage(err, "LLM request failed"), llm.apiKey) });
    }
    sendJson(res, 200, { style: plan.style, scenes: plan.scenes });
  }

  /** `POST /batches`: submit one job per scene, in order. */
  async function createBatch(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const input = await readJsonObject(req, res);
    if (!input) {
      return;
    }
    const credentials = readCredentials(input, res);
    if (!credentials) {
      return;
    }
    const { providerId, apiKey } = credentials;
    // Scenes carry no model of their own: the batch names one, or the provider's default applies.
    const model = input.model === undefined ? DEFAULT_MODELS[providerId] : input.model;
    if (!isNonEmptyString(model)) {
      return sendJson(res, 400, { error: "model must be a non-empty string" });
    }
    const list = input.scenes;
    if (!Array.isArray(list) || list.length < 1 || list.length > MAX_BATCH_SCENES) {
      return sendJson(res, 400, { error: `scenes must be an array of 1 to ${MAX_BATCH_SCENES} scenes` });
    }
    const requests: VideoRequest[] = [];
    for (const [i, entry] of list.entries()) {
      const scene = asRecord(entry);
      if (!scene || !isNonEmptyString(scene.prompt)) {
        return sendJson(res, 400, { error: `scenes[${i}].prompt must be a non-empty string` });
      }
      const request: VideoRequest = { model: model.trim(), prompt: scene.prompt };
      if (scene.durationSec !== undefined) {
        if (typeof scene.durationSec !== "number" || !Number.isFinite(scene.durationSec) || scene.durationSec <= 0) {
          return sendJson(res, 400, { error: `scenes[${i}].durationSec must be a positive number of seconds` });
        }
        request.durationSec = scene.durationSec;
      }
      if (scene.resolution !== undefined) {
        if (!isNonEmptyString(scene.resolution)) {
          return sendJson(res, 400, { error: `scenes[${i}].resolution must be a non-empty string` });
        }
        request.resolution = scene.resolution;
      }
      requests.push(request);
    }

    const scenes: SceneRecord[] = [];
    for (const request of requests) {
      let record: JobRecord;
      try {
        record = await submitJob(providerId, apiKey, request);
      } catch (err) {
        // A transport failure costs this scene only: it is failed (and can be regenerated later).
        const job: Job = { provider: providerId, jobId: "", status: "failed", error: errorMessage(err) };
        record = { job, apiKey, providerId };
      }
      const scene: SceneRecord = { id: randomUUID(), request, record, costPolls: 0 };
      storeJob(scene.id, record);
      scenes.push(scene);
    }

    const id = randomUUID();
    batches.set(id, { providerId, apiKey, scenes, revision: 0 });
    while (batches.size > maxBatches) {
      const oldest = batches.entries().next().value;
      if (oldest === undefined) {
        break;
      }
      for (const scene of oldest[1].scenes) {
        abandonJob(scene.record);
        jobs.delete(scene.id);
      }
      batches.delete(oldest[0]);
    }
    sendJson(res, 201, { id, scenes: scenes.map((scene) => sceneView(scene, false)) });
  }

  /** `GET /batches/{id}`: refresh the scenes that can still change, then report all of them. */
  async function batchStatus(id: string, res: http.ServerResponse): Promise<void> {
    const batch = batches.get(id);
    if (!batch) {
      return sendJson(res, 404, { error: "unknown batch" });
    }
    const reportsCost = providers[batch.providerId](batch.apiKey).capabilities.reportsCost;
    const due = batch.scenes.filter((scene) => {
      const { job } = scene.record;
      if (!isTerminal(job.status)) {
        return true;
      }
      // A finished scene is asked again only while its cost is unsettled, and only a few times.
      const awaitsCost =
        job.status === "succeeded" && job.costUsd === undefined && reportsCost && scene.costPolls < MAX_COST_POLLS;
      if (awaitsCost) {
        scene.costPolls += 1;
      }
      return awaitsCost;
    });
    // Every due scene is polled even when one poll fails; the first failure is the answer then.
    // Cloud scenes are asked side by side; local ones in turn — one machine, one job at a time.
    const polls = localProviders.has(batch.providerId)
      ? await settleInTurn(due.map((scene) => () => refreshJob(scene.record)))
      : await Promise.allSettled(due.map((scene) => refreshJob(scene.record)));
    for (const poll of polls) {
      if (poll.status === "rejected") {
        return sendJson(res, 502, { error: redact(errorMessage(poll.reason), batch.apiKey) });
      }
    }
    const statuses = batch.scenes.map((scene) => scene.record.job.status);
    sendJson(res, 200, {
      id,
      // `failed` = no scene succeeded (a batch whose scenes were all deleted counts as that too).
      status: !statuses.every(isTerminal) ? "running" : statuses.includes("succeeded") ? "done" : "failed",
      scenes: batch.scenes.map((scene) => sceneView(scene, true)),
      stitched: batch.stitched !== undefined,
    });
  }

  /** `POST /batches/{id}/stitch`: download the finished clips and concatenate them. */
  async function stitch(id: string, res: http.ServerResponse): Promise<void> {
    const batch = batches.get(id);
    if (!batch) {
      return sendJson(res, 404, { error: "unknown batch" });
    }
    if (!batch.scenes.every((scene) => isTerminal(scene.record.job.status))) {
      return sendJson(res, 409, { error: "not ready: scenes are still generating" });
    }
    const finished = batch.scenes.filter((scene) => scene.record.job.status === "succeeded");
    if (finished.length === 0) {
      return sendJson(res, 409, { error: "nothing to stitch: no scene succeeded" });
    }
    const { revision } = batch;

    const clips: Uint8Array[] = [];
    try {
      const provider = providers[batch.providerId](batch.apiKey);
      for (const scene of finished) {
        clips.push(await provider.fetch(scene.record.job));
      }
    } catch (err) {
      return sendJson(res, 502, { error: redact(errorMessage(err), batch.apiKey) });
    }

    let bytes: Uint8Array;
    let workDir: string | undefined;
    try {
      workDir = await mkdtemp(join(os.tmpdir(), "vivid-stitch-"));
      bytes = await stitchClips(clips, workDir, opts.ffmpeg);
    } catch (err) {
      if (err instanceof FfmpegMissingError) {
        return sendJson(res, 501, { error: err.message });
      }
      return sendJson(res, 502, { error: redact(errorMessage(err, "stitching failed"), batch.apiKey) });
    } finally {
      if (workDir !== undefined) {
        await rm(workDir, { recursive: true, force: true }).catch(() => {});
      }
    }

    // A scene replaced or removed (or the batch evicted) meanwhile: this cut is already stale.
    if (batch.revision !== revision || batches.get(id) !== batch) {
      return sendJson(res, 409, { error: "the batch changed while stitching — stitch again" });
    }
    batch.stitched = bytes;
    sendJson(res, 200, { ok: true, scenes: finished.length, bytes: bytes.byteLength });
  }

  function batchVideo(id: string, res: http.ServerResponse, download: boolean): void {
    const batch = batches.get(id);
    if (!batch) {
      return sendJson(res, 404, { error: "unknown batch" });
    }
    if (!batch.stitched) {
      return sendJson(res, 409, { error: "not stitched" });
    }
    // `id` is one of our own UUIDs here (the lookup above matched), so it is header-safe.
    const extra = download ? { "Content-Disposition": `attachment; filename="vivid-batch-${id}.mp4"` } : {};
    send(res, 200, "video/mp4", batch.stitched, extra);
  }

  /** `POST /batches/{id}/scenes/{sceneId}`: generate the scene again, optionally with a new prompt. */
  async function regenerateScene(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    batchId: string,
    sceneId: string,
  ): Promise<void> {
    const batch = batches.get(batchId);
    if (!batch) {
      return sendJson(res, 404, { error: "unknown batch" });
    }
    const scene = batch.scenes.find((candidate) => candidate.id === sceneId);
    if (!scene) {
      return sendJson(res, 404, { error: "unknown scene" });
    }
    const input = await readJsonObject(req, res, true);
    if (!input) {
      return;
    }
    const prompt = input.prompt === undefined ? scene.request.prompt : input.prompt;
    if (!isNonEmptyString(prompt)) {
      return sendJson(res, 400, { error: "prompt must be a non-empty string" });
    }
    const request: VideoRequest = { ...scene.request, prompt };

    let record: JobRecord;
    try {
      record = await submitJob(batch.providerId, batch.apiKey, request);
    } catch (err) {
      // Nothing was replaced: the scene keeps its job and the batch its stitched video.
      return sendJson(res, 502, { error: redact(errorMessage(err), batch.apiKey) });
    }
    if (batches.get(batchId) !== batch || !batch.scenes.includes(scene)) {
      return sendJson(res, 404, { error: "unknown scene" }); // deleted or evicted while submitting
    }
    abandonJob(scene.record); // the job being replaced, if it had not finished
    scene.request = request;
    scene.record = record;
    scene.costPolls = 0;
    storeJob(scene.id, record);
    invalidateStitch(batch);
    sendJson(res, 200, sceneView(scene, false));
  }

  function deleteScene(res: http.ServerResponse, batchId: string, sceneId: string): void {
    const batch = batches.get(batchId);
    if (!batch) {
      return sendJson(res, 404, { error: "unknown batch" });
    }
    const index = batch.scenes.findIndex((candidate) => candidate.id === sceneId);
    if (index === -1) {
      return sendJson(res, 404, { error: "unknown scene" });
    }
    abandonJob(batch.scenes[index].record);
    batch.scenes.splice(index, 1);
    jobs.delete(sceneId);
    invalidateStitch(batch);
    sendJson(res, 200, { ok: true });
  }

  async function route(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    method: string,
    path: string,
    query: string,
  ): Promise<void> {
    if (method === "OPTIONS") {
      res.writeHead(204).end();
      return;
    }
    const jobMatch = JOB_PATH.exec(path);
    const batchMatch = BATCH_PATH.exec(path);
    const sceneMatch = SCENE_PATH.exec(path);
    const allowed =
      path === "/generate" || path === "/split" || path === "/batches"
        ? ["POST"]
        : path === "/" || path === "/health" || jobMatch
          ? ["GET"]
          : batchMatch
            ? [batchMatch[2] === "stitch" ? "POST" : "GET"]
            : sceneMatch
              ? ["POST", "DELETE"]
              : undefined;
    if (allowed === undefined) {
      return sendJson(res, 404, { error: "not found" });
    }
    if (!allowed.includes(method)) {
      res.setHeader("Allow", `${allowed.join(",")},OPTIONS`);
      return sendJson(res, 405, { error: "method not allowed" });
    }
    const download = new URLSearchParams(query).get("download") === "1";
    if (path === "/") {
      return send(res, 200, "text/html; charset=utf-8", TEST_PAGE);
    }
    if (path === "/health") {
      return sendJson(res, 200, { ok: true, providers: Object.keys(providers) });
    }
    if (path === "/generate") {
      return generate(req, res);
    }
    if (path === "/split") {
      return split(req, res);
    }
    if (path === "/batches") {
      return createBatch(req, res);
    }
    if (jobMatch) {
      if (!jobMatch[2]) {
        return status(jobMatch[1], res);
      }
      return video(jobMatch[1], res, download);
    }
    if (batchMatch) {
      if (batchMatch[2] === "stitch") {
        return stitch(batchMatch[1], res);
      }
      if (batchMatch[2] === "video") {
        return batchVideo(batchMatch[1], res, download);
      }
      return batchStatus(batchMatch[1], res);
    }
    if (sceneMatch) {
      if (method === "DELETE") {
        return deleteScene(res, sceneMatch[1], sceneMatch[2]);
      }
      return regenerateScene(req, res, sceneMatch[1], sceneMatch[2]);
    }
  }

  return http.createServer((req, res) => {
    const started = performance.now();
    const method = req.method ?? "GET";
    // Routing and the log line use the path alone; the query goes along for the routes that read it.
    const url = req.url ?? "/";
    const queryAt = url.indexOf("?");
    const path = queryAt === -1 ? url : url.slice(0, queryAt);
    const query = queryAt === -1 ? "" : url.slice(queryAt + 1);
    res.on("finish", () => {
      log(`${method} ${path} ${res.statusCode} ${Math.round(performance.now() - started)}ms`);
    });
    // A page on any other site must not drive this server with the user's keys: a request
    // that names a foreign origin is refused before routing, and gets no CORS headers.
    const { origin } = req.headers;
    if (origin !== undefined && !isAllowedOrigin(origin)) {
      req.resume(); // the body is not wanted; drain it so the client can read the answer
      return sendJson(res, 403, { error: "origin not allowed" });
    }
    for (const [name, value] of Object.entries(CORS_HEADERS)) {
      res.setHeader(name, value);
    }
    route(req, res, method, path, query).catch(() => {
      // Nothing from the failure goes to the client or the log: it may carry request data.
      if (res.headersSent || res.destroyed) {
        res.destroy();
      } else {
        sendJson(res, 500, { error: "internal error" });
      }
    });
  });
}

/**
 * Who may call from a browser: the extension (`chrome-extension://…`) and pages served from
 * this machine (`http://127.0.0.1` or `http://localhost`, any port).
 */
function isAllowedOrigin(origin: string): boolean {
  if (origin.startsWith("chrome-extension://")) {
    return true;
  }
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  return url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost");
}

/** The public shape of a job: no `raw`, no key. */
function jobView(id: string, record: JobRecord): Record<string, unknown> {
  const { job } = record;
  const view: Record<string, unknown> = { id, provider: record.providerId, status: job.status };
  if (job.videoUrl !== undefined) {
    view.videoUrl = job.videoUrl;
  }
  if (job.error !== undefined) {
    view.error = redact(job.error, record.apiKey);
  }
  if (job.costUsd !== undefined) {
    view.costUsd = job.costUsd;
  }
  return view;
}

/** The public shape of a batch scene; `full` adds what only a poll knows. No `raw`, no key. */
function sceneView(scene: SceneRecord, full: boolean): Record<string, unknown> {
  const { job, apiKey } = scene.record;
  const view: Record<string, unknown> = { id: scene.id, status: job.status };
  if (full && job.videoUrl !== undefined) {
    view.videoUrl = job.videoUrl;
  }
  if (job.error !== undefined) {
    view.error = redact(job.error, apiKey);
  }
  if (full && job.costUsd !== undefined) {
    view.costUsd = job.costUsd;
  }
  return view;
}

/** `Promise.allSettled` without the concurrency: each task starts when the one before it has settled. */
async function settleInTurn(tasks: (() => Promise<void>)[]): Promise<PromiseSettledResult<void>[]> {
  const results: PromiseSettledResult<void>[] = [];
  for (const task of tasks) {
    try {
      results.push({ status: "fulfilled", value: await task() });
    } catch (reason) {
      results.push({ status: "rejected", reason });
    }
  }
  return results;
}

/** Whatever was stitched no longer matches the scenes. */
function invalidateStitch(batch: BatchRecord): void {
  batch.stitched = undefined;
  batch.revision += 1;
}

function isTerminal(status: Job["status"]): boolean {
  return status === "succeeded" || status === "failed";
}

/**
 * Read the request body as a JSON object. Returns `undefined` after answering 413 or 400.
 * With `allowEmpty`, a request without a body counts as `{}`.
 */
async function readJsonObject(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  allowEmpty = false,
): Promise<Record<string, unknown> | undefined> {
  const body = await readBody(req);
  if (body === undefined) {
    sendJson(res, 413, { error: "request body too large (limit 1 MiB)" });
    return undefined;
  }
  if (allowEmpty && body.trim() === "") {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    sendJson(res, 400, { error: "malformed JSON" });
    return undefined;
  }
  const input = asRecord(parsed);
  if (!input) {
    sendJson(res, 400, { error: "body must be a JSON object" });
  }
  return input;
}

/**
 * Read the request body as text. Returns `undefined` when it exceeds the limit; the rest of
 * an oversized body is drained unbuffered so the client can still read the 413.
 */
async function readBody(req: http.IncomingMessage): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      chunks.length = 0;
    } else {
      chunks.push(chunk);
    }
  }
  return size > MAX_BODY_BYTES ? undefined : Buffer.concat(chunks).toString("utf8");
}

function send(
  res: http.ServerResponse,
  status: number,
  contentType: string,
  body: string | Uint8Array,
  extraHeaders: Record<string, string> = {},
): void {
  const bytes = typeof body === "string" ? Buffer.from(body, "utf8") : body;
  res.writeHead(status, { "Content-Type": contentType, "Content-Length": bytes.byteLength, ...extraHeaders });
  res.end(bytes);
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  send(res, status, "application/json; charset=utf-8", JSON.stringify(body));
}

/** Belt and braces: a key must not reach a response even if an error message quotes it. */
function redact(text: string, apiKey: string): string {
  return apiKey === "" ? text : text.split(apiKey).join("[redacted]");
}

function errorMessage(err: unknown, fallback = "provider request failed"): string {
  return err instanceof Error && err.message !== "" ? err.message : fallback;
}

/** The `llm` object of a request body, trimmed, or `undefined` after answering 400. */
function readLlm(input: Record<string, unknown>, res: http.ServerResponse): LlmConfig | undefined {
  const llm = asRecord(input.llm);
  if (!llm) {
    sendJson(res, 400, { error: "llm must be an object: { apiKey, baseUrl, model }" });
    return undefined;
  }
  for (const field of ["apiKey", "baseUrl", "model"]) {
    if (!isNonEmptyString(llm[field])) {
      sendJson(res, 400, { error: `llm.${field} must be a non-empty string` });
      return undefined;
    }
  }
  const baseUrl = (llm.baseUrl as string).trim();
  if (!isApiBaseUrl(baseUrl)) {
    sendJson(res, 400, { error: "llm.baseUrl must be an http:// or https:// URL without query or fragment" });
    return undefined;
  }
  return { apiKey: (llm.apiKey as string).trim(), baseUrl, model: (llm.model as string).trim() };
}

/** An API root that `/chat/completions` can be appended to: http(s), no query, no fragment. */
function isApiBaseUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (url.protocol === "http:" || url.protocol === "https:") && !value.includes("?") && !value.includes("#");
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
