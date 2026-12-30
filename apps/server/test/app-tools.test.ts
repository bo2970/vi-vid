import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";

import { HIGGSFIELD_MCP_BATCH_MAX, HIGGSFIELD_MCP_MAX_IMAGE_BYTES, HIGGSFIELD_MODEL } from "../../../packages/providers/src/index.ts";
import { isLoopbackUrl } from "../src/llm.ts";
import { NEED_LOGIN, NO_CHARACTER_IMAGE, characterSheetPrompt, createServer } from "../src/server.ts";
import type { ServerOptions } from "../src/server.ts";
import type { FfmpegRunner } from "../src/stitch.ts";

// Brief 020: the tools of the logged-in Higgsfield account — its video models, a batch submitted
// together, a quote and a balance in credits, the character reference image.
//
// Hermetic by construction: in this file a request that would leave this machine fails before
// it is made. (This process runs this file only; the server under test picks `fetch` up when it is built.)
// Every server below is also given a loopback address for each thing it could call: the
// authorization server, the MCP endpoint and the Higgsfield API. The tool shapes the fake speaks
// are the ones the adapter assumes — nothing here says the real server speaks them.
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
const CODE = "code-SECRET-20-41c7";
const ACCESS_1 = "at1-SECRET-20-93ab0e";
const REFRESH_1 = "rt1-SECRET-20-5d7c21";
const KEY_ID = "hf-test-key-id-0020";
const KEY_SECRET = "hf-test-SECRET-not-a-real-one-20cd";
const CREDENTIAL = `${KEY_ID}:${KEY_SECRET}`;
/** The signature of the upload URL: a secret of a kind, and in no answer and no log. */
const SIGNATURE = "sig-SECRET-20-upload-77f1";
const SECRETS = [CODE, ACCESS_1, REFRESH_1, KEY_SECRET, KEY_ID, SIGNATURE];
const EXTENSION = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
const MODELS = [
  { id: "kling-3.0", purpose: "cinematic motion, people" },
  { id: "veo-3.1", purpose: "realistic scenes with sound" },
];
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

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
  bytes: Buffer;
  text: string;
  body: any;
}

async function listen(t: TestContext, handler: (seen: Seen, res: http.ServerResponse) => void): Promise<{ base: string; requests: Seen[] }> {
  const requests: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const bytes = Buffer.concat(chunks);
      const text = bytes.toString("utf8");
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        body = undefined;
      }
      const seen: Seen = { method: req.method ?? "", path: req.url ?? "", headers: req.headers, bytes, text, body };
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

/** How a test bends the fake: every field is read at the moment a call arrives. */
interface Quirks {
  /** `false`: the MCP server has no `generate_video_batch` (it answers -32601, as for any tool it does not know). */
  batchTool: boolean;
  /** The batch answers its results and its `wait_args` last clip first — each still naming its index. */
  shuffle: boolean;
  /** Clips (`<call>-<index>`, both from 0) the batch tool gives no job for. */
  drop: string[];
  /** Tools that refuse (an `isError` result) — with these words, and the bearer they were called with. */
  refuse: Record<string, string>;
  /** What the storage answers the PUT of an image with. */
  putStatus: number;
  /** Awaited before the PUT is answered. */
  duringPut?: () => Promise<void>;
  balance: number;
  /** What `models_explore` lists instead of `MODELS`: entries as Higgsfield gives them, `parameters` and all. */
  models?: Record<string, unknown>[];
  /** Brief 025: what the `nth` `generate_image` call (from 1) answers instead of an image — an `isError` with these words, or a whole output. */
  image?: (nth: number) => string | Record<string, unknown> | undefined;
  /** Awaited before a `generate_image` call is answered. */
  duringImage?: () => Promise<void>;
  /** What the `nth` `media_import_url` call (from 1) answers instead of `{ media_id }`. */
  imported?: (nth: number) => Record<string, unknown> | undefined;
}

/**
 * Everything Higgsfield is, on loopback: the authorization server, the MCP endpoint with the
 * tools brief 020 uses, the storage an image is PUT to, the media host the clips are served
 * from, and the API that takes a `keyId:secret`. A single generation is `gen-N`; the clips of
 * the batch call number C (from 1) are `bC-<index>`. A test moves each one along with `set()`.
 */
async function fakeHiggsfield(t: TestContext) {
  const quirks: Quirks = { batchTool: true, shuffle: false, drop: [], refuse: {}, putStatus: 200, balance: 137 };
  const states = new Map<string, Record<string, unknown>>();
  let singles = 0;
  let batchCalls = 0;
  let uploads = 0;
  let logins = 0;
  let images = 0;
  let imports = 0;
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
      logins += 1;
      return sendJson(res, 200, { access_token: ACCESS_1, refresh_token: REFRESH_1, token_type: "Bearer", expires_in: 3600 });
    }
    if (seen.path === "/oauth/revoke") {
      return sendJson(res, 200, {});
    }
    sendJson(res, 404, { error: "not_found" });
  });
  const media = await listen(t, (seen, res) => {
    res.writeHead(200, { "Content-Type": "video/mp4" }).end(`CLIP:${seen.path};`);
  });
  const storage = await listen(t, (_seen, res) => {
    void (async () => {
      await quirks.duringPut?.();
      res.writeHead(quirks.putStatus).end();
    })();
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
    const noSuchTool = (): void => sendJson(res, 200, { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
    if (method !== "tools/call") {
      return noSuchTool();
    }
    const { name } = params;
    const args = params.arguments;
    if (Object.hasOwn(quirks.refuse, name)) {
      // As a careless server would: the refusal quotes the credential it was called with.
      const text = `${quirks.refuse[name]} (called with ${seen.headers.authorization})`;
      return sendJson(res, 200, { jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], structuredContent: { error: text }, isError: true } });
    }
    if (name === "generate_video") {
      singles += 1;
      const generation = `gen-${singles}`;
      states.set(generation, { status: "queued" });
      return answer({ results: [{ id: generation, status: "queued", params: args.params, results: [] }], cost: 20, adjustments: [], request_id: `request-${generation}`, wait_args: { jobs: [{ index: 0, job_id: generation }] } });
    }
    if (name === "generate_video_batch") {
      if (!quirks.batchTool) {
        return noSuchTool();
      }
      const call = batchCalls;
      batchCalls += 1;
      const made = (args.requests as { params: unknown }[])
        .map((item, index) => ({ index, id: `b${call + 1}-${index}`, status: "queued", params: item.params }))
        .filter((clip) => !quirks.drop.includes(`${call}-${clip.index}`));
      for (const clip of made) {
        states.set(clip.id, { status: "queued" });
      }
      const order = quirks.shuffle ? made.toReversed() : made;
      return answer({ results: order, cost: 20 * made.length, request_id: `request-batch-${call + 1}`, wait_args: { jobs: order.map((clip) => ({ index: clip.index, job_id: clip.id })) } });
    }
    if (name === "jobs_wait") {
      const jobs = args.jobs.map((asked: { index: number; job_id: string }) => ({ index: asked.index, job_id: asked.job_id, type: "video", ...(states.get(asked.job_id) ?? { status: "lookup_failed" }) }));
      const terminal = jobs.every((job: { status: string }) => ["completed", "failed", "nsfw", "ip_detected", "canceled"].includes(job.status));
      return answer({ jobs, summary: "", all_terminal: terminal, timed_out: !terminal, aborted: false, poll_after_seconds: 5 });
    }
    if (name === "models_explore") {
      return answer({ models: (quirks.models ?? MODELS).map((model) => ({ ...model, type: "video" })) });
    }
    if (name === "estimate_video_cost") {
      // Two credits a second, whatever the words.
      return answer({ credits: 2 * args.params.duration });
    }
    if (name === "balance") {
      return answer({ balance: quirks.balance });
    }
    if (name === "media_upload") {
      uploads += 1;
      return answer({ media_id: `media-${uploads}`, upload_url: `${storage.base}/put/media-${uploads}?signature=${SIGNATURE}` });
    }
    if (name === "media_confirm") {
      return answer({ media_id: args.media_id, status: "ready" });
    }
    // Brief 025, as the owner's live tool list has them: `generate_image` answers `results[].results[].rawUrl`,
    // `media_import_url` answers `media_id`. The image host is a name that does not exist: nothing here fetches it.
    if (name === "generate_image") {
      images += 1;
      const nth = images;
      return void (async () => {
        await quirks.duringImage?.();
        const instead = quirks.image?.(nth);
        if (typeof instead === "string") {
          const text = `${instead} (called with ${seen.headers.authorization})`;
          return sendJson(res, 200, { jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], structuredContent: { error: text }, isError: true } });
        }
        answer(instead ?? { results: [{ id: `img-${nth}`, status: "completed", params: args.params, results: [{ rawUrl: imageUrlOf(nth), type: "image" }] }], cost: 2, request_id: `request-img-${nth}` });
      })();
    }
    if (name === "media_import_url") {
      imports += 1;
      return answer(quirks.imported?.(imports) ?? { media_id: `media-char-${imports}`, status: "ready" });
    }
    noSuchTool();
  });
  const api = await listen(t, (seen, res) => {
    if (seen.method === "POST" && seen.path === `/${HIGGSFIELD_MODEL}`) {
      return sendJson(res, 200, { status: "queued", request_id: "req-1", status_url: `${api.base}/requests/req-1/status` });
    }
    sendJson(res, 404, { detail: "Not found" });
  });
  const toolCalls = (): Seen[] => mcp.requests.filter((request) => request.body?.method === "tools/call");
  return {
    quirks,
    auth,
    mcp,
    media,
    storage,
    api,
    logins: () => logins,
    /** Move generation `id` to `status`; `completed` gets its clip on the media host. */
    set(id: string, status: string, extra: Record<string, unknown> = {}): void {
      states.set(id, { status, ...(status === "completed" ? { result_url: `${media.base}/clips/${id}.mp4`, file_name: `${id}.mp4` } : {}), ...extra });
    },
    /** Every generation that was started, by any tool. */
    started: (): string[] => [...states.keys()],
    /** The `arguments` of every `tools/call` for `name`. */
    calls: (name: string): any[] => toolCalls().filter((request) => request.body.params.name === name).map((request) => request.body.params.arguments),
    /** The names of the tools called so far, in order. */
    tools: (): string[] => toolCalls().map((request) => request.body.params.name),
  };
}

type Fake = Awaited<ReturnType<typeof fakeHiggsfield>>;

interface Harness {
  base: string;
  /** `body`: bytes are sent as they are, anything else as JSON. */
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

  async function call(method: string, pathname: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
    const init: RequestInit = { method, headers: { ...headers } };
    if (body instanceof Uint8Array) {
      init.body = body;
    } else if (body !== undefined) {
      init.headers = { "Content-Type": "application/json", ...headers };
      init.body = JSON.stringify(body);
    }
    const res = await fetch(base + pathname, init);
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

/** Nothing a browser or a log reader gets to see may hold a token, a code, a key or the signed upload URL. */
function assertNoSecret(h: Harness, what: string): void {
  for (const text of [...h.seen, ...h.logs]) {
    for (const secret of SECRETS) {
      assert.equal(text.includes(secret), false, `${what}: a response or log line carries ${secret.slice(0, 8)}…`);
    }
    // A refusal that quoted the header is shown with the token cut out of it — never with anything else after "Bearer".
    assert.equal(/Bearer (?!\[redacted\])/.test(text), false, `${what}: a response or log line quotes an Authorization header`);
  }
}

/** A raw request with a `Host` of the caller's choosing — what a browser on another machine, or a rebound name, would send. */
function raw(base: string, method: string, pathname: string, headers: Record<string, string>, body?: Uint8Array): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const url = new URL(base);
    const req = http.request({ host: url.hostname, port: url.port, path: pathname, method, headers: { "Content-Length": body?.byteLength ?? 0, ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

/** Where the fake's `nth` generated image is served: an https address, signed as a CDN's would be. Never fetched. */
const imageUrlOf = (nth: number): string => `https://cdn.higgsfield.invalid/images/image-${nth}.png?sig=image-sig-${nth}`;
/** The characters of a plan, as the panel sends them to have their images made. */
const LIN = { name: "LIN", description: "A lean man in his thirties, grey wool coat, short black hair." };
const MEI = { name: "MEI", description: "A young woman with a red scarf and a long braid." };
const OLD_CHEN = { name: "Old Chen", description: "An old man with a cane and a straw hat." };

const scenesOf = (count: number, extra: Record<string, unknown> = {}): Record<string, unknown>[] => Array.from({ length: count }, (_, at) => ({ prompt: `scene ${at + 1}`, durationSec: 5, ...extra }));

/** What each new route is asked with. */
const ROUTES: { method: string; path: string; body?: unknown; headers?: Record<string, string>; ok: number }[] = [
  { method: "GET", path: "/mcp/models", ok: 200 },
  { method: "GET", path: "/credits", ok: 200 },
  { method: "POST", path: "/quote", body: { scenes: scenesOf(2) }, ok: 200 },
  { method: "GET", path: "/character", ok: 200 },
  { method: "POST", path: "/character", body: PNG, headers: { "Content-Type": "image/png" }, ok: 201 },
  { method: "DELETE", path: "/character", ok: 200 },
  // Brief 025.
  { method: "GET", path: "/characters/images", ok: 200 },
  { method: "POST", path: "/characters/images", body: { characters: [LIN] }, ok: 200 },
];

test("the account's tools are served to the extension, to the server's own page and to a program on this machine — to no one else, and to no one without a login", async (t) => {
  const fake = await fakeHiggsfield(t);
  const h = await start(t, fake);

  // No login: each says so, in the words the extension shows, and Higgsfield hears nothing.
  for (const route of ROUTES) {
    const res = await h.call(route.method, route.path, route.body, { ...route.headers, Origin: EXTENSION });
    assert.equal(res.status, 401, `${route.method} ${route.path}: ${res.text}`);
    assert.deepEqual(res.json, { error: NEED_LOGIN });
  }
  assert.equal(NEED_LOGIN, "請先登入 Higgsfield");
  assert.equal(fake.mcp.requests.length, 0);

  await login(h);
  const port = new URL(h.base).port;
  for (const route of ROUTES) {
    const what = `${route.method} ${route.path}`;
    // A page of another site: refused as every route of the server refuses it.
    const foreign = await h.call(route.method, route.path, route.body, { ...route.headers, Origin: "https://evil.example" });
    assert.equal(foreign.status, 403, what);
    assert.deepEqual(foreign.json, { error: "origin not allowed" });
    // A page served by something else on this machine: the server answers its other routes, but does not lend it the account.
    for (const origin of ["http://localhost:3000", "http://127.0.0.1:1", `http://localhost:${port}`, "null"]) {
      const other = await h.call(route.method, route.path, route.body, { ...route.headers, Origin: origin });
      assert.equal(other.status, 403, `${what} from ${origin}: ${other.text}`);
    }
    // A navigation or a tag of another site sends no Origin; the browser still says where it came from.
    const crossSite = await h.call(route.method, route.path, route.body, { ...route.headers, "Sec-Fetch-Site": "cross-site" });
    assert.equal(crossSite.status, 403, what);
    // The server named by anything but a loopback host — a rebound name, a LAN address: the account is not lent out.
    for (const host of [`vivid.example:${port}`, `192.168.1.20:${port}`]) {
      const bytes = route.body instanceof Uint8Array ? route.body : route.body === undefined ? undefined : new TextEncoder().encode(JSON.stringify(route.body));
      const rebound = await raw(h.base, route.method, route.path, { "Content-Type": "application/json", ...route.headers, Host: host, Origin: `http://${host}` }, bytes);
      assert.equal(rebound.status, 403, `${what} as ${host}`);
    }
  }
  assert.equal(fake.tools().length, 0, "nothing that was refused reached Higgsfield");
  assert.equal(fake.storage.requests.length, 0);

  // Who is served: the extension, a page of this server itself, and a caller that is no browser.
  for (const headers of [{ Origin: EXTENSION, "Sec-Fetch-Site": "cross-site" }, { Origin: h.base, "Sec-Fetch-Site": "same-origin" }, {}] as Record<string, string>[]) {
    for (const route of ROUTES) {
      const res = await h.call(route.method, route.path, route.body, { ...route.headers, ...headers });
      assert.equal(res.status, route.ok, `${route.method} ${route.path} with ${JSON.stringify(headers)}: ${res.text}`);
    }
  }
  // A method a route does not take.
  assert.equal((await h.call("POST", "/credits", {})).status, 405);
  assert.equal((await h.call("GET", "/quote")).status, 405);
  assert.equal((await h.call("PUT", "/character", PNG, { "Content-Type": "image/png" })).status, 405);
  const noDelete = await h.call("DELETE", "/characters/images");
  assert.equal(noDelete.status, 405);
  assert.equal(noDelete.headers.get("allow"), "GET,POST,OPTIONS");
  assertNoSecret(h, "the guard of the account's tools");
});

test("a server without the account path has no account tools", async (t) => {
  const fake = await fakeHiggsfield(t);
  const h = await start(t, fake, { providers: {} });
  for (const route of ROUTES) {
    const res = await h.call(route.method, route.path, route.body, route.headers);
    assert.equal(res.status, 501, `${route.method} ${route.path}: ${res.text}`);
  }
  assert.equal(fake.mcp.requests.length, 0);
});

test("GET /mcp/models lists the account's video models — read once per login, and again after five minutes at most", async (t) => {
  const fake = await fakeHiggsfield(t);
  const h = await start(t, fake);
  await login(h);

  const first = await h.call("GET", "/mcp/models");
  assert.equal(first.status, 200, first.text);
  assert.deepEqual(first.json, { default: "auto", models: MODELS });
  assert.deepEqual(fake.calls("models_explore"), [{ action: "list", type: "video" }]);
  // Again, and a generation that names a model: the list that was read is the list that is used.
  assert.deepEqual((await h.call("GET", "/mcp/models")).json, first.json);
  assert.equal((await h.call("POST", "/generate", { provider: "higgsfield", request: { model: HIGGSFIELD_MODEL, prompt: "a cat" }, account: { model: "veo-3.1" } })).status, 201);
  assert.equal(fake.calls("models_explore").length, 1);

  // Another login is another account: its list is read anew.
  assert.equal((await h.call("POST", "/auth/logout")).status, 200);
  assert.equal((await h.call("GET", "/mcp/models")).status, 401);
  await login(h);
  assert.equal((await h.call("GET", "/mcp/models")).status, 200);
  assert.equal(fake.calls("models_explore").length, 2);

  // A list that cannot be read is said — without the token the refusal quoted.
  const stale = await start(t, fake, { modelListTtlMs: 0 });
  await login(stale);
  assert.equal((await stale.call("GET", "/mcp/models")).status, 200);
  assert.equal((await stale.call("GET", "/mcp/models")).status, 200);
  assert.equal(fake.calls("models_explore").length, 4, "with no time to live the list is read every time");
  fake.quirks.refuse.models_explore = "the catalogue is closed";
  const closed = await stale.call("GET", "/mcp/models");
  assert.equal(closed.status, 502, closed.text);
  assert.match(closed.json.error, /models_explore was refused: the catalogue is closed/);
  assertNoSecret(h, "the model list");
  assertNoSecret(stale, "a model list that could not be read");
});

test("brief 022, GET /mcp/models carries each model's promptMax — read from the `parameters` of the one list, and not there for a model that reports none", async (t) => {
  const fake = await fakeHiggsfield(t);
  fake.quirks.models = [
    { id: "cinema-studio-4.0", purpose: "film look", parameters: [{ name: "duration", type: "integer", min: 3, max: 15 }, { name: "prompt", type: "string", required: true, max: 10000 }] },
    { id: "short-prompt", purpose: "quick drafts", parameters: [{ name: "prompt", type: "string", max: 800 }] },
    { id: "wan-3.0", purpose: "text to video", parameters: [{ name: "prompt", type: "string" }] },
    { id: "kling-3.0", purpose: "cinematic motion, people" },
  ];
  const h = await start(t, fake);
  await login(h);

  const list = await h.call("GET", "/mcp/models");
  assert.equal(list.status, 200, list.text);
  assert.deepEqual(list.json, {
    default: "auto",
    models: [
      { id: "cinema-studio-4.0", purpose: "film look", promptMax: 10000 },
      { id: "short-prompt", purpose: "quick drafts", promptMax: 800 },
      // Unchanged for a model that reports no limit: `{ id, purpose }`, as before this brief.
      { id: "wan-3.0", purpose: "text to video" },
      { id: "kling-3.0", purpose: "cinematic motion, people" },
    ],
  });
  // Nothing of `parameters` but that one number leaves the server.
  assert.equal(/parameters|duration|required/.test(list.text), false);
  // No extra MCP call for it, and the cache is what it was: one `models_explore` for the list, however often it is asked.
  assert.deepEqual((await h.call("GET", "/mcp/models")).json, list.json);
  assert.deepEqual(fake.calls("models_explore"), [{ action: "list", type: "video" }]);
  assert.deepEqual(fake.tools(), ["models_explore"]);
  // The whitelist of ids is the same list: a model with a limit is chosen like any other.
  const made = await h.call("POST", "/generate", { provider: "higgsfield", request: { model: HIGGSFIELD_MODEL, prompt: "a cat" }, account: { model: "short-prompt" } });
  assert.equal(made.status, 201, made.text);
  assert.equal(fake.calls("generate_video").at(-1).params.model, "short-prompt");
  assert.equal(fake.calls("models_explore").length, 1);
  assertNoSecret(h, "the model list with prompt limits");
});

test("a generation by login takes the model the owner chose — only an id of the account's own list, and nothing else of the caller's", async (t) => {
  const fake = await fakeHiggsfield(t);
  const h = await start(t, fake);
  await login(h);
  const request = { model: HIGGSFIELD_MODEL, prompt: "a cat walks in", durationSec: 6 };

  const chosen = await h.call("POST", "/generate", { provider: "higgsfield", request, account: { model: "kling-3.0" } });
  assert.equal(chosen.status, 201, chosen.text);
  assert.deepEqual(fake.calls("generate_video").at(-1), { params: { model: "kling-3.0", prompt: "a cat walks in", duration: 6, aspect_ratio: "16:9" } });
  // No choice, or `auto`: Higgsfield chooses, and the list is not needed for that.
  for (const account of [undefined, {}, { model: "auto" }, { image: false }]) {
    assert.equal((await h.call("POST", "/generate", { provider: "higgsfield", request, account })).status, 201, JSON.stringify(account));
    assert.equal(fake.calls("generate_video").at(-1).params.model, "auto");
  }
  // What the caller writes anywhere else is not the tool's to hear: no model of its own, no providerOptions.
  const sly = { ...request, model: "sneaky-model", providerOptions: { model: "sneaky-model", medias: [{ value: "https://evil.example/x.png", role: "image" }], webhook: "https://evil.example" } };
  assert.equal((await h.call("POST", "/generate", { provider: "higgsfield", request: sly, account: { model: "veo-3.1" } })).status, 201);
  assert.deepEqual(fake.calls("generate_video").at(-1), { params: { model: "veo-3.1", prompt: "a cat walks in", duration: 6, aspect_ratio: "16:9" } });

  const generated = fake.started().length;
  // An id the account's list does not have: refused, in words the owner can act on.
  for (const model of ["kling-9", "KLING-3.0", "veo-3.1 ; drop", "https://evil.example/model"]) {
    for (const body of [
      { path: "/generate", payload: { provider: "higgsfield", request, account: { model } } },
      { path: "/batches", payload: { provider: "higgsfield", model: HIGGSFIELD_MODEL, scenes: scenesOf(3), account: { model } } },
      { path: "/quote", payload: { scenes: scenesOf(3), account: { model } } },
    ]) {
      const res = await h.call("POST", body.path, body.payload);
      assert.equal(res.status, 400, `${body.path} ${model}: ${res.text}`);
      assert.equal(res.json.error, `未知的 Higgsfield 模型 ${JSON.stringify(model)}：不在 models_explore 的影片模型清單裡。請在設定重新選擇模型，或改用 auto`);
    }
  }
  // An `account` that is not what it may be.
  for (const account of ["kling-3.0", ["kling-3.0"], null, { model: 7 }, { model: "" }, { model: "  " }, { image: "yes" }, { model: "kling-3.0", params: { webhook: "x" } }, { providerOptions: {} }, { medias: [] }]) {
    for (const body of [
      { path: "/generate", payload: { provider: "higgsfield", request, account } },
      { path: "/batches", payload: { provider: "higgsfield", model: HIGGSFIELD_MODEL, scenes: scenesOf(2), account } },
      { path: "/quote", payload: { scenes: scenesOf(2), account } },
    ]) {
      const res = await h.call("POST", body.path, body.payload);
      assert.equal(res.status, 400, `${body.path} ${JSON.stringify(account)}: ${res.text}`);
    }
  }
  assert.equal(fake.started().length, generated, "nothing that was refused was generated");
  assert.deepEqual(fake.calls("estimate_video_cost"), [], "…or quoted");
  assert.deepEqual(fake.calls("generate_video_batch"), []);

  // A model cannot be checked when the list cannot be read: nothing is generated on trust.
  const blind = await start(t, fake, { modelListTtlMs: 0 });
  await login(blind);
  fake.quirks.refuse.models_explore = "the catalogue is closed";
  const unchecked = await blind.call("POST", "/generate", { provider: "higgsfield", request, account: { model: "kling-3.0" } });
  assert.equal(unchecked.status, 502, unchecked.text);
  assert.match(unchecked.json.error, /^the model could not be checked against the account's list: /);
  assert.equal((await blind.call("POST", "/generate", { provider: "higgsfield", request })).status, 201, "auto needs no list");
  assert.equal(fake.started().length, generated + 1);

  // With a key in the request the login is not what generates, and `account` says nothing to anyone.
  const keyed = await h.call("POST", "/generate", { provider: "higgsfield", apiKey: CREDENTIAL, request: { model: HIGGSFIELD_MODEL, prompt: "a cat" }, account: { model: "no-such-model", image: true } });
  assert.equal(keyed.status, 201, keyed.text);
  assert.equal(keyed.json.provider, "higgsfield");
  assert.equal(fake.api.requests.length, 1);
  assert.equal(fake.api.requests[0].text.includes("no-such-model"), false);
  assert.equal(fake.started().length, generated + 1);
  assertNoSecret(h, "the model of a generation by login");
  assertNoSecret(blind, "a model that could not be checked");
});

test("a batch by login goes out together, twelve clips to a call — every scene gets the job of its own index, and a clip without one is a failed scene, not a gap", async (t) => {
  const fake = await fakeHiggsfield(t);
  const h = await start(t, fake);
  await login(h);
  // The answers come back last clip first, and the fourth clip of the first call gets no job at all.
  fake.quirks.shuffle = true;
  fake.quirks.drop = ["0-3"];

  const batch = await h.call("POST", "/batches", { provider: "higgsfield", model: HIGGSFIELD_MODEL, scenes: scenesOf(20, { resolution: "480p" }), account: { model: "kling-3.0" } });
  assert.equal(batch.status, 201, batch.text);
  const { id, scenes } = batch.json;
  assert.equal(scenes.length, 20, "no scene is dropped");
  assert.equal(HIGGSFIELD_MCP_BATCH_MAX, 12);

  // Two calls: scenes 1–12, then 13–20 — in order, each with the params generate_video would get.
  const calls = fake.calls("generate_video_batch");
  assert.deepEqual(calls.map((call) => call.requests.length), [12, 8]);
  assert.deepEqual(
    calls.flatMap((call) => call.requests),
    Array.from({ length: 20 }, (_, at) => ({ index: at < 12 ? at : at - 12, params: { model: "kling-3.0", prompt: `scene ${at + 1}`, duration: 5, aspect_ratio: "16:9" } })),
  );
  assert.deepEqual(fake.calls("generate_video"), [], "not one clip went out on its own");
  assert.deepEqual(fake.tools(), ["models_explore", "generate_video_batch", "generate_video_batch"]);

  assert.deepEqual(
    scenes.map((scene: { status: string }) => scene.status),
    Array.from({ length: 20 }, (_, at) => (at === 3 ? "failed" : "queued")),
  );
  assert.match(scenes[3].error, /generate_video_batch gave no job for this clip \(4 of 12\)/);
  assert.match(scenes[3].error, /check the Higgsfield account before generating it again/);

  // Each scene is asked about by its own job — the one of its index, not of its place in the answer.
  for (const generation of fake.started()) {
    fake.set(generation, "completed");
  }
  fake.set("b1-7", "nsfw");
  const done = await h.call("GET", `/batches/${id}`);
  assert.equal(done.json.status, "done", done.text);
  assert.deepEqual(
    done.json.scenes.map((scene: { status: string }) => scene.status),
    Array.from({ length: 20 }, (_, at) => (at === 3 || at === 7 ? "failed" : "succeeded")),
  );
  assert.equal(done.json.scenes[7].error, "rejected by Higgsfield's content moderation (nsfw)");
  const asked = fake.calls("jobs_wait").map((call) => call.jobs[0]);
  assert.deepEqual(
    asked.map((job: { index: number; job_id: string }) => `${job.index}:${job.job_id}`),
    [...Array.from({ length: 12 }, (_, at) => `${at}:b1-${at}`).filter((_, at) => at !== 3), ...Array.from({ length: 8 }, (_, at) => `${at}:b2-${at}`)],
    "one question per scene that has a job, in scene order",
  );

  // 重生 of the scene that got no job: one clip, by generate_video, with the model the batch chose.
  const again = await h.call("POST", `/batches/${id}/scenes/${scenes[3].id}`, {});
  assert.equal(again.status, 200, again.text);
  assert.deepEqual(fake.calls("generate_video"), [{ params: { model: "kling-3.0", prompt: "scene 4", duration: 5, aspect_ratio: "16:9" } }]);
  fake.set("gen-1", "completed");
  assert.equal((await h.call("GET", `/batches/${id}`)).json.status, "done");

  // The cut is in scene order: the clip of each scene is the one generated for it.
  const stitched = await h.call("POST", `/batches/${id}/stitch`);
  assert.equal(stitched.status, 200, stitched.text);
  assert.equal(stitched.json.scenes, 19);
  const expected = [
    ...Array.from({ length: 12 }, (_, at) => (at === 3 ? "gen-1" : `b1-${at}`)).filter((clip) => clip !== "b1-7"),
    ...Array.from({ length: 8 }, (_, at) => `b2-${at}`),
  ];
  assert.equal((await h.call("GET", `/batches/${id}/video`)).text, expected.map((clip) => `CLIP:/clips/${clip}.mp4;`).join(""));
  for (const sent of fake.mcp.requests) {
    assert.equal(sent.headers.authorization, `Bearer ${ACCESS_1}`);
  }
  for (const sent of fake.media.requests) {
    assert.equal(sent.headers.authorization, undefined, "the clips are fetched without the bearer");
  }
  assertNoSecret(h, "a batch submitted together");
  for (const text of [...h.seen, ...h.logs]) {
    assert.equal(/wait_args|job_id|request-batch/.test(text), false, "the adapter's handles stay in the server");
  }
});

test("a batch the tool refuses is twelve failed scenes that say why; a server without the tool gets the clips one by one; a key keeps the serial path", async (t) => {
  const fake = await fakeHiggsfield(t);
  const h = await start(t, fake);
  await login(h);

  // Refused as a whole — by a server that quotes the bearer back: every scene is failed, with the reason and without the token.
  fake.quirks.refuse.generate_video_batch = "no credits left";
  const refused = await h.call("POST", "/batches", { provider: "higgsfield", model: HIGGSFIELD_MODEL, scenes: scenesOf(13) });
  assert.equal(refused.status, 201, refused.text);
  assert.equal(refused.json.scenes.length, 13);
  for (const scene of refused.json.scenes) {
    assert.equal(scene.status, "failed");
    assert.match(scene.error, /^no credits left \(called with Bearer \[redacted\]\)$/);
  }
  assert.deepEqual(fake.calls("generate_video_batch").map((call) => call.requests.length), [12, 1], "a refusal is not a missing tool: nothing falls back to single clips");
  assert.deepEqual(fake.calls("generate_video"), []);
  assert.deepEqual(fake.started(), []);
  for (const text of [...h.seen, ...h.logs]) {
    assert.equal(text.includes(ACCESS_1), false);
  }
  delete fake.quirks.refuse.generate_video_batch;

  // No such tool on the MCP server: the same scenes, one generate_video each, in order — and the tool is not asked for twice.
  fake.quirks.batchTool = false;
  const before = fake.calls("generate_video_batch").length;
  const serial = await h.call("POST", "/batches", { provider: "higgsfield", model: HIGGSFIELD_MODEL, scenes: scenesOf(13) });
  assert.equal(serial.status, 201, serial.text);
  assert.deepEqual(serial.json.scenes.map((scene: { status: string }) => scene.status), Array(13).fill("queued"));
  assert.deepEqual(fake.calls("generate_video").map((call) => call.params.prompt), scenesOf(13).map((scene) => scene.prompt));
  assert.equal(fake.calls("generate_video_batch").length, before + 1);
  assert.equal((await h.call("POST", "/batches", { provider: "higgsfield", model: HIGGSFIELD_MODEL, scenes: scenesOf(2) })).status, 201);
  assert.equal(fake.calls("generate_video_batch").length, before + 1);
  assert.equal(fake.calls("generate_video").length, 15);

  // With a key: the API, one request per scene, and the MCP server hears nothing more.
  const heard = fake.mcp.requests.length;
  const keyed = await h.call("POST", "/batches", { provider: "higgsfield", apiKey: CREDENTIAL, model: HIGGSFIELD_MODEL, scenes: scenesOf(3), account: { model: "kling-3.0" } });
  assert.equal(keyed.status, 201, keyed.text);
  assert.equal(fake.api.requests.filter((sent) => sent.method === "POST").length, 3);
  assert.equal(fake.mcp.requests.length, heard);
});

test("POST /quote says what the scenes would cost in credits and GET /credits what is left — and neither starts a generation", async (t) => {
  const fake = await fakeHiggsfield(t);
  const h = await start(t, fake);
  await login(h);

  const scenes = [...scenesOf(3), { prompt: "a long one", durationSec: 8 }, { prompt: "another long one", durationSec: 8 }];
  const quote = await h.call("POST", "/quote", { scenes, account: { model: "veo-3.1" } });
  assert.equal(quote.status, 200, quote.text);
  // Three clips of 5 s and two of 8 s, at the fake's two credits a second: credits, and no USD anywhere.
  assert.deepEqual(quote.json, { credits: 3 * 10 + 2 * 16, scenes: 5 });
  assert.equal(/usd|\$/i.test(quote.text), false);
  // One question per clip length, with the params a generation would send.
  assert.deepEqual(fake.calls("estimate_video_cost"), [
    { params: { model: "veo-3.1", prompt: "scene 1", duration: 5, aspect_ratio: "16:9" } },
    { params: { model: "veo-3.1", prompt: "a long one", duration: 8, aspect_ratio: "16:9" } },
  ]);

  const left = await h.call("GET", "/credits");
  assert.equal(left.status, 200, left.text);
  assert.deepEqual(left.json, { credits: 137 });
  assert.deepEqual(fake.calls("balance"), [{}]);
  // A balance below the quote is the owner's to weigh: the server reports both and decides nothing.
  fake.quirks.balance = 3;
  assert.deepEqual((await h.call("GET", "/credits")).json, { credits: 3 });
  assert.equal((await h.call("POST", "/quote", { scenes: scenesOf(1) })).json.credits, 10);

  // Nothing was submitted by any of it.
  assert.deepEqual(fake.started(), []);
  assert.equal(fake.tools().some((name) => name.startsWith("generate_video")), false);

  // What is not a list of scenes is refused before Higgsfield is asked anything.
  const asked = fake.tools().length;
  for (const body of [{}, { scenes: [] }, { scenes: "all" }, { scenes: [{ prompt: "" }] }, { scenes: [{ prompt: "x", durationSec: -1 }] }, { scenes: scenesOf(21) }]) {
    assert.equal((await h.call("POST", "/quote", body)).status, 400, JSON.stringify(body).slice(0, 60));
  }
  assert.equal((await h.call("POST", "/quote", new TextEncoder().encode("{not json"), { "Content-Type": "application/json" })).status, 400);
  assert.equal(fake.tools().length, asked);

  // A tool that refuses, quoting the bearer: said, without it.
  fake.quirks.refuse.estimate_video_cost = "estimates are down";
  fake.quirks.refuse.balance = "balance is down";
  const noQuote = await h.call("POST", "/quote", { scenes: scenesOf(1) });
  assert.equal(noQuote.status, 502, noQuote.text);
  assert.match(noQuote.json.error, /estimate_video_cost was refused: estimates are down \(called with Bearer \[redacted\]\)/);
  const noBalance = await h.call("GET", "/credits");
  assert.equal(noBalance.status, 502, noBalance.text);
  assert.match(noBalance.json.error, /balance was refused: balance is down/);
  assertNoSecret(h, "a quote and a balance");
});

test("POST /character takes one image of at most 10 MB, hands it to Higgsfield and keeps its media id — which is what a generation sends, never a URL", async (t) => {
  const fake = await fakeHiggsfield(t);
  const h = await start(t, fake);
  await login(h);
  const request = { model: HIGGSFIELD_MODEL, prompt: "the hero walks in", durationSec: 5 };
  assert.deepEqual((await h.call("GET", "/character")).json, { present: false });

  // Not an image, too large, empty: refused before Higgsfield is asked anything.
  for (const type of ["text/plain", "application/octet-stream", "application/json", "video/mp4", "image/", "text/html; charset=image/png"]) {
    const res = await h.call("POST", "/character", PNG, { "Content-Type": type });
    assert.equal(res.status, 415, `${type}: ${res.text}`);
  }
  assert.equal(HIGGSFIELD_MCP_MAX_IMAGE_BYTES, 10 * 1024 * 1024);
  const tooLarge = await h.call("POST", "/character", new Uint8Array(HIGGSFIELD_MCP_MAX_IMAGE_BYTES + 1), { "Content-Type": "image/png" });
  assert.equal(tooLarge.status, 413, tooLarge.text);
  assert.equal((await h.call("POST", "/character", new Uint8Array(0), { "Content-Type": "image/png" })).status, 400);
  assert.equal(fake.tools().length, 0);
  assert.equal(fake.storage.requests.length, 0);
  assert.deepEqual((await h.call("GET", "/character")).json, { present: false });
  // Asking for an image that is not there generates nothing.
  for (const body of [
    { path: "/generate", payload: { provider: "higgsfield", request, account: { image: true } } },
    { path: "/batches", payload: { provider: "higgsfield", model: HIGGSFIELD_MODEL, scenes: scenesOf(2), account: { image: true } } },
  ]) {
    const res = await h.call("POST", body.path, body.payload);
    assert.equal(res.status, 400, res.text);
    assert.deepEqual(res.json, { error: NO_CHARACTER_IMAGE });
  }
  assert.deepEqual(fake.started(), []);

  // An image: media_upload, the bytes PUT where it says — without the bearer — and media_confirm.
  const uploaded = await h.call("POST", "/character", PNG, { "Content-Type": "image/png" });
  assert.equal(uploaded.status, 201, uploaded.text);
  // The browser learns that there is one, its type and size: not the media id, not where it went.
  assert.deepEqual(uploaded.json, { present: true, type: "image/png", bytes: PNG.byteLength });
  assert.deepEqual(fake.tools(), ["media_upload", "media_confirm"]);
  assert.deepEqual(fake.calls("media_upload"), [{ filename: "character.png", content_type: "image/png" }]);
  assert.deepEqual(fake.calls("media_confirm"), [{ type: "image", media_id: "media-1" }]);
  assert.equal(fake.storage.requests.length, 1);
  const put = fake.storage.requests[0];
  assert.equal(`${put.method} ${put.path}`, `PUT /put/media-1?signature=${SIGNATURE}`);
  assert.equal(put.headers.authorization, undefined, "the storage is not given the token");
  assert.equal(put.headers["content-type"], "image/png");
  assert.deepEqual(new Uint8Array(put.bytes), PNG);
  assert.deepEqual((await h.call("GET", "/character")).json, { present: true, type: "image/png", bytes: PNG.byteLength });

  // A generation that asks for it sends the media id — and only when it asks.
  const medias = [{ value: "media-1", role: "image" }];
  assert.equal((await h.call("POST", "/generate", { provider: "higgsfield", request, account: { image: true } })).status, 201);
  assert.deepEqual(fake.calls("generate_video").at(-1), { params: { model: "auto", prompt: "the hero walks in", duration: 5, aspect_ratio: "16:9", medias } });
  assert.equal((await h.call("POST", "/generate", { provider: "higgsfield", request })).status, 201);
  assert.equal(Object.hasOwn(fake.calls("generate_video").at(-1).params, "medias"), false);
  // A caller cannot name an image of its own — a URL least of all.
  const sly = { ...request, imageUrl: undefined, providerOptions: { medias: [{ value: "https://evil.example/x.png", role: "image" }] } };
  assert.equal((await h.call("POST", "/generate", { provider: "higgsfield", request: sly, account: { image: true } })).status, 201);
  assert.deepEqual(fake.calls("generate_video").at(-1).params.medias, medias);
  // A batch: every clip carries it.
  const batch = await h.call("POST", "/batches", { provider: "higgsfield", model: HIGGSFIELD_MODEL, scenes: scenesOf(3), account: { image: true, model: "kling-3.0" } });
  assert.equal(batch.status, 201, batch.text);
  assert.deepEqual(fake.calls("generate_video_batch")[0].requests.map((item: { params: { medias: unknown } }) => item.params.medias), [medias, medias, medias]);
  for (const sent of fake.mcp.requests.filter((seen) => /^generate_video/.test(seen.body?.params?.name ?? ""))) {
    assert.equal(/https?:/.test(sent.text), false, "no URL goes to a generation");
  }
  for (const text of [...h.seen, ...h.logs]) {
    assert.equal(/media-1|\/put\//.test(text), false, "the media id and the upload URL stay in the server");
  }

  // A new image replaces the old one; removing it leaves none.
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9, 9]);
  assert.deepEqual((await h.call("POST", "/character", jpeg, { "Content-Type": "image/jpeg; charset=binary" })).json, { present: true, type: "image/jpeg", bytes: 6 });
  assert.deepEqual(fake.calls("media_upload").at(-1), { filename: "character.jpeg", content_type: "image/jpeg" });
  assert.equal((await h.call("POST", "/generate", { provider: "higgsfield", request, account: { image: true } })).status, 201);
  assert.deepEqual(fake.calls("generate_video").at(-1).params.medias, [{ value: "media-2", role: "image" }]);
  assert.deepEqual((await h.call("DELETE", "/character")).json, { ok: true, present: false });
  assert.deepEqual((await h.call("POST", "/generate", { provider: "higgsfield", request, account: { image: true } })).json, { error: NO_CHARACTER_IMAGE });

  // It goes with the login: after a logout and a new login there is none.
  assert.equal((await h.call("POST", "/character", PNG, { "Content-Type": "image/png" })).status, 201);
  assert.equal((await h.call("POST", "/auth/logout")).status, 200);
  await login(h);
  assert.deepEqual((await h.call("GET", "/character")).json, { present: false });
  assert.deepEqual((await h.call("POST", "/generate", { provider: "higgsfield", request, account: { image: true } })).json, { error: NO_CHARACTER_IMAGE });
  assertNoSecret(h, "the character reference image");
});

test("an upload that goes wrong keeps no image and says why — without the token, and without the signed URL", async (t) => {
  const fake = await fakeHiggsfield(t);
  const h = await start(t, fake);
  await login(h);
  const send = (): Promise<Reply> => h.call("POST", "/character", PNG, { "Content-Type": "image/png" });

  fake.quirks.refuse.media_upload = "uploads are closed";
  const closed = await send();
  assert.equal(closed.status, 502, closed.text);
  assert.match(closed.json.error, /media_upload was refused: uploads are closed \(called with Bearer \[redacted\]\)/);
  assert.equal(fake.storage.requests.length, 0);
  delete fake.quirks.refuse.media_upload;

  fake.quirks.putStatus = 403;
  const notStored = await send();
  assert.equal(notStored.status, 502, notStored.text);
  assert.match(notStored.json.error, /the image could not be uploaded \(PUT → HTTP 403\)/);
  assert.deepEqual(fake.calls("media_confirm"), [], "what was not stored is not confirmed");
  fake.quirks.putStatus = 200;

  fake.quirks.refuse.media_confirm = "not confirmed";
  const unconfirmed = await send();
  assert.equal(unconfirmed.status, 502, unconfirmed.text);
  assert.match(unconfirmed.json.error, /media_confirm was refused: not confirmed/);
  delete fake.quirks.refuse.media_confirm;
  assert.deepEqual((await h.call("GET", "/character")).json, { present: false });

  // The login ends while the bytes are on their way: the image belongs to the account that is gone, and is not kept for the next.
  fake.quirks.duringPut = async () => {
    fake.quirks.duringPut = undefined;
    assert.equal((await h.call("POST", "/auth/logout")).status, 200);
    await login(h);
  };
  const overtaken = await send();
  assert.equal(overtaken.status, 409, overtaken.text);
  assert.deepEqual((await h.call("GET", "/character")).json, { present: false });
  // And then it works.
  assert.equal((await send()).status, 201);
  assertNoSecret(h, "an upload that went wrong");
});

test("重生 after the login changed does not send the image of the login before", async (t) => {
  const fake = await fakeHiggsfield(t);
  const h = await start(t, fake);
  await login(h);
  assert.equal((await h.call("POST", "/character", PNG, { "Content-Type": "image/png" })).status, 201);
  const batch = await h.call("POST", "/batches", { provider: "higgsfield", model: HIGGSFIELD_MODEL, scenes: scenesOf(2), account: { image: true } });
  assert.equal(batch.status, 201, batch.text);
  const { id, scenes } = batch.json;
  const medias = [{ value: "media-1", role: "image" }];
  assert.deepEqual(fake.calls("generate_video_batch")[0].requests.map((item: { params: { medias: unknown } }) => item.params.medias), [medias, medias]);

  // The same login: a regenerated scene keeps the image the batch was made with.
  assert.equal((await h.call("POST", `/batches/${id}/scenes/${scenes[0].id}`, {})).status, 200);
  assert.deepEqual(fake.calls("generate_video").at(-1).params.medias, medias);

  // Logged out and in again — it may be another account: the media id went with the login.
  assert.equal((await h.call("POST", "/auth/logout")).status, 200);
  await login(h);
  const again = await h.call("POST", `/batches/${id}/scenes/${scenes[1].id}`, {});
  assert.equal(again.status, 200, again.text);
  assert.deepEqual(fake.calls("generate_video").at(-1), { params: { model: "auto", prompt: "scene 2", duration: 5, aspect_ratio: "16:9" } });
  assertNoSecret(h, "regeneration after another login");
});

// ---- Brief 025: one image per character, made by Higgsfield, and attached to the scenes that name the character ----

type BatchParams = { prompt: string; medias?: unknown };
/** The `medias` of every clip of the last `generate_video_batch` call, in order (`undefined` for a clip that has none). */
const lastBatchMedias = (fake: Fake): unknown[] => fake.calls("generate_video_batch").at(-1).requests.map((item: { params: BatchParams }) => item.params.medias);
const mediaOf = (...ids: string[]): { value: string; role: string }[] => ids.map((value) => ({ value, role: "image" }));

test("brief 025, POST /characters/images: generate_image then media_import_url per character — the media id is kept under the name, and the answer is { name, mediaId, imageUrl }", async (t) => {
  const fake = await fakeHiggsfield(t);
  const h = await start(t, fake);
  await login(h);
  assert.deepEqual((await h.call("GET", "/characters/images")).json, { characters: [] });

  // What is not a list of 1 to 8 { name, description } — strings, a description of at most 1000 characters — is refused before Higgsfield is asked anything.
  const nine = Array.from({ length: 9 }, (_, i) => ({ name: `P${i + 1}`, description: "someone" }));
  const refused: [unknown, RegExp][] = [
    [{}, /^characters must be an array of 1 to 8 characters/],
    [{ characters: [] }, /^characters must be an array of 1 to 8 characters/],
    [{ characters: LIN }, /^characters must be an array of 1 to 8 characters/],
    [{ characters: "LIN" }, /^characters must be an array of 1 to 8 characters/],
    [{ characters: nine }, /^characters must be an array of 1 to 8 characters/],
    [{ characters: ["LIN"] }, /^characters\[0\] must be an object: \{ name, description \}$/],
    [{ characters: [LIN, null] }, /^characters\[1\] must be an object/],
    [{ characters: [{ description: "a man" }] }, /^characters\[0\]\.name must be a non-empty string of at most 80 characters$/],
    [{ characters: [{ name: "  ", description: "a man" }] }, /^characters\[0\]\.name must be a non-empty string/],
    [{ characters: [{ name: 7, description: "a man" }] }, /^characters\[0\]\.name must be a non-empty string/],
    [{ characters: [{ name: ["LIN"], description: "a man" }] }, /^characters\[0\]\.name must be a non-empty string/],
    [{ characters: [{ name: "n".repeat(81), description: "a man" }] }, /^characters\[0\]\.name must be a non-empty string of at most 80 characters$/],
    [{ characters: [{ name: "LIN" }] }, /^characters\[0\]\.description must be a non-empty string of at most 1000 characters$/],
    [{ characters: [{ name: "LIN", description: "" }] }, /^characters\[0\]\.description must be a non-empty string/],
    [{ characters: [{ name: "LIN", description: { text: "a man" } }] }, /^characters\[0\]\.description must be a non-empty string/],
    [{ characters: [LIN, { name: "MEI", description: "d".repeat(1001) }] }, /^characters\[1\]\.description must be a non-empty string of at most 1000 characters$/],
    [{ characters: [LIN, { ...LIN, description: "the same name again" }] }, /^characters\[1\]\.name repeats "LIN": each character once$/],
    // No field for an image of the caller's own, a media id, a model or a prompt.
    [{ characters: [{ ...LIN, mediaId: "media-of-mine" }] }, /^characters\[0\] has no field "mediaId": it takes name and description$/],
    [{ characters: [{ ...LIN, imageUrl: "https://evil.example/x.png" }] }, /^characters\[0\] has no field "imageUrl"/],
    [{ characters: [{ ...LIN, model: "the-most-expensive-one" }] }, /^characters\[0\] has no field "model"/],
    [{ characters: [{ ...LIN, prompt: "anything at all" }] }, /^characters\[0\] has no field "prompt"/],
  ];
  for (const [body, why] of refused) {
    const res = await h.call("POST", "/characters/images", body);
    assert.equal(res.status, 400, `${JSON.stringify(body).slice(0, 80)}: ${res.text}`);
    assert.match(res.json.error, why);
  }
  assert.equal((await h.call("POST", "/characters/images", "not json" as unknown as object)).status, 400);
  assert.deepEqual(fake.tools(), [], "nothing that was refused reached Higgsfield: no credit was spent");
  assert.deepEqual((await h.call("GET", "/characters/images")).json, { characters: [] });

  // Two characters: for each, in turn, the image is generated and then imported — and what comes back is its name, its media id and where the image is.
  const made = await h.call("POST", "/characters/images", { characters: [LIN, { name: "  MEI ", description: `  ${MEI.description}  ` }] }, { Origin: EXTENSION });
  assert.equal(made.status, 200, made.text);
  assert.deepEqual(made.json, {
    characters: [
      { name: "LIN", mediaId: "media-char-1", imageUrl: imageUrlOf(1) },
      { name: "MEI", mediaId: "media-char-2", imageUrl: imageUrlOf(2) },
    ],
  });
  assert.deepEqual(fake.tools(), ["generate_image", "media_import_url", "generate_image", "media_import_url"]);
  // generate_image: the model is `auto`, the prompt a reference sheet of the description — and nothing else is sent.
  assert.deepEqual(fake.calls("generate_image"), [
    { params: { model: "auto", prompt: characterSheetPrompt(LIN.description) } },
    { params: { model: "auto", prompt: characterSheetPrompt(MEI.description) } },
  ]);
  const sheet = characterSheetPrompt(LIN.description);
  assert.match(sheet, /^Clean character reference sheet of a single character: /);
  assert.ok(sheet.endsWith(`The character: ${LIN.description}`));
  assert.equal(sheet.includes("LIN"), false, "the look is drawn, not the name");
  // media_import_url: the URL generate_image answered with, as an image, under a plain file name.
  assert.deepEqual(fake.calls("media_import_url"), [
    { url: imageUrlOf(1), type: "image", filename: "character-1.png" },
    { url: imageUrlOf(2), type: "image", filename: "character-2.png" },
  ]);
  // The server fetched no image itself, and uploaded nothing: Higgsfield was handed the address.
  assert.equal(fake.storage.requests.length, 0);
  assert.equal(fake.media.requests.length, 0);
  assert.deepEqual(LEFT_THE_MACHINE, []);
  // Held, by name: what the panel asks for its thumbnails.
  assert.deepEqual((await h.call("GET", "/characters/images")).json, { characters: [{ name: "LIN", imageUrl: imageUrlOf(1) }, { name: "MEI", imageUrl: imageUrlOf(2) }] });
  // Memory only: no log line says more than the route.
  assert.ok(h.logs.every((line) => /^(GET|POST) \/[a-z/]+ \d{3} \d+ms$/.test(line)), h.logs.join("\n"));
  assert.equal(h.logs.some((line) => /media-char|cdn\.higgsfield|image-sig/.test(line)), false);

  // Made again: the new image replaces the old one under the same name; the other stays.
  const again = await h.call("POST", "/characters/images", { characters: [LIN] });
  assert.deepEqual(again.json, { characters: [{ name: "LIN", mediaId: "media-char-3", imageUrl: imageUrlOf(3) }] });
  assert.deepEqual((await h.call("GET", "/characters/images")).json, { characters: [{ name: "MEI", imageUrl: imageUrlOf(2) }, { name: "LIN", imageUrl: imageUrlOf(3) }] });
  assert.deepEqual(fake.started(), [], "making images starts no video");
  assertNoSecret(h, "character images");
});

test("brief 025, a scene names its characters and gets their images: medias per scene, from the ids the server holds — an unknown name is a 400, and no media id or URL of the caller's is taken", async (t) => {
  const fake = await fakeHiggsfield(t);
  const h = await start(t, fake);
  await login(h);
  assert.equal((await h.call("POST", "/characters/images", { characters: [LIN, MEI, OLD_CHEN] })).status, 200);
  const [lin, mei, chen] = ["media-char-1", "media-char-2", "media-char-3"];
  const batchOf = (scenes: unknown[], extra: Record<string, unknown> = {}): Promise<Reply> => h.call("POST", "/batches", { provider: "higgsfield", model: HIGGSFIELD_MODEL, scenes, ...extra });

  // Each scene carries the images of the characters it names — in its order, each once — and a scene that names none carries none.
  const batch = await batchOf([
    { prompt: "LIN walks into the rain", durationSec: 5, characters: ["LIN"] },
    { prompt: "MEI waits; LIN arrives", durationSec: 5, characters: ["MEI", " LIN ", "MEI"] },
    { prompt: "an empty road", durationSec: 5 },
    { prompt: "nobody here either", durationSec: 5, characters: [] },
    { prompt: "all three at the table", durationSec: 5, characters: ["Old Chen", "LIN", "MEI"] },
  ]);
  assert.equal(batch.status, 201, batch.text);
  assert.deepEqual(lastBatchMedias(fake), [mediaOf(lin), mediaOf(mei, lin), undefined, undefined, mediaOf(chen, lin, mei)]);
  // What goes to the tool for a scene is what it always was, plus `medias`: ids, never an address.
  assert.deepEqual(fake.calls("generate_video_batch").at(-1).requests[0], { index: 0, params: { model: "auto", prompt: "LIN walks into the rain", duration: 5, aspect_ratio: "16:9", medias: mediaOf(lin) } });
  assert.deepEqual(fake.calls("generate_video_batch").at(-1).requests[2], { index: 2, params: { model: "auto", prompt: "an empty road", duration: 5, aspect_ratio: "16:9" } });
  for (const sent of fake.mcp.requests.filter((seen) => /^generate_video/.test(seen.body?.params?.name ?? ""))) {
    assert.equal(/https?:/.test(sent.text), false, "no URL goes to a generation");
  }
  // 重生 keeps the scene's images.
  const { id, scenes } = batch.json;
  assert.equal((await h.call("POST", `/batches/${id}/scenes/${scenes[1].id}`, { prompt: "MEI waits again" })).status, 200);
  assert.deepEqual(fake.calls("generate_video").at(-1), { params: { model: "auto", prompt: "MEI waits again", duration: 5, aspect_ratio: "16:9", medias: mediaOf(mei, lin) } });

  // The one image of the settings (brief 020) still goes on every scene — first — and a character's follows it.
  assert.equal((await h.call("POST", "/character", PNG, { "Content-Type": "image/png" })).status, 201);
  const both = await batchOf([{ prompt: "one", characters: ["MEI"] }, { prompt: "two" }], { account: { image: true } });
  assert.equal(both.status, 201, both.text);
  assert.deepEqual(lastBatchMedias(fake), [mediaOf("media-1", mei), mediaOf("media-1")]);

  // `/generate` takes the same names, in its request.
  const request = { model: HIGGSFIELD_MODEL, prompt: "the two of them on the bridge", durationSec: 5 };
  assert.equal((await h.call("POST", "/generate", { provider: "higgsfield", request: { ...request, characters: ["LIN", "MEI"] } })).status, 201);
  assert.deepEqual(fake.calls("generate_video").at(-1), { params: { model: "auto", prompt: request.prompt, duration: 5, aspect_ratio: "16:9", medias: mediaOf(lin, mei) } });
  assert.equal((await h.call("POST", "/generate", { provider: "higgsfield", request: { ...request, characters: ["MEI"] }, account: { image: true } })).status, 201);
  assert.deepEqual(fake.calls("generate_video").at(-1).params.medias, mediaOf("media-1", mei));
  // A caller's own `providerOptions` is still not the tool's to hear (brief 019): only the names count.
  const sly = { ...request, characters: ["LIN"], providerOptions: { medias: [{ value: "media-of-mine", role: "image" }, { value: "https://evil.example/x.png", role: "image" }], model: "sneaky-model" } };
  assert.equal((await h.call("POST", "/generate", { provider: "higgsfield", request: sly })).status, 201);
  assert.deepEqual(fake.calls("generate_video").at(-1), { params: { model: "auto", prompt: request.prompt, duration: 5, aspect_ratio: "16:9", medias: mediaOf(lin) } });

  // A quote reads the scenes as a batch does: one estimate per clip length and number of images.
  const asked = fake.calls("estimate_video_cost").length;
  const quote = await h.call("POST", "/quote", { scenes: [{ prompt: "a", durationSec: 5, characters: ["LIN"] }, { prompt: "b", durationSec: 5, characters: ["MEI"] }, { prompt: "c", durationSec: 5 }, { prompt: "d", durationSec: 8, characters: ["LIN", "MEI"] }] });
  assert.equal(quote.status, 200, quote.text);
  assert.deepEqual(quote.json, { credits: 2 * 5 * 3 + 2 * 8, scenes: 4 });
  assert.deepEqual(fake.calls("estimate_video_cost").slice(asked).map((args) => [args.params.duration, args.params.medias]), [[5, mediaOf(lin)], [5, undefined], [8, mediaOf(lin, mei)]]);

  // From here on nothing may be generated, quoted or kept: every one of these is refused.
  const startedBefore = fake.started().length;
  const toolsBefore = fake.tools().length;
  const unknown: [unknown, RegExp][] = [
    // A name the login holds no image of — misspelt, in another case, of another plan.
    [["LIN", "Nobody"], /^scenes\[0\]\.characters: 未知的角色 "Nobody" — 這個登入沒有它的角色圖/],
    [["lin"], /^scenes\[0\]\.characters: 未知的角色 "lin"/],
    // A media id or an address written where a name goes is one more unknown name: nothing a caller writes is used as an id.
    [[lin], /^scenes\[0\]\.characters: 未知的角色 "media-char-1"/],
    [["media-1"], /^scenes\[0\]\.characters: 未知的角色 "media-1"/],
    [[imageUrlOf(1)], /^scenes\[0\]\.characters: 未知的角色 "https:\/\/cdn\.higgsfield\.invalid/],
    [["https://evil.example/x.png"], /^scenes\[0\]\.characters: 未知的角色 "https:\/\/evil\.example\/x\.png"/],
    // Not names at all.
    [[{ value: lin, role: "image" }], /^scenes\[0\]\.characters must be an array of at most 8 character names \(strings\)$/],
    [[["LIN"]], /^scenes\[0\]\.characters must be an array of at most 8 character names/],
    [["LIN", 7], /^scenes\[0\]\.characters must be an array of at most 8 character names/],
    [["LIN", "  "], /^scenes\[0\]\.characters must be an array of at most 8 character names/],
    ["LIN", /^scenes\[0\]\.characters must be an array of at most 8 character names/],
    [{ 0: "LIN" }, /^scenes\[0\]\.characters must be an array of at most 8 character names/],
    [null, /^scenes\[0\]\.characters must be an array of at most 8 character names/],
    [Array.from({ length: 9 }, () => "LIN"), /^scenes\[0\]\.characters must be an array of at most 8 character names/],
  ];
  for (const [characters, why] of unknown) {
    for (const [path, body] of [
      ["/batches", { provider: "higgsfield", model: HIGGSFIELD_MODEL, scenes: [{ prompt: "x", characters }, { prompt: "y" }] }],
      ["/quote", { scenes: [{ prompt: "x", characters }] }],
    ] as [string, unknown][]) {
      const res = await h.call("POST", path, body);
      assert.equal(res.status, 400, `${path} ${JSON.stringify(characters)}: ${res.text}`);
      assert.match(res.json.error, why, path);
    }
    const single = await h.call("POST", "/generate", { provider: "higgsfield", request: { ...request, characters } });
    assert.equal(single.status, 400, `/generate ${JSON.stringify(characters)}: ${single.text}`);
    assert.match(single.json.error, new RegExp(why.source.replace("scenes\\[0\\]\\.characters", "request\\.characters")));
  }
  // A scene has no field for an image of the caller's own — by id or by address, under any of these names — with or without names beside it.
  for (const [field, value] of [
    ["medias", mediaOf(lin)],
    ["medias", [{ value: "https://evil.example/x.png", role: "image" }]],
    ["media", lin],
    ["mediaId", lin],
    ["media_id", lin],
    ["mediaIds", [lin]],
    ["imageUrl", "https://evil.example/x.png"],
    ["image_url", imageUrlOf(1)],
    ["image", true],
    ["providerOptions", { medias: mediaOf(lin) }],
    ["providerOptions", {}],
  ] as [string, unknown][]) {
    for (const scene of [{ prompt: "x", [field]: value }, { prompt: "x", characters: ["LIN"], [field]: value }]) {
      for (const [path, body] of [
        ["/batches", { provider: "higgsfield", model: HIGGSFIELD_MODEL, scenes: [{ prompt: "first" }, scene] }],
        ["/quote", { scenes: [{ prompt: "first" }, scene] }],
        // By key as well: a scene never had such a field.
        ["/batches", { provider: "higgsfield", apiKey: CREDENTIAL, model: HIGGSFIELD_MODEL, scenes: [{ prompt: "first" }, { prompt: "x", [field]: value }] }],
      ] as [string, unknown][]) {
        const res = await h.call("POST", path, body);
        assert.equal(res.status, 400, `${path} ${field}: ${res.text}`);
        assert.match(res.json.error, new RegExp(`^scenes\\[1\\]\\.${field} is not taken: a scene is \\{ prompt, durationSec\\?, resolution\\?, characters\\? \\}`), path);
      }
    }
  }
  // With a key there is no login whose images a name could mean: names are refused, not ignored.
  const keyed = await h.call("POST", "/batches", { provider: "higgsfield", apiKey: CREDENTIAL, model: HIGGSFIELD_MODEL, scenes: [{ prompt: "x", characters: ["LIN"] }] });
  assert.equal(keyed.status, 400, keyed.text);
  assert.match(keyed.json.error, /^scenes\[0\]\.characters is only taken when generating with the Higgsfield login/);
  assert.equal(fake.started().length, startedBefore, "nothing that was refused started a generation");
  assert.equal(fake.tools().length, toolsBefore, "nor asked Higgsfield anything");
  assert.equal(fake.api.requests.length, 0, "nor went out with the key");
  assertNoSecret(h, "scenes that name characters");
});

test("brief 025, an image that fails is one character without an image — no id is made up for it, the others still go, and an address that is not plain https is not imported", async (t) => {
  const fake = await fakeHiggsfield(t);
  const h = await start(t, fake);
  await login(h);
  const make = (...characters: unknown[]): Promise<Reply> => h.call("POST", "/characters/images", { characters });
  const held = async (): Promise<string[]> => (await h.call("GET", "/characters/images")).json.characters.map((character: { name: string }) => character.name);

  // The second of three is refused by Higgsfield: it is answered with the reason, and with nothing else.
  fake.quirks.image = (nth) => (nth === 2 ? "this prompt was rejected by moderation" : undefined);
  const partly = await make(LIN, MEI, OLD_CHEN);
  assert.equal(partly.status, 200, partly.text);
  assert.deepEqual(partly.json.characters[0], { name: "LIN", mediaId: "media-char-1", imageUrl: imageUrlOf(1) });
  assert.deepEqual(Object.keys(partly.json.characters[1]), ["name", "error"]);
  assert.equal(partly.json.characters[1].name, "MEI");
  assert.match(partly.json.characters[1].error, /generate_image was refused: this prompt was rejected by moderation \(called with Bearer \[redacted\]\)/);
  assert.deepEqual(partly.json.characters[2], { name: "Old Chen", mediaId: "media-char-2", imageUrl: imageUrlOf(3) });
  assert.deepEqual(fake.tools(), ["generate_image", "media_import_url", "generate_image", "generate_image", "media_import_url"], "nothing was imported for the image that was not made");
  assert.deepEqual(await held(), ["LIN", "Old Chen"]);
  // A scene cannot name the one that has no image.
  const noMei = await h.call("POST", "/batches", { provider: "higgsfield", model: HIGGSFIELD_MODEL, scenes: [{ prompt: "x", characters: ["LIN", "MEI"] }] });
  assert.equal(noMei.status, 400, noMei.text);
  assert.match(noMei.json.error, /^scenes\[0\]\.characters: 未知的角色 "MEI"/);
  assert.deepEqual(fake.started(), []);

  // An answer that holds no image address where it has to be, or one that is not a plain https address: nothing is imported, nothing kept, no id invented.
  const imports = (): number => fake.calls("media_import_url").length;
  const before = imports();
  const answers: (Record<string, unknown> | string)[] = [
    { results: [{ id: "img-x", status: "queued", results: [] }] },
    { results: [] },
    {},
    { results: [{ id: "img-x", url: "https://cdn.higgsfield.invalid/elsewhere.png", results: [{ url: "https://cdn.higgsfield.invalid/other-field.png" }] }] },
    "http://cdn.higgsfield.invalid/plain-http.png",
    `${fake.mcp.base}/images/on-the-mcp-host.png`,
    `${fake.media.base}/images/on-loopback.png`,
    "file:///etc/passwd",
    "data:image/png;base64,iVBORw0KGgo=",
    "javascript:alert(1)",
    "https://user:pass@cdn.higgsfield.invalid/with-credentials.png",
    "https://cdn.higgsfield.invalid/a b.png",
    "//cdn.higgsfield.invalid/no-scheme.png",
    "",
  ];
  for (const instead of answers) {
    fake.quirks.image = () => (typeof instead === "string" ? { results: [{ id: "img-x", results: [{ rawUrl: instead }] }] } : instead);
    const res = await make(MEI);
    // None came of it: the route says so, with the reason, and still names the character without an id.
    assert.equal(res.status, 502, `${JSON.stringify(instead)}: ${res.text}`);
    assert.deepEqual(Object.keys(res.json), ["error", "characters"]);
    assert.deepEqual(res.json.characters, [{ name: "MEI", error: res.json.error }]);
    assert.match(res.json.error, typeof instead === "string" && instead !== "" ? /generate_image gave an image URL that may not be used \(https only, no credentials\)$/ : /unexpected generate_image answer \(no results\[0\]\.results\[0\]\.rawUrl\)/);
    assert.equal(/media-char|mediaId|imageUrl/.test(res.text.replace(/rawUrl/g, "")), false, `${JSON.stringify(instead)}: ${res.text}`);
  }
  assert.equal(imports(), before, "media_import_url was never handed one of those");
  assert.deepEqual(LEFT_THE_MACHINE, [], "and the server fetched none of them itself");
  assert.equal(fake.media.requests.length, 0);
  fake.quirks.image = undefined;

  // The image is made but the import fails, or answers without an id (or with an address for one): the same — no image for that character.
  for (const imported of [{ status: "ready" }, {}, { media_id: "" }, { media_id: "https://cdn.higgsfield.invalid/an-address-is-not-an-id.png" }, { error: "import failed" }]) {
    fake.quirks.imported = () => imported;
    const res = await make(MEI);
    assert.equal(res.status, 502, `${JSON.stringify(imported)}: ${res.text}`);
    assert.match(res.json.error, /unexpected media_import_url answer \(no media id; it has: /);
    assert.deepEqual(res.json.characters, [{ name: "MEI", error: res.json.error }]);
  }
  fake.quirks.imported = undefined;
  fake.quirks.refuse.media_import_url = "the address could not be reached";
  const notImported = await make(MEI, OLD_CHEN);
  assert.equal(notImported.status, 502, notImported.text);
  assert.match(notImported.json.error, /media_import_url was refused: the address could not be reached \(called with Bearer \[redacted\]\)/);
  assert.deepEqual(notImported.json.characters.map((character: Record<string, unknown>) => Object.keys(character)), [["name", "error"], ["name", "error"]]);
  delete fake.quirks.refuse.media_import_url;
  // Through all of it: MEI never got an image, and the image Old Chen had from before is still the one held.
  assert.deepEqual(await held(), ["LIN", "Old Chen"]);
  assert.deepEqual((await h.call("GET", "/characters/images")).json.characters[1], { name: "Old Chen", imageUrl: imageUrlOf(3) });

  // And once Higgsfield answers properly, the very next try makes it.
  const now = await make(MEI);
  assert.equal(now.status, 200, now.text);
  assert.equal(now.json.characters[0].name, "MEI");
  assert.match(now.json.characters[0].mediaId, /^media-char-\d+$/);
  assert.deepEqual(await held(), ["LIN", "Old Chen", "MEI"]);
  assert.deepEqual(fake.started(), [], "no video was generated by any of this");
  assertNoSecret(h, "character images that failed");
});

test("brief 025, character images go with the login: gone after a logout, not there for the next login, not kept when the login changes on the way — and a scene regenerated later does not send them", async (t) => {
  const fake = await fakeHiggsfield(t);
  const h = await start(t, fake);
  await login(h);
  assert.equal((await h.call("POST", "/characters/images", { characters: [LIN, MEI] })).status, 200);
  const batch = await h.call("POST", "/batches", { provider: "higgsfield", model: HIGGSFIELD_MODEL, scenes: [{ prompt: "scene 1", durationSec: 5, characters: ["LIN"] }, { prompt: "scene 2", durationSec: 5, characters: ["MEI"] }] });
  assert.equal(batch.status, 201, batch.text);
  assert.deepEqual(lastBatchMedias(fake), [mediaOf("media-char-1"), mediaOf("media-char-2")]);

  // 登出: nothing is held for anyone, and the route says what every account tool says without a login.
  assert.equal((await h.call("POST", "/auth/logout")).status, 200);
  for (const [method, body] of [["GET", undefined], ["POST", { characters: [LIN] }]] as [string, unknown][]) {
    const res = await h.call(method, "/characters/images", body);
    assert.equal(res.status, 401, res.text);
    assert.deepEqual(res.json, { error: NEED_LOGIN });
  }
  const toolsAtLogout = fake.tools().length;

  // Logged in again — it may be another account: none of the names means anything any more.
  await login(h);
  assert.deepEqual((await h.call("GET", "/characters/images")).json, { characters: [] });
  for (const [path, body] of [
    ["/batches", { provider: "higgsfield", model: HIGGSFIELD_MODEL, scenes: [{ prompt: "x", characters: ["LIN"] }] }],
    ["/generate", { provider: "higgsfield", request: { model: HIGGSFIELD_MODEL, prompt: "x", characters: ["MEI"] } }],
  ] as [string, unknown][]) {
    const res = await h.call("POST", path, body);
    assert.equal(res.status, 400, res.text);
    assert.match(res.json.error, /未知的角色 "(LIN|MEI)" — 這個登入沒有它的角色圖（登出、重新登入或 server 重新啟動後要重新產生）。請先產生角色圖，或不要在這裡指定這個角色$/);
  }
  assert.equal(fake.tools().length, toolsAtLogout, "a refused name asks Higgsfield nothing");
  // 重生 of a scene of the batch made with the login before: its prompt goes, the image of that login does not.
  const again = await h.call("POST", `/batches/${batch.json.id}/scenes/${batch.json.scenes[0].id}`, {});
  assert.equal(again.status, 200, again.text);
  assert.deepEqual(fake.calls("generate_video").at(-1), { params: { model: "auto", prompt: "scene 1", duration: 5, aspect_ratio: "16:9" } });

  // The login changes while an image is being made: it belongs to the account that is gone — nothing of that request is kept.
  fake.quirks.duringImage = async () => {
    fake.quirks.duringImage = undefined;
    assert.equal((await h.call("POST", "/auth/logout")).status, 200);
    await login(h);
  };
  const overtaken = await h.call("POST", "/characters/images", { characters: [LIN, MEI] });
  assert.equal(overtaken.status, 409, overtaken.text);
  assert.deepEqual(overtaken.json, { error: "the Higgsfield login changed while the character images were being made: make them again" });
  assert.deepEqual((await h.call("GET", "/characters/images")).json, { characters: [] });
  // And then it works, for the login that is there now.
  const made = await h.call("POST", "/characters/images", { characters: [LIN] });
  assert.equal(made.status, 200, made.text);
  assert.deepEqual((await h.call("GET", "/characters/images")).json.characters.map((character: { name: string }) => character.name), ["LIN"]);

  assertNoSecret(h, "character images and the login");
});

test("brief 025, the server holds the images of at most 32 characters: the one made longest ago goes first", async (t) => {
  const fake = await fakeHiggsfield(t);
  const h = await start(t, fake);
  await login(h);
  for (let group = 0; group < 5; group += 1) {
    const characters = Array.from({ length: 8 }, (_, i) => ({ name: `P${group * 8 + i + 1}`, description: "someone" }));
    assert.equal((await h.call("POST", "/characters/images", { characters })).status, 200);
  }
  const names = (await h.call("GET", "/characters/images")).json.characters.map((character: { name: string }) => character.name);
  assert.equal(names.length, 32);
  assert.equal(names[0], "P9");
  assert.equal(names.at(-1), "P40");
  const gone = await h.call("POST", "/quote", { scenes: [{ prompt: "x", characters: ["P1"] }] });
  assert.equal(gone.status, 400);
  assert.match(gone.json.error, /未知的角色 "P1"/);
  assert.equal((await h.call("POST", "/quote", { scenes: [{ prompt: "x", characters: ["P40", "P9"] }] })).status, 200);
});

test("nothing in this file tried to leave this machine", () => {
  assert.deepEqual(LEFT_THE_MACHINE, []);
});
