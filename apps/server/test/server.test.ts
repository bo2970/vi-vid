import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test from "node:test";
import type { TestContext } from "node:test";

import { MockProvider } from "../../../packages/providers/src/index.ts";
import type { Job, VideoProvider, VideoRequest } from "../../../packages/providers/src/index.ts";
import { createServer } from "../src/server.ts";
import type { ServerOptions } from "../src/server.ts";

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
  assert.deepEqual(res.json, { ok: true, providers: ["fal", "pika"] });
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

// ---- /translate: routing, preflight and origin --------------------------------------------------

const TRANSLATE_REQUEST = {
  text: "He walked into the rain.",
  llm: { apiKey: "sk-llm-SECRET-9876543210", baseUrl: "https://llm.example/v1", model: "test-model" },
  targetLang: "zh-TW",
};

/** An LLM stand-in that counts its calls and answers with a fixed translation. */
function countingLlm(): { fetch: typeof fetch; calls: () => number } {
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    return Response.json({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: "他走進了雨裡。" } }] });
  }) as typeof fetch;
  return { fetch: fetchImpl, calls: () => calls };
}

test("the preflight for POST /translate → 204 with the CORS headers, and the POST that follows is routed", async (t) => {
  const llm = countingLlm();
  const { call } = await start(t, { llmFetch: llm.fetch });
  for (const origin of ["chrome-extension://abcdefghijklmnopabcdefghijklmnop", "http://127.0.0.1:9999"]) {
    const preflight = await call("OPTIONS", "/translate", undefined, {
      Origin: origin,
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "content-type",
    });
    assert.equal(preflight.status, 204, origin);
    assert.equal(preflight.text, "");
    assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
    assert.ok(preflight.headers.get("access-control-allow-methods")?.split(",").includes("POST"));
    assert.equal(preflight.headers.get("access-control-allow-headers"), "Content-Type");

    const res = await call("POST", "/translate", TRANSLATE_REQUEST, { Origin: origin });
    assert.equal(res.status, 200, origin);
    assert.deepEqual(res.json, { text: "他走進了雨裡。" });
    assert.equal(res.headers.get("access-control-allow-origin"), "*");
  }
  assert.equal(llm.calls(), 2);

  // `/translate` is in the list of POST paths: any other method is a 405 that says so, not a 404.
  const wrong = await call("GET", "/translate");
  assert.equal(wrong.status, 405);
  assert.equal(wrong.headers.get("allow"), "POST,OPTIONS");
  assert.equal(wrong.headers.get("access-control-allow-origin"), "*");
});

test("/translate from any other Origin → 403 without CORS headers, and the LLM is never called", async (t) => {
  const llm = countingLlm();
  const { call, logs, seen } = await start(t, { llmFetch: llm.fetch });
  for (const origin of ["https://evil.example", "http://127.0.0.1.evil.example", "https://localhost", "null", ""]) {
    for (const method of ["POST", "OPTIONS"]) {
      const res = await call(method, "/translate", method === "POST" ? TRANSLATE_REQUEST : undefined, { Origin: origin });
      assert.equal(res.status, 403, `${method} from ${JSON.stringify(origin)}`);
      assert.deepEqual(res.json, { error: "origin not allowed" });
      for (const name of CORS_HEADER_NAMES) {
        assert.equal(res.headers.has(name), false, `${name} from ${JSON.stringify(origin)}`);
      }
    }
  }
  assert.equal(llm.calls(), 0);
  assert.ok(logs.some((line) => /^POST \/translate 403 \d+ms$/.test(line)));
  for (const text of [...seen, ...logs]) {
    assert.equal(text.includes(TRANSLATE_REQUEST.llm.apiKey), false);
  }
});
