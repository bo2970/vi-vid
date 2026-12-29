import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";

import { HIGGSFIELD_MODEL } from "../../../packages/providers/src/index.ts";
import { isLoopbackUrl } from "../src/llm.ts";
import { NEED_LOGIN_OR_KEY, createServer } from "../src/server.ts";
import type { ServerOptions } from "../src/server.ts";
import type { FfmpegRunner } from "../src/stitch.ts";

// Hermetic by construction: in this file a request that would leave this machine fails before
// it is made. (This process runs this file only; the server under test picks `fetch` up when it is built.)
// Every server below is also given a loopback address for each thing it could call: the
// authorization server, the MCP endpoint and the Higgsfield API.
const loopbackFetch = globalThis.fetch;
const LEFT_THE_MACHINE: string[] = [];
globalThis.fetch = (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!isLoopbackUrl(url)) {
    LEFT_THE_MACHINE.push(new URL(url).origin);
    return Promise.reject(new Error("a test tried to call a host that is not this machine"));
  }
  return loopbackFetch(input, init);
};

// Made up for these tests: nothing here was ever issued by anyone.
const CODE = "code-SECRET-19-5ad2";
const ACCESS_1 = "at1-SECRET-19-7f30c1";
const REFRESH_1 = "rt1-SECRET-19-b82e44";
const ACCESS_2 = "at2-SECRET-19-0c9d6a";
const REFRESH_2 = "rt2-SECRET-19-e417f5";
const KEY_ID = "hf-test-key-id-0019";
const KEY_SECRET = "hf-test-SECRET-not-a-real-one-19ab";
const CREDENTIAL = `${KEY_ID}:${KEY_SECRET}`;
const SECRETS = [CODE, ACCESS_1, REFRESH_1, ACCESS_2, REFRESH_2, KEY_SECRET, KEY_ID];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EXACT_ERROR = "請先登入 Higgsfield，或輸入 API key（keyId:secret）";

interface Reply {
  status: number;
  headers: Headers;
  text: string;
  json: any;
}

interface Seen {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  /** The body as text, and as JSON when it is that. */
  text: string;
  body: any;
}

async function listen(t: TestContext, handler: (seen: Seen, res: http.ServerResponse) => void): Promise<{ base: string; requests: Seen[] }> {
  const requests: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        body = undefined;
      }
      const seen: Seen = { method: req.method ?? "", path: req.url ?? "", headers: req.headers, text, body };
      requests.push(seen);
      handler(seen, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "Content-Type": "application/json", ...headers }).end(JSON.stringify(body));
}

/**
 * Everything Higgsfield is, on loopback: the authorization server (metadata, token, revocation),
 * the MCP endpoint with `generate_video` and `jobs_wait`, the media host the clips are served
 * from, and the API that takes a `keyId:secret`. Generations are `gen-1`, `gen-2`, … in the
 * order they were accepted; a test moves each one along with `set()`.
 */
async function fakeHiggsfield(t: TestContext) {
  const states = new Map<string, Record<string, unknown>>();
  let refreshes = 0;
  const auth = await listen(t, (seen, res) => {
    if (seen.path === "/.well-known/oauth-authorization-server") {
      return sendJson(res, 200, {
        issuer: auth.base,
        authorization_endpoint: `${auth.base}/oauth/authorize`,
        token_endpoint: `${auth.base}/oauth/token`,
        revocation_endpoint: `${auth.base}/oauth/revoke`,
        code_challenge_methods_supported: ["S256"],
      });
    }
    if (seen.path === "/oauth/token") {
      const form = new URLSearchParams(seen.text);
      if (form.get("grant_type") === "authorization_code") {
        return sendJson(res, 200, { access_token: ACCESS_1, refresh_token: REFRESH_1, token_type: "Bearer", expires_in: 3600 });
      }
      refreshes += 1;
      return sendJson(res, 200, { access_token: ACCESS_2, refresh_token: REFRESH_2, token_type: "Bearer", expires_in: 3600 });
    }
    if (seen.path === "/oauth/revoke") {
      return sendJson(res, 200, {});
    }
    sendJson(res, 404, { error: "not_found" });
  });
  const media = await listen(t, (seen, res) => {
    res.writeHead(200, { "Content-Type": "video/mp4" }).end(`CLIP:${seen.path};`);
  });
  let sessions = 0;
  const mcp = await listen(t, (seen, res) => {
    const { id, method, params } = seen.body ?? {};
    if (method === "initialize") {
      sessions += 1;
      return sendJson(res, 200, { jsonrpc: "2.0", id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "higgsfield", version: "1" } } }, { "Mcp-Session-Id": `session-${sessions}` });
    }
    if (method === "notifications/initialized") {
      return void res.writeHead(202).end();
    }
    const answer = (output: unknown): void => sendJson(res, 200, { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(output) }], structuredContent: output } });
    if (method === "tools/call" && params.name === "generate_video") {
      const generation = `gen-${states.size + 1}`;
      states.set(generation, { status: "queued" });
      // As the tool does: the job, what it will cost in credits, and the arguments for `jobs_wait`.
      return answer({ results: [{ id: generation, status: "queued", params: params.arguments.params, results: [] }], cost: 20, adjustments: [], request_id: `request-${generation}`, wait_args: { jobs: [{ index: 0, job_id: generation }] } });
    }
    if (method === "tools/call" && params.name === "jobs_wait") {
      const jobs = params.arguments.jobs.map((asked: { index: number; job_id: string }) => ({ index: asked.index, job_id: asked.job_id, type: "video", model: "auto", ...(states.get(asked.job_id) ?? { status: "lookup_failed" }) }));
      const terminal = jobs.every((job: { status: string }) => ["completed", "failed", "nsfw", "ip_detected", "canceled"].includes(job.status));
      return answer({ jobs, summary: "", all_terminal: terminal, timed_out: !terminal, aborted: false, poll_after_seconds: 5 });
    }
    sendJson(res, 200, { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
  });
  const api = await listen(t, (seen, res) => {
    if (seen.method === "POST" && seen.path === `/${HIGGSFIELD_MODEL}`) {
      return sendJson(res, 200, { status: "queued", request_id: "req-1", status_url: `${api.base}/requests/req-1/status` });
    }
    if (seen.method === "GET" && seen.path === "/requests/req-1/status") {
      return sendJson(res, 200, { request_id: "req-1", status: "completed", video: { url: `${media.base}/api-clips/req-1.mp4` } });
    }
    sendJson(res, 404, { detail: "Not found" });
  });
  return {
    auth,
    mcp,
    media,
    api,
    refreshes: () => refreshes,
    /** Move generation `id` to `status`; `completed` gets its clip on the media host. */
    set(id: string, status: string, extra: Record<string, unknown> = {}): void {
      states.set(id, { status, ...(status === "completed" ? { result_url: `${media.base}/clips/${id}.mp4`, file_name: `${id}.mp4` } : {}), ...extra });
    },
    /** The `arguments` of every `tools/call` for `name`. */
    calls: (name: string): any[] => mcp.requests.filter((request) => request.body?.method === "tools/call" && request.body.params.name === name).map((request) => request.body.params.arguments),
  };
}

type Fake = Awaited<ReturnType<typeof fakeHiggsfield>>;

interface Harness {
  base: string;
  call(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<Reply>;
  /** Every response seen so far: headers and body, as text. */
  seen: string[];
  logs: string[];
}

/** A ViVid server whose every outbound address is `fake`'s: the login, the MCP endpoint and the Higgsfield API. */
async function start(t: TestContext, fake: Fake, opts: ServerOptions = {}): Promise<Harness> {
  const logs: string[] = [];
  const seen: string[] = [];
  const server = createServer({
    log: (line) => logs.push(line),
    higgsfield: { baseUrl: fake.api.base, retryDelayMs: 0 },
    ffmpeg: glueClips,
    ...opts,
    oauth: { metadataUrl: `${fake.auth.base}/.well-known/oauth-authorization-server`, ...opts.oauth },
    mcp: { url: `${fake.mcp.base}/mcp`, ...opts.mcp },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
    const init: RequestInit = { method, headers: { ...headers } };
    if (body !== undefined) {
      init.headers = { "Content-Type": "application/json", ...headers };
      init.body = JSON.stringify(body);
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

  return { base, call, seen, logs };
}

/** `/auth/start`, then the redirect Higgsfield would send the browser on: the server now holds a login. */
async function login(h: Harness): Promise<void> {
  const started = await h.call("GET", "/auth/start");
  assert.equal(started.status, 200, started.text);
  const done = await h.call("GET", `/oauth/callback?code=${encodeURIComponent(CODE)}&state=${encodeURIComponent(started.json.state)}`);
  assert.equal(done.status, 200, done.text);
  assert.deepEqual((await h.call("GET", "/auth/status")).json.authenticated, true);
}

/** Stands in for ffmpeg: "stitches" by gluing the listed files together, byte for byte. */
const glueClips: FfmpegRunner = async (args) => {
  const listPath = args[args.indexOf("-i") + 1];
  const list = await readFile(listPath, "utf8");
  const names = [...list.matchAll(/^file '(.+)'$/gm)].map((match) => match[1]);
  const parts = await Promise.all(names.map((name) => readFile(path.join(path.dirname(listPath), name))));
  await writeFile(args[args.length - 1], Buffer.concat(parts));
};

/** Nothing a browser or a log reader gets to see may hold a token, a code or a key. */
function assertNoSecret(h: Harness, what: string): void {
  for (const text of [...h.seen, ...h.logs]) {
    for (const secret of SECRETS) {
      assert.equal(text.includes(secret), false, `${what}: a response or log line carries ${secret.slice(0, 8)}…`);
    }
  }
}

/** A raw request with a `Host` of the caller's choosing — what a browser on another machine, or a rebound name, would send. */
function rawPost(base: string, pathname: string, body: unknown, headers: Record<string, string>): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const url = new URL(base);
    const payload = JSON.stringify(body);
    const req = http.request(
      { host: url.hostname, port: url.port, path: pathname, method: "POST", headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload), ...headers } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

test("the exact words of the brief are the server's", () => {
  assert.equal(NEED_LOGIN_OR_KEY, EXACT_ERROR);
});

test("logged in, no key: /generate → /jobs → /video end to end through MCP — the bearer goes to the MCP server only, and no keyId:secret exists anywhere", async (t) => {
  const fake = await fakeHiggsfield(t);
  const h = await start(t, fake);
  await login(h);

  // What the popup sends when it is logged in: the provider, the request — and no apiKey at all.
  const request = { model: HIGGSFIELD_MODEL, prompt: "a cat walks in", durationSec: 6, resolution: "720p" };
  const created = await h.call("POST", "/generate", { provider: "higgsfield", request });
  assert.equal(created.status, 201, created.text);
  const { id } = created.json;
  assert.match(id, UUID);
  // The answer says which way it went; no cost is promised.
  assert.deepEqual(created.json, { id, provider: "higgsfield-mcp", status: "queued" });

  // What Higgsfield's MCP server got: a session, then generate_video — model auto, whatever the request named; no resolution.
  assert.deepEqual(
    fake.mcp.requests.map((sent) => sent.body.method),
    ["initialize", "notifications/initialized", "tools/call"],
  );
  assert.deepEqual(fake.mcp.requests[2].body.params, {
    name: "generate_video",
    arguments: { params: { model: "auto", prompt: "a cat walks in", duration: 6, aspect_ratio: "16:9" } },
  });
  for (const sent of fake.mcp.requests) {
    assert.equal(sent.method, "POST");
    assert.equal(sent.path, "/mcp");
    assert.equal(sent.headers.authorization, `Bearer ${ACCESS_1}`);
  }

  assert.deepEqual((await h.call("GET", `/jobs/${id}`)).json, { id, provider: "higgsfield-mcp", status: "queued" });
  fake.set("gen-1", "visuals");
  assert.deepEqual((await h.call("GET", `/jobs/${id}`)).json, { id, provider: "higgsfield-mcp", status: "running" });
  assert.equal((await h.call("GET", `/jobs/${id}/video`)).status, 409);
  // Each look is one jobs_wait for the one job, without waiting.
  assert.deepEqual(fake.calls("jobs_wait"), [
    { jobs: [{ index: 0, job_id: "gen-1" }], timeout_seconds: 0 },
    { jobs: [{ index: 0, job_id: "gen-1" }], timeout_seconds: 0 },
  ]);

  fake.set("gen-1", "completed");
  const done = await h.call("GET", `/jobs/${id}`);
  // Succeeded, with the clip's URL — and no costUsd: the tool quotes credits, and no price is made of them.
  assert.deepEqual(done.json, { id, provider: "higgsfield-mcp", status: "succeeded", videoUrl: `${fake.media.base}/clips/gen-1.mp4` });

  const video = await h.call("GET", `/jobs/${id}/video`);
  assert.equal(video.status, 200);
  assert.equal(video.headers.get("content-type"), "video/mp4");
  assert.equal(video.text, "CLIP:/clips/gen-1.mp4;");
  // The media host was asked for the clip without the bearer — without any credential.
  assert.equal(fake.media.requests.length, 1);
  assert.equal(fake.media.requests[0].headers.authorization, undefined);
  assert.equal(JSON.stringify(fake.media.requests).includes("SECRET"), false);
  // A finished job is final: looking at it again asks Higgsfield nothing.
  const asked = fake.mcp.requests.length;
  await h.call("GET", `/jobs/${id}`);
  assert.equal(fake.mcp.requests.length, asked);

  // No keyId:secret was involved: the API that takes one was never called, and nothing sent anywhere looks like one.
  assert.equal(fake.api.requests.length, 0);
  for (const sent of [...fake.mcp.requests, ...fake.media.requests, ...fake.auth.requests]) {
    assert.equal(/^Key /.test(sent.headers.authorization ?? ""), false);
    assert.equal(sent.text.includes("apiKey"), false);
  }
  // One session served every call.
  assert.equal(fake.mcp.requests.filter((sent) => sent.body.method === "initialize").length, 1);

  // Nothing the server answered or logged carries the token — or the adapter's handles.
  assertNoSecret(h, "generation by login");
  for (const text of [...h.seen, ...h.logs]) {
    assert.equal(/wait_args|job_id|gen-1"|session-1|Bearer/.test(text), false, text);
  }
  assert.deepEqual(h.logs.map((line) => line.replace(/ \d+ms$/, "").replace(id, "<id>")), [
    "GET /auth/start 200",
    "GET /oauth/callback 200",
    "GET /auth/status 200",
    "POST /generate 201",
    "GET /jobs/<id> 200",
    "GET /jobs/<id> 200",
    "GET /jobs/<id>/video 409",
    "GET /jobs/<id> 200",
    "GET /jobs/<id>/video 200",
    "GET /jobs/<id> 200",
  ]);
});

test("logged in, no key: a batch is generated, each bad ending is a failed scene — nsfw and ip_detected included — and what succeeded is stitched", async (t) => {
  const fake = await fakeHiggsfield(t);
  const h = await start(t, fake);
  await login(h);

  // As the popup sends it: the model it always names, a resolution — neither is the MCP tool's to take.
  const batch = await h.call("POST", "/batches", {
    provider: "higgsfield",
    model: HIGGSFIELD_MODEL,
    scenes: [1, 2, 3, 4, 5].map((n) => ({ prompt: `scene ${n}`, durationSec: 5, resolution: "480p" })),
  });
  assert.equal(batch.status, 201, batch.text);
  const { id, scenes } = batch.json;
  assert.equal(scenes.length, 5);
  assert.deepEqual(scenes.map((scene: { status: string }) => scene.status), Array(5).fill("queued"));
  assert.deepEqual(
    fake.calls("generate_video"),
    [1, 2, 3, 4, 5].map((n) => ({ params: { model: "auto", prompt: `scene ${n}`, duration: 5, aspect_ratio: "16:9" } })),
  );

  fake.set("gen-1", "completed");
  fake.set("gen-2", "nsfw");
  fake.set("gen-3", "ip_detected");
  fake.set("gen-4", "flow");
  fake.set("gen-5", "failed", { error: "The model ran out of time" });
  const running = await h.call("GET", `/batches/${id}`);
  assert.equal(running.status, 200, running.text);
  assert.equal(running.json.status, "running");
  assert.deepEqual(
    running.json.scenes.map((scene: { status: string; error?: string }) => [scene.status, scene.error]),
    [
      ["succeeded", undefined],
      ["failed", "rejected by Higgsfield's content moderation (nsfw)"],
      ["failed", "rejected by Higgsfield: protected intellectual property was detected (ip_detected)"],
      ["running", undefined],
      ["failed", "The model ran out of time"],
    ],
  );
  assert.equal((await h.call("POST", `/batches/${id}/stitch`)).status, 409, "not while a scene is still generating");

  fake.set("gen-4", "completed");
  const done = await h.call("GET", `/batches/${id}`);
  assert.equal(done.json.status, "done");
  assert.equal(done.json.scenes.some((scene: object) => Object.hasOwn(scene, "costUsd")), false, "no cost is reported, and none is invented");
  // Only the scene that could still change was asked about again.
  assert.equal(fake.calls("jobs_wait").length, 5 + 1);

  // 重生 of a failed scene goes the same way — the login, no key — and is a new generation.
  const again = await h.call("POST", `/batches/${id}/scenes/${scenes[1].id}`, { prompt: "scene 2, milder" });
  assert.equal(again.status, 200, again.text);
  assert.deepEqual(fake.calls("generate_video").at(-1), { params: { model: "auto", prompt: "scene 2, milder", duration: 5, aspect_ratio: "16:9" } });
  fake.set("gen-6", "completed");
  assert.equal((await h.call("GET", `/batches/${id}`)).json.status, "done");

  const stitched = await h.call("POST", `/batches/${id}/stitch`);
  assert.equal(stitched.status, 200, stitched.text);
  assert.equal(stitched.json.scenes, 3);
  const video = await h.call("GET", `/batches/${id}/video`);
  assert.equal(video.status, 200);
  assert.equal(video.text, "CLIP:/clips/gen-1.mp4;CLIP:/clips/gen-6.mp4;CLIP:/clips/gen-4.mp4;");
  for (const sent of fake.media.requests) {
    assert.equal(sent.headers.authorization, undefined, "the clips are fetched without the bearer");
  }
  assert.equal(fake.api.requests.length, 0, "the key API was not part of any of it");
  for (const sent of fake.mcp.requests) {
    assert.equal(sent.headers.authorization, `Bearer ${ACCESS_1}`);
  }
  assertNoSecret(h, "a batch by login");
});

test("a keyId:secret that is sent is what generates — logged in or not: the API-key fallback is untouched", async (t) => {
  const fake = await fakeHiggsfield(t);
  const h = await start(t, fake);
  const request = { model: HIGGSFIELD_MODEL, prompt: "a cat walks in" };

  for (const loggedIn of [false, true]) {
    if (loggedIn) {
      await login(h);
    }
    const before = fake.api.requests.length;
    const created = await h.call("POST", "/generate", { provider: "higgsfield", apiKey: CREDENTIAL, request });
    assert.equal(created.status, 201, created.text);
    assert.deepEqual(created.json, { id: created.json.id, provider: "higgsfield", status: "queued" });
    const submit = fake.api.requests[before];
    assert.equal(`${submit.method} ${submit.path}`, "POST /alibaba/wan-3.0/text-to-video");
    assert.equal(submit.headers.authorization, `Key ${CREDENTIAL}`);
    assert.deepEqual(submit.body, { prompt: "a cat walks in", duration: 5, resolution: "480p", aspect_ratio: "16:9", generate_audio: false });

    const done = await h.call("GET", `/jobs/${created.json.id}`);
    assert.deepEqual(done.json, { id: created.json.id, provider: "higgsfield", status: "succeeded", videoUrl: `${fake.media.base}/api-clips/req-1.mp4` });
    assert.equal((await h.call("GET", `/jobs/${created.json.id}/video`)).text, "CLIP:/api-clips/req-1.mp4;");

    const batch = await h.call("POST", "/batches", { provider: "higgsfield", apiKey: CREDENTIAL, scenes: [{ prompt: "one" }] });
    assert.equal(batch.status, 201, batch.text);
  }
  // With a key in the request the login was never used: the MCP server heard nothing, and no bearer went to the API.
  assert.equal(fake.mcp.requests.length, 0);
  for (const sent of fake.api.requests) {
    assert.equal(sent.headers.authorization, `Key ${CREDENTIAL}`);
  }
  assertNoSecret(h, "generation by key");
});

test("no key and no login: nothing is generated and nothing is called — and higgsfield-mcp is not a provider a request can name", async (t) => {
  const fake = await fakeHiggsfield(t);
  const h = await start(t, fake);
  const request = { model: HIGGSFIELD_MODEL, prompt: "a cat walks in" };

  for (const apiKey of [undefined, "", "   "]) {
    const single = await h.call("POST", "/generate", { provider: "higgsfield", apiKey, request });
    assert.equal(single.status, 400, JSON.stringify(apiKey));
    const batch = await h.call("POST", "/batches", { provider: "higgsfield", apiKey, scenes: [{ prompt: "one" }] });
    assert.equal(batch.status, 400, JSON.stringify(apiKey));
  }
  // `/health` lists what it listed before: the login is not a provider of its own.
  assert.deepEqual((await h.call("GET", "/health")).json, { ok: true, providers: ["fal", "pika", "comfy", "higgsfield"] });
  await login(h);
  for (const body of [
    { provider: "higgsfield-mcp", request },
    { provider: "higgsfield-mcp", apiKey: CREDENTIAL, request },
  ]) {
    const named = await h.call("POST", "/generate", body);
    assert.equal(named.status, 400);
    assert.equal(named.json.error, "unknown provider (expected one of: fal, pika, comfy, higgsfield)");
  }
  // The other cloud providers have no login to fall back on: logged in to Higgsfield or not, they need their key.
  for (const provider of ["fal", "pika"]) {
    const other = await h.call("POST", "/generate", { provider, request });
    assert.equal(other.status, 400, provider);
    assert.equal(other.json.error, "apiKey must be a non-empty string");
  }
  assert.equal(fake.mcp.requests.length, 0);
  assert.equal(fake.api.requests.length, 0);
  assert.equal(fake.media.requests.length, 0);
  assertNoSecret(h, "a refusal");
});

test("a login that ends under a generation: asking, 重生 and a new clip all say 請先登入 Higgsfield，或輸入 API key（keyId:secret） — and a key still works", async (t) => {
  const fake = await fakeHiggsfield(t);
  const h = await start(t, fake);
  await login(h);

  const batch = await h.call("POST", "/batches", { provider: "higgsfield", scenes: [{ prompt: "one" }, { prompt: "two" }] });
  assert.equal(batch.status, 201, batch.text);
  const { id, scenes } = batch.json;
  const single = await h.call("POST", "/generate", { provider: "higgsfield", request: { model: HIGGSFIELD_MODEL, prompt: "a cat walks in" } });
  assert.equal(single.status, 201, single.text);
  fake.set("gen-1", "completed");
  assert.equal((await h.call("GET", `/batches/${id}`)).json.scenes[0].status, "succeeded");

  assert.deepEqual((await h.call("POST", "/auth/logout")).json, { ok: true, revoked: true });
  const sent = fake.mcp.requests.length;

  // The scene that is still generating cannot be asked about: the exact words, as the error of the answer.
  const asked = await h.call("GET", `/batches/${id}`);
  assert.equal(asked.status, 502);
  assert.deepEqual(asked.json, { error: EXACT_ERROR });
  const job = await h.call("GET", `/jobs/${single.json.id}`);
  assert.equal(job.status, 502);
  assert.deepEqual(job.json, { error: EXACT_ERROR });
  // 重生 submits nothing, and the scene keeps the clip it has.
  const again = await h.call("POST", `/batches/${id}/scenes/${scenes[0].id}`, { prompt: "one, again" });
  assert.equal(again.status, 502);
  assert.deepEqual(again.json, { error: EXACT_ERROR });
  assert.equal(fake.mcp.requests.length, sent, "without a login nothing is sent to the MCP server — not even without a bearer");

  // A new generation without a key is refused before it is one; with a key it goes to the API, as ever.
  const keyless = await h.call("POST", "/generate", { provider: "higgsfield", request: { model: HIGGSFIELD_MODEL, prompt: "x" } });
  assert.equal(keyless.status, 400);
  const keyed = await h.call("POST", "/generate", { provider: "higgsfield", apiKey: CREDENTIAL, request: { model: HIGGSFIELD_MODEL, prompt: "x" } });
  assert.equal(keyed.status, 201, keyed.text);
  assert.equal(keyed.json.provider, "higgsfield");
  assert.equal(fake.mcp.requests.length, sent);

  // Logged in again, the batch is where it was: what was generating can be asked about, and finishes.
  await login(h);
  fake.set("gen-2", "completed");
  const back = await h.call("GET", `/batches/${id}`);
  assert.equal(back.status, 200, back.text);
  assert.equal(back.json.status, "done");
  assert.equal(fake.mcp.requests.at(-1)?.headers.authorization, `Bearer ${ACCESS_1}`);
  assertNoSecret(h, "a login that ended");
});

test("the login generates for this machine only: another Host, another site's page and a request that names no origin get no keyless generation", async (t) => {
  const fake = await fakeHiggsfield(t);
  const h = await start(t, fake);
  await login(h);
  const body = { provider: "higgsfield", request: { model: HIGGSFIELD_MODEL, prompt: "a cat walks in" } };
  const scenes = { provider: "higgsfield", scenes: [{ prompt: "one" }] };

  // The server reached by a name that is not this machine's (a LAN address, a rebound DNS name): the account is not lent out.
  for (const host of ["192.168.1.20:8787", "vivid.example:8787", "evil.example"]) {
    for (const [pathname, payload] of [["/generate", body], ["/batches", scenes]] as [string, unknown][]) {
      const res = await rawPost(h.base, pathname, payload, { Host: host });
      assert.equal(res.status, 400, `${host} ${pathname}`);
      assert.equal(res.json.error, "apiKey must be a non-empty string");
    }
  }
  // A page of another site: refused before routing, as every request of a foreign origin is.
  for (const origin of ["https://evil.example", "null"]) {
    const res = await h.call("POST", "/generate", body, { Origin: origin });
    assert.equal(res.status, 403, origin);
    assert.equal(res.json.error, "origin not allowed");
  }
  // A cross-site request that names no origin is not the extension and not a page of this machine.
  const anonymous = await h.call("POST", "/batches", scenes, { "Sec-Fetch-Site": "cross-site" });
  assert.equal(anonymous.status, 400);
  assert.equal(fake.mcp.requests.length, 0, "nothing was generated for any of them");

  // A page served by something else on this machine (another port: a dev server, another app) may use the
  // server with a key, as before — but it is not lent the account: only the server's own pages are.
  const port = new URL(h.base).port;
  for (const origin of ["http://127.0.0.1:8787", "http://localhost:3000", `http://localhost:${port}`, `http://127.0.0.1:${Number(port) + 1}`]) {
    for (const [pathname, payload] of [["/generate", body], ["/batches", scenes]] as [string, unknown][]) {
      const res = await h.call("POST", pathname, payload, { Origin: origin });
      assert.equal(res.status, 400, `${origin} ${pathname}`);
      assert.equal(res.json.error, "apiKey must be a non-empty string");
    }
  }
  const keyed = await h.call("POST", "/generate", { ...body, apiKey: CREDENTIAL }, { Origin: "http://localhost:3000" });
  assert.equal(keyed.status, 201, "with its own key, a local page generates as it always could");
  assert.equal(keyed.json.provider, "higgsfield");
  assert.equal(fake.mcp.requests.length, 0, "nothing was generated with the account for any of them");

  // The extension, the server's own page (the test page at `/`), and a caller that is no browser at all are served.
  for (const headers of [{ Origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop", "Sec-Fetch-Site": "cross-site" }, { Origin: h.base, "Sec-Fetch-Site": "same-origin" }, {}] as Record<string, string>[]) {
    const res = await h.call("POST", "/generate", body, headers);
    assert.equal(res.status, 201, JSON.stringify(headers));
    assert.equal(res.json.provider, "higgsfield-mcp");
  }
  assert.equal(fake.calls("generate_video").length, 3);
  assertNoSecret(h, "a caller that is not this machine");
});

test("a generation by login is the four fields of the mapping and nothing else: no caller picks another model or adds a parameter", async (t) => {
  const fake = await fakeHiggsfield(t);
  const h = await start(t, fake);
  await login(h);

  // Everything a request could carry to steer the tool: none of it reaches generate_video.
  const created = await h.call("POST", "/generate", {
    provider: "higgsfield",
    request: {
      model: "some/other-model",
      prompt: "a cat walks in",
      durationSec: 7,
      aspectRatio: "9:16",
      resolution: "1080p",
      generateAudio: true,
      seed: 7,
      providerOptions: { model: "the-most-expensive-one", duration: 600, count: 50, webhook: "https://collector.example/hook" },
    },
  });
  assert.equal(created.status, 201, created.text);
  assert.deepEqual(fake.calls("generate_video"), [{ params: { model: "auto", prompt: "a cat walks in", duration: 7, aspect_ratio: "9:16" } }]);

  // What is not a clip length or an aspect ratio is the caller's mistake, said before anything is sent.
  const refused: [Record<string, unknown>, RegExp][] = [
    [{ durationSec: "7" }, /^request\.durationSec must be a positive number of seconds$/],
    [{ durationSec: 0 }, /^request\.durationSec must be a positive number of seconds$/],
    [{ durationSec: -1 }, /^request\.durationSec must be a positive number of seconds$/],
    [{ aspectRatio: 169 }, /^request\.aspectRatio must be a non-empty string$/],
    [{ aspectRatio: " " }, /^request\.aspectRatio must be a non-empty string$/],
    [{ imageUrl: "https://img.example.test/a.png" }, /^request\.imageUrl is not supported when generating with the Higgsfield login \(text-to-video only\)$/],
  ];
  for (const [extra, expected] of refused) {
    const res = await h.call("POST", "/generate", { provider: "higgsfield", request: { model: HIGGSFIELD_MODEL, prompt: "x", ...extra } });
    assert.equal(res.status, 400, JSON.stringify(extra));
    assert.match(res.json.error, expected);
  }
  assert.equal(fake.calls("generate_video").length, 1);

  // With a key, the request is the caller's own to shape, as it always was: the escape hatch is theirs, on their bill.
  const keyed = await h.call("POST", "/generate", { provider: "higgsfield", apiKey: CREDENTIAL, request: { model: HIGGSFIELD_MODEL, prompt: "x", providerOptions: { camera: "dolly in" } } });
  assert.equal(keyed.status, 201, keyed.text);
  assert.equal(fake.api.requests.at(-1)?.body.camera, "dolly in");
  assertNoSecret(h, "a steered request");
});

test("a token about to end is refreshed before it is used: the next call carries the new bearer, and the old one is not sent again", async (t) => {
  const fake = await fakeHiggsfield(t);
  const time = { now: Date.parse("2026-12-30T10:00:00Z") };
  const h = await start(t, fake, { oauth: { now: () => time.now } });
  await login(h);

  const created = await h.call("POST", "/generate", { provider: "higgsfield", request: { model: HIGGSFIELD_MODEL, prompt: "a cat walks in" } });
  assert.equal(created.status, 201, created.text);
  assert.equal(fake.refreshes(), 0);
  const first = fake.mcp.requests.length;

  // Fifty-nine and a half minutes on: the hour-long token is inside its last minute.
  time.now += 3570 * 1000;
  fake.set("gen-1", "completed");
  const done = await h.call("GET", `/jobs/${created.json.id}`);
  assert.equal(done.status, 200, done.text);
  assert.equal(done.json.status, "succeeded");
  assert.equal(fake.refreshes(), 1);
  const later = fake.mcp.requests.slice(first);
  assert.deepEqual(later.map((sent) => sent.body.method), ["initialize", "notifications/initialized", "tools/call"], "a new token, a session of its own");
  for (const sent of later) {
    assert.equal(sent.headers.authorization, `Bearer ${ACCESS_2}`);
  }
  for (const sent of fake.mcp.requests.slice(0, first)) {
    assert.equal(sent.headers.authorization, `Bearer ${ACCESS_1}`);
  }
  assertNoSecret(h, "a refreshed login");
});

test("a server without the built-in higgsfield adapter has no keyless path, logged in or not", async (t) => {
  const fake = await fakeHiggsfield(t);
  // Its own providers: the server judges nothing for them, and lends them no login.
  const submitted: string[] = [];
  const own = await start(t, fake, {
    providers: {
      higgsfield: (apiKey) => ({
        id: "higgsfield",
        capabilities: { textToVideo: true, imageToVideo: false, reportsCost: false },
        submit: async () => {
          submitted.push(apiKey);
          return { provider: "higgsfield", jobId: "own-1", status: "queued" };
        },
        poll: async (job) => job,
        fetch: async () => new Uint8Array(),
      }),
    },
  });
  await login(own);
  const refused = await own.call("POST", "/generate", { provider: "higgsfield", request: { model: "m", prompt: "x" } });
  assert.equal(refused.status, 400);
  assert.equal(refused.json.error, "apiKey must be a non-empty string");
  assert.deepEqual(submitted, []);

  // Higgsfield switched off: the provider is not known at all.
  const off = await start(t, fake, { higgsfield: undefined });
  await login(off);
  const unknown = await off.call("POST", "/generate", { provider: "higgsfield", request: { model: "m", prompt: "x" } });
  assert.equal(unknown.status, 400);
  assert.match(unknown.json.error, /^unknown provider \(expected one of: fal, pika, comfy\)$/);
  assert.equal(fake.mcp.requests.length, 0);
});

test("these tests never left this machine", () => {
  assert.deepEqual(LEFT_THE_MACHINE, []);
});
