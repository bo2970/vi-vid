import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import path from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";

import { ComfyProvider, MockProvider } from "../../../packages/providers/src/index.ts";
import type { Job, VideoProvider, VideoRequest } from "../../../packages/providers/src/index.ts";
import { createServer } from "../src/server.ts";
import type { ServerOptions } from "../src/server.ts";
import type { FfmpegRunner } from "../src/stitch.ts";

const KEY = "sk-test-SECRET-0123456789";
const REQUEST: VideoRequest = { model: "mock/t2v", prompt: "a cat walks in", durationSec: 4 };

interface Reply {
  status: number;
  headers: Headers;
  text: string;
  json: any;
}

interface Harness {
  call(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<Reply>;
  /** Every response seen so far (status line aside): headers and body, as text. */
  seen: string[];
  logs: string[];
}

/** Boot a server on an ephemeral loopback port; it is torn down when the test ends. */
async function start(t: TestContext, opts: ServerOptions = {}): Promise<Harness> {
  const logs: string[] = [];
  const seen: string[] = [];
  const server = createServer({ log: (line) => logs.push(line), ...opts });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  async function call(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<Reply> {
    const init: RequestInit = { method, headers };
    if (body !== undefined) {
      init.headers = { "Content-Type": "application/json", ...headers };
      init.body = typeof body === "string" ? body : JSON.stringify(body);
    }
    const res = await fetch(base + path, init);
    const text = await res.text();
    seen.push(JSON.stringify([...res.headers]) + text);
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { status: res.status, headers: res.headers, text, json };
  }

  return { call, seen, logs };
}

/** A factory that hands out one shared mock (its job state lives in the instance). */
function mockFactory(mock: VideoProvider, keys: string[] = []) {
  return (apiKey: string) => {
    keys.push(apiKey);
    return mock;
  };
}

/** A provider whose every method can be overridden; the defaults throw. */
function stubProvider(overrides: Partial<VideoProvider>): VideoProvider {
  return {
    id: "stub",
    capabilities: { textToVideo: true, imageToVideo: false, reportsCost: false },
    submit: async () => {
      throw new Error("stub: submit not expected");
    },
    poll: async () => {
      throw new Error("stub: poll not expected");
    },
    fetch: async () => {
      throw new Error("stub: fetch not expected");
    },
    ...overrides,
  };
}

function generateBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { provider: "fal", apiKey: KEY, request: REQUEST, ...overrides };
}

test("GET /health lists the default providers", async (t) => {
  const { call } = await start(t);
  const res = await call("GET", "/health");
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { ok: true, providers: ["fal", "pika", "comfy"] });
});

test("generate → poll → succeeded → /video returns the exact bytes", async (t) => {
  const keys: string[] = [];
  const mock = new MockProvider({ pollsToSucceed: 2, costPerSecondUsd: 0.25 });
  const { call } = await start(t, { providers: { fal: mockFactory(mock, keys) } });

  const created = await call("POST", "/generate", generateBody());
  assert.equal(created.status, 201);
  assert.match(created.headers.get("content-type") ?? "", /^application\/json/);
  const { id } = created.json;
  assert.match(id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(created.json, { id, provider: "fal", status: "queued" });

  const running = await call("GET", `/jobs/${id}`);
  assert.equal(running.status, 200);
  assert.deepEqual(running.json, { id, provider: "fal", status: "running" });

  const done = await call("GET", `/jobs/${id}`);
  assert.equal(done.status, 200);
  assert.deepEqual(done.json, {
    id,
    provider: "fal",
    status: "succeeded",
    videoUrl: "mock://videos/mock-1.mp4",
    costUsd: 1,
  });

  const video = await call("GET", `/jobs/${id}/video`);
  assert.equal(video.status, 200);
  assert.equal(video.headers.get("content-type"), "video/mp4");
  assert.equal(video.headers.get("content-length"), String("MOCKVIDEO:mock-1".length));
  assert.equal(video.text, "MOCKVIDEO:mock-1");

  // The adapter is built with the caller's key each time: submit, two polls, one fetch.
  assert.deepEqual(keys, [KEY, KEY, KEY, KEY]);
});

test("/video?download=1 → same bytes as an attachment; the plain route stays inline", async (t) => {
  const mock = new MockProvider({ pollsToSucceed: 1 });
  const { call, logs } = await start(t, { providers: { fal: mockFactory(mock) } });
  const { id } = (await call("POST", "/generate", generateBody())).json;
  assert.equal((await call("GET", `/jobs/${id}`)).json.status, "succeeded");

  const inline = await call("GET", `/jobs/${id}/video`);
  assert.equal(inline.status, 200);
  assert.equal(inline.headers.has("content-disposition"), false);

  const download = await call("GET", `/jobs/${id}/video?download=1`);
  assert.equal(download.status, 200);
  assert.equal(download.headers.get("content-disposition"), `attachment; filename="vivid-${id}.mp4"`);
  assert.equal(download.headers.get("content-type"), "video/mp4");
  assert.equal(download.headers.get("content-length"), inline.headers.get("content-length"));
  assert.equal(download.text, inline.text);
  assert.equal(download.text, "MOCKVIDEO:mock-1");

  // Only `download=1` asks for an attachment.
  for (const query of ["?", "?download=0", "?download", "?other=1"]) {
    const res = await call("GET", `/jobs/${id}/video${query}`);
    assert.equal(res.status, 200, query);
    assert.equal(res.headers.has("content-disposition"), false, query);
    assert.equal(res.text, inline.text, query);
  }
  assert.equal(
    (await call("GET", `/jobs/${id}/video?x=1&download=1`)).headers.get("content-disposition"),
    `attachment; filename="vivid-${id}.mp4"`,
  );

  // The query changes neither the other answers of the route nor the log line.
  assert.equal((await call("GET", "/jobs/nope/video?download=1")).status, 404);
  assert.equal((await call("GET", `/jobs/${id}?download=1`)).headers.has("content-disposition"), false);
  assert.ok(logs.some((line) => line.startsWith(`GET /jobs/${id}/video 200 `)));
  for (const line of logs) {
    assert.equal(line.includes("?"), false, line);
  }
});

test("/video?download=1 before success → 409, with no attachment header", async (t) => {
  const { call } = await start(t, { providers: { fal: mockFactory(new MockProvider({ pollsToSucceed: 2 })) } });
  const { id } = (await call("POST", "/generate", generateBody())).json;
  const res = await call("GET", `/jobs/${id}/video?download=1`);
  assert.equal(res.status, 409);
  assert.deepEqual(res.json, { error: "not ready" });
  assert.equal(res.headers.has("content-disposition"), false);
});

test("a terminal job is polled again, so a late cost is picked up", async (t) => {
  let polls = 0;
  const stub = stubProvider({
    submit: async () => ({ provider: "stub", jobId: "j1", status: "queued" }),
    poll: async (job) => {
      polls += 1;
      const done: Job = { ...job, status: "succeeded", videoUrl: "https://media.example/j1.mp4" };
      return polls >= 2 ? { ...done, costUsd: 0.42 } : done;
    },
  });
  const { call } = await start(t, { providers: { pika: () => stub } });
  const { id } = (await call("POST", "/generate", generateBody({ provider: "pika" }))).json;

  const first = await call("GET", `/jobs/${id}`);
  assert.equal(first.json.status, "succeeded");
  assert.equal("costUsd" in first.json, false);

  const second = await call("GET", `/jobs/${id}`);
  assert.equal(second.json.costUsd, 0.42);
  assert.equal(polls, 2);
});

test("unknown provider → 400", async (t) => {
  const { call } = await start(t, { providers: { fal: mockFactory(new MockProvider()) } });
  for (const provider of ["nope", "constructor", "", 7, undefined]) {
    const res = await call("POST", "/generate", generateBody({ provider }));
    assert.equal(res.status, 400, `provider ${JSON.stringify(provider)}`);
    assert.match(res.json.error, /unknown provider/);
  }
});

test("empty or non-string apiKey → 400", async (t) => {
  const keys: string[] = [];
  const { call } = await start(t, { providers: { fal: mockFactory(new MockProvider(), keys) } });
  for (const apiKey of ["", "   ", 42, null, undefined]) {
    const res = await call("POST", "/generate", generateBody({ apiKey }));
    assert.equal(res.status, 400, `apiKey ${JSON.stringify(apiKey)}`);
    assert.match(res.json.error, /apiKey/);
  }
  assert.deepEqual(keys, [], "no adapter is built for an invalid request");
});

test("missing prompt, model or request → 400", async (t) => {
  const { call } = await start(t, { providers: { fal: mockFactory(new MockProvider()) } });
  const cases: [unknown, RegExp][] = [
    [{ model: "m" }, /request\.prompt/],
    [{ model: "m", prompt: "" }, /request\.prompt/],
    [{ prompt: "p" }, /request\.model/],
    [{ model: "", prompt: "p" }, /request\.model/],
    [undefined, /request/],
    ["a string", /request/],
  ];
  for (const [request, expected] of cases) {
    const res = await call("POST", "/generate", generateBody({ request }));
    assert.equal(res.status, 400, JSON.stringify(request));
    assert.match(res.json.error, expected);
  }
});

test("malformed JSON → 400; a non-object body → 400", async (t) => {
  const { call } = await start(t, { providers: { fal: mockFactory(new MockProvider()) } });
  const malformed = await call("POST", "/generate", "{not json");
  assert.equal(malformed.status, 400);
  assert.deepEqual(malformed.json, { error: "malformed JSON" });
  const array = await call("POST", "/generate", "[1,2]");
  assert.equal(array.status, 400);
});

test("a body over 1 MiB → 413", async (t) => {
  const keys: string[] = [];
  const { call } = await start(t, { providers: { fal: mockFactory(new MockProvider(), keys) } });
  const big = generateBody({ request: { ...REQUEST, prompt: "x".repeat(1024 * 1024) } });
  const res = await call("POST", "/generate", big);
  assert.equal(res.status, 413);
  assert.ok(res.json.error);
  assert.deepEqual(keys, []);
});

test("unknown job → 404 on both job routes", async (t) => {
  const { call } = await start(t, { providers: { fal: mockFactory(new MockProvider()) } });
  for (const path of ["/jobs/nope", "/jobs/nope/video"]) {
    const res = await call("GET", path);
    assert.equal(res.status, 404, path);
    assert.deepEqual(res.json, { error: "unknown job" });
  }
});

test("/video before success → 409", async (t) => {
  const { call } = await start(t, { providers: { fal: mockFactory(new MockProvider({ pollsToSucceed: 2 })) } });
  const { id } = (await call("POST", "/generate", generateBody())).json;
  const queued = await call("GET", `/jobs/${id}/video`);
  assert.equal(queued.status, 409);
  assert.deepEqual(queued.json, { error: "not ready" });
  await call("GET", `/jobs/${id}`); // running
  assert.equal((await call("GET", `/jobs/${id}/video`)).status, 409);
});

test("submit transport error → 502, and the message cannot carry the key", async (t) => {
  const stub = stubProvider({
    submit: async () => {
      throw new Error(`stub: POST https://api.example → HTTP 500 (sent X-API-Key: ${KEY})`);
    },
  });
  const { call } = await start(t, { providers: { fal: () => stub } });
  const res = await call("POST", "/generate", generateBody());
  assert.equal(res.status, 502);
  assert.match(res.json.error, /HTTP 500/);
  assert.equal(res.text.includes(KEY), false);
});

test("poll and fetch transport errors → 502; the job survives", async (t) => {
  let failPoll = true;
  const stub = stubProvider({
    submit: async () => ({ provider: "stub", jobId: "j1", status: "queued" }),
    poll: async (job) => {
      if (failPoll) {
        throw new Error("stub: GET status → HTTP 503");
      }
      return { ...job, status: "succeeded", videoUrl: "https://media.example/j1.mp4" };
    },
    fetch: async () => {
      throw new Error("stub: GET clip → HTTP 404");
    },
  });
  const { call } = await start(t, { providers: { fal: () => stub } });
  const { id } = (await call("POST", "/generate", generateBody())).json;

  const failed = await call("GET", `/jobs/${id}`);
  assert.equal(failed.status, 502);
  assert.match(failed.json.error, /HTTP 503/);

  failPoll = false;
  const ok = await call("GET", `/jobs/${id}`);
  assert.equal(ok.status, 200);
  assert.equal(ok.json.status, "succeeded");

  const video = await call("GET", `/jobs/${id}/video`);
  assert.equal(video.status, 502);
  assert.match(video.json.error, /HTTP 404/);
});

test("a submit the provider rejects is a 201 failed job, not an error", async (t) => {
  // What pika answers for "no balance": a failed job without an id, which cannot be polled.
  const stub = stubProvider({
    submit: async () => ({
      provider: "stub",
      jobId: "",
      status: "failed",
      error: "insufficient_balance: no balance",
      raw: { status: { internal: "detail" } },
    }),
  });
  const { call } = await start(t, { providers: { pika: () => stub } });

  const created = await call("POST", "/generate", generateBody({ provider: "pika" }));
  assert.equal(created.status, 201);
  const { id } = created.json;
  assert.deepEqual(created.json, {
    id,
    provider: "pika",
    status: "failed",
    error: "insufficient_balance: no balance",
  });

  // The job exists and stays readable; the stub's poll would throw if it were called.
  const again = await call("GET", `/jobs/${id}`);
  assert.equal(again.status, 200);
  assert.deepEqual(again.json, created.json);
  assert.equal((await call("GET", `/jobs/${id}/video`)).status, 409);
});

test("a job that fails while polling is reported as failed, not as an error", async (t) => {
  const { call } = await start(t, { providers: { fal: mockFactory(new MockProvider({ failOnPoll: 1 })) } });
  const { id } = (await call("POST", "/generate", generateBody())).json;
  const res = await call("GET", `/jobs/${id}`);
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { id, provider: "fal", status: "failed", error: "mock failure" });
});

test("OPTIONS preflight → 204, and every response carries the CORS headers", async (t) => {
  const { call } = await start(t, { providers: { fal: mockFactory(new MockProvider()) } });
  const preflight = await call("OPTIONS", "/generate");
  assert.equal(preflight.status, 204);
  assert.equal(preflight.text, "");
  assert.equal((await call("OPTIONS", "/anything/at/all")).status, 204);

  const { id } = (await call("POST", "/generate", generateBody())).json;
  const replies = [
    preflight,
    await call("GET", "/health"),
    await call("GET", "/"),
    await call("GET", `/jobs/${id}`),
    await call("GET", `/jobs/${id}/video`), // 409
    await call("GET", "/jobs/nope"), // 404
    await call("POST", "/generate", "{bad"), // 400
    await call("GET", "/generate"), // 405
    await call("GET", "/nowhere"), // 404
  ];
  for (const reply of replies) {
    assert.equal(reply.headers.get("access-control-allow-origin"), "*");
    assert.equal(reply.headers.get("access-control-allow-methods"), "GET,POST,DELETE,OPTIONS");
    assert.equal(reply.headers.get("access-control-allow-headers"), "Content-Type");
  }
});

const CORS_HEADER_NAMES = ["access-control-allow-origin", "access-control-allow-methods", "access-control-allow-headers"];

test("an allowed Origin (the extension, a loopback page) passes, with the CORS headers", async (t) => {
  const mock = new MockProvider();
  const { call } = await start(t, { providers: { fal: mockFactory(mock) } });
  const allowed = [
    "chrome-extension://abcdefghijklmnopabcdefghijklmnop",
    "http://127.0.0.1:9999",
    "http://127.0.0.1",
    "http://localhost:5173",
    "http://localhost",
  ];
  for (const origin of allowed) {
    const res = await call("GET", "/health", undefined, { Origin: origin });
    assert.equal(res.status, 200, origin);
    assert.equal(res.headers.get("access-control-allow-origin"), "*", origin);
    assert.equal(res.headers.get("access-control-allow-methods"), "GET,POST,DELETE,OPTIONS", origin);
    assert.equal(res.headers.get("access-control-allow-headers"), "Content-Type", origin);

    const created = await call("POST", "/generate", generateBody(), { Origin: origin });
    assert.equal(created.status, 201, origin);
  }
});

test("OPTIONS from an allowed Origin → 204 with the CORS headers, DELETE included", async (t) => {
  const { call } = await start(t);
  for (const origin of ["chrome-extension://abcdefghijklmnopabcdefghijklmnop", "http://127.0.0.1:9999"]) {
    const preflight = await call("OPTIONS", "/batches/abc/scenes/def", undefined, {
      Origin: origin,
      "Access-Control-Request-Method": "DELETE",
    });
    assert.equal(preflight.status, 204, origin);
    assert.equal(preflight.text, "");
    assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
    assert.equal(preflight.headers.get("access-control-allow-methods"), "GET,POST,DELETE,OPTIONS");
    assert.equal(preflight.headers.get("access-control-allow-headers"), "Content-Type");
  }
});

test("any other Origin → 403 without CORS headers, before anything is routed", async (t) => {
  const mock = new MockProvider();
  let submits = 0;
  const counting = stubProvider({
    submit: (request) => {
      submits += 1;
      return mock.submit(request);
    },
  });
  const { call, logs } = await start(t, { providers: { fal: mockFactory(counting) } });
  const refused = [
    "https://evil.example",
    "http://evil.example",
    "https://127.0.0.1:8787", // https is not the local server
    "https://localhost",
    "http://localhost.evil.example",
    "http://127.0.0.1.evil.example",
    "http://127.0.0.1@evil.example",
    "http://evil.example/?http://127.0.0.1",
    "http://[::1]:8787",
    "moz-extension://abc",
    "chrome-extension:evil",
    "file://",
    "null",
    "",
  ];
  for (const origin of refused) {
    const requests: [string, string, unknown?][] = [
      ["GET", "/health"],
      ["GET", "/"],
      ["OPTIONS", "/generate"],
      ["POST", "/generate", generateBody()],
      ["GET", "/nowhere"],
      ["DELETE", "/batches/abc/scenes/def"],
    ];
    for (const [method, path, body] of requests) {
      const res = await call(method, path, body, { Origin: origin });
      assert.equal(res.status, 403, `${method} ${path} from ${JSON.stringify(origin)}`);
      assert.deepEqual(res.json, { error: "origin not allowed" });
      for (const name of CORS_HEADER_NAMES) {
        assert.equal(res.headers.has(name), false, `${name} from ${JSON.stringify(origin)}`);
      }
    }
  }
  assert.equal(submits, 0);
  assert.ok(logs.some((line) => /^POST \/generate 403 \d+ms$/.test(line))); // refusals are logged like any request
});

test("a refused Origin still gets its 403 when the body is large", async (t) => {
  const { call } = await start(t);
  const res = await call("POST", "/generate", "x".repeat(1024 * 1024 + 1), { Origin: "https://evil.example" });
  assert.equal(res.status, 403);
  assert.deepEqual(res.json, { error: "origin not allowed" });
});

test("no Origin header (curl, same-origin GETs) → allowed", async (t) => {
  const { call } = await start(t, { providers: { fal: mockFactory(new MockProvider()) } });
  const health = await call("GET", "/health");
  assert.equal(health.status, 200);
  assert.equal(health.headers.get("access-control-allow-origin"), "*");
  assert.equal((await call("POST", "/generate", generateBody())).status, 201);
  assert.equal((await call("OPTIONS", "/generate")).status, 204);
});

test("unknown path → 404; wrong method on a known path → 405", async (t) => {
  const { call } = await start(t, { providers: { fal: mockFactory(new MockProvider()) } });
  const missing = await call("GET", "/nowhere");
  assert.equal(missing.status, 404);
  assert.deepEqual(missing.json, { error: "not found" });
  assert.equal((await call("GET", "/jobs")).status, 404);

  const wrong: [string, string][] = [
    ["GET", "/generate"],
    ["POST", "/health"],
    ["POST", "/"],
    ["POST", "/jobs/abc"],
    ["DELETE", "/jobs/abc/video"],
  ];
  for (const [method, path] of wrong) {
    const res = await call(method, path);
    assert.equal(res.status, 405, `${method} ${path}`);
    assert.ok(res.json.error);
  }
});

test("the API key never appears in a response or a log line; `raw` is never sent", async (t) => {
  const mock = new MockProvider({ pollsToSucceed: 1 });
  const leaky = stubProvider({
    // A provider that quotes the key in a job-level error and in a thrown one.
    submit: async () => ({ provider: "stub", jobId: "j1", status: "failed", error: `key ${KEY} was refused` }),
    poll: async () => {
      throw new Error(`stub: bad header value "Key ${KEY}"`);
    },
  });
  const { call, seen, logs } = await start(t, { providers: { fal: mockFactory(mock), pika: () => leaky } });

  const { id } = (await call("POST", "/generate", generateBody())).json;
  await call("GET", `/jobs/${id}`);
  await call("GET", `/jobs/${id}/video`);
  const refused = await call("POST", "/generate", generateBody({ provider: "pika" }));
  assert.equal(refused.json.error, "key [redacted] was refused");
  assert.equal((await call("GET", `/jobs/${refused.json.id}`)).status, 502);
  await call("POST", "/generate", generateBody({ provider: "nope" }));
  await call("POST", "/generate", generateBody({ request: { model: "m" } }));
  await call("POST", "/generate", JSON.stringify(generateBody()).slice(0, -1)); // malformed, key inside
  await call("GET", "/health");
  await call("GET", "/");
  await call("GET", "/jobs/nope");

  assert.equal(seen.length, 11);
  for (const text of seen) {
    assert.equal(text.includes(KEY), false);
    assert.equal(text.includes('"raw"'), false);
  }
  assert.equal(logs.length, seen.length);
  for (const line of logs) {
    assert.match(line, /^(GET|POST) \/\S* \d{3} \d+ms$/);
    assert.equal(line.includes(KEY), false);
  }
});

test("eviction: with maxJobs=1 the oldest job is gone", async (t) => {
  const { call } = await start(t, { maxJobs: 1, providers: { fal: mockFactory(new MockProvider()) } });
  const first = (await call("POST", "/generate", generateBody())).json.id;
  const second = (await call("POST", "/generate", generateBody())).json.id;
  assert.notEqual(first, second);

  assert.equal((await call("GET", `/jobs/${first}`)).status, 404);
  assert.equal((await call("GET", `/jobs/${first}/video`)).status, 404);
  assert.equal((await call("GET", `/jobs/${second}`)).status, 200);
});

test("GET / serves the self-contained test page", async (t) => {
  const { call } = await start(t);
  const res = await call("GET", "/");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /^text\/html/);
  assert.match(res.text, /^<!doctype html>/);
  assert.match(res.text, /<input id="apiKey" type="password"/);
  for (const model of [
    "pika/pika-h3-flex/text-to-video",
    "pika/pika-2.5/text-to-video",
    "alibaba/wan3.0-video/text-to-video",
    "kling/kling-3.0/text-to-video",
    "fal-ai/kling-video/v3/pro/text-to-video",
    "minimax/h3-max/text-to-video",
  ]) {
    assert.ok(res.text.includes(model), model);
  }
  // The 下載 link next to the video asks the server for an attachment.
  assert.ok(res.text.includes('"/video"'));
  assert.ok(res.text.includes('link.href = src + "?download=1"'));
  assert.ok(res.text.includes("下載"));
  // No external assets, and nothing that would persist the key.
  assert.doesNotMatch(res.text, /https?:\/\//);
  assert.doesNotMatch(res.text, /localStorage|sessionStorage|document\.cookie|indexedDB/);
});

// ---- /translate is gone (brief 010) --------------------------------------------------------------

test("/translate is not a route any more: 404 for every method, and the LLM is never called", async (t) => {
  let llmCalls = 0;
  const llmFetch = (async () => {
    llmCalls += 1;
    return Response.json({ choices: [{ message: { role: "assistant", content: "unused" } }] });
  }) as typeof fetch;
  const { call } = await start(t, { llmFetch });
  const body = {
    text: "He walked into the rain.",
    llm: { apiKey: "sk-llm-SECRET-9876543210", baseUrl: "https://llm.example/v1", model: "test-model" },
    targetLang: "zh-TW",
  };
  for (const method of ["POST", "GET", "DELETE"]) {
    const res = await call(method, "/translate", method === "POST" ? body : undefined);
    // Not a 405: the path is in no list of allowed methods, so no `Allow` header either.
    assert.equal(res.status, 404, method);
    assert.deepEqual(res.json, { error: "not found" });
    assert.equal(res.headers.has("allow"), false, method);
  }
  assert.equal(llmCalls, 0);
});

// ---- Local generation: the `comfy` provider (brief 013) -----------------------------------------

const COMFY_BASE = "http://comfy.test:8188";
const GIB = 1024 ** 3;
const LOCAL_MODEL = "wan2.2-ti2v-5b";

/**
 * An in-memory ComfyUI behind a `fetch`: prompts wait in `pending` until the test calls
 * `finish()`. `maxInFlight` is the most prompts it ever held at once. Never touches the network.
 */
function fakeComfyUi() {
  const pending: string[] = [];
  const history: Record<string, unknown> = {};
  const prompts: { id: string; text: string; frames: number }[] = [];
  const requests: { method: string; path: string; headers: Record<string, string>; body: string }[] = [];
  const state = { freeBytes: 100 * GIB, maxInFlight: 0, down: false };

  const impl = (async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    requests.push({
      method,
      path: url.pathname,
      headers: Object.fromEntries(new Headers(init.headers)),
      body: typeof init.body === "string" ? init.body : "",
    });
    if (url.origin !== COMFY_BASE) {
      throw new Error(`fake ComfyUI: request left the base URL: ${method} ${url}`);
    }
    if (state.down) {
      throw new TypeError("fetch failed");
    }
    if (method === "POST" && url.pathname === "/prompt") {
      const graph = JSON.parse(String(init.body)).prompt;
      const id = `prompt-${prompts.length + 1}`;
      prompts.push({ id, text: graph["6"].inputs.text, frames: graph["55"].inputs.length });
      pending.push(id);
      state.maxInFlight = Math.max(state.maxInFlight, pending.length);
      return Response.json({ prompt_id: id, number: prompts.length, node_errors: {} });
    }
    if (url.pathname === "/queue") {
      return Response.json({ queue_running: pending.map((id, i) => [i, id, {}, {}, []]), queue_pending: [] });
    }
    if (url.pathname === "/system_stats") {
      return Response.json({
        system: { ram_free: state.freeBytes },
        devices: [{ name: "cuda:0 NVIDIA GB10", type: "cuda", index: 0, vram_total: 121.7 * GIB, vram_free: state.freeBytes }],
      });
    }
    if (url.pathname.startsWith("/history/")) {
      const id = url.pathname.slice("/history/".length);
      return Response.json(Object.hasOwn(history, id) ? { [id]: history[id] } : {});
    }
    if (url.pathname === "/view") {
      // The "clip" names the prompt it came from, so a stitched video shows its order.
      const id = (url.searchParams.get("filename") ?? "").replace(/\.mp4$/, "");
      return Object.hasOwn(history, id) ? new Response(`COMFYCLIP:${id};`) : new Response(null, { status: 404 });
    }
    throw new Error(`fake ComfyUI: unscripted fetch: ${method} ${url}`);
  }) as typeof fetch;

  return {
    fetch: impl,
    prompts,
    pending,
    requests,
    state,
    /** The prompt ComfyUI is working on ends: a saved mp4, or an error. */
    finish(ok = true): void {
      const id = pending.shift();
      assert.ok(id, "fake ComfyUI: nothing to finish");
      history[id] = ok
        ? {
            outputs: { "58": { images: [{ filename: `${id}.mp4`, subfolder: "video", type: "output" }], animated: [true] } },
            status: { status_str: "success", completed: true, messages: [] },
          }
        : {
            outputs: {},
            status: {
              status_str: "error",
              completed: false,
              messages: [["execution_error", { node_id: "3", node_type: "KSampler", exception_message: "boom\n" }]],
            },
          };
    },
  };
}

/** A server whose `comfy` provider is the real adapter, talking to the fake ComfyUI. */
async function startLocal(t: TestContext, fake: ReturnType<typeof fakeComfyUi>, opts: ServerOptions = {}): Promise<Harness> {
  return start(t, { comfy: { baseUrl: COMFY_BASE, fetch: fake.fetch, pumpIntervalMs: 0 }, ...opts });
}

/** Stands in for ffmpeg: "stitches" by gluing the listed files together, byte for byte. */
const glueClips: FfmpegRunner = async (args) => {
  const listPath = args[args.indexOf("-i") + 1];
  const list = await readFile(listPath, "utf8");
  const names = [...list.matchAll(/^file '(.+)'$/gm)].map((match) => match[1]);
  const parts = await Promise.all(names.map((name) => readFile(path.join(path.dirname(listPath), name))));
  await writeFile(args[args.length - 1], Buffer.concat(parts));
};

test("comfy: /generate works through the same dispatch, without an API key, and costs $0", async (t) => {
  const fake = fakeComfyUi();
  const { call } = await startLocal(t, fake);
  assert.deepEqual((await call("GET", "/health")).json, { ok: true, providers: ["fal", "pika", "comfy"] });

  const request = { model: LOCAL_MODEL, prompt: "a cat walks in", durationSec: 5 };
  const created = await call("POST", "/generate", { provider: "comfy", request });
  assert.equal(created.status, 201);
  const { id } = created.json;
  assert.deepEqual(created.json, { id, provider: "comfy", status: "queued" });
  assert.deepEqual(fake.prompts, [{ id: "prompt-1", text: "a cat walks in", frames: 121 }]);

  assert.deepEqual((await call("GET", `/jobs/${id}`)).json, { id, provider: "comfy", status: "running" });
  assert.equal((await call("GET", `/jobs/${id}/video`)).status, 409);

  fake.finish();
  const done = await call("GET", `/jobs/${id}`);
  assert.deepEqual(done.json, {
    id,
    provider: "comfy",
    status: "succeeded",
    videoUrl: `${COMFY_BASE}/view?filename=prompt-1.mp4&subfolder=video&type=output`,
    costUsd: 0,
  });

  const video = await call("GET", `/jobs/${id}/video`);
  assert.equal(video.status, 200);
  assert.equal(video.headers.get("content-type"), "video/mp4");
  assert.equal(video.text, "COMFYCLIP:prompt-1;");
  const download = await call("GET", `/jobs/${id}/video?download=1`);
  assert.equal(download.headers.get("content-disposition"), `attachment; filename="vivid-${id}.mp4"`);
  assert.equal(download.text, "COMFYCLIP:prompt-1;");
});

test("comfy: a key sent along is neither needed, used nor kept — and the cloud providers still require theirs", async (t) => {
  const fake = fakeComfyUi();
  const { call, seen, logs } = await startLocal(t, fake);
  const request = { model: LOCAL_MODEL, prompt: "a cat walks in" };

  for (const apiKey of [KEY, "", 42, null, undefined]) {
    const res = await call("POST", "/generate", { provider: "comfy", apiKey, request });
    assert.equal(res.status, 201, `apiKey ${JSON.stringify(apiKey)}`);
  }
  const batch = await call("POST", "/batches", { provider: "comfy", apiKey: KEY, scenes: [{ prompt: "one" }] });
  assert.equal(batch.status, 201);
  // Nothing the server said, logged, or sent to ComfyUI carries the key.
  for (const text of [...seen, ...logs, JSON.stringify(fake.requests)]) {
    assert.equal(text.includes(KEY), false);
  }
  for (const sent of fake.requests) {
    assert.equal(Object.hasOwn(sent.headers, "authorization"), false);
    assert.equal(Object.hasOwn(sent.headers, "x-api-key"), false);
  }

  // The cloud path is unchanged: no key, no job.
  for (const provider of ["fal", "pika"]) {
    const res = await call("POST", "/generate", { provider, request: REQUEST });
    assert.equal(res.status, 400, provider);
    assert.match(res.json.error, /apiKey must be a non-empty string/);
    const scenes = await call("POST", "/batches", { provider, scenes: [{ prompt: "one" }] });
    assert.equal(scenes.status, 400, provider);
    assert.match(scenes.json.error, /apiKey/);
  }
});

test("comfy: /batches runs local scenes one after another — ComfyUI never holds two — then stitches them", async (t) => {
  const fake = fakeComfyUi();
  const { call } = await startLocal(t, fake, { ffmpeg: glueClips });

  // No `model`: the provider's default applies, as for the cloud providers.
  const created = await call("POST", "/batches", {
    provider: "comfy",
    scenes: [
      { prompt: "scene one", durationSec: 5 },
      { prompt: "scene two", durationSec: 3 },
      { prompt: "scene three", durationSec: 5 },
    ],
  });
  assert.equal(created.status, 201);
  const { id } = created.json;
  const sceneIds = created.json.scenes.map((scene: { id: string }) => scene.id);
  assert.deepEqual(created.json.scenes.map((scene: { status: string }) => scene.status), ["queued", "queued", "queued"]);
  // All three were accepted; only the first has been handed to ComfyUI.
  assert.deepEqual(fake.prompts, [{ id: "prompt-1", text: "scene one", frames: 121 }]);

  const statuses = async () => {
    const res = await call("GET", `/batches/${id}`);
    assert.equal(res.status, 200);
    return [res.json.status, ...res.json.scenes.map((scene: { status: string }) => scene.status)];
  };
  // Polling — as often as the popup likes — starts nothing while the first clip renders.
  for (let i = 0; i < 3; i += 1) {
    assert.deepEqual(await statuses(), ["running", "running", "queued", "queued"]);
  }
  assert.equal(fake.prompts.length, 1);

  // The first clip ends: the same status call that sees it sends the second scene — and only that one.
  fake.finish();
  assert.deepEqual(await statuses(), ["running", "succeeded", "running", "queued"]);
  assert.equal(fake.prompts.length, 2, "the second scene was sent once the first had ended");
  assert.deepEqual(await statuses(), ["running", "succeeded", "running", "queued"]);
  assert.equal(fake.prompts.length, 2);

  fake.finish();
  assert.deepEqual(await statuses(), ["running", "succeeded", "succeeded", "running"]);
  assert.equal(fake.prompts.length, 3);
  assert.equal((await call("POST", `/batches/${id}/stitch`)).status, 409, "not while a scene is still rendering");

  fake.finish();
  assert.deepEqual(await statuses(), ["done", "succeeded", "succeeded", "succeeded"]);
  assert.deepEqual(fake.prompts, [
    { id: "prompt-1", text: "scene one", frames: 121 },
    { id: "prompt-2", text: "scene two", frames: 73 },
    { id: "prompt-3", text: "scene three", frames: 121 },
  ]);
  assert.equal(fake.state.maxInFlight, 1, "never two prompts in ComfyUI at once");

  const final = await call("GET", `/batches/${id}`);
  for (const scene of final.json.scenes) {
    assert.equal(scene.costUsd, 0);
  }
  // Each scene's clip, the stitched video, and its download — the same endpoints as the cloud path.
  assert.equal((await call("GET", `/jobs/${sceneIds[1]}/video`)).text, "COMFYCLIP:prompt-2;");
  const expected = "COMFYCLIP:prompt-1;COMFYCLIP:prompt-2;COMFYCLIP:prompt-3;";
  assert.deepEqual((await call("POST", `/batches/${id}/stitch`)).json, { ok: true, scenes: 3, bytes: expected.length });
  const video = await call("GET", `/batches/${id}/video?download=1`);
  assert.equal(video.status, 200);
  assert.equal(video.headers.get("content-disposition"), `attachment; filename="vivid-batch-${id}.mp4"`);
  assert.equal(video.text, expected);
});

test("comfy: a single clip and a batch share the one queue; a failed scene does not stop the rest; 重生 queues again", async (t) => {
  const fake = fakeComfyUi();
  const { call } = await startLocal(t, fake);

  const single = await call("POST", "/generate", { provider: "comfy", request: { model: LOCAL_MODEL, prompt: "single" } });
  const batch = await call("POST", "/batches", { provider: "comfy", scenes: [{ prompt: "one" }, { prompt: "two" }] });
  const [first, second] = batch.json.scenes.map((scene: { id: string }) => scene.id);
  assert.deepEqual(fake.prompts.map((prompt) => prompt.text), ["single"], "the batch waits behind the single clip");

  fake.finish();
  assert.equal((await call("GET", `/jobs/${single.json.id}`)).json.status, "succeeded");
  assert.deepEqual(fake.prompts.map((prompt) => prompt.text), ["single", "one"]);

  fake.finish(false); // scene one fails inside ComfyUI
  const after = await call("GET", `/batches/${batch.json.id}`);
  assert.equal(after.json.scenes[0].status, "failed");
  assert.equal(after.json.scenes[0].error, "comfy: KSampler (node 3) failed: boom");
  assert.deepEqual(fake.prompts.map((prompt) => prompt.text), ["single", "one", "two"]);

  // Regenerating the failed scene puts it at the back of the queue, behind scene two.
  const again = await call("POST", `/batches/${batch.json.id}/scenes/${first}`, { prompt: "one, again" });
  assert.equal(again.status, 200);
  assert.deepEqual(again.json, { id: first, status: "queued" });
  assert.equal(fake.prompts.length, 3);
  fake.finish();
  assert.equal((await call("GET", `/jobs/${second}`)).json.status, "succeeded");
  assert.deepEqual(fake.prompts.map((prompt) => prompt.text), ["single", "one", "two", "one, again"]);
  fake.finish();
  assert.equal((await call("GET", `/batches/${batch.json.id}`)).json.status, "done");
  assert.equal(fake.state.maxInFlight, 1);
});

test("comfy: too little free memory is a failed job with the reason; an unreachable ComfyUI is a 502", async (t) => {
  const fake = fakeComfyUi();
  const { call } = await startLocal(t, fake);
  const body = { provider: "comfy", request: { model: LOCAL_MODEL, prompt: "a cat walks in" } };

  fake.state.freeBytes = 9 * GIB;
  const refused = await call("POST", "/generate", body);
  assert.equal(refused.status, 201);
  assert.equal(refused.json.status, "failed");
  assert.match(refused.json.error, /refusing to start — only 9\.0 GiB free .* at least 32\.0 GiB must be free/);
  assert.match(refused.json.error, /freezes/);
  assert.equal(fake.prompts.length, 0, "nothing was sent to ComfyUI");
  // In a batch each scene is checked when its turn comes: the refusal is that scene's error.
  const batch = await call("POST", "/batches", { provider: "comfy", scenes: [{ prompt: "one" }, { prompt: "two" }] });
  assert.deepEqual(batch.json.scenes.map((scene: { status: string }) => scene.status), ["failed", "failed"]);
  assert.equal((await call("GET", `/batches/${batch.json.id}`)).json.status, "failed");
  assert.equal(fake.prompts.length, 0);

  fake.state.freeBytes = 100 * GIB;
  fake.state.down = true;
  const down = await call("POST", "/generate", body);
  assert.equal(down.status, 502);
  assert.match(down.json.error, /cannot reach ComfyUI at http:\/\/comfy\.test:8188/);

  // A request the local model cannot run is refused the same way, with the reason.
  fake.state.down = false;
  const wrong = await call("POST", "/generate", { provider: "comfy", request: { model: "pika/pika-2.5/text-to-video", prompt: "x" } });
  assert.equal(wrong.status, 502);
  assert.match(wrong.json.error, /unknown model .* \(expected "wan2\.2-ti2v-5b"\)/);
  assert.equal(fake.prompts.length, 0);
});

test("a local provider's batch is polled one scene at a time; a cloud batch is still polled side by side", async (t) => {
  /** A provider whose polls take a moment, counting how many are under way at once. */
  function slowProvider() {
    const seen = { now: 0, max: 0, polls: 0 };
    const stub = stubProvider({
      submit: async () => ({ provider: "stub", jobId: `job-${Math.random()}`, status: "queued" }),
      poll: async (job) => {
        seen.now += 1;
        seen.polls += 1;
        seen.max = Math.max(seen.max, seen.now);
        await new Promise((resolve) => setTimeout(resolve, 2));
        seen.now -= 1;
        return { ...job, status: "running" };
      },
    });
    return { seen, factory: () => stub };
  }
  const local = slowProvider();
  const cloud = slowProvider();
  const { call } = await start(t, { providers: { comfy: local.factory, pika: cloud.factory } });
  const scenes = [{ prompt: "one" }, { prompt: "two" }, { prompt: "three" }, { prompt: "four" }];

  const localBatch = await call("POST", "/batches", { provider: "comfy", scenes });
  assert.equal(localBatch.status, 201);
  assert.equal((await call("GET", `/batches/${localBatch.json.id}`)).status, 200);
  assert.deepEqual(local.seen, { now: 0, max: 1, polls: 4 });

  const cloudBatch = await call("POST", "/batches", { provider: "pika", apiKey: KEY, scenes });
  assert.equal((await call("GET", `/batches/${cloudBatch.json.id}`)).status, 200);
  assert.deepEqual(cloud.seen, { now: 0, max: 4, polls: 4 });

  // `localProviders` says which ones are local; a poll that fails is still the batch's 502.
  const flaky = stubProvider({
    submit: async () => ({ provider: "stub", jobId: "j", status: "queued" }),
    poll: async () => {
      throw new Error("ComfyUI went away");
    },
  });
  const other = await start(t, { providers: { mine: () => flaky }, localProviders: ["mine"] });
  const mine = await other.call("POST", "/batches", { provider: "mine", model: "m", scenes: [{ prompt: "one" }, { prompt: "two" }] });
  assert.equal(mine.status, 201, "no key needed for a provider declared local");
  const failed = await other.call("GET", `/batches/${mine.json.id}`);
  assert.equal(failed.status, 502);
  assert.deepEqual(failed.json, { error: "ComfyUI went away" });
});

test("comfy: a scene that is deleted or replaced, or whose batch is evicted, is dropped from the queue if it had not started", async (t) => {
  const fake = fakeComfyUi();
  const { call } = await startLocal(t, fake, { maxBatches: 1 });
  const scenes = (...prompts: string[]) => prompts.map((prompt) => ({ prompt }));
  const sent = () => fake.prompts.map((prompt) => prompt.text);

  const batch = await call("POST", "/batches", { provider: "comfy", scenes: scenes("a1", "a2", "a3", "a4") });
  const [, a2, a3] = batch.json.scenes.map((scene: { id: string }) => scene.id);
  assert.deepEqual(sent(), ["a1"]);

  // Deleted while waiting: never rendered.
  assert.equal((await call("DELETE", `/batches/${batch.json.id}/scenes/${a2}`)).status, 200);
  // Replaced while waiting: only the new prompt is rendered, at the back of the queue.
  assert.equal((await call("POST", `/batches/${batch.json.id}/scenes/${a3}`, { prompt: "a3, rewritten" })).status, 200);

  fake.finish();
  await call("GET", `/batches/${batch.json.id}`);
  fake.finish();
  await call("GET", `/batches/${batch.json.id}`);
  assert.deepEqual(sent(), ["a1", "a4", "a3, rewritten"]);

  // A second batch evicts the first (maxBatches: 1): what the first still had waiting goes with it.
  const again = await call("POST", `/batches/${batch.json.id}/scenes/${a3}`, { prompt: "a3, once more" });
  assert.equal(again.status, 200, "queued behind the clip that is rendering");
  const next = await call("POST", "/batches", { provider: "comfy", scenes: scenes("b1", "b2") });
  assert.equal(next.status, 201);
  assert.equal((await call("GET", `/batches/${batch.json.id}`)).status, 404);

  fake.finish(); // "a3, rewritten" was already in ComfyUI: it runs to the end
  await call("GET", `/batches/${next.json.id}`);
  fake.finish();
  await call("GET", `/batches/${next.json.id}`);
  fake.finish();
  assert.equal((await call("GET", `/batches/${next.json.id}`)).json.status, "done");
  assert.deepEqual(sent(), ["a1", "a4", "a3, rewritten", "b1", "b2"], "the evicted batch's waiting scene was never sent");
  assert.equal(fake.state.maxInFlight, 1);
});

test("abandoning a job never breaks the request: a provider without cancel, or one whose cancel fails, is left alone", async (t) => {
  let cancelled = 0;
  const plain = stubProvider({ submit: async () => ({ provider: "stub", jobId: "plain", status: "queued" }) });
  const failing = {
    ...stubProvider({ submit: async () => ({ provider: "stub", jobId: "failing", status: "queued" }) }),
    cancel: async () => {
      cancelled += 1;
      throw new Error("cancel blew up");
    },
  };
  const { call } = await start(t, { providers: { pika: () => plain, fal: () => failing } });
  for (const provider of ["pika", "fal"]) {
    const batch = await call("POST", "/batches", { provider, apiKey: KEY, model: "m", scenes: [{ prompt: "one" }, { prompt: "two" }] });
    const [first] = batch.json.scenes.map((scene: { id: string }) => scene.id);
    const gone = await call("DELETE", `/batches/${batch.json.id}/scenes/${first}`);
    assert.equal(gone.status, 200, provider);
    assert.deepEqual(gone.json, { ok: true });
  }
  assert.equal(cancelled, 1);
});
