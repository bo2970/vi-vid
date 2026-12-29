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
  HIGGSFIELD_MCP_DEFAULTS,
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

test("these tests never left this machine", () => {
  assert.deepEqual(LEFT_THE_MACHINE, []);
});
