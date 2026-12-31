import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import type { TestContext } from "node:test";

// Hermetic by construction: in this file a request that would leave this machine fails before
// it is made. (This process runs this file only; the adapter picks `fetch` up when it is built.)
const loopbackFetch = globalThis.fetch;
const LEFT_THE_MACHINE: string[] = [];
globalThis.fetch = (input, init) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  if (url.hostname !== "127.0.0.1") {
    LEFT_THE_MACHINE.push(url.origin);
    return Promise.reject(new Error("a test tried to call a host that is not this machine"));
  }
  return loopbackFetch(input, init);
};

import {
  HIGGSFIELD_MCP_BATCH_MAX,
  HIGGSFIELD_MCP_DEFAULTS,
  HIGGSFIELD_MCP_MAX_IMAGE_BYTES,
  HIGGSFIELD_MCP_MODEL,
  HIGGSFIELD_MCP_PROTOCOL_VERSION,
  HiggsfieldMcpProvider,
} from "../src/index.ts";
import type { HiggsfieldMcpOptions, Job, VideoProvider, VideoRequest } from "../src/index.ts";

// Made up for these tests: nothing here was ever issued by anyone.
const TOKEN = "at-SECRET-hfmcp-3e91c7";
const TOKEN_2 = "at-SECRET-hfmcp-refreshed-a04d";
const REQUEST: VideoRequest = { model: HIGGSFIELD_MCP_MODEL, prompt: "a cat walks in" };

interface Seen {
  method: string;
  headers: http.IncomingHttpHeaders;
  body: any;
}

type ToolResult = Record<string, unknown>;

interface FakeOptions {
  /** What `generate_video` answers (a `tools/call` result). */
  generate?: (args: any) => ToolResult;
  /** What `jobs_wait` answers. Default: the one job asked about, in the state of `fake.job`. */
  wait?: (args: any) => ToolResult;
  /** Answer a request yourself; return `true` when you did. */
  intercept?: (seen: Seen, res: http.ServerResponse, req: http.IncomingMessage) => boolean;
  /** Answer `tools/call` as an event stream instead of JSON. */
  sse?: boolean;
}

interface FakeMcp {
  url: string;
  requests: Seen[];
  /** The state `jobs_wait` reports for the job; a test changes it as Higgsfield would. */
  job: Record<string, unknown>;
  allTerminal: boolean | undefined;
  /** The JSON-RPC messages received, by method. */
  rpc(method: string): Seen[];
  /** The `arguments` of every `tools/call` for `name`. */
  calls(name: string): any[];
}

/** A tool result as Higgsfield's server sends one: the output as `structuredContent`, and the same as text. */
function structured(output: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(output) }], structuredContent: output };
}

const GENERATED = { results: [{ id: "gen-1", status: "queued", params: { model: "auto" }, results: [] }], cost: 12, adjustments: [], request_id: "req-9" };

function json(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "Content-Type": "application/json", ...headers }).end(JSON.stringify(body));
}

/** A streamable-HTTP MCP server on loopback with the two tools the adapter calls. Sessions are `session-1`, `session-2`, … */
async function fakeMcp(t: TestContext, options: FakeOptions = {}): Promise<FakeMcp> {
  const requests: Seen[] = [];
  let sessions = 0;
  const fake: FakeMcp = {
    url: "",
    requests,
    job: { status: "queued" },
    allTerminal: false,
    rpc: (method) => requests.filter((request) => request.body?.method === method),
    calls: (name) => requests.filter((request) => request.body?.method === "tools/call" && request.body.params.name === name).map((request) => request.body.params.arguments),
  };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const seen: Seen = { method: req.method ?? "", headers: req.headers, body: text === "" ? undefined : JSON.parse(text) };
      assert.equal(req.url, "/mcp");
      requests.push(seen);
      if (options.intercept?.(seen, res, req)) {
        return;
      }
      const { id, method, params } = seen.body ?? {};
      if (method === "initialize") {
        sessions += 1;
        return json(res, 200, { jsonrpc: "2.0", id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "higgsfield", version: "1" } } }, { "Mcp-Session-Id": `session-${sessions}` });
      }
      if (method === "notifications/initialized") {
        return void res.writeHead(202).end();
      }
      if (method === "tools/call") {
        let result: ToolResult;
        if (params.name === "generate_video") {
          result = (options.generate ?? (() => structured(GENERATED)))(params.arguments);
        } else if (params.name === "jobs_wait") {
          const asked = params.arguments.jobs[0];
          result = (options.wait ?? (() => structured({ jobs: [{ index: asked.index, job_id: asked.job_id, type: "video", ...fake.job }], all_terminal: fake.allTerminal, timed_out: true, aborted: false })))(params.arguments);
        } else {
          return json(res, 200, { jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown tool: ${params.name}` } });
        }
        if (options.sse) {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          // A notification of the server's own comes first; CRLF line ends; the stream is left open afterwards.
          res.write(`event: message\r\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } })}\r\n\r\n`);
          res.write(`event: message\r\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result })}\r\n\r\n`);
          return;
        }
        return json(res, 200, { jsonrpc: "2.0", id, result });
      }
      json(res, 200, { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  return fake;
}

function provider(fake: FakeMcp, extra: Partial<HiggsfieldMcpOptions> = {}): HiggsfieldMcpProvider {
  return new HiggsfieldMcpProvider({ url: fake.url, accessToken: TOKEN, ...extra });
}

/** A job as `submit()` leaves it, without a submit. */
function queued(jobId = "gen-1"): Job {
  return { provider: "higgsfield-mcp", jobId, status: "queued", raw: { wait: { index: 0, job_id: jobId } } };
}

/** A media host on loopback: serves `bytes` for any path, and remembers who asked. */
async function mediaHost(t: TestContext, answer: (path: string, res: http.ServerResponse) => void) {
  const requests: { path: string; headers: http.IncomingHttpHeaders }[] = [];
  const server = http.createServer((req, res) => {
    requests.push({ path: req.url ?? "", headers: req.headers });
    answer(req.url ?? "", res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

test("higgsfield-mcp implements the provider contract: text-to-video, no image input, no cost — and needs a URL and a token to exist", () => {
  const adapter: VideoProvider = new HiggsfieldMcpProvider({ url: "http://127.0.0.1:1/mcp", accessToken: TOKEN });
  assert.equal(adapter.id, "higgsfield-mcp");
  assert.deepEqual(adapter.capabilities, { textToVideo: true, imageToVideo: false, reportsCost: false });
  assert.equal(HIGGSFIELD_MCP_MODEL, "auto");
  assert.deepEqual(HIGGSFIELD_MCP_DEFAULTS, { durationSec: 5, aspectRatio: "16:9" });

  // No default endpoint and no environment fallback: nothing can be called, or spent, by accident.
  assert.throws(() => new HiggsfieldMcpProvider({ accessToken: TOKEN } as HiggsfieldMcpOptions), /url must be the http:\/\/ or https:\/\/ URL of the MCP endpoint/);
  assert.throws(() => new HiggsfieldMcpProvider({ url: "ftp://mcp.example/mcp", accessToken: TOKEN }), /url must be/);
  for (const accessToken of [undefined, "", 42]) {
    assert.throws(
      () => new HiggsfieldMcpProvider({ url: "http://127.0.0.1:1/mcp", accessToken } as HiggsfieldMcpOptions),
      (err: Error) => /accessToken is missing/.test(err.message) && !err.message.includes(TOKEN),
    );
  }
});

test("submit: initialize, notifications/initialized, then tools/call generate_video with the mapped params — the bearer on every request", async (t) => {
  const fake = await fakeMcp(t);
  const adapter = provider(fake);
  const job = await adapter.submit({ model: "auto", prompt: "a cat walks in", durationSec: 5, resolution: "1080p", generateAudio: true, seed: 7 });

  // What went out, in order: JSON-RPC 2.0 over POST.
  assert.deepEqual(
    fake.requests.map((request) => request.body),
    [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: HIGGSFIELD_MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "vivid", version: "0.0.0" } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        // Exactly these four: the tool has no resolution, audio or seed field, and none is sent.
        params: { name: "generate_video", arguments: { params: { model: "auto", prompt: "a cat walks in", duration: 5, aspect_ratio: "16:9" } } },
      },
    ],
  );
  for (const request of fake.requests) {
    assert.equal(request.method, "POST");
    assert.equal(request.headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(request.headers["content-type"], "application/json");
    assert.equal(request.headers.accept, "application/json, text/event-stream");
  }
  // The session and the revision the server answered with go on everything after `initialize`.
  assert.deepEqual(fake.requests.map((request) => request.headers["mcp-session-id"]), [undefined, "session-1", "session-1"]);
  assert.deepEqual(fake.requests.map((request) => request.headers["mcp-protocol-version"]), [undefined, "2025-03-26", "2025-03-26"]);

  // The job: its id is results[0].id; queued until a poll says otherwise; no cost (the tool quotes credits, not USD).
  assert.deepEqual(job, {
    provider: "higgsfield-mcp",
    jobId: "gen-1",
    status: "queued",
    raw: { wait: { index: 0, job_id: "gen-1" }, submit: { model: "auto", prompt: "a cat walks in", duration: 5, aspect_ratio: "16:9" }, generate: GENERATED },
  });
  assert.equal(Object.hasOwn(job, "costUsd"), false);
  assert.equal(JSON.stringify(job).includes(TOKEN), false, "the token is not part of the job");

  // The session is kept: the next call is one request, not three.
  await adapter.poll(job);
  assert.equal(fake.rpc("initialize").length, 1);
  assert.equal(fake.requests.length, 4);
  assert.equal(fake.requests[3].headers["mcp-session-id"], "session-1");
  assert.equal(fake.requests[3].body.id, 3);
});

test("submit mapping: the defaults, a whole number of seconds, providerOptions last — and what the tool cannot take is refused before anything is sent", async (t) => {
  const fake = await fakeMcp(t);
  const adapter = provider(fake);

  await adapter.submit(REQUEST);
  await adapter.submit({ ...REQUEST, model: " kling-3.0 ", durationSec: 7.6, aspectRatio: "9:16" });
  await adapter.submit({ ...REQUEST, durationSec: 0.2 });
  await adapter.submit({ ...REQUEST, providerOptions: { duration: 12, aspect_ratio: undefined, camera: "dolly in" } });
  assert.deepEqual(fake.calls("generate_video"), [
    { params: { model: "auto", prompt: "a cat walks in", duration: 5, aspect_ratio: "16:9" } },
    { params: { model: "kling-3.0", prompt: "a cat walks in", duration: 8, aspect_ratio: "9:16" } },
    { params: { model: "auto", prompt: "a cat walks in", duration: 1, aspect_ratio: "16:9" } },
    { params: { model: "auto", prompt: "a cat walks in", duration: 12, camera: "dolly in" } },
  ]);

  const before = fake.requests.length;
  const refused: [VideoRequest, RegExp][] = [
    [{ ...REQUEST, model: " " }, /model must be a non-empty string/],
    [{ ...REQUEST, prompt: " \n" }, /prompt must be a non-empty string/],
    [{ ...REQUEST, imageUrl: "https://img.example.test/a.png" }, /text-to-video only — imageUrl is not supported/],
    [{ ...REQUEST, durationSec: 0 }, /duration must be a positive number of seconds \(got 0\)/],
    [{ ...REQUEST, durationSec: -3 }, /duration must be a positive number/],
    [{ ...REQUEST, durationSec: Number.NaN }, /duration must be a positive number/],
    [{ ...REQUEST, durationSec: "5" as unknown as number }, /duration must be a positive number/],
  ];
  for (const [request, expected] of refused) {
    await assert.rejects(adapter.submit(request), expected);
  }
  assert.equal(fake.requests.length, before, "a refused request costs nothing: it never left");
});

test("the job id is results[0].id; poll asks jobs_wait with the tool's wait_args for that job — and builds them when the tool gave none", async (t) => {
  const cases: [string, unknown, { index: number; job_id: string }][] = [
    ["no wait_args", undefined, { index: 0, job_id: "gen-1" }],
    ["wait_args for the job", { jobs: [{ index: 0, job_id: "gen-1" }], timeout_seconds: 15 }, { index: 0, job_id: "gen-1" }],
    ["wait_args with another id and index", { jobs: [{ index: 3, job_id: "wait-77" }] }, { index: 3, job_id: "wait-77" }],
    ["wait_args for several jobs", { jobs: [{ index: 0, job_id: "other" }, { index: 1, job_id: "gen-1" }] }, { index: 1, job_id: "gen-1" }],
    ["wait_args that are not usable", { jobs: [{ index: 0 }, "x", null] }, { index: 0, job_id: "gen-1" }],
    ["wait_args of another shape", "gen-1", { index: 0, job_id: "gen-1" }],
  ];
  for (const [name, waitArgs, wait] of cases) {
    const fake = await fakeMcp(t, { generate: () => structured({ ...GENERATED, results: [{ id: "gen-1", status: "queued" }, { id: "gen-2", status: "queued" }], wait_args: waitArgs }) });
    const adapter = provider(fake);
    const job = await adapter.submit(REQUEST);
    assert.equal(job.jobId, "gen-1", name);
    assert.deepEqual((job.raw as { wait: unknown }).wait, wait, name);

    const polled = await adapter.poll(job);
    // One job, and no waiting: `timeout_seconds: 0` reports and returns.
    assert.deepEqual(fake.calls("jobs_wait"), [{ jobs: [wait], timeout_seconds: 0 }], name);
    assert.equal(polled.status, "queued", name);
    assert.equal(polled.jobId, "gen-1", name);
  }

  // A job that carries nothing but its id (its `raw` was not kept) is asked about by that id.
  const fake = await fakeMcp(t);
  const bare = await provider(fake).poll({ provider: "higgsfield-mcp", jobId: "gen-5", status: "queued" });
  assert.deepEqual(fake.calls("jobs_wait"), [{ jobs: [{ index: 0, job_id: "gen-5" }], timeout_seconds: 0 }]);
  assert.equal(bare.status, "queued");
  await assert.rejects(provider(fake).poll({ provider: "higgsfield-mcp", jobId: "", status: "queued" }), /this job has no id to ask about/);
});

test("a tool answer is read from structuredContent, or from a text block that is JSON — as JSON or over an event stream", async (t) => {
  const asText = (output: unknown): ToolResult => ({ content: [{ type: "text", text: "Started." }, { type: "text", text: JSON.stringify(output) }] });
  for (const [name, options] of [
    ["structuredContent, JSON", {}],
    ["structuredContent, event stream", { sse: true }],
    ["text only, JSON", { generate: () => asText(GENERATED), wait: (args: any) => asText({ jobs: [{ ...args.jobs[0], status: "completed", result_url: "https://cdn.example.test/clip.mp4" }], all_terminal: true }) }],
    ["text only, event stream", { sse: true, generate: () => asText(GENERATED), wait: (args: any) => asText({ jobs: [{ ...args.jobs[0], status: "completed", result_url: "https://cdn.example.test/clip.mp4" }], all_terminal: true }) }],
  ] as [string, FakeOptions][]) {
    const fake = await fakeMcp(t, options);
    fake.job = { status: "completed", result_url: "https://cdn.example.test/clip.mp4" };
    const adapter = provider(fake);
    const job = await adapter.submit(REQUEST);
    assert.equal(job.jobId, "gen-1", name);
    const done = await adapter.poll(job);
    assert.equal(done.status, "succeeded", name);
    assert.equal(done.videoUrl, "https://cdn.example.test/clip.mp4", name);
  }
});

test("poll: every status of jobs_wait — waiting, working, done, and each way of ending badly is a failed job, not a throw", async (t) => {
  const fake = await fakeMcp(t);
  const adapter = provider(fake);
  const job = queued();
  const URL_OK = "https://cdn.example.test/v/gen-1.mp4";

  const cases: [Record<string, unknown>, Partial<Job>][] = [
    [{ status: "pending" }, { status: "queued" }],
    [{ status: "waiting" }, { status: "queued" }],
    [{ status: "queued" }, { status: "queued" }],
    [{ status: "dna" }, { status: "running" }],
    [{ status: "script" }, { status: "running" }],
    [{ status: "visuals" }, { status: "running" }],
    [{ status: "vision" }, { status: "running" }],
    [{ status: "flow" }, { status: "running" }],
    [{ status: "ip_detect" }, { status: "running" }],
    [{ status: "completed", result_url: URL_OK, file_name: "gen-1.mp4" }, { status: "succeeded", videoUrl: URL_OK }],
    [{ status: "failed", error: "The model ran out of time" }, { status: "failed", error: "The model ran out of time" }],
    [{ status: "failed", error: { message: "Insufficient credits", code: 402 } }, { status: "failed", error: "Insufficient credits" }],
    [{ status: "failed" }, { status: "failed", error: "generation failed (Higgsfield gave no reason)" }],
    [{ status: "failed", error: null }, { status: "failed", error: "generation failed (Higgsfield gave no reason)" }],
    [{ status: "nsfw" }, { status: "failed", error: "rejected by Higgsfield's content moderation (nsfw)" }],
    [{ status: "nsfw", error: "explicit content" }, { status: "failed", error: "rejected by Higgsfield's content moderation (nsfw): explicit content" }],
    [{ status: "ip_detected" }, { status: "failed", error: "rejected by Higgsfield: protected intellectual property was detected (ip_detected)" }],
    [{ status: "ip_detected", error: "a known character" }, { status: "failed", error: "rejected by Higgsfield: protected intellectual property was detected (ip_detected): a known character" }],
    [{ status: "canceled" }, { status: "failed", error: "canceled at Higgsfield" }],
    // Done, but with nothing this server may download: a failed job that says so.
    [{ status: "completed" }, { status: "failed", error: "completed without a video URL" }],
    [{ status: "completed", result_url: "" }, { status: "failed", error: "completed without a video URL" }],
    [{ status: "completed", result_url: "http://cdn.example.test/v.mp4" }, { status: "failed", error: "completed, but its video URL is not one that may be downloaded (https only)" }],
    [{ status: "completed", result_url: "file:///etc/passwd" }, { status: "failed", error: "completed, but its video URL is not one that may be downloaded (https only)" }],
    [{ status: "completed", result_url: "http://169.254.169.254/latest/meta-data" }, { status: "failed", error: "completed, but its video URL is not one that may be downloaded (https only)" }],
  ];
  for (const [state, expected] of cases) {
    fake.job = state;
    fake.allTerminal = !["queued", "running"].includes(expected.status as string);
    const polled = await adapter.poll(job);
    const { raw, ...rest } = polled;
    assert.deepEqual(rest, { provider: "higgsfield-mcp", jobId: "gen-1", ...expected }, JSON.stringify(state));
    // The handle is kept, with what was last seen: the job can be polled again.
    assert.deepEqual((raw as { wait: unknown }).wait, { index: 0, job_id: "gen-1" });
    assert.equal((raw as { status: { status: string } }).status.status, state.status);
  }
  assert.equal(fake.calls("jobs_wait").length, cases.length, "exactly one jobs_wait per poll");
  for (const args of fake.calls("jobs_wait")) {
    assert.deepEqual(args, { jobs: [{ index: 0, job_id: "gen-1" }], timeout_seconds: 0 });
  }

  // lookup_failed says nothing about the job: asking failed. A throw, and the job is as it was.
  fake.job = { status: "lookup_failed", error: "backend unavailable" };
  await assert.rejects(adapter.poll(job), /^Error: higgsfield-mcp: jobs_wait could not look up job gen-1 \(lookup_failed\): backend unavailable$/);
  assert.equal(job.status, "queued");

  // A stage without a name here: still running while the tool says the job has not ended — otherwise nobody knows how it ended.
  fake.job = { status: "upscale" };
  fake.allTerminal = false;
  assert.equal((await adapter.poll(job)).status, "running");
  for (const allTerminal of [true, undefined]) {
    fake.allTerminal = allTerminal;
    await assert.rejects(adapter.poll(job), /^Error: higgsfield-mcp: unexpected status "upscale" for job gen-1$/);
  }
  fake.job = {};
  fake.allTerminal = false;
  await assert.rejects(adapter.poll(job), /unexpected status undefined for job gen-1/);

  // A job that has ended is final: returned as it is, without another call.
  const before = fake.requests.length;
  const done: Job = { ...job, status: "succeeded", videoUrl: URL_OK };
  assert.equal(await adapter.poll(done), done);
  const failed: Job = { provider: "higgsfield-mcp", jobId: "", status: "failed", error: "refused" };
  assert.equal(await adapter.poll(failed), failed);
  assert.equal(fake.requests.length, before);
});

test("poll: jobs_wait that fails, or does not report the job, is a throw — never a made-up status", async (t) => {
  const answers: ToolResult[] = [
    { isError: true, content: [{ type: "text", text: "jobs_wait: rate limited" }] },
    { content: [{ type: "text", text: "nothing to see" }] },
    structured({ jobs: [], all_terminal: true }),
    structured({ jobs: [{ index: 0, job_id: "someone-else", status: "completed" }, { index: 1, job_id: "another", status: "failed" }] }),
  ];
  const fake = await fakeMcp(t, { wait: () => answers.shift() as ToolResult });
  const adapter = provider(fake);
  await assert.rejects(adapter.poll(queued()), /^Error: higgsfield-mcp: jobs_wait failed for job gen-1: jobs_wait: rate limited$/);
  await assert.rejects(adapter.poll(queued()), /^Error: higgsfield-mcp: jobs_wait failed for job gen-1: nothing to see$/);
  await assert.rejects(adapter.poll(queued()), /jobs_wait did not report job gen-1/);
  await assert.rejects(adapter.poll(queued()), /jobs_wait did not report job gen-1/);
});

test("submit: a call the tool refused is a failed job with its reason; an answer without a job id is a throw", async (t) => {
  const answers: ToolResult[] = [
    { isError: true, content: [{ type: "text", text: "Not enough credits to generate this video." }] },
    { isError: true, ...structured({ error: { message: "Prompt rejected by moderation" } }) },
    { isError: true },
    structured({ results: [], error: "No model is available for this request" }),
    structured({ results: [] }),
    structured({ results: [{ status: "queued" }] }),
    { content: [{ type: "text", text: "Your video is on its way!" }] },
  ];
  const fake = await fakeMcp(t, { generate: () => answers.shift() as ToolResult });
  const adapter = provider(fake);

  for (const error of [
    "Not enough credits to generate this video.",
    "Prompt rejected by moderation",
    "generate_video was refused (Higgsfield gave no reason)",
    "No model is available for this request",
  ]) {
    const job = await adapter.submit(REQUEST);
    // No id: there is nothing to poll, and the server does not try.
    assert.deepEqual({ provider: job.provider, jobId: job.jobId, status: job.status, error: job.error }, { provider: "higgsfield-mcp", jobId: "", status: "failed", error });
  }
  await assert.rejects(adapter.submit(REQUEST), /unexpected generate_video answer \(no results\[0\]\.id\): \{"results":\[\]\} — it may or may not have started a generation/);
  await assert.rejects(adapter.submit(REQUEST), /unexpected generate_video answer \(no results\[0\]\.id\)/);
  await assert.rejects(adapter.submit(REQUEST), /unexpected generate_video answer \(no results\[0\]\.id\): Your video is on its way!/);
  assert.equal(fake.calls("generate_video").length, 7, "one call per submit: nothing is repeated");
});

test("fetch: the clip is downloaded without the bearer — no header at all — and only over https or from the MCP host", async (t) => {
  const fake = await fakeMcp(t);
  const media = await mediaHost(t, (path, res) => {
    if (path === "/moved") {
      return void res.writeHead(302, { Location: "/clips/gen-1.mp4?sig=abc" }).end();
    }
    if (path === "/gone") {
      return void res.writeHead(404).end("no");
    }
    res.writeHead(200, { "Content-Type": "video/mp4" }).end(`CLIP:${path};`);
  });
  const adapter = provider(fake);
  const done = (videoUrl: string): Job => ({ ...queued(), status: "succeeded", videoUrl });

  // On loopback (the MCP endpoint's own host): the real fetch, so the headers are the ones on the wire.
  assert.equal(Buffer.from(await adapter.fetch(done(`${media.base}/clips/gen-1.mp4`))).toString(), "CLIP:/clips/gen-1.mp4;");
  assert.equal(Buffer.from(await adapter.fetch(done(`${media.base}/moved`))).toString(), "CLIP:/clips/gen-1.mp4?sig=abc;");
  assert.equal(media.requests.length, 3);
  for (const request of media.requests) {
    assert.equal(request.headers.authorization, undefined, request.path);
    assert.equal(JSON.stringify(request.headers).includes("SECRET"), false, request.path);
    assert.equal(request.headers["mcp-session-id"], undefined);
  }
  await assert.rejects(adapter.fetch(done(`${media.base}/gone`)), /higgsfield-mcp: GET http:\/\/127\.0\.0\.1:\d+\/gone → HTTP 404$/);
  assert.equal(fake.requests.length, 0, "a download asks the MCP server nothing");

  // Over https (a CDN): a fake fetch stands in, and sees exactly what the adapter passes.
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const hops: Record<string, Response> = {
    "https://cdn.example.test/v/gen-1.mp4": new Response("CDN-CLIP"),
    "https://cdn.example.test/a": new Response(null, { status: 302, headers: { Location: "https://media.example.test/b" } }),
    "https://media.example.test/b": new Response(null, { status: 307, headers: { Location: "/c" } }),
    "https://media.example.test/c": new Response("HOPPED"),
    "https://cdn.example.test/to-http": new Response(null, { status: 302, headers: { Location: "http://internal.example.test/secret" } }),
    "https://cdn.example.test/to-file": new Response(null, { status: 302, headers: { Location: "file:///etc/passwd" } }),
    "https://cdn.example.test/nowhere": new Response(null, { status: 302 }),
  };
  for (let hop = 0; hop < 5; hop += 1) {
    hops[`https://cdn.example.test/loop${hop}`] = new Response(null, { status: 302, headers: { Location: `https://cdn.example.test/loop${hop + 1}` } });
  }
  const cdn = provider(fake, {
    fetch: async (input, init) => {
      const url = String(input);
      calls.push({ url, init });
      return hops[url] ?? new Response("unscripted", { status: 599 });
    },
  });
  assert.equal(Buffer.from(await cdn.fetch(done("https://cdn.example.test/v/gen-1.mp4"))).toString(), "CDN-CLIP");
  assert.equal(Buffer.from(await cdn.fetch(done("https://cdn.example.test/a"))).toString(), "HOPPED");
  await assert.rejects(cdn.fetch(done("https://cdn.example.test/to-http")), /a redirect that is not followed \(https only, at most 3\)/);
  await assert.rejects(cdn.fetch(done("https://cdn.example.test/to-file")), /a redirect that is not followed/);
  await assert.rejects(cdn.fetch(done("https://cdn.example.test/nowhere")), /a redirect that is not followed/);
  await assert.rejects(cdn.fetch(done("https://cdn.example.test/loop0")), /a redirect that is not followed \(https only, at most 3\)/);
  assert.deepEqual(calls.map((call) => call.url).slice(0, 4), ["https://cdn.example.test/v/gen-1.mp4", "https://cdn.example.test/a", "https://media.example.test/b", "https://media.example.test/c"]);
  assert.equal(calls.some((call) => /internal|file:|loop4/.test(call.url)), false, "a refused redirect is never requested");
  for (const call of calls) {
    // Redirects are taken by hand, and nothing rides along: no headers object at all.
    assert.deepEqual(call.init, { method: "GET", redirect: "manual" }, call.url);
  }

  // What may not be downloaded is refused before any request; so is a job that has not finished.
  const before = calls.length;
  for (const videoUrl of ["http://cdn.example.test/v.mp4", "file:///etc/passwd", "http://169.254.169.254/x", "not a url"]) {
    await assert.rejects(cdn.fetch(done(videoUrl)), /has a video URL that may not be downloaded \(https only\)/, videoUrl);
  }
  await assert.rejects(cdn.fetch(queued()), /job gen-1 is not finished \(status: queued\)/);
  await assert.rejects(cdn.fetch({ ...queued(), status: "succeeded" }), /is not finished/);
  assert.equal(calls.length, before);
});

test("the token is in no error and no job error, whatever the server echoes back", async (t) => {
  const echo = `token ${TOKEN} is not valid`;
  /** How the server answers `tools/call`, by case. */
  let mode = "";
  const fake = await fakeMcp(t, {
    intercept: (seen, res, req) => {
      if (seen.body?.method !== "tools/call") {
        return false;
      }
      const { id } = seen.body;
      if (mode === "401") {
        res.writeHead(401, { "WWW-Authenticate": `Bearer error="invalid_token", error_description="${echo}"` }).end(echo);
      } else if (mode === "403") {
        res.writeHead(403).end(echo);
      } else if (mode === "500") {
        res.writeHead(500, { "Content-Type": "text/plain" }).end(`internal error: ${echo}`);
      } else if (mode === "rpc-error") {
        json(res, 200, { jsonrpc: "2.0", id, error: { code: `E-${TOKEN}`, message: echo } });
      } else if (mode === "not-json") {
        res.writeHead(200, { "Content-Type": "application/json" }).end(`<html>${echo}</html>`);
      } else if (mode === "no-result") {
        json(res, 200, { jsonrpc: "2.0", id, result: echo });
      } else if (mode === "redirect") {
        res.writeHead(307, { Location: `http://127.0.0.1:1/elsewhere?t=${TOKEN}` }).end();
      } else if (mode === "drop") {
        req.socket.destroy();
      } else {
        return false;
      }
      return true;
    },
    generate: () => (mode === "refused" ? { isError: true, content: [{ type: "text", text: echo }] } : structured({ results: [], error: echo })),
    wait: (args) =>
      mode === "wait-error"
        ? { isError: true, content: [{ type: "text", text: echo }] }
        : structured({ jobs: [{ ...args.jobs[0], status: mode === "lookup" ? "lookup_failed" : mode === "odd" ? echo : "failed", error: echo }], all_terminal: true }),
  });
  const adapter = provider(fake);
  const clean = (message: string, what: string): void => {
    assert.equal(message.includes(TOKEN), false, `${what}: ${message}`);
    assert.equal(message.includes("SECRET"), false, `${what}: ${message}`);
  };

  const thrown: [string, RegExp][] = [
    ["401", /^higgsfield-mcp: the MCP server did not accept the login for tools\/call generate_video \(HTTP 401: Bearer error="invalid_token", error_description="token \[redacted\] is not valid"\) — log in with Higgsfield again$/],
    ["403", /did not accept the login for tools\/call generate_video \(HTTP 403\)/],
    ["500", /^higgsfield-mcp: tools\/call generate_video → HTTP 500: internal error: token \[redacted\] is not valid$/],
    ["rpc-error", /^higgsfield-mcp: tools\/call generate_video failed \(E-\[redacted\]\): token \[redacted\] is not valid$/],
    ["not-json", /the answer to tools\/call generate_video is not a JSON-RPC response/],
    ["no-result", /the answer to tools\/call generate_video has no result/],
    ["redirect", /^higgsfield-mcp: tools\/call generate_video → HTTP 307$/],
    ["drop", /^higgsfield-mcp: tools\/call generate_video got no answer \(.+\) — it may or may not have been accepted, and it is not sent again/],
  ];
  for (const [name, expected] of thrown) {
    mode = name;
    await assert.rejects(adapter.submit(REQUEST), (err: Error) => {
      clean(err.message, `submit, ${name}`);
      assert.match(err.message, expected, name);
      return true;
    });
    await assert.rejects(adapter.poll(queued()), (err: Error) => {
      clean(err.message, `poll, ${name}`);
      assert.equal(/may or may not/.test(err.message), false, "only a generation can have been accepted unseen");
      return true;
    });
  }
  // The redirect was not followed: the bearer went nowhere else (port 1 has no listener, and nothing left this machine).
  assert.equal(fake.requests.every((request) => request.headers.authorization === `Bearer ${TOKEN}`), true);

  // Refusals that are results: the reason is shown, the token is not.
  for (const name of ["refused", "error-field"]) {
    mode = name;
    const job = await adapter.submit(REQUEST);
    assert.equal(job.status, "failed");
    assert.equal(job.error, "token [redacted] is not valid");
    clean(JSON.stringify({ ...job, raw: undefined }), name);
  }
  mode = "failed";
  const failed = await adapter.poll(queued());
  assert.deepEqual({ status: failed.status, error: failed.error }, { status: "failed", error: "token [redacted] is not valid" });
  for (const name of ["wait-error", "lookup", "odd"]) {
    mode = name;
    await assert.rejects(adapter.poll(queued()), (err: Error) => {
      clean(err.message, name);
      assert.match(err.message, /\[redacted\]/, name);
      return true;
    });
  }
});

test("the token is cut out before a quoted text is cut to length: one that straddles the cut leaves nothing of itself behind", async (t) => {
  // Every text this adapter quotes is held to 300 characters. The token starts a little before that mark.
  const padded = `${"x".repeat(285)}${TOKEN} and more`;
  let mode = "";
  const fake = await fakeMcp(t, {
    generate: () =>
      mode === "refused" ? { isError: true, content: [{ type: "text", text: padded }] } : mode === "error-field" ? structured({ results: [], error: padded }) : { content: [{ type: "text", text: padded }] },
    wait: (args) =>
      mode === "wait-error"
        ? { isError: true, content: [{ type: "text", text: padded }] }
        : mode === "not-reported"
          ? structured({ jobs: [], note: padded })
          : structured({ jobs: [{ ...args.jobs[0], status: mode === "odd" ? padded : mode === "lookup" ? "lookup_failed" : "failed", error: padded }], all_terminal: true }),
  });
  const adapter = provider(fake);
  const clean = (text: string | undefined, what: string): void => {
    assert.equal(typeof text, "string", what);
    // Not the token, and not the start of it that fits before the cut (15 of its characters would).
    assert.equal((text as string).includes(TOKEN.slice(0, 5)), false, `${what}: …${(text as string).slice(-40)}`);
    assert.equal((text as string).includes("SECRET"), false, what);
  };

  for (mode of ["refused", "error-field"]) {
    const job = await adapter.submit(REQUEST);
    assert.equal(job.status, "failed", mode);
    clean(job.error, `submit, ${mode}`);
    // Redacted first (304 characters), then cut at 300: the mark of the cut comes after the token's place, not through it.
    assert.equal(job.error, `${"x".repeat(285)}[redacted] and …`, mode);
  }
  mode = "no-id";
  await assert.rejects(adapter.submit(REQUEST), (err: Error) => (clean(err.message, "submit, no id"), true));

  mode = "failed";
  const failed = await adapter.poll(queued());
  assert.equal(failed.status, "failed");
  clean(failed.error, "poll, failed");
  for (mode of ["wait-error", "not-reported", "odd", "lookup"]) {
    await assert.rejects(adapter.poll(queued()), (err: Error) => (clean(err.message, `poll, ${mode}`), true));
  }
});

test("generate_video is sent once: a call that got no answer in time is not repeated, and says that it may have been accepted", async (t) => {
  let hang = true;
  const fake = await fakeMcp(t, { intercept: (seen) => hang && seen.body?.method === "tools/call" }); // read, and never answered
  // Only the generate call is hurried along (5 ms); opening the session keeps the default patience.
  const adapter = provider(fake, { submitTimeoutMs: 5 });

  await assert.rejects(
    adapter.submit(REQUEST),
    /^Error: higgsfield-mcp: tools\/call generate_video got no answer \(no answer within 0 s — if a firewall prompt for node is waiting, answer it and try again\) — it may or may not have been accepted, and it is not sent again: check the Higgsfield account before generating again$/,
  );
  assert.equal(fake.calls("generate_video").length, 1, "not repeated: the tool has no idempotency key, and a second call would be a second generation");

  // The session survived: the next call needs no new `initialize`.
  hang = false;
  assert.equal((await adapter.submit(REQUEST)).jobId, "gen-1");
  assert.equal(fake.rpc("initialize").length, 1);
});

test("a session the server has forgotten (HTTP 404) is opened again, once — the call it refused was not carried out", async (t) => {
  let forget = 1;
  const fake = await fakeMcp(t, {
    intercept: (seen, res) => {
      if (seen.body?.method === "tools/call" && forget > 0) {
        forget -= 1;
        res.writeHead(404, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Session not found" } }));
        return true;
      }
      return false;
    },
  });
  const adapter = provider(fake);
  const job = await adapter.submit(REQUEST);
  assert.equal(job.jobId, "gen-1");
  assert.deepEqual(
    fake.requests.map((request) => `${request.body.method} ${request.headers["mcp-session-id"] ?? "-"}`),
    ["initialize -", "notifications/initialized session-1", "tools/call session-1", "initialize -", "notifications/initialized session-2", "tools/call session-2"],
  );
  // The new session is the one that is kept.
  await adapter.poll(job);
  assert.equal(fake.requests.at(-1)?.headers["mcp-session-id"], "session-2");
  assert.equal(fake.rpc("initialize").length, 2);

  // A server that never keeps a session: two tries, then an error — not a loop.
  forget = Number.POSITIVE_INFINITY;
  const before = fake.rpc("tools/call").length;
  await assert.rejects(adapter.submit(REQUEST), /^Error: higgsfield-mcp: tools\/call generate_video → HTTP 404: the MCP server does not keep the session it has just opened$/);
  assert.equal(fake.rpc("tools/call").length, before + 2);
});

test("a server without sessions is called as it is; an initialize that fails is tried again by the next call", async (t) => {
  let down = true;
  const fake = await fakeMcp(t, {
    intercept: (seen, res) => {
      if (seen.body?.method === "initialize") {
        if (down) {
          res.writeHead(503).end("warming up");
        } else {
          json(res, 200, { jsonrpc: "2.0", id: seen.body.id, result: { protocolVersion: "not a version\n", capabilities: {} } }); // no session id, no usable revision
        }
        return true;
      }
      return false;
    },
  });
  const adapter = provider(fake);
  await assert.rejects(adapter.submit(REQUEST), /^Error: higgsfield-mcp: initialize → HTTP 503: warming up$/);
  assert.equal(fake.calls("generate_video").length, 0, "nothing is generated on a session that did not open");

  down = false;
  const job = await adapter.submit(REQUEST);
  assert.equal(job.jobId, "gen-1");
  const call = fake.rpc("tools/call")[0];
  assert.equal(call.headers["mcp-session-id"], undefined);
  assert.equal(call.headers["mcp-protocol-version"], undefined);
  // Without a session there is nothing a 404 could mean but "not found": it is an error, not a retry.
  assert.equal(fake.rpc("initialize").length, 2);
});

test("accessToken as a function: asked before every call — a refreshed token is used at once, in a session of its own", async (t) => {
  const fake = await fakeMcp(t);
  let current = TOKEN;
  let asked = 0;
  const adapter = provider(fake, {
    accessToken: async () => {
      asked += 1;
      return current;
    },
  });
  const job = await adapter.submit(REQUEST);
  await adapter.poll(job);
  assert.equal(asked, 2);
  assert.deepEqual(fake.requests.map((request) => request.headers.authorization), Array(4).fill(`Bearer ${TOKEN}`));

  // The login was refreshed elsewhere: the next call carries the new token, and the old one is never sent again.
  current = TOKEN_2;
  await adapter.poll(job);
  assert.equal(asked, 3);
  assert.deepEqual(
    fake.requests.slice(4).map((request) => [request.body.method, request.headers.authorization, request.headers["mcp-session-id"]]),
    [
      ["initialize", `Bearer ${TOKEN_2}`, undefined],
      ["notifications/initialized", `Bearer ${TOKEN_2}`, "session-2"],
      ["tools/call", `Bearer ${TOKEN_2}`, "session-2"],
    ],
  );

  // No token to be had (logged out): the reason given is passed on, and nothing is sent.
  const before = fake.requests.length;
  const loggedOut = provider(fake, {
    accessToken: () => {
      throw new Error("not logged in");
    },
  });
  await assert.rejects(loggedOut.submit(REQUEST), /^Error: not logged in$/);
  await assert.rejects(loggedOut.poll(queued()), /^Error: not logged in$/);
  await assert.rejects(provider(fake, { accessToken: () => "" }).submit(REQUEST), /there is no access token — log in with Higgsfield first/);
  assert.equal(fake.requests.length, before);
});

test("calls made side by side share one session", async (t) => {
  const fake = await fakeMcp(t);
  const adapter = provider(fake);
  const jobs = await Promise.all(["gen-1", "gen-2", "gen-3"].map((id) => adapter.poll(queued(id))));
  assert.deepEqual(jobs.map((job) => job.status), ["queued", "queued", "queued"]);
  assert.equal(fake.rpc("initialize").length, 1);
  assert.equal(fake.rpc("notifications/initialized").length, 1);
  assert.deepEqual(fake.calls("jobs_wait").map((args) => args.jobs[0].job_id).sort(), ["gen-1", "gen-2", "gen-3"]);
  assert.equal(new Set(fake.rpc("tools/call").map((request) => request.body.id)).size, 3, "each call has an id of its own");
});

// ---- Brief 020: the methods beyond the contract — batch, models, credits, a reference image ------------

type ToolAnswer = ToolResult | { rpcError: { code: number; message: string } } | { http: number };

/**
 * The fake MCP server with more tools: `tools[name](args, nth)` answers the `nth` call (from 1)
 * of that tool — a tool result, a JSON-RPC error, or a bare HTTP status. A tool that is not
 * named is answered as the fake answers any tool it does not have.
 */
function withTools(t: TestContext, tools: Record<string, (args: any, nth: number) => ToolAnswer>, options: FakeOptions = {}): Promise<FakeMcp> {
  const counts = new Map<string, number>();
  return fakeMcp(t, {
    ...options,
    intercept: (seen, res) => {
      const { id, method, params } = seen.body ?? {};
      if (method !== "tools/call" || !Object.hasOwn(tools, params.name)) {
        return false;
      }
      const nth = (counts.get(params.name) ?? 0) + 1;
      counts.set(params.name, nth);
      const answer = tools[params.name](params.arguments, nth);
      if ("http" in answer) {
        res.writeHead(answer.http as number, { "Content-Type": "text/plain" }).end(`upstream said no (${TOKEN})`);
      } else if ("rpcError" in answer) {
        json(res, 200, { jsonrpc: "2.0", id, error: answer.rpcError });
      } else {
        json(res, 200, { jsonrpc: "2.0", id, result: answer });
      }
      return true;
    },
  });
}

/** `generate_video_batch` as the brief describes it: a job per clip, and `wait_args` that name each by its index — here in reverse order. */
function batchAnswer(args: any, nth: number): ToolResult {
  const requests = args.requests ?? args.items ?? [];
  const jobs = requests.map((_: unknown, index: number) => ({ index, job_id: `b${nth}-gen-${index}` }));
  return structured({
    // The live schema answers with `jobs[]`; the legacy `results`/`wait_args` pair stays for the
    // parser's other branch and for tests that check index mapping when the answer is reversed.
    jobs: [...jobs].reverse(),
    results: requests.map((item: any, index: number) => ({ index, id: `b${nth}-gen-${index}`, status: "queued", params: item.params })),
    cost: 20 * requests.length,
    request_id: `batch-request-${nth}`,
    wait_args: { jobs: [...jobs].reverse() },
  });
}

const clips = (count: number): VideoRequest[] => Array.from({ length: count }, (_, n) => ({ model: HIGGSFIELD_MCP_MODEL, prompt: `scene ${n + 1}`, durationSec: 5 }));
const paramsOf = (n: number): Record<string, unknown> => ({ model: "auto", prompt: `scene ${n}`, duration: 5, aspect_ratio: "16:9" });
const noToken = (value: unknown, what: string): void => assert.equal(JSON.stringify(value ?? null).includes("SECRET"), false, `${what}: the token is in it`);

test("submitBatch: the clips go out in one generate_video_batch call, and each job is the one wait_args names for that clip's index", async (t) => {
  const fake = await withTools(t, { generate_video_batch: batchAnswer });
  const p = provider(fake);
  assert.equal(HIGGSFIELD_MCP_BATCH_MAX, 12);

  const jobs = await p.submitBatch(clips(5));
  // One call, the five clips in it, each with the params generate_video would have got.
  assert.deepEqual(fake.calls("generate_video_batch"), [{ requests: [1, 2, 3, 4, 5].map((n) => ({ index: n - 1, params: paramsOf(n) })) }]);
  assert.equal(fake.calls("generate_video").length, 0, "not one by one");
  assert.equal(fake.rpc("initialize").length, 1);
  // A job per clip, in the order of the requests — although the tool listed them backwards.
  assert.deepEqual(jobs.map((job) => [job.provider, job.jobId, job.status]), [0, 1, 2, 3, 4].map((index) => ["higgsfield-mcp", `b1-gen-${index}`, "queued"]));
  for (const [index, job] of jobs.entries()) {
    const raw = job.raw as any;
    assert.deepEqual(raw.wait, { index, job_id: `b1-gen-${index}` });
    assert.deepEqual(raw.submit, paramsOf(index + 1), "what was asked for this clip is kept with it");
    assert.equal(raw.generate.request_id, "batch-request-1");
    noToken(job, `job ${index}`);
  }
  // poll() asks about the one job, by the handle the batch gave it.
  fake.job = { status: "completed", result_url: "https://cdn.example.test/clip.mp4" };
  const done = await p.poll(jobs[3]);
  assert.equal(done.status, "succeeded");
  assert.deepEqual(fake.calls("jobs_wait"), [{ jobs: [{ index: 3, job_id: "b1-gen-3" }], timeout_seconds: 0 }]);
});

test("submitBatch: more than twelve clips are split into groups of at most twelve, in order — and no clip is left without a job", async (t) => {
  const fake = await withTools(t, { generate_video_batch: batchAnswer });
  const p = provider(fake);
  for (const [count, sizes] of [[12, [12]], [13, [12, 1]], [20, [12, 8]], [30, [12, 12, 6]]] as [number, number[]][]) {
    const before = fake.calls("generate_video_batch").length;
    const jobs = await p.submitBatch(clips(count));
    const calls = fake.calls("generate_video_batch").slice(before);
    assert.deepEqual(calls.map((call) => call.requests.length), sizes, `${count} clips`);
    assert.ok(calls.every((call) => call.requests.length <= HIGGSFIELD_MCP_BATCH_MAX));
    // Every clip went out exactly once, in order, across the groups.
    assert.deepEqual(calls.flatMap((call) => call.requests.map((item: any) => item.params.prompt)), clips(count).map((clip) => clip.prompt));
    // And every clip has its own job: the same number, none failed, none shared.
    assert.equal(jobs.length, count);
    assert.ok(jobs.every((job) => job.status === "queued" && job.jobId !== ""));
    assert.equal(new Set(jobs.map((job) => job.jobId)).size, count);
    // The index is the clip's place in its own group — what jobs_wait will be asked with.
    assert.deepEqual(jobs.map((job) => (job.raw as any).wait.index), clips(count).map((_, at) => at % 12));
    assert.deepEqual(jobs.map((job) => (job.raw as any).submit.prompt), clips(count).map((clip) => clip.prompt));
  }
  assert.equal(fake.calls("generate_video").length, 0);
});

test("submitBatch: a clip the tool gave no job for is a failed job that says so — the mapping is by index, by a result's own index, or by place only when every clip has a result", async (t) => {
  let shape = "";
  const fake = await withTools(t, {
    generate_video_batch: (args) => {
      const n = args.requests.length;
      if (shape === "one-missing") {
        // No job for index 1; index 2 was refused with a reason of its own.
        return structured({ results: [{ index: 0, id: "g0" }, { index: 2, error: `prompt rejected (${TOKEN})` }, { index: 3, id: "g3" }], wait_args: { jobs: [{ index: 3, job_id: "g3" }, { index: 0, job_id: "g0" }] } });
      }
      if (shape === "results-indexed") {
        return structured({ results: [{ index: 2, id: "g2" }, { index: 0, id: "g0" }, { index: 1, id: "g1" }, { index: 3, id: "g3" }] });
      }
      if (shape === "by-place") {
        return structured({ results: Array.from({ length: n }, (_, at) => ({ id: `p${at}` })) });
      }
      if (shape === "fewer-unindexed") {
        return structured({ results: [{ id: "x0" }, { id: "x1" }] });
      }
      if (shape === "duplicate-index") {
        return structured({ wait_args: { jobs: [{ index: 0, job_id: "first" }, { index: 0, job_id: "second" }, { index: 9, job_id: "out-of-range" }, { index: "1", job_id: "not-a-number" }] } });
      }
      return structured({ results: [], error: `no credits left (${TOKEN})` });
    },
  });
  const p = provider(fake);
  const view = (jobs: Job[]) => jobs.map((job) => [job.jobId, job.status]);

  shape = "one-missing";
  const missing = await p.submitBatch(clips(4));
  assert.deepEqual(view(missing), [["g0", "queued"], ["", "failed"], ["", "failed"], ["g3", "queued"]]);
  assert.match(missing[1].error ?? "", /^generate_video_batch gave no job for this clip \(2 of 4\) — it may or may not have been started: check the Higgsfield account/);
  assert.equal(missing[2].error, "prompt rejected ([redacted])", "the tool's own reason for that clip, without the token");
  assert.deepEqual((missing[1].raw as any).submit, paramsOf(2), "a failed clip still carries what was asked for it");

  shape = "results-indexed";
  assert.deepEqual(view(await p.submitBatch(clips(4))), [["g0", "queued"], ["g1", "queued"], ["g2", "queued"], ["g3", "queued"]]);

  shape = "by-place";
  assert.deepEqual(view(await p.submitBatch(clips(3))), [["p0", "queued"], ["p1", "queued"], ["p2", "queued"]]);

  // Fewer results than clips and nothing to tell which is which: none is guessed at.
  shape = "fewer-unindexed";
  const unknown = await p.submitBatch(clips(3));
  assert.deepEqual(view(unknown), [["", "failed"], ["", "failed"], ["", "failed"]]);
  assert.match(unknown[0].error ?? "", /gave no job for this clip \(1 of 3\)/);

  // One job per index, the first that names it; an index that is no clip's, or no number, is nobody's.
  shape = "duplicate-index";
  assert.deepEqual(view(await p.submitBatch(clips(2))), [["first", "queued"], ["", "failed"]]);

  // The whole call answered with an error and no job: every clip fails with that reason.
  shape = "";
  const refused = await p.submitBatch(clips(2));
  assert.deepEqual(view(refused), [["", "failed"], ["", "failed"]]);
  assert.deepEqual(refused.map((job) => job.error), ["no credits left ([redacted])", "no credits left ([redacted])"]);
  for (const jobs of [missing, unknown, refused]) {
    noToken(jobs, "a batch that went badly");
  }
  assert.equal(fake.calls("generate_video").length, 0, "nothing was sent a second way");
});

test("a token the MCP server echoes back is not kept in Job.raw either — after submit, after submitBatch, after poll", async (t) => {
  const fake = await withTools(
    t,
    { generate_video_batch: (args) => structured({ results: args.requests.map((_: unknown, index: number) => ({ index, id: `e-${index}`, debug: `auth ${TOKEN}` })), request_id: `r-${TOKEN}` }) },
    {
      generate: () => structured({ results: [{ id: "gen-1", trace: `Bearer ${TOKEN}` }], request_id: `r-${TOKEN}` }),
      wait: (args) => structured({ jobs: [{ index: args.jobs[0].index, job_id: args.jobs[0].job_id, status: "queued", debug: `auth ${TOKEN}` }], all_terminal: false }),
    },
  );
  const p = provider(fake);
  const single = await p.submit(REQUEST);
  assert.equal(single.jobId, "gen-1");
  noToken(single, "the job of submit()");
  assert.equal((single.raw as any).generate.request_id, "r-[redacted]", "the rest of the answer is kept");
  const batch = await p.submitBatch(clips(2));
  assert.deepEqual(batch.map((job) => job.jobId), ["e-0", "e-1"]);
  noToken(batch, "the jobs of submitBatch()");
  const polled = await p.poll(single);
  assert.equal(polled.status, "queued");
  noToken(polled, "the job after poll()");
});

test("submitBatch never throws once it has started: a group that got no answer, or was refused, is that group's clips as failed jobs — the groups before it keep theirs", async (t) => {
  const fake = await withTools(t, {
    generate_video_batch: (args, nth) => (nth === 2 ? { http: 500 } : nth === 3 ? { isError: true, content: [{ type: "text", text: `Insufficient credits for ${TOKEN}` }] } : batchAnswer(args, nth)),
  });
  const p = provider(fake);
  const jobs = await p.submitBatch(clips(30));
  assert.equal(jobs.length, 30);
  assert.deepEqual(fake.calls("generate_video_batch").map((call) => call.requests.length), [12, 12, 6], "each group is sent once — a failed one is not sent again");
  // Group 1 has its twelve jobs.
  assert.ok(jobs.slice(0, 12).every((job, at) => job.status === "queued" && job.jobId === `b1-gen-${at}`));
  // Group 2 got HTTP 500: nothing is known of its clips, and each says what happened — and that it may have been accepted.
  for (const job of jobs.slice(12, 24)) {
    assert.equal(job.status, "failed");
    assert.equal(job.jobId, "");
    assert.match(job.error ?? "", /^higgsfield-mcp: tools\/call generate_video_batch → HTTP 500: upstream said no \(\[redacted\]\)$/);
  }
  // Group 3 was refused by the tool: its reason.
  for (const job of jobs.slice(24)) {
    assert.deepEqual([job.status, job.jobId, job.error], ["failed", "", "Insufficient credits for [redacted]"]);
  }
  noToken(jobs, "the jobs");
  assert.equal(fake.calls("generate_video").length, 0);

  // A call that got no answer in time says it may have been accepted — and is not repeated.
  const slow = await fakeMcp(t, {
    intercept: (seen) => seen.body?.method === "tools/call", // never answered
  });
  const timedOut = await provider(slow, { submitTimeoutMs: 5 }).submitBatch(clips(2));
  assert.deepEqual(timedOut.map((job) => job.status), ["failed", "failed"]);
  assert.match(timedOut[0].error ?? "", /generate_video_batch got no answer .* — it may or may not have been accepted, and it is not sent again: check the Higgsfield account before generating again$/);
  assert.equal(slow.rpc("tools/call").length, 1);
});

test("submitBatch checks every request before anything is sent: one the tool cannot take throws, and nothing is generated", async (t) => {
  const fake = await withTools(t, { generate_video_batch: batchAnswer });
  const p = provider(fake);
  const good = clips(4);
  await assert.rejects(p.submitBatch([good[0], good[1], { ...good[2], prompt: "  " }, good[3]]), /^Error: higgsfield-mcp: prompt must be a non-empty string \(request 3 of 4\)$/);
  await assert.rejects(p.submitBatch([{ ...good[0], imageUrl: "https://img.example.test/a.png" }]), /imageUrl is not supported \(request 1 of 1\)$/);
  await assert.rejects(p.submitBatch([good[0], { ...good[1], durationSec: 0 }]), /duration must be a positive number of seconds .*\(request 2 of 2\)$/);
  await assert.rejects(p.submitBatch([]), /submitBatch needs at least one request/);
  await assert.rejects(p.submitBatch(undefined as unknown as VideoRequest[]), /submitBatch needs at least one request/);
  assert.equal(fake.requests.length, 0, "not even a session was opened");
});

test("submitBatch on an MCP server that has no generate_video_batch: the clips go out one by one with generate_video — and only a missing tool does that", async (t) => {
  // "Unknown tool" as invalid params (this fake's own answer), as method not found, and as a tool result.
  const missing: (ToolAnswer | undefined)[] = [undefined, { rpcError: { code: -32601, message: "Method not found" } }, { isError: true, content: [{ type: "text", text: "Unknown tool: generate_video_batch" }] }];
  for (const answer of missing) {
    let n = 0;
    const fake = await withTools(t, answer ? { generate_video_batch: () => answer } : {}, { generate: () => structured({ results: [{ id: `one-${(n += 1)}` }] }) });
    const p = provider(fake);
    const jobs = await p.submitBatch(clips(3));
    assert.deepEqual(jobs.map((job) => [job.jobId, job.status]), [["one-1", "queued"], ["one-2", "queued"], ["one-3", "queued"]], JSON.stringify(answer ?? "the fake's own"));
    assert.deepEqual(fake.calls("generate_video"), [1, 2, 3].map((n) => ({ params: paramsOf(n) })));
    assert.equal(fake.calls("generate_video_batch").length, 1, "asked once");
    // It is remembered for this login: the next batch does not ask again.
    await p.submitBatch(clips(13));
    assert.equal(fake.calls("generate_video_batch").length, 1);
    assert.equal(fake.calls("generate_video").length, 16);
  }

  // One by one, a clip whose call fails is that clip's failure only.
  let call = 0;
  const flaky = await fakeMcp(t, {
    intercept: (seen, res) => {
      if (seen.body?.method === "tools/call" && seen.body.params.name === "generate_video" && (call += 1) === 2) {
        res.writeHead(500, { "Content-Type": "text/plain" }).end("boom");
        return true;
      }
      return false;
    },
  });
  const oneByOne = await provider(flaky).submitBatch(clips(3));
  assert.deepEqual(oneByOne.map((job) => job.status), ["queued", "failed", "queued"]);
  assert.match(oneByOne[1].error ?? "", /^higgsfield-mcp: tools\/call generate_video → HTTP 500: boom$/);

  // A batch the tool has but would not take — bad arguments, a refusal — is NOT sent a second way:
  // the clips fail with the reason, and generate_video is never called for them.
  for (const answer of [{ rpcError: { code: -32602, message: "Invalid arguments: items is required" } }, { rpcError: { code: -32000, message: "Server busy" } }, { isError: true, content: [{ type: "text", text: "Unknown tool: something_else" }] }, { isError: true, content: [{ type: "text", text: "Input validation error" }] }] as ToolAnswer[]) {
    const fake = await withTools(t, { generate_video_batch: () => answer });
    const jobs = await provider(fake).submitBatch(clips(2));
    assert.deepEqual(jobs.map((job) => job.status), ["failed", "failed"], JSON.stringify(answer));
    assert.ok(jobs.every((job) => typeof job.error === "string" && job.error !== ""));
    assert.equal(fake.calls("generate_video").length, 0, JSON.stringify(answer));
  }
});

test("listModels: models_explore is asked for the video list, and the answer is read as { id, purpose } whatever it is wrapped in", async (t) => {
  let answer: ToolAnswer = structured({});
  const fake = await withTools(t, { models_explore: () => answer });
  const p = provider(fake);

  answer = structured({ models: [{ id: "kling-3.0", purpose: "cinematic\n  motion" }, { id: "wan-3.0" }, { id: "kling-3.0", purpose: "listed twice" }, { id: "has a space" }, { id: "" }, { purpose: "no id" }, 7, null] });
  assert.deepEqual(await p.listModels(), [{ id: "kling-3.0", purpose: "cinematic motion" }, { id: "wan-3.0", purpose: "" }]);
  assert.deepEqual(fake.calls("models_explore"), [{ action: "list", type: "video" }]);

  // Other wrappers, other names for the same two things; bare ids; a JSON list as text.
  answer = structured({ items: [{ model: "veo-4", description: `fast (${TOKEN})` }, { name: "seedance-2", summary: "x".repeat(300) }, { slug: "sora-3", title: "story" }] });
  const others = await p.listModels();
  assert.deepEqual(others.map((model) => model.id), ["veo-4", "seedance-2", "sora-3"]);
  assert.equal(others[0].purpose, "fast ([redacted])");
  assert.equal(others[1].purpose.length, 200);
  assert.equal(others[2].purpose, "story");
  answer = structured({ data: ["a-1", "b-2"] });
  assert.deepEqual(await p.listModels(), [{ id: "a-1", purpose: "" }, { id: "b-2", purpose: "" }]);
  answer = { content: [{ type: "text", text: JSON.stringify(["a-1", { id: "c-3", purpose: "p" }]) }] };
  assert.deepEqual(await p.listModels(), [{ id: "a-1", purpose: "" }, { id: "c-3", purpose: "p" }]);
  answer = structured({ models: [] });
  assert.deepEqual(await p.listModels(), [], "an empty list is a list");

  // Not a list, a refusal, a failure: a throw that says which — never a made-up list, never the token.
  answer = structured({ note: `nothing for ${TOKEN}` });
  await assert.rejects(p.listModels(), (err: Error) => /^higgsfield-mcp: unexpected models_explore answer \(no list of models\): /.test(err.message) && !err.message.includes("SECRET"));
  answer = { isError: true, content: [{ type: "text", text: `type must be one of image, video (${TOKEN})` }] };
  await assert.rejects(p.listModels(), (err: Error) => err.message === "higgsfield-mcp: models_explore was refused: type must be one of image, video ([redacted])");
  answer = { http: 500 };
  await assert.rejects(p.listModels(), (err: Error) => /models_explore → HTTP 500/.test(err.message) && !err.message.includes("SECRET"));
  assert.equal(fake.calls("generate_video").length + fake.calls("generate_video_batch").length, 0, "listing generates nothing");
});

test("brief 022, listModels: a model's promptMax is the max of its `prompt` parameter — and is simply not there for a model that reports none", async (t) => {
  let answer: ToolAnswer = structured({});
  const fake = await withTools(t, { models_explore: () => answer });
  const p = provider(fake);
  const prompt = (max: unknown, extra: Record<string, unknown> = {}) => ({ name: "prompt", type: "string", required: true, max, ...extra });

  // The shape of the live list: every model carries `parameters`, and the one named `prompt` has `max`.
  answer = structured({
    models: [
      { id: "cinema-studio-4.0", purpose: "film look", type: "video", parameters: [{ name: "duration", type: "integer", min: 3, max: 15 }, prompt(10000), { name: "aspect_ratio", options: ["16:9"] }] },
      { id: "happy-wan", purpose: "", parameters: [prompt(25000)] },
      { id: "short-prompt", parameters: [prompt(800)] },
      // Wan 3.0 documents no limit: the parameter is there, its `max` is not.
      { id: "wan-3.0", purpose: "text to video", parameters: [{ name: "prompt", type: "string", required: true }] },
      { id: "no-parameters" },
    ],
  });
  assert.deepEqual(await p.listModels(), [
    { id: "cinema-studio-4.0", purpose: "film look", promptMax: 10000 },
    { id: "happy-wan", purpose: "", promptMax: 25000 },
    { id: "short-prompt", purpose: "", promptMax: 800 },
    { id: "wan-3.0", purpose: "text to video" },
    { id: "no-parameters", purpose: "" },
  ]);
  // The duration's `max` (15) is not a prompt limit: only the entry named `prompt` is read.
  assert.equal((await p.listModels())[0].promptMax, 10000);
  assert.deepEqual(fake.calls("models_explore"), [{ action: "list", type: "video" }, { action: "list", type: "video" }], "one tool call per list — none added for the limits");

  // Never a guess: a `max` that is not a number of at least 1, a parameter under another name, a list that is not one.
  const none: unknown[] = [
    [prompt("10000")],
    [prompt(null)],
    [prompt(0)],
    [prompt(-5)],
    [prompt(Number.NaN)],
    [{ name: "negative_prompt", max: 500 }],
    [{ name: "Prompt", max: 500 }],
    [{ max: 500 }],
    ["prompt", 500, null],
    [],
    { prompt: { max: 500 } },
    "prompt",
    undefined,
  ];
  for (const parameters of none) {
    answer = structured({ models: [{ id: "m-1", purpose: "p", parameters }] });
    assert.deepEqual(await p.listModels(), [{ id: "m-1", purpose: "p" }], JSON.stringify(parameters));
  }
  // A fraction is rounded down (a prompt of 800.9 characters does not exist); the first `prompt` entry is the one read.
  answer = structured({ models: [{ id: "m-1", parameters: [prompt(800.9), prompt(9000)] }, { id: "m-2", parameters: [prompt(1)] }] });
  assert.deepEqual(await p.listModels(), [{ id: "m-1", purpose: "", promptMax: 800 }, { id: "m-2", purpose: "", promptMax: 1 }]);
  // A bare id has no metadata at all.
  answer = structured({ data: ["a-1"] });
  assert.deepEqual(await p.listModels(), [{ id: "a-1", purpose: "" }]);
  assert.equal(fake.calls("generate_video").length + fake.calls("generate_video_batch").length, 0, "listing generates nothing");
});

test("estimateCredits and balance: a number of credits wherever the tool keeps it — never USD, never a job", async (t) => {
  let answer: ToolAnswer = structured({});
  const fake = await withTools(t, { estimate_video_cost: () => answer, balance: () => answer });
  const p = provider(fake);
  const request: VideoRequest = { model: "kling-3.0", prompt: "a cat walks in", durationSec: 8, providerOptions: { medias: [{ value: "media-1", role: "image" }] } };

  answer = structured({ credits: 20 });
  assert.equal(await p.estimateCredits(request), 20);
  // What is priced is the clip that would be generated: the same params, the reference image included.
  assert.deepEqual(fake.calls("estimate_video_cost"), [{ params: { model: "kling-3.0", prompt: "a cat walks in", duration: 8, aspect_ratio: "16:9", medias: [{ value: "media-1", role: "image" }] } }]);
  for (const [output, credits] of [[{ cost: 12.5 }, 12.5], [{ cost: { credits: 30 } }, 30], [{ estimated_cost: "45" }, 45], [{ estimate: { total: 7 } }, 7], [{ credits: 0 }, 0], [{ total_credits: 3, usd: 99 }, 3]] as [Record<string, unknown>, number][]) {
    answer = structured(output);
    assert.equal(await p.estimateCredits(request), credits, JSON.stringify(output));
  }
  answer = { content: [{ type: "text", text: "45" }] };
  assert.equal(await p.estimateCredits(request), 45, "a bare number as text");

  answer = structured({ balance: 100 });
  assert.equal(await p.balance(), 100);
  assert.deepEqual(fake.calls("balance"), [{}]);
  for (const [output, credits] of [[{ credits: 64.5 }, 64.5], [{ balance: { credits: 9 } }, 9], [{ credits: { available: 7 } }, 7], [{ remaining: "12" }, 12]] as [Record<string, unknown>, number][]) {
    answer = structured(output);
    assert.equal(await p.balance(), credits, JSON.stringify(output));
  }

  // No number of credits in it: a throw — no figure is invented, and a price in dollars is not read as credits.
  for (const output of [{}, { usd: 4 }, { costUsd: 1.2 }, { credits: -5 }, { credits: "a lot" }, { credits: null }, { cost: { deep: { deeper: { deepest: { credits: 1 } } } } }, { note: TOKEN }]) {
    answer = structured(output);
    await assert.rejects(p.estimateCredits(request), (err: Error) => /^higgsfield-mcp: unexpected estimate_video_cost answer \(no number of credits\): /.test(err.message) && !err.message.includes("SECRET"), JSON.stringify(output));
    await assert.rejects(p.balance(), /^Error: higgsfield-mcp: unexpected balance answer \(no number of credits\): /, JSON.stringify(output));
  }
  answer = { isError: true, content: [{ type: "text", text: `unknown model for ${TOKEN}` }] };
  await assert.rejects(p.estimateCredits(request), (err: Error) => err.message === "higgsfield-mcp: estimate_video_cost was refused: unknown model for [redacted]");
  await assert.rejects(p.balance(), (err: Error) => err.message === "higgsfield-mcp: balance was refused: unknown model for [redacted]");
  // A request the tool could not take is refused before it is asked about.
  const asked = fake.calls("estimate_video_cost").length;
  await assert.rejects(p.estimateCredits({ ...request, prompt: "" }), /prompt must be a non-empty string/);
  assert.equal(fake.calls("estimate_video_cost").length, asked);
  // Nothing above submitted a job.
  assert.equal(fake.calls("generate_video").length + fake.calls("generate_video_batch").length + fake.calls("jobs_wait").length, 0);
});

/** A storage host on loopback: takes what is PUT to it, and remembers it. */
async function uploadHost(t: TestContext, status = 200) {
  const requests: { method: string; path: string; headers: http.IncomingHttpHeaders; bytes: Buffer }[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      requests.push({ method: req.method ?? "", path: req.url ?? "", headers: req.headers, bytes: Buffer.concat(chunks) });
      res.writeHead(host.status).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const host = { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests, status };
  return host;
}

test("uploadImage: media_upload, a PUT of the bytes to the URL it gives — without the bearer — then media_confirm; what comes back is a media id, never a URL", async (t) => {
  const storage = await uploadHost(t);
  const SIGNATURE = "sig-SECRET-upload-77aa";
  let confirm: ToolAnswer = structured({ media_id: "media-1", status: "ready" });
  let upload: ToolAnswer = structured({});
  const fake = await withTools(t, { media_upload: () => upload, media_confirm: () => confirm });
  const p = provider(fake);
  const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
  upload = structured({ media_id: "media-1", upload_url: `${storage.base}/put/hero?X-Signature=${SIGNATURE}` });

  assert.equal(await p.uploadImage(bytes, "image/png", "character.png"), "media-1");
  assert.deepEqual(fake.calls("media_upload"), [{ filename: "character.png", content_type: "image/png" }]);
  assert.deepEqual(fake.calls("media_confirm"), [{ type: "image", media_id: "media-1" }]);
  // The bytes, as they were, by PUT, typed — and with no Authorization: the token is the MCP server's alone.
  assert.equal(storage.requests.length, 1);
  assert.equal(storage.requests[0].method, "PUT");
  assert.equal(storage.requests[0].path, `/put/hero?X-Signature=${SIGNATURE}`);
  assert.deepEqual([...storage.requests[0].bytes], [...bytes]);
  assert.equal(storage.requests[0].headers["content-type"], "image/png");
  assert.equal(storage.requests[0].headers.authorization, undefined);
  assert.equal(JSON.stringify(storage.requests[0].headers).includes("SECRET"), false);
  // In order: the place is asked for, filled, then confirmed.
  assert.deepEqual(fake.rpc("tools/call").map((request) => request.body.params.name), ["media_upload", "media_confirm"]);

  // Other names for the same two things; a confirm that renames the media wins; a type with parameters is its type.
  upload = structured({ upload: { id: "tmp-9", url: `${storage.base}/put/again` } });
  confirm = structured({ media: { id: "media-final" } });
  assert.equal(await p.uploadImage(bytes, "IMAGE/JPEG; charset=binary"), "media-final");
  assert.equal(storage.requests[1].headers["content-type"], "image/jpeg");
  assert.deepEqual(fake.calls("media_upload")[1], { filename: "reference", content_type: "image/jpeg" });
  assert.deepEqual(fake.calls("media_confirm")[1], { type: "image", media_id: "tmp-9" });
  // A confirm that says nothing of an id: the one media_upload gave stands.
  confirm = structured({ ok: true });
  assert.equal(await p.uploadImage(bytes, "image/webp"), "tmp-9");

  // What is not an image, is empty, or is too large is refused before anything is sent — to anyone.
  const sent = (): number => fake.requests.length + storage.requests.length;
  const before = sent();
  for (const type of ["video/mp4", "application/pdf", "text/html", "", "image/", "image"]) {
    await assert.rejects(p.uploadImage(bytes, type), /^Error: higgsfield-mcp: the reference must be an image \(image\/\*\)$/, type);
  }
  await assert.rejects(p.uploadImage(new Uint8Array(0), "image/png"), /the reference image is empty/);
  await assert.rejects(p.uploadImage(new Uint8Array(HIGGSFIELD_MCP_MAX_IMAGE_BYTES + 1), "image/png"), /^Error: higgsfield-mcp: the reference image is larger than 10 MB$/);
  await assert.rejects(p.uploadImage("not bytes" as unknown as Uint8Array, "image/png"), /the reference image is empty/);
  assert.equal(sent(), before);
  assert.equal(HIGGSFIELD_MCP_MAX_IMAGE_BYTES, 10 * 1024 * 1024);

  // An upload URL that may not be used — not https, and not the MCP server's own host — is not used.
  const puts = storage.requests.length;
  for (const url of ["http://storage.example.test/put", "file:///etc/passwd", "ftp://127.0.0.1/put", "not a url"]) {
    upload = structured({ media_id: "media-x", upload_url: url });
    await assert.rejects(p.uploadImage(bytes, "image/png"), /^Error: higgsfield-mcp: media_upload gave an upload URL that may not be used \(https only\)$/, url);
  }
  assert.equal(storage.requests.length, puts);
  assert.equal(fake.calls("media_confirm").length, 3, "nothing was confirmed that was not uploaded");

  // The storage says no: said without the signed URL — it is a secret of a kind — and nothing is confirmed.
  storage.status = 403;
  upload = structured({ media_id: "media-y", upload_url: `${storage.base}/put/denied?X-Signature=${SIGNATURE}` });
  await assert.rejects(p.uploadImage(bytes, "image/png"), (err: Error) => err.message === "higgsfield-mcp: the image could not be uploaded (PUT → HTTP 403)");
  assert.equal(fake.calls("media_confirm").length, 3);
  storage.status = 200;

  // An answer without a URL or an id says which fields it had — not their values; a refusal says the tool's reason; neither holds a secret.
  upload = structured({ signed: `${storage.base}/put?X-Signature=${SIGNATURE}`, note: TOKEN });
  await assert.rejects(p.uploadImage(bytes, "image/png"), (err: Error) => err.message === "higgsfield-mcp: unexpected media_upload answer (no upload URL or no media id; it has: signed, note)");
  upload = { isError: true, content: [{ type: "text", text: `content_type not allowed (${TOKEN})` }] };
  await assert.rejects(p.uploadImage(bytes, "image/png"), (err: Error) => err.message === "higgsfield-mcp: media_upload was refused: content_type not allowed ([redacted])");
  upload = structured({ media_id: "media-z", upload_url: `${storage.base}/put/z` });
  confirm = { isError: true, content: [{ type: "text", text: `upload not found (${TOKEN})` }] };
  await assert.rejects(p.uploadImage(bytes, "image/png"), (err: Error) => err.message === "higgsfield-mcp: media_confirm was refused: upload not found ([redacted])");
  // A "media id" that is a URL is not one: the tool's params take ids only.
  upload = structured({ id: "https://cdn.example.test/hero.png", upload_url: `${storage.base}/put/url-id` });
  await assert.rejects(p.uploadImage(bytes, "image/png"), /unexpected media_upload answer \(no upload URL or no media id/);
  assert.equal(fake.calls("generate_video").length + fake.calls("generate_video_batch").length, 0, "uploading generates nothing");
});

// ---- Brief 025: a character's image — generate_image, then media_import_url ---------------------------

import { HIGGSFIELD_MCP_MAX_IMAGE_PROMPT_CHARS } from "../src/higgsfield-mcp.ts";

/** An answer of `generate_image` as the owner's live tool list describes it: `results[].results[].rawUrl`. */
const imageAnswer = (rawUrl: unknown, extra: Record<string, unknown> = {}): ToolResult =>
  structured({ results: [{ id: "img-1", status: "completed", results: [{ rawUrl, type: "image" }] }], cost: 2, request_id: "req-img-1", ...extra });

test("generateImage: a pending image is long-polled through jobs_wait until its result URL arrives", async (t) => {
  const pending: ToolResult = structured({ results: [{ id: "img-9", status: "pending" }] });
  const fake = await withTools(t, {
    generate_image: () => pending,
    jobs_wait: () => structured({ jobs: [{ index: 0, job_id: "img-9", status: "completed", result_url: "https://cdn.example.test/images/img9.png" }] }),
  });
  assert.equal(await provider(fake).generateImage("Character reference sheet: a woman"), "https://cdn.example.test/images/img9.png");
  assert.deepEqual(fake.calls("generate_image"), [{ params: { model: "auto", prompt: "Character reference sheet: a woman" } }]);
  assert.deepEqual(fake.calls("jobs_wait"), [{ jobs: [{ index: 0, job_id: "img-9" }], timeout_seconds: 15 }]);
});

test("generateImage: a running image is waited out; a failed or endless one is an error with no invented URL", async (t) => {
  const pending: ToolResult = structured({ results: [{ id: "img-10", status: "queued" }] });
  const steps = [
    structured({ jobs: [{ index: 0, job_id: "img-10", status: "visuals" }] }),
    structured({ jobs: [{ index: 0, job_id: "img-10", status: "completed", results: [{ rawUrl: "https://cdn.example.test/images/img10.png" }] }] }),
  ];
  const fake = await withTools(t, { generate_image: () => pending, jobs_wait: () => steps.shift() ?? steps[0] });
  assert.equal(await provider(fake).generateImage("x"), "https://cdn.example.test/images/img10.png");
  assert.equal(fake.calls("jobs_wait").length, 2);

  const failed = await withTools(t, {
    generate_image: () => structured({ results: [{ id: "img-11", status: "pending" }] }),
    jobs_wait: () => structured({ jobs: [{ index: 0, job_id: "img-11", status: "ip_detected", error: "blocked" }] }),
  });
  await assert.rejects(provider(failed).generateImage("x"), /image img-11 ended as ip_detected: blocked/);
});

test("generateImage: one generate_image call with model auto and the prompt — and its answer's results[0].results[0].rawUrl, an https URL, is what comes back", async (t) => {
  let answer: ToolAnswer = imageAnswer("https://cdn.example.test/images/lin.png?sig=abc");
  const fake = await withTools(t, { generate_image: () => answer });
  const p = provider(fake);

  assert.equal(await p.generateImage("Character reference sheet: a lean man in a grey wool coat"), "https://cdn.example.test/images/lin.png?sig=abc");
  // The arguments are the live schema's, to the letter: `{ params: { model: "auto", prompt } }` — the model is not the caller's to name.
  assert.deepEqual(fake.calls("generate_image"), [{ params: { model: "auto", prompt: "Character reference sheet: a lean man in a grey wool coat" } }]);
  assert.equal(HIGGSFIELD_MCP_MODEL, "auto");
  assert.equal(p.generateImage.length, 1, "a prompt, and nothing else");
  // Only that place is read: the first image of the first result. Other URLs in the answer are not taken in its stead.
  answer = structured({ results: [{ id: "img-2", results: [{ rawUrl: "https://cdn.example.test/a.png" }, { rawUrl: "https://cdn.example.test/b.png" }] }, { id: "img-3", results: [{ rawUrl: "https://cdn.example.test/c.png" }] }] });
  assert.equal(await p.generateImage("x"), "https://cdn.example.test/a.png");

  // No URL at that place: a throw that says so — never another field's URL, never an invented one.
  for (const output of [
    {},
    { results: [] },
    { results: [{ id: "img-5", url: "https://cdn.example.test/elsewhere.png", results: [{ url: "https://cdn.example.test/other-field.png" }] }] },
    { results: [{ results: [{ rawUrl: "" }] }] },
    { results: [{ results: [{ rawUrl: 7 }] }] },
    { results: [{ results: [{ rawUrl: ["https://cdn.example.test/a.png"] }] }] },
    { rawUrl: "https://cdn.example.test/top-level.png" },
    { results: { 0: { results: [{ rawUrl: "https://cdn.example.test/not-a-list.png" }] } } },
    { note: TOKEN },
  ]) {
    answer = structured(output);
    await assert.rejects(
      p.generateImage("x"),
      (err: Error) => /^higgsfield-mcp: unexpected generate_image answer \(no results\[0\]\.results\[0\]\.rawUrl\): .* — an image may or may not have been made: check the Higgsfield account before generating it again\.$/.test(err.message) && !err.message.includes("SECRET"),
      JSON.stringify(output),
    );
  }

  // A URL that is not a plain https one is not passed on: not http (not even the MCP host's own), no other scheme, no credentials, nothing odd.
  const odd = [
    "http://cdn.example.test/lin.png",
    `${fake.url.replace("/mcp", "")}/images/lin.png`,
    "file:///etc/passwd",
    "data:image/png;base64,iVBORw0KGgo=",
    "javascript:alert(1)",
    "ftp://cdn.example.test/lin.png",
    "//cdn.example.test/lin.png",
    "cdn.example.test/lin.png",
    "https://user:pass@cdn.example.test/lin.png",
    "https://token@cdn.example.test/lin.png",
    "https://cdn.example.test/lin.png\nhttps://evil.example.test/x.png",
    "https://cdn.example.test/a b.png",
    " https://cdn.example.test/lin.png",
    "https://",
    `https://cdn.example.test/${"a".repeat(2100)}.png`,
  ];
  for (const url of odd) {
    answer = imageAnswer(url);
    await assert.rejects(p.generateImage("x"), (err: Error) => err.message === "higgsfield-mcp: generate_image gave an image URL that may not be used (https only, no credentials)", JSON.stringify(url));
  }

  // A refusal says the tool's reason, without the token; an `error` in place of a result is a failure too.
  answer = { isError: true, content: [{ type: "text", text: `not enough credits (${TOKEN})` }] };
  await assert.rejects(p.generateImage("x"), (err: Error) => err.message === "higgsfield-mcp: generate_image was refused: not enough credits ([redacted])");
  answer = structured({ error: { message: "prompt rejected by moderation" } });
  await assert.rejects(p.generateImage("x"), (err: Error) => err.message === "higgsfield-mcp: generate_image failed: prompt rejected by moderation");

  // What cannot be a prompt is refused before anything is sent.
  const asked = fake.requests.length;
  for (const prompt of ["", "   ", undefined, 7, ["a"]]) {
    await assert.rejects(p.generateImage(prompt as unknown as string), /^Error: higgsfield-mcp: the image prompt must be a non-empty string$/, JSON.stringify(prompt));
  }
  await assert.rejects(p.generateImage("a".repeat(HIGGSFIELD_MCP_MAX_IMAGE_PROMPT_CHARS + 1)), /^Error: higgsfield-mcp: the image prompt is longer than 4000 characters$/);
  assert.equal(fake.requests.length, asked);
  // One call per image, every time: nothing above was sent twice, and no video was generated.
  assert.equal(fake.calls("generate_image").length, 2 + 9 + odd.length + 2);
  assert.equal(fake.calls("generate_video").length + fake.calls("generate_video_batch").length + fake.calls("media_import_url").length, 0);
});

test("generateImage: a call that gets no answer is not sent again — it spends credits, and may have been accepted", async (t) => {
  let hits = 0;
  const fake = await fakeMcp(t, {
    intercept: (seen, _res, req) => {
      if (seen.body?.method === "tools/call" && seen.body.params.name === "generate_image") {
        hits += 1;
        req.socket.destroy(); // the connection drops with the call on its way
        return true;
      }
      return false;
    },
  });
  await assert.rejects(provider(fake).generateImage("x"), /^Error: higgsfield-mcp: tools\/call generate_image got no answer \(.+\) — it may or may not have been accepted, and it is not sent again: check the Higgsfield account before generating again$/);
  assert.equal(hits, 1);
});

test("importImage: media_import_url with { url, type: \"image\", filename } — the media id it answers with comes back, and one is never made up", async (t) => {
  let answer: ToolAnswer = structured({ media_id: "media-lin-1", status: "ready" });
  const fake = await withTools(t, { media_import_url: () => answer });
  const p = provider(fake);
  const url = "https://cdn.example.test/images/lin.png?sig=abc";

  assert.equal(await p.importImage(url, "character-1.png"), "media-lin-1");
  assert.deepEqual(fake.calls("media_import_url"), [{ url, type: "image", filename: "character-1.png" }]);
  // Without a file name, or with one that is not a plain one, a plain default goes.
  assert.equal(await p.importImage(url), "media-lin-1");
  assert.equal(await p.importImage(url, "../../etc/passwd"), "media-lin-1");
  assert.deepEqual(fake.calls("media_import_url").slice(1).map((args) => args.filename), ["reference.png", "reference.png"]);
  // The id by another of the names the upload answers use.
  answer = structured({ media: { id: "media-lin-2" } });
  assert.equal(await p.importImage(url), "media-lin-2");

  // The adapter fetches nothing itself: Higgsfield is handed the address. (A fetch of it would have been caught by the guard of this file.)
  assert.deepEqual(LEFT_THE_MACHINE, []);
  assert.deepEqual(fake.rpc("tools/call").map((request) => request.body.params.name), ["media_import_url", "media_import_url", "media_import_url", "media_import_url"]);

  // No id in the answer — or a "media id" that is a URL: a throw that names the fields it had, not their values. No id is invented.
  for (const [output, fields] of [
    [{}, "nothing"],
    [{ status: "ready" }, "status"],
    [{ media_id: "" }, "media_id"],
    [{ media_id: 12 }, "media_id"],
    [{ media_id: "https://cdn.example.test/lin.png" }, "media_id"],
    [{ url, note: TOKEN }, "url, note"],
  ] as [Record<string, unknown>, string][]) {
    answer = structured(output);
    await assert.rejects(p.importImage(url), (err: Error) => err.message === `higgsfield-mcp: unexpected media_import_url answer (no media id; it has: ${fields})`, JSON.stringify(output));
  }
  answer = { isError: true, content: [{ type: "text", text: `url not reachable (${TOKEN})` }] };
  await assert.rejects(p.importImage(url), (err: Error) => err.message === "higgsfield-mcp: media_import_url was refused: url not reachable ([redacted])");

  // A URL that is not a plain https one is not handed over at all.
  const asked = fake.requests.length;
  for (const bad of ["http://cdn.example.test/lin.png", "file:///etc/passwd", "data:image/png;base64,AAAA", "https://user:pass@cdn.example.test/lin.png", "not a url", "", undefined, 7]) {
    await assert.rejects(p.importImage(bad as unknown as string), /^Error: higgsfield-mcp: the image URL may not be imported \(https only, no credentials\)$/, JSON.stringify(bad));
  }
  assert.equal(fake.requests.length, asked);
  assert.equal(fake.calls("generate_image").length + fake.calls("generate_video").length, 0, "importing generates nothing");
});

// ---- Brief 027: a Studio project and its script breakdown -------------------------------------------
//
// The tool names and argument shapes are the ones of the owner's live `/mcp/tools` list, as brief
// 027 records them. What the tools answer beyond the fields the brief names is not known here: the
// fake answers with those fields, and nothing below says the real server answers the same.

import { HIGGSFIELD_MCP_MAX_PROJECT_NAME_CHARS, HIGGSFIELD_MCP_MAX_SCRIPT_CHARS, HIGGSFIELD_MCP_STUDIO_SURFACE } from "../src/higgsfield-mcp.ts";

const WORKSPACES = [
  { id: "ws-other", name: "Team", is_selected: false },
  { id: "ws-mine", name: "Personal", is_selected: true },
  { id: "ws-third", name: "Old" },
];
const IDEMPOTENCY_KEY = "idem-3f0c9a51-27b4";
const CREATED = { project_id: "proj-1", workspace_id: "ws-mine", studio_url: "https://higgsfield.example.test/studio/proj-1", default_folder_id: "folder-1" };
const refusal = (words: string): ToolResult => ({ isError: true, content: [{ type: "text", text: `${words} (${TOKEN})` }] });

test("brief 027, selectedWorkspace: the one is_selected workspace, or the only workspace when none is flagged — never a guess among several", async (t) => {
  let answer: ToolAnswer = structured({ workspaces: WORKSPACES });
  const fake = await withTools(t, { list_workspaces: () => answer });
  const p = provider(fake);

  assert.equal(await p.selectedWorkspace(), "ws-mine");
  assert.deepEqual(fake.calls("list_workspaces"), [{}]);
  // The id under the tool's other name for it; the list under another wrapper, or as the answer's text.
  answer = structured({ items: [{ workspace_id: "ws-b", is_selected: true }, { workspace_id: "ws-a", is_selected: false }] });
  assert.equal(await p.selectedWorkspace(), "ws-b");
  answer = { content: [{ type: "text", text: JSON.stringify([{ id: "ws-a" }, { id: "ws-c", is_selected: true }]) }] };
  assert.equal(await p.selectedWorkspace(), "ws-c");

  // A real account: one workspace, no is_selected field at all. There is nothing to guess.
  answer = structured({ workspaces: [{ id: "ws-solo", name: "Personal" }] });
  assert.equal(await p.selectedWorkspace(), "ws-solo");
  answer = structured({ workspaces: [{ workspace_id: "ws-solo-2", is_selected: false }] });
  assert.equal(await p.selectedWorkspace(), "ws-solo-2");

  // None selected and more than one candidate — or only "selected" by a non-true value: no guess.
  for (const workspaces of [[], [{ id: "ws-a", is_selected: false }, { id: "ws-b", is_selected: "true" }, { id: "ws-c", is_selected: 1 }]]) {
    answer = structured({ workspaces });
    await assert.rejects(
      p.selectedWorkspace(),
      (err: Error) => err.message === `higgsfield-mcp: no workspace is selected in the Higgsfield account (list_workspaces marks none of its ${workspaces.length} as is_selected) — select one at Higgsfield, then try again`,
      JSON.stringify(workspaces),
    );
  }
  // More than one: which to use is not guessed.
  answer = structured({ workspaces: [{ id: "ws-a", is_selected: true }, { id: "ws-b", is_selected: true }] });
  await assert.rejects(p.selectedWorkspace(), /^Error: higgsfield-mcp: list_workspaces marks 2 workspaces as is_selected — which one to use is not guessed$/);
  // Selected, but with nothing that is an id: its field names are said, no id is made up.
  for (const [workspace, fields] of [
    [{ is_selected: true, name: "Personal" }, "is_selected, name"],
    [{ is_selected: true, id: "" }, "is_selected, id"],
    [{ is_selected: true, id: 7 }, "is_selected, id"],
    [{ is_selected: true, id: "https://higgsfield.example.test/ws" }, "is_selected, id"],
  ] as [Record<string, unknown>, string][]) {
    answer = structured({ workspaces: [workspace] });
    await assert.rejects(p.selectedWorkspace(), (err: Error) => err.message === `higgsfield-mcp: the selected workspace has no usable id (it has: ${fields})`, fields);
  }
  // No list at all, and a refusal: both said without the token.
  answer = structured({ note: `nothing here (${TOKEN})` });
  await assert.rejects(p.selectedWorkspace(), (err: Error) => err.message === 'higgsfield-mcp: unexpected list_workspaces answer (no list of workspaces): {"note":"nothing here ([redacted])"}');
  answer = refusal("workspaces are not for you");
  await assert.rejects(p.selectedWorkspace(), (err: Error) => err.message === "higgsfield-mcp: list_workspaces was refused: workspaces are not for you ([redacted])");
  // Asking never made anything.
  assert.deepEqual([...new Set(fake.rpc("tools/call").map((request) => request.body.params.name))], ["list_workspaces"]);
});

test("studioState: two read-only script views, the written script's length — never its text", async (t) => {
  const written = "Shelly 和 Samantha 的全文".repeat(20);
  const state = structured({ breakdown: { status: "in_progress" }, script: { length: written.length } });
  const content = structured({ script: { content: written, version: "v7" } });
  const fake = await withTools(t, { get_project_script: (args: { view: string }) => (args.view === "state" ? state : content) });
  const out = await provider(fake).studioState("ws-1", "proj-1");
  assert.deepEqual(fake.calls("get_project_script"), [
    { workspace_id: "ws-1", project_id: "proj-1", view: "state" },
    { workspace_id: "ws-1", project_id: "proj-1", view: "content" },
  ]);
  assert.equal(out.script.chars, written.length);
  assert.equal(out.script.hasText, true);
  assert.deepEqual(out.state, { breakdown: { status: "in_progress" } });
  assert.equal(JSON.stringify(out).includes("Shelly"), false, "the diagnostic never sends the owner's text back");
});

test("studioProjects: picker reads ids/names from list_projects and never guesses an address", async (t) => {
  const answer = structured({ projects: [
    { project_id: "11111111-1111-4111-8111-111111111111", name: "Shelly", studio_url: "https://higgsfield.ai/studio/project/one", default_folder_id: "folder-one" },
    { id: "22222222-2222-4222-8222-222222222222", title: "Samantha" },
    { project_id: "not-an-id", name: "skip me" },
  ] });
  const fake = await withTools(t, { list_projects: () => answer });
  assert.deepEqual(await provider(fake).studioProjects("ws-1"), [
    { projectId: "11111111-1111-4111-8111-111111111111", name: "Shelly", studioUrl: "https://higgsfield.ai/studio/project/one", defaultFolderId: "folder-one" },
    { projectId: "22222222-2222-4222-8222-222222222222", name: "Samantha", studioUrl: "", defaultFolderId: "" },
  ]);
  assert.deepEqual(fake.calls("list_projects"), [{ workspace_id: "ws-1", surface: "cinematic_studio", archived: false }]);
});

test("brief 029, studioProjects keeps the folder list_projects names for a project — default_folder_id, as a plain id — and makes none up", async (t) => {
  const id = (n: number): string => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;
  const answer = structured({ projects: [
    { project_id: id(1), name: "has a folder", default_folder_id: "9f8e7d6c-1111-4222-8333-444455556666" },
    // Anything that is not a plain id is not a folder to generate into: no folder, never a guess from another field.
    { project_id: id(2), name: "no folder" },
    { project_id: id(3), name: "empty", default_folder_id: "" },
    { project_id: id(4), name: "a number", default_folder_id: 7 },
    { project_id: id(5), name: "an object", default_folder_id: { id: "folder-5" }, folder_id: "folder-other", id: "not-the-folder" },
    { project_id: id(6), name: "not an id", default_folder_id: "a folder / with spaces" },
  ] });
  const fake = await withTools(t, { list_projects: () => answer });
  const choices = await provider(fake).studioProjects("ws-1");
  assert.deepEqual(choices.map((choice) => [choice.name, choice.defaultFolderId]), [
    ["has a folder", "9f8e7d6c-1111-4222-8333-444455556666"],
    ["no folder", ""],
    ["empty", ""],
    ["a number", ""],
    ["an object", ""],
    ["not an id", ""],
  ]);
  // The same read-only call as before, with the same arguments — and nothing else.
  assert.deepEqual(fake.calls("list_projects"), [{ workspace_id: "ws-1", surface: "cinematic_studio", archived: false }]);
});

test("appliedState: reads links from view state and never repeats an apply", async (t) => {
  const answer = structured({ breakdown: { status: "ready", id: "bd-1" }, links: { episodes: { e1: "f1" }, elements: { s1: "el1" }, can_undo: true } });
  const fake = await withTools(t, { get_project_script: () => answer });
  assert.deepEqual(await provider(fake).appliedState("ws-1", "proj-1"), { applied: true, episodes: 1, elements: 1, canUndo: true });
  assert.deepEqual(fake.calls("get_project_script"), [{ workspace_id: "ws-1", project_id: "proj-1", view: "state" }]);
  const empty = await withTools(t, { get_project_script: () => structured({ links: {} }) });
  assert.deepEqual(await provider(empty).appliedState("ws-1", "proj-1"), { applied: false, episodes: 0, elements: 0, canUndo: false });
});

test("brief 027, createStudioProject: create_project with { name, workspace_id, idempotency_key, surface: \"cinematic_studio\" } — and its answer as { projectId, workspaceId, studioUrl, defaultFolderId }", async (t) => {
  let answer: ToolAnswer = structured(CREATED);
  const fake = await withTools(t, { create_project: () => answer });
  const p = provider(fake);
  assert.equal(HIGGSFIELD_MCP_STUDIO_SURFACE, "cinematic_studio");

  assert.deepEqual(await p.createStudioProject("  第一章　風起  ", "ws-mine", IDEMPOTENCY_KEY), {
    projectId: "proj-1",
    workspaceId: "ws-mine",
    studioUrl: "https://higgsfield.example.test/studio/proj-1",
    defaultFolderId: "folder-1",
  });
  // Exactly these four arguments, the name trimmed; sent once.
  assert.deepEqual(fake.calls("create_project"), [{ name: "第一章　風起", workspace_id: "ws-mine", idempotency_key: IDEMPOTENCY_KEY, surface: "cinematic_studio" }]);

  // Without a workspace of its own the answer is in the one that was asked for; without a folder there is none.
  answer = structured({ project_id: "proj-2" });
  assert.deepEqual(await p.createStudioProject("B", "ws-mine", IDEMPOTENCY_KEY), { projectId: "proj-2", workspaceId: "ws-mine", studioUrl: "" });
  // The address is opened in a tab: only a plain https one is passed on — anything else is no address, and the project is still the project.
  for (const studio_url of ["http://higgsfield.example.test/studio/p", "javascript:alert(1)", "https://user:pass@higgsfield.example.test/p", "file:///etc/passwd", "not a url", 7, null]) {
    answer = structured({ ...CREATED, studio_url });
    assert.equal((await p.createStudioProject("B", "ws-mine", IDEMPOTENCY_KEY)).studioUrl, "", JSON.stringify(studio_url));
  }

  // No project id — or one that is not an id: a throw that says a project may exist. No id is made up.
  for (const output of [{}, { project_id: "" }, { project_id: 12 }, { studio_url: CREATED.studio_url }, { project_id: "https://higgsfield.example.test/p" }]) {
    answer = structured(output);
    await assert.rejects(
      p.createStudioProject("B", "ws-mine", IDEMPOTENCY_KEY),
      (err: Error) => err.message === `higgsfield-mcp: unexpected create_project answer (no project_id): ${JSON.stringify(output)} — a project may or may not have been created: check Higgsfield Studio before trying again.`,
      JSON.stringify(output),
    );
  }
  answer = structured({ error: { message: `workspace is full (${TOKEN})` } });
  await assert.rejects(p.createStudioProject("B", "ws-mine", IDEMPOTENCY_KEY), (err: Error) => err.message === "higgsfield-mcp: create_project failed: workspace is full ([redacted])");
  answer = refusal("no projects on this plan");
  await assert.rejects(p.createStudioProject("B", "ws-mine", IDEMPOTENCY_KEY), (err: Error) => err.message === "higgsfield-mcp: create_project was refused: no projects on this plan ([redacted])");

  // What cannot be a project is refused before anything is sent.
  const asked = fake.requests.length;
  assert.equal(HIGGSFIELD_MCP_MAX_PROJECT_NAME_CHARS, 120);
  for (const name of ["", "   ", "x".repeat(121), undefined, 7]) {
    await assert.rejects(p.createStudioProject(name as unknown as string, "ws-mine", IDEMPOTENCY_KEY), /^Error: higgsfield-mcp: the project name must be a non-empty string of at most 120 characters$/, JSON.stringify(name));
  }
  for (const workspace of ["", "ws mine", "https://x.example/ws", undefined]) {
    await assert.rejects(p.createStudioProject("B", workspace as unknown as string, IDEMPOTENCY_KEY), /^Error: higgsfield-mcp: the workspace id is not a usable id$/, JSON.stringify(workspace));
  }
  for (const key of ["", "short", "has a space in it", undefined]) {
    await assert.rejects(p.createStudioProject("B", "ws-mine", key as unknown as string), /^Error: higgsfield-mcp: the idempotency key must be a plain id of at least 8 characters$/, JSON.stringify(key));
  }
  assert.equal(fake.requests.length, asked);
  assert.equal(await p.createStudioProject("x".repeat(120), "ws-mine", IDEMPOTENCY_KEY).then(() => "sent", () => "refused"), "refused", "the tool's refusal still stands");
  assert.equal(fake.calls("create_project").at(-1).name.length, 120);
});

test("brief 027, createStudioProject: a call that got no answer is sent again once, with the same idempotency key — a refusal is not, and neither is anything else", async (t) => {
  // 1. No answer in time: the same arguments again, and the second answer is the project.
  let hang = 1;
  const slow = await fakeMcp(t, {
    intercept: (seen, res) => {
      if (seen.body?.method !== "tools/call") {
        return false;
      }
      if (hang > 0) {
        hang -= 1;
        return true; // read, and never answered
      }
      json(res, 200, { jsonrpc: "2.0", id: seen.body.id, result: structured(CREATED) });
      return true;
    },
  });
  const hurried = provider(slow, { submitTimeoutMs: 5 });
  assert.equal((await hurried.createStudioProject("A", "ws-mine", IDEMPOTENCY_KEY)).projectId, "proj-1");
  const sent = slow.calls("create_project");
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1], sent[0], "the retry is the same call");
  assert.deepEqual(sent.map((args) => args.idempotency_key), [IDEMPOTENCY_KEY, IDEMPOTENCY_KEY]);

  // Never an answer: two tries, then a throw that says a project may exist — not a loop, and no third key.
  hang = Number.POSITIVE_INFINITY;
  await assert.rejects(
    hurried.createStudioProject("A", "ws-mine", "idem-second-attempt"),
    /^Error: higgsfield-mcp: tools\/call create_project got no answer \(no answer within 0 s — if a firewall prompt for node is waiting, answer it and try again\) — it may or may not have been carried out: check the project in Higgsfield Studio before trying again$/,
  );
  assert.deepEqual(slow.calls("create_project").slice(2).map((args) => args.idempotency_key), ["idem-second-attempt", "idem-second-attempt"]);

  // 2. A 5xx says nothing of whether the project was made: again, once, with the same key.
  const flaky = await withTools(t, { create_project: (_args, nth) => (nth === 1 ? { http: 503 } : structured(CREATED)) });
  assert.equal((await provider(flaky).createStudioProject("A", "ws-mine", IDEMPOTENCY_KEY)).projectId, "proj-1");
  assert.deepEqual(flaky.calls("create_project").map((args) => args.idempotency_key), [IDEMPOTENCY_KEY, IDEMPOTENCY_KEY]);
  const down = await withTools(t, { create_project: () => ({ http: 502 }) });
  await assert.rejects(provider(down).createStudioProject("A", "ws-mine", IDEMPOTENCY_KEY), (err: Error) => err.message === "higgsfield-mcp: tools/call create_project → HTTP 502: upstream said no ([redacted])");
  assert.equal(down.calls("create_project").length, 2);

  // 3. What is an answer is not asked again: a refusal by the tool, by JSON-RPC, by HTTP 4xx.
  for (const answer of [refusal("no"), { rpcError: { code: -32000, message: "bad arguments" } }, { http: 400 }, { http: 429 }] as ToolAnswer[]) {
    const fake = await withTools(t, { create_project: () => answer });
    await assert.rejects(provider(fake).createStudioProject("A", "ws-mine", IDEMPOTENCY_KEY), (err: Error) => !err.message.includes(TOKEN), JSON.stringify(answer));
    assert.equal(fake.calls("create_project").length, 1, JSON.stringify(answer));
  }

  // 4. The other calls are sent once whatever happens: only create_project has a key to go by.
  const other = await withTools(t, { update_project_script: () => ({ http: 503 }), get_project_script: () => ({ http: 503 }), list_workspaces: () => ({ http: 503 }) });
  const once = provider(other);
  await assert.rejects(once.writeProjectScript("ws-mine", "proj-1", "text"), (err: Error) => err.message === "higgsfield-mcp: tools/call update_project_script → HTTP 503: upstream said no ([redacted])");
  await assert.rejects(once.startBreakdown("ws-mine", "proj-1"), /HTTP 503/);
  await assert.rejects(once.applyBreakdown("ws-mine", "proj-1", "bd-1"), /HTTP 503/);
  await assert.rejects(once.projectBreakdown("ws-mine", "proj-1"), /HTTP 503/);
  await assert.rejects(once.selectedWorkspace(), /HTTP 503/);
  assert.equal(other.calls("update_project_script").length, 3);
  assert.equal(other.calls("get_project_script").length, 1);
  assert.equal(other.calls("list_workspaces").length, 1);
});

test("brief 027, writeProjectScript: update_project_script with action { type: \"write\", content } — the whole text, unchanged, in one call", async (t) => {
  let answer: ToolAnswer = structured({ script: { length: 1 }, links: {} });
  const fake = await withTools(t, { update_project_script: () => answer });
  const p = provider(fake);
  assert.equal(HIGGSFIELD_MCP_MAX_SCRIPT_CHARS, 500_000);

  // Paragraphs, leading and trailing white space, quotes, CJK, an emoji: what is sent is what was given.
  const chapter = "\n\n  第一章　風起\r\n\r\n「你來了。」林說。\n\tHe said: \"wait\" — and left. 🌧️\n\n";
  await p.writeProjectScript("ws-mine", "proj-1", chapter);
  // The longest text the tool takes goes in one call too.
  const longest = "風".repeat(HIGGSFIELD_MCP_MAX_SCRIPT_CHARS - 1) + "\n";
  await p.writeProjectScript("ws-mine", "proj-1", longest);
  const sent = fake.calls("update_project_script");
  assert.deepEqual(sent[0], { workspace_id: "ws-mine", project_id: "proj-1", action: { type: "write", content: chapter } });
  assert.equal(sent.length, 2, "one call per text: nothing is cut into parts");
  assert.equal(sent[1].action.content === longest, true, "all 500 000 characters, as they were");
  assert.deepEqual(Object.keys(sent[1].action), ["type", "content"]);

  // Refused, or answered with an error: a throw with the reason, without the token.
  answer = refusal("script too long for this plan");
  await assert.rejects(p.writeProjectScript("ws-mine", "proj-1", chapter), (err: Error) => err.message === "higgsfield-mcp: update_project_script (write) was refused: script too long for this plan ([redacted])");
  answer = structured({ error: `project is locked (${TOKEN})` });
  await assert.rejects(p.writeProjectScript("ws-mine", "proj-1", chapter), (err: Error) => err.message === "higgsfield-mcp: update_project_script (write) failed: project is locked ([redacted])");

  // Nothing to write, too much to write, or no project to write to: refused before anything is sent.
  const asked = fake.requests.length;
  for (const empty of ["", "  \n\t ", undefined, 7]) {
    await assert.rejects(p.writeProjectScript("ws-mine", "proj-1", empty as unknown as string), /^Error: higgsfield-mcp: the script must be a non-empty string$/, JSON.stringify(empty));
  }
  await assert.rejects(p.writeProjectScript("ws-mine", "proj-1", "風".repeat(HIGGSFIELD_MCP_MAX_SCRIPT_CHARS + 1)), /^Error: higgsfield-mcp: the script is longer than 500000 characters \(it has 500001\)$/);
  for (const [workspace, project] of [["", "proj-1"], ["ws-mine", ""], ["ws mine", "proj-1"], ["ws-mine", "https://x.example/p"]]) {
    await assert.rejects(p.writeProjectScript(workspace, project, chapter), /^Error: higgsfield-mcp: the workspace id or the project id is not a usable id$/);
  }
  assert.equal(fake.requests.length, asked);
});

test("brief 027, startBreakdown and projectBreakdown: action { type: \"start_breakdown\" }, then get_project_script with view \"breakdown\" until it is ready or failed — characters and episodes as Higgsfield wrote them", async (t) => {
  let started: ToolAnswer = structured({ breakdown: { id: "bd-1", status: "pending" } });
  let state: Record<string, unknown> = { breakdown: { id: "bd-1", status: "pending" } };
  const fake = await withTools(t, { update_project_script: () => started, get_project_script: () => structured({ script: { length: 9 }, ...state, links: {} }) });
  const p = provider(fake);

  assert.equal(await p.startBreakdown("ws-mine", "proj-1"), "bd-1");
  assert.deepEqual(fake.calls("update_project_script"), [{ workspace_id: "ws-mine", project_id: "proj-1", action: { type: "start_breakdown" } }]);
  // The id under the tool's other name for it — and an answer that names none is `""`, not a made-up id.
  started = structured({ breakdown_id: "bd-2" });
  assert.equal(await p.startBreakdown("ws-mine", "proj-1"), "bd-2");
  for (const output of [{}, { ok: true }, { breakdown: {} }, { breakdown: { id: 7 } }, { breakdown_id: "" }, { id: "proj-1" }]) {
    started = structured(output);
    assert.equal(await p.startBreakdown("ws-mine", "proj-1"), "", JSON.stringify(output));
  }
  started = refusal("the script is empty");
  await assert.rejects(p.startBreakdown("ws-mine", "proj-1"), (err: Error) => err.message === "higgsfield-mcp: update_project_script (start_breakdown) was refused: the script is empty ([redacted])");

  // Still being made: the tool's own word, nothing listed.
  assert.deepEqual(await p.projectBreakdown("ws-mine", "proj-1"), { id: "bd-1", status: "pending", characters: [], episodes: [] });
  assert.deepEqual(await p.projectBreakdown("ws-mine", "proj-1", "bd-1"), { id: "bd-1", status: "pending", characters: [], episodes: [] });
  // The breakdown id goes along only when one is asked about.
  assert.deepEqual(fake.calls("get_project_script"), [
    { workspace_id: "ws-mine", project_id: "proj-1", view: "breakdown" },
    { workspace_id: "ws-mine", project_id: "proj-1", view: "breakdown", breakdown_id: "bd-1" },
  ]);
  state = { breakdown: { id: "bd-1", status: "Processing" } };
  assert.equal((await p.projectBreakdown("ws-mine", "proj-1")).status, "processing");

  // Ready: the characters and the episodes, in the tool's order.
  state = {
    breakdown: {
      id: "bd-1",
      status: "ready",
      characters: [
        { name: "林", description: "三十多歲的瘦高男子，\n灰色羊毛大衣。" },
        { name: "  Mei  ", description: "" },
        { name: "", description: "nobody" },
        { description: "no name either" },
        "Old Chen",
        { name: `Spy ${TOKEN}`, description: `knows ${TOKEN}` },
        7,
      ],
      episodes: [
        { key: "ep-1", ordinal: 1, title: "風起", scenes: [{ id: "s1" }] },
        { key: "ep-2", ordinal: 2, title: "" },
        { key: 3, title: "No number" },
        { ordinal: 9 },
        { title: "Title only", ordinal: "9" },
      ],
      extra: "kept out",
    },
  };
  assert.deepEqual(await p.projectBreakdown("ws-mine", "proj-1", "bd-1"), {
    id: "bd-1",
    status: "ready",
    characters: [
      { name: "林", description: "三十多歲的瘦高男子， 灰色羊毛大衣。" },
      { name: "Mei" },
      { name: "Old Chen" },
      { name: "Spy [redacted]", description: "knows [redacted]" },
    ],
    episodes: [
      { key: "ep-1", ordinal: 1, title: "風起" },
      { key: "ep-2", ordinal: 2, title: "" },
      // No number of its own: its place in the tool's list (the third).
      { key: "3", ordinal: 3, title: "No number" },
      // A number that is a string is not one: its place again (the fifth).
      { key: "", ordinal: 5, title: "Title only" },
    ],
  });

  // Failed: with the reason when the tool gives one — never a throw, the status is the answer.
  state = { breakdown: { id: "bd-1", status: "failed", error: { message: `the script has no dialogue (${TOKEN})` } } };
  assert.deepEqual(await p.projectBreakdown("ws-mine", "proj-1"), { id: "bd-1", status: "failed", characters: [], episodes: [], error: "the script has no dialogue ([redacted])" });
  state = { breakdown: { id: "bd-1", status: "failed" } };
  assert.deepEqual(await p.projectBreakdown("ws-mine", "proj-1"), { id: "bd-1", status: "failed", characters: [], episodes: [] });

  // No breakdown in the answer (none was started, or it is not there yet): no status is made up for it.
  state = {};
  assert.deepEqual(await p.projectBreakdown("ws-mine", "proj-1"), { id: "", status: "", characters: [], episodes: [] });
  assert.deepEqual(await p.projectBreakdown("ws-mine", "proj-1", "bd-1"), { id: "bd-1", status: "", characters: [], episodes: [] });
  // A status that is not a word is not passed on.
  state = { breakdown: { id: "bd-1", status: "<b>ready</b>" } };
  assert.equal((await p.projectBreakdown("ws-mine", "proj-1")).status, "");

  // Asking is one get_project_script each time: it starts nothing and applies nothing.
  const gets = fake.calls("get_project_script");
  assert.equal(gets.every((args) => args.view === "breakdown"), true);
  assert.equal(fake.calls("update_project_script").every((args) => args.action.type === "start_breakdown"), true);
  await assert.rejects(p.projectBreakdown("ws-mine", "proj-1", "not an id"), /^Error: higgsfield-mcp: the workspace id, the project id or the breakdown id is not a usable id$/);
  assert.equal(fake.calls("get_project_script").length, gets.length);
});

test("brief 027, applyPreview and applyBreakdown: view \"apply_preview\" shows what apply would create; action { type: \"apply\", breakdown_id } applies — and neither calls the other", async (t) => {
  let preview: ToolAnswer = structured({ script: { content: "the whole chapter again" }, apply_preview: { characters: [{ name: "林" }], episodes: [{ key: "ep-1", scenes: 4 }], note: `seen by ${TOKEN}` }, links: { studio: "https://higgsfield.example.test/studio/proj-1" } });
  let applied: ToolAnswer = structured({ ok: true });
  const fake = await withTools(t, { get_project_script: () => preview, update_project_script: () => applied });
  const p = provider(fake);

  // The tool's answer as it is — minus the script it repeats, and without the token.
  assert.deepEqual(await p.applyPreview("ws-mine", "proj-1", "bd-1"), {
    apply_preview: { characters: [{ name: "林" }], episodes: [{ key: "ep-1", scenes: 4 }], note: "seen by [redacted]" },
    links: { studio: "https://higgsfield.example.test/studio/proj-1" },
  });
  assert.deepEqual(fake.calls("get_project_script"), [{ workspace_id: "ws-mine", project_id: "proj-1", view: "apply_preview", breakdown_id: "bd-1" }]);
  assert.equal(fake.calls("update_project_script").length, 0, "looking applies nothing");

  await p.applyBreakdown("ws-mine", "proj-1", "bd-1");
  assert.deepEqual(fake.calls("update_project_script"), [{ workspace_id: "ws-mine", project_id: "proj-1", action: { type: "apply", breakdown_id: "bd-1" } }]);
  assert.equal(fake.calls("get_project_script").length, 1, "applying asks for no preview of its own: who calls it has looked");

  // Refusals, said without the token.
  preview = refusal("the breakdown is not ready");
  await assert.rejects(p.applyPreview("ws-mine", "proj-1", "bd-1"), (err: Error) => err.message === "higgsfield-mcp: get_project_script (apply_preview) was refused: the breakdown is not ready ([redacted])");
  preview = { content: [{ type: "text", text: "nothing structured" }] };
  await assert.rejects(p.applyPreview("ws-mine", "proj-1", "bd-1"), (err: Error) => err.message === "higgsfield-mcp: unexpected get_project_script (apply_preview) answer (not an object): nothing structured");
  applied = refusal("not enough credits");
  await assert.rejects(p.applyBreakdown("ws-mine", "proj-1", "bd-1"), (err: Error) => err.message === "higgsfield-mcp: update_project_script (apply) was refused: not enough credits ([redacted])");

  // Without the id of a breakdown there is nothing to preview and nothing to apply: refused before anything is sent.
  const asked = fake.requests.length;
  for (const id of ["", "bd 1", undefined, "https://x.example/bd"]) {
    await assert.rejects(p.applyPreview("ws-mine", "proj-1", id as unknown as string), /^Error: higgsfield-mcp: the breakdown id is not a usable id$/, JSON.stringify(id));
    await assert.rejects(p.applyBreakdown("ws-mine", "proj-1", id as unknown as string), /^Error: higgsfield-mcp: the breakdown id is not a usable id$/, JSON.stringify(id));
  }
  assert.equal(fake.requests.length, asked);
  // A Studio call generates nothing.
  assert.equal(fake.calls("generate_video").length + fake.calls("generate_image").length, 0);
});

// ---- Brief 028: what a render of a Studio project is made from -------------------------------------
//
// Read-only: `get_project_script` and nothing else. Which fields an episode carries beyond `key`,
// `ordinal` and `title` is not known from a live answer; the fake carries some, and nothing here
// says the real server does.

test("brief 028, renderMaterial: one read of view \"state\" — Higgsfield's characters and episodes, each episode's own text when it carries one, the field names it had, the apply's links and the folder", async (t) => {
  const state = structured({
    project_id: "proj-1",
    default_folder_id: "folder-9",
    script: { length: 120 },
    breakdown: {
      id: "bd-1",
      status: "ready",
      characters: [{ name: "林", description: `瘦高男子，\n灰色大衣 ${TOKEN}` }, { name: "Mei" }],
      episodes: [
        { key: "ep-1", ordinal: 1, title: "風起", summary: "林在河邊等人。\n夜色很深。", scenes: [{ id: "s-1" }] },
        { key: "ep-2", ordinal: 2, title: "夜雨", synopsis: "", description: "Mei 冒雨趕來。" },
        { key: "ep-3", ordinal: 3, title: "天亮", summary: 7 },
        { summary: "an entry with neither key nor title is no episode" },
      ],
    },
    links: { episodes: { "ep-1": "f1", "ep-2": "f2" }, elements: { a: 1, b: 2, c: 3 }, can_undo: true },
  });
  const fake = await withTools(t, { get_project_script: () => state });
  const material = await provider(fake).renderMaterial("ws-1", "proj-1", "bd-1");
  assert.deepEqual(material, {
    breakdownId: "bd-1",
    status: "ready",
    characters: [{ name: "林", description: "瘦高男子， 灰色大衣 [redacted]" }, { name: "Mei" }],
    episodes: [
      { key: "ep-1", ordinal: 1, title: "風起", text: "林在河邊等人。 夜色很深。" },
      // The first text field that holds a text: an empty one is passed over.
      { key: "ep-2", ordinal: 2, title: "夜雨", text: "Mei 冒雨趕來。" },
      // A field that is not a text is not one: this episode says nothing of itself, and nothing is put there for it.
      { key: "ep-3", ordinal: 3, title: "天亮", text: "" },
    ],
    // Names only — what the first live run will show of the answer's shape. Never a value.
    episodeFields: ["key", "ordinal", "title", "summary", "scenes", "synopsis", "description"],
    applied: { applied: true, episodes: 2, elements: 3, canUndo: true },
    defaultFolderId: "folder-9",
  });
  // One call, a read: nothing started, applied or generated; the script was not asked for.
  assert.deepEqual(fake.calls("get_project_script"), [{ workspace_id: "ws-1", project_id: "proj-1", view: "state" }]);
  assert.deepEqual(fake.rpc("tools/call").map((request) => request.body.params.name), ["get_project_script"]);
});

test("brief 028, renderMaterial: a state that does not list the episodes of the breakdown asked about is followed by view \"breakdown\" with its id — and refusals are said, not papered over", async (t) => {
  const breakdown = { id: "bd-2", status: "ready", characters: [{ name: "林" }], episodes: [{ key: "ep-1", ordinal: 1, title: "風起" }] };
  for (const [what, ofState] of [
    ["no breakdown in the state", {}],
    ["a breakdown with no episodes", { breakdown: { id: "bd-2", status: "ready", episodes: [] } }],
    ["another breakdown's", { breakdown: { id: "bd-1", status: "ready", episodes: [{ key: "old", title: "the one before" }] } }],
  ] as [string, Record<string, unknown>][]) {
    const fake = await withTools(t, { get_project_script: (args: { view: string }) => structured(args.view === "state" ? { ...ofState, links: {} } : { breakdown }) });
    const material = await provider(fake).renderMaterial("ws-1", "proj-1", "bd-2");
    assert.deepEqual(fake.calls("get_project_script"), [
      { workspace_id: "ws-1", project_id: "proj-1", view: "state" },
      { workspace_id: "ws-1", project_id: "proj-1", view: "breakdown", breakdown_id: "bd-2" },
    ], what);
    assert.deepEqual(material, {
      breakdownId: "bd-2",
      status: "ready",
      characters: [{ name: "林" }],
      episodes: [{ key: "ep-1", ordinal: 1, title: "風起", text: "" }],
      episodeFields: ["key", "ordinal", "title"],
      applied: { applied: false, episodes: 0, elements: 0, canUndo: false },
    }, what);
  }
  // Neither view lists an episode: none is made up.
  const none = await withTools(t, { get_project_script: () => structured({ links: {} }) });
  assert.deepEqual((await provider(none).renderMaterial("ws-1", "proj-1", "bd-2")).episodes, []);

  const refused = await withTools(t, { get_project_script: () => refusal("project not found") });
  const p = provider(refused);
  await assert.rejects(p.renderMaterial("ws-1", "proj-1", "bd-2"), (err: Error) => err.message === "higgsfield-mcp: get_project_script (state) was refused: project not found ([redacted])");
  // An id that is not one is refused before anything is sent.
  const asked = refused.requests.length;
  for (const id of ["", "bd 1", undefined, "https://x.example/bd"]) {
    await assert.rejects(p.renderMaterial("ws-1", "proj-1", id as unknown as string), /^Error: higgsfield-mcp: the breakdown id is not a usable id$/, JSON.stringify(id));
  }
  assert.equal(refused.requests.length, asked);
});

test("brief 028, projectScript: view \"content\", the script as it was written — cut at its end to what was asked for, never anything else of the answer", async (t) => {
  const written = `第一章　風起\n\n「你來了。」林說。${TOKEN}`;
  let answer: ToolAnswer = structured({ script: { content: written, version: "v7" } });
  const fake = await withTools(t, { get_project_script: () => answer });
  const p = provider(fake);
  assert.equal(await p.projectScript("ws-1", "proj-1"), written.replace(TOKEN, "[redacted]"));
  assert.deepEqual(fake.calls("get_project_script"), [{ workspace_id: "ws-1", project_id: "proj-1", view: "content" }]);
  assert.equal(await p.projectScript("ws-1", "proj-1", 6), "第一章　風起");
  // The other places the text may be; an answer with none is no script — nothing stands in for it.
  for (const [output, expected] of [
    [{ script: { text: "a" } }, "a"],
    [{ content: "b" }, "b"],
    [{ text: "c" }, "c"],
    [{ script: { length: 9, version: "v1" } }, ""],
    [{ script: { content: 7 } }, ""],
  ] as [Record<string, unknown>, string][]) {
    answer = structured(output);
    assert.equal(await p.projectScript("ws-1", "proj-1"), expected, JSON.stringify(output));
  }
  answer = refusal("no script");
  await assert.rejects(p.projectScript("ws-1", "proj-1"), (err: Error) => err.message === "higgsfield-mcp: get_project_script (content) was refused: no script ([redacted])");
  assert.equal(fake.calls("update_project_script").length + fake.calls("generate_video").length + fake.calls("generate_video_batch").length, 0, "reading changes and generates nothing");
});

test("brief 028, submitBatch: a render's requests go out as one generate_video_batch — { requests: [{ index, params }] }, each with the project's folder_id in params", async (t) => {
  const fake = await withTools(t, {
    generate_video_batch: (args: { requests: { index: number }[] }) => structured({ jobs: args.requests.map(({ index }) => ({ index, job_id: `job-${index + 1}`, status: "pending" })) }),
  });
  const jobs = await provider(fake).submitBatch([
    { model: "auto", prompt: "風起", providerOptions: { folder_id: "folder-1" } },
    { model: "auto", prompt: "夜雨", providerOptions: { folder_id: "folder-1" } },
  ]);
  assert.deepEqual(fake.calls("generate_video_batch"), [
    {
      requests: [
        { index: 0, params: { model: "auto", prompt: "風起", duration: 5, aspect_ratio: "16:9", folder_id: "folder-1" } },
        { index: 1, params: { model: "auto", prompt: "夜雨", duration: 5, aspect_ratio: "16:9", folder_id: "folder-1" } },
      ],
    },
  ]);
  assert.deepEqual(jobs.map(({ jobId, status }) => [jobId, status]), [["job-1", "queued"], ["job-2", "queued"]]);
});

test("these tests never left this machine", () => {
  assert.deepEqual(LEFT_THE_MACHINE, []);
});
