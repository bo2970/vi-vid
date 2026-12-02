import { randomUUID } from "node:crypto";
import http from "node:http";

import { FalProvider, PikaProvider } from "../../../packages/providers/src/index.ts";
import type { Job, VideoProvider, VideoRequest } from "../../../packages/providers/src/index.ts";
import { TEST_PAGE } from "./testpage.ts";

/** Builds an adapter that works with the caller's own API key (BYOK). */
export type ProviderFactory = (apiKey: string) => VideoProvider;

export interface ServerOptions {
  /** Provider id → adapter factory. Default: the fal and pika adapters. */
  providers?: Record<string, ProviderFactory>;
  /** Jobs kept in memory; the oldest is evicted (with its key) on overflow. Default 100. */
  maxJobs?: number;
  /** Sink for request log lines (`METHOD path status ms`). Default `console.log`. */
  log?: (line: string) => void;
}

/** What the server remembers about one generation. Memory only: the key is needed to poll. */
interface JobRecord {
  job: Job;
  apiKey: string;
  providerId: string;
}

const DEFAULT_PROVIDERS: Record<string, ProviderFactory> = {
  fal: (apiKey) => new FalProvider({ apiKey }),
  pika: (apiKey) => new PikaProvider({ apiKey }),
};

const MAX_BODY_BYTES = 1024 * 1024;

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

const JOB_PATH = /^\/jobs\/([^/]+)(\/video)?$/;

/**
 * The local generation API: a browser hands over its own provider key per request and the
 * server drives the adapters with it. Nothing listens until the caller calls `.listen()`.
 *
 * API keys live only in the in-memory job records. They are never logged, never persisted
 * and never sent back.
 */
export function createServer(opts: ServerOptions = {}): http.Server {
  const providers = opts.providers ?? DEFAULT_PROVIDERS;
  const maxJobs = Math.max(1, opts.maxJobs ?? 100);
  const log = opts.log ?? ((line: string) => console.log(line));
  /** Insertion-ordered, so the first entry is the oldest job. */
  const jobs = new Map<string, JobRecord>();

  async function generate(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = await readBody(req);
    if (body === undefined) {
      return sendJson(res, 413, { error: "request body too large (limit 1 MiB)" });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return sendJson(res, 400, { error: "malformed JSON" });
    }
    const input = asRecord(parsed);
    if (!input) {
      return sendJson(res, 400, { error: "body must be a JSON object" });
    }
    const providerId = input.provider;
    if (typeof providerId !== "string" || !Object.hasOwn(providers, providerId)) {
      return sendJson(res, 400, { error: `unknown provider (expected one of: ${Object.keys(providers).join(", ")})` });
    }
    const apiKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
    if (apiKey === "") {
      return sendJson(res, 400, { error: "apiKey must be a non-empty string" });
    }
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

    let job: Job;
    try {
      job = await providers[providerId](apiKey).submit(request as unknown as VideoRequest);
    } catch (err) {
      return sendJson(res, 502, { error: redact(errorMessage(err), apiKey) });
    }

    const id = randomUUID();
    const record: JobRecord = { job, apiKey, providerId };
    jobs.set(id, record);
    while (jobs.size > maxJobs) {
      const oldest = jobs.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      jobs.delete(oldest);
    }
    const { costUsd: _costUsd, ...view } = jobView(id, record);
    sendJson(res, 201, view);
  }

  async function status(id: string, res: http.ServerResponse): Promise<void> {
    const record = jobs.get(id);
    if (!record) {
      return sendJson(res, 404, { error: "unknown job" });
    }
    // Terminal jobs are polled too: pika settles the cost after the clip is done. The one
    // exception is a job the provider rejected at submit without an id: there is nothing to ask.
    const pollable = !(record.job.status === "failed" && record.job.jobId === "");
    if (pollable) {
      try {
        record.job = await providers[record.providerId](record.apiKey).poll(record.job);
      } catch (err) {
        return sendJson(res, 502, { error: redact(errorMessage(err), record.apiKey) });
      }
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
    const allowed = path === "/generate" ? "POST" : path === "/" || path === "/health" || jobMatch ? "GET" : undefined;
    if (allowed === undefined) {
      return sendJson(res, 404, { error: "not found" });
    }
    if (method !== allowed) {
      res.setHeader("Allow", `${allowed},OPTIONS`);
      return sendJson(res, 405, { error: "method not allowed" });
    }
    if (path === "/") {
      return send(res, 200, "text/html; charset=utf-8", TEST_PAGE);
    }
    if (path === "/health") {
      return sendJson(res, 200, { ok: true, providers: Object.keys(providers) });
    }
    if (path === "/generate") {
      return generate(req, res);
    }
    if (jobMatch) {
      if (!jobMatch[2]) {
        return status(jobMatch[1], res);
      }
      return video(jobMatch[1], res, new URLSearchParams(query).get("download") === "1");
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
    for (const [name, value] of Object.entries(CORS_HEADERS)) {
      res.setHeader(name, value);
    }
    res.on("finish", () => {
      log(`${method} ${path} ${res.statusCode} ${Math.round(performance.now() - started)}ms`);
    });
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

function errorMessage(err: unknown): string {
  return err instanceof Error && err.message !== "" ? err.message : "provider request failed";
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
