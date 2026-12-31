import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { promisify } from "node:util";

import { HIGGSFIELD_MCP_MAX_SCRIPT_CHARS } from "../../../packages/providers/src/higgsfield-mcp.ts";
import { isLoopbackUrl } from "../src/llm.ts";
import { MAX_HELD_STUDIO_STITCHES, NEED_LOGIN, STITCH_NEEDS_FFMPEG, STUDIO_PENDING, STUDIO_PROMPT_FALLBACK_CHARS, STUDIO_RENDER_MAX_CLIPS, createServer, episodePrompt, retryPrompt } from "../src/server.ts";
import type { ServerOptions } from "../src/server.ts";
import { FFMPEG_MISSING_MESSAGE, FfmpegError, FfmpegMissingError } from "../src/stitch.ts";
import type { FfmpegRunner } from "../src/stitch.ts";

// Brief 027: the whole text handed to Higgsfield's Studio — `/studio/start`, `/studio/status`,
// `/studio/apply`.
//
// Hermetic by construction: in this file a request that would leave this machine fails before
// it is made. (This process runs this file only; the server under test picks `fetch` up when it is built.)
// Every server below is also given a loopback address for each thing it could call: the
// authorization server, the MCP endpoint and the Higgsfield API. The tool names and argument
// shapes the fake checks are the ones of the owner's live `/mcp/tools` list, as the brief records
// them; what the fake answers is the fields the brief names — nothing here says the real server
// answers the same.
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
const CODE = "code-SECRET-27-9b1e";
const ACCESS = "at-SECRET-27-4c20d7";
const REFRESH = "rt-SECRET-27-a81f33";
const SECRETS = [CODE, ACCESS, REFRESH];
const EXTENSION = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** A chapter as the panel grabs one: paragraphs, quotes, white space at both ends. Sent as it is. */
const CHAPTER = "\n  第一章　風起\n\n「你來了。」林說。\n\nHe said: \"wait\" — and left.\n\n";
/** A sentence no route may keep or repeat: the text is written to Studio and held nowhere. */
const MARK = "MARK-27-this-sentence-is-the-owners-text";

interface Reply {
  status: number;
  headers: Headers;
  text: string;
  json: any;
}

interface Seen {
  path: string;
  headers: http.IncomingHttpHeaders;
  body: any;
}

async function listen(t: TestContext, handler: (seen: Seen, res: http.ServerResponse) => void): Promise<{ base: string; requests: Seen[] }> {
  const requests: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      let body: unknown;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        body = undefined;
      }
      const seen: Seen = { path: req.url ?? "", headers: req.headers, body };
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

type Workspace = Record<string, unknown>;

/** How a test bends the fake: every field is read at the moment a call arrives. */
interface Quirks {
  workspaces: Workspace[];
  /** Tools — or, for `update_project_script`, `tool:action` — that refuse (an `isError` result) with these words and the bearer they were called with. */
  refuse: Record<string, string>;
  /** HTTP statuses the next `create_project` calls are answered with instead of a project (a gateway in the way). */
  createStatuses: number[];
  /** What `start_breakdown` answers. Default: `{ breakdown: { id, status: "pending" } }`. */
  started?: (breakdownId: string) => Record<string, unknown>;
  /** What `get_project_script` reports as the project's breakdown (`undefined`: none in the answer). */
  breakdown?: Record<string, unknown>;
  /** What `view: "apply_preview"` answers besides the script it repeats. */
  preview: Record<string, unknown>;
  /** What `get_project_script` reports as the project's links (empty until a breakdown is applied). */
  links?: Record<string, unknown>;
  /** What `list_projects` returns for the picker. */
  projects?: Record<string, unknown>[];
  /** Awaited before `update_project_script` (`write`) is answered. */
  duringWrite?: () => Promise<void>;
  /** Brief 028. What `view: "state"` reports as the breakdown instead of `breakdown` (`null`: none in that answer). */
  stateBreakdown?: Record<string, unknown> | null;
  /** Brief 028. More fields of the `view: "state"` answer (a `default_folder_id`, say). */
  stateExtra?: Record<string, unknown>;
  /** Brief 028. The video models `models_explore` lists. Without it the fake has no such tool. */
  models?: Record<string, unknown>[];
  /** Brief 028. What `jobs_wait` says of a job, by its id. Default: `{ status: "pending" }`. */
  jobs: Record<string, Record<string, unknown>>;
  /** Brief 028. Awaited before `generate_video_batch` is answered. */
  duringBatch?: () => Promise<void>;
  /** Brief 029. Awaited before `get_project_script` (`view: "state"`) is answered. */
  duringState?: () => Promise<void>;
  /** Brief 031. Awaited before `generate_video` is answered. */
  duringGenerate?: () => Promise<void>;
  /** Brief 031. HTTP statuses the next `generate_video` calls are answered with instead of a job (a gateway in the way). */
  generateStatuses: number[];
}

const READY = {
  status: "ready",
  characters: [{ name: "林", description: "三十多歲的瘦高男子，灰色羊毛大衣。" }, { name: "Mei" }],
  episodes: [
    { key: "ep-1", ordinal: 1, title: "風起", scenes: [{ id: "s-1" }, { id: "s-2" }] },
    { key: "ep-2", ordinal: 2, title: "夜雨" },
  ],
};

/**
 * What Higgsfield is to these routes, on loopback: the authorization server and the MCP endpoint
 * with the four Studio tools. Projects are `proj-1`, `proj-2`, …; the breakdown of `proj-N` is `bd-N`.
 */
async function fakeHiggsfield(t: TestContext) {
  const quirks: Quirks = {
    workspaces: [
      { id: "ws-team", name: "Team", is_selected: false },
      { id: "ws-mine", name: "Personal", is_selected: true },
    ],
    refuse: {},
    createStatuses: [],
    generateStatuses: [],
    jobs: {},
    preview: { apply_preview: { characters: [{ name: "林" }, { name: "Mei" }], episodes: [{ key: "ep-1", title: "風起", scenes: 2 }] } },
  };
  /** Project id by idempotency key: the same key is the same project, as the tool promises. */
  const byKey = new Map<string, string>();
  const scripts = new Map<string, string>();
  let logins = 0;
  let jobsMade = 0;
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
      return sendJson(res, 200, { access_token: ACCESS, refresh_token: REFRESH, token_type: "Bearer", expires_in: 3600 });
    }
    if (seen.path === "/oauth/revoke") {
      return sendJson(res, 200, {});
    }
    sendJson(res, 404, { error: "not_found" });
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
    const refusal = quirks.refuse[name] ?? quirks.refuse[`${name}:${args?.action?.type ?? args?.view ?? ""}`];
    if (refusal !== undefined) {
      // As a careless server would: the refusal quotes the credential it was called with.
      const text = `${refusal} (called with ${seen.headers.authorization})`;
      return sendJson(res, 200, { jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], structuredContent: { error: text }, isError: true } });
    }
    if (name === "list_projects") {
      return answer({ projects: quirks.projects ?? [{ project_id: "proj-1", name: "第一章" }], has_more: false });
    }
    if (name === "list_workspaces") {
      return answer({ workspaces: quirks.workspaces });
    }
    if (name === "create_project") {
      const status = quirks.createStatuses.shift();
      if (status !== undefined) {
        return void res.writeHead(status, { "Content-Type": "text/plain" }).end("bad gateway");
      }
      let project = byKey.get(args.idempotency_key);
      if (project === undefined) {
        project = `proj-${byKey.size + 1}`;
        byKey.set(args.idempotency_key, project);
      }
      return answer({ project_id: project, workspace_id: args.workspace_id, studio_url: `https://higgsfield.invalid/studio/${project}`, default_folder_id: `folder-${project}` });
    }
    if (name === "update_project_script") {
      const { action } = args;
      if (action.type === "write") {
        return void (async () => {
          await quirks.duringWrite?.();
          scripts.set(args.project_id, action.content);
          answer({ script: { length: action.content.length }, links: {} });
        })();
      }
      if (action.type === "start_breakdown") {
        const breakdownId = `bd-${String(args.project_id).slice("proj-".length)}`;
        return answer(quirks.started?.(breakdownId) ?? { breakdown: { id: breakdownId, status: "pending" } });
      }
      if (action.type === "apply") {
        return answer({ applied: true, breakdown_id: action.breakdown_id });
      }
      return noSuchTool();
    }
    if (name === "get_project_script") {
      if (args.view === "content") {
        // As the live tool may: the whole script, plus its version, comes back in `script`.
        return answer({ script: { content: scripts.get(args.project_id) ?? "", version: "v1" } });
      }
      const breakdownId = `bd-${String(args.project_id).slice("proj-".length)}`;
      if (args.view === "state") {
        return void (async () => {
          await quirks.duringState?.();
          const ofState = quirks.stateBreakdown === undefined ? quirks.breakdown : (quirks.stateBreakdown ?? undefined);
          answer({ project_id: args.project_id, script: { length: scripts.get(args.project_id)?.length ?? 0 }, ...(ofState ? { breakdown: { id: breakdownId, ...ofState } } : {}), links: quirks.links ?? {}, ...quirks.stateExtra });
        })();
      }
      if (args.view === "apply_preview") {
        // As the live tool may: the whole script comes back with it.
        return answer({ script: { content: scripts.get(args.project_id) ?? "" }, ...quirks.preview });
      }
      return answer({ script: { length: scripts.get(args.project_id)?.length ?? 0 }, ...(quirks.breakdown ? { breakdown: { id: breakdownId, ...quirks.breakdown } } : {}), links: quirks.links ?? {} });
    }
    // Brief 028: the tools a render generates and waits with. The batch answers as the live tool does — `jobs: [{ index, job_id, status }]`.
    if (name === "models_explore" && quirks.models) {
      return answer({ models: quirks.models });
    }
    if (name === "generate_video_batch") {
      return void (async () => {
        await quirks.duringBatch?.();
        answer({ jobs: args.requests.map(({ index }: { index: number }) => ({ index, job_id: `job-${++jobsMade}`, status: "pending" })), request_id: "req-1", cost: 5 * args.requests.length });
      })();
    }
    // Brief 031: one clip on its own — `results[0].id` and the `wait_args` for it, as the adapter's fixtures have the tool answer.
    if (name === "generate_video") {
      return void (async () => {
        await quirks.duringGenerate?.();
        const status = quirks.generateStatuses.shift();
        if (status !== undefined) {
          return void res.writeHead(status, { "Content-Type": "text/plain" }).end("bad gateway");
        }
        const jobId = `job-${++jobsMade}`;
        answer({ results: [{ id: jobId, status: "pending" }], wait_args: { jobs: [{ index: 0, job_id: jobId }], timeout_seconds: 15 }, request_id: "req-2", cost: 5 });
      })();
    }
    if (name === "jobs_wait") {
      const jobs = args.jobs.map(({ index, job_id }: { index: number; job_id: string }) => ({ index, job_id, ...(quirks.jobs[job_id] ?? { status: "pending" }) }));
      return answer({ jobs, all_terminal: jobs.every((job: { status: string }) => ["completed", "failed", "nsfw", "canceled"].includes(job.status)) });
    }
    noSuchTool();
  });
  const toolCalls = (): Seen[] => mcp.requests.filter((request) => request.body?.method === "tools/call");
  return {
    quirks,
    auth,
    mcp,
    logins: () => logins,
    /** The text Higgsfield holds for a project. */
    script: (project: string): string | undefined => scripts.get(project),
    /** The `arguments` of every `tools/call` for `name`. */
    calls: (name: string): any[] => toolCalls().filter((request) => request.body.params.name === name).map((request) => request.body.params.arguments),
    /** The tools called so far, in order — `update_project_script` and `get_project_script` with what they were asked for. */
    tools: (): string[] =>
      toolCalls().map((request) => {
        const { name, arguments: args } = request.body.params;
        return name === "update_project_script" ? `${name}:${args.action.type}` : name === "get_project_script" ? `${name}:${args.view}` : name;
      }),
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

/** A ViVid server whose every outbound address is `fake`'s. */
async function start(t: TestContext, fake: Fake, opts: ServerOptions = {}): Promise<Harness> {
  const logs: string[] = [];
  const seen: string[] = [];
  const server = createServer({
    log: (line) => logs.push(line),
    higgsfield: { baseUrl: "http://127.0.0.1:1", retryDelayMs: 0 },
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
    if (typeof body === "string") {
      init.headers = { "Content-Type": "application/json", ...headers };
      init.body = body; // sent as it is: a body that is not JSON, or one too large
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

/** Nothing a browser or a log reader gets to see may hold a token or a code — nor the owner's text, which is written to Studio and kept nowhere. */
function assertNothingKept(h: Harness, what: string): void {
  for (const text of [...h.seen, ...h.logs]) {
    for (const secret of [...SECRETS, MARK]) {
      assert.equal(text.includes(secret), false, `${what}: a response or log line carries ${secret.slice(0, 8)}…`);
    }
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

const START = { text: `${CHAPTER}${MARK}` };
const ROUTES: { method: string; path: string; body?: unknown }[] = [
  { method: "POST", path: "/studio/start", body: START },
  { method: "GET", path: "/studio/status?project=proj-1" },
  { method: "GET", path: "/studio/last" },
  { method: "POST", path: "/studio/restart", body: {} },
  { method: "POST", path: "/studio/adopt", body: { projectId: "proj-1", studioUrl: "https://higgsfield.ai/studio/proj-1" } },
  { method: "GET", path: "/studio/projects" },
  { method: "POST", path: "/studio/apply", body: { projectId: "proj-1", breakdownId: "bd-1", confirm: true } },
  // Brief 028.
  { method: "POST", path: "/studio/render", body: { projectId: "proj-1", breakdownId: "bd-1" } },
  { method: "GET", path: "/studio/render?project=proj-1" },
  // Brief 030.
  { method: "POST", path: "/studio/render/stitch", body: { projectId: "proj-1", breakdownId: "bd-1" } },
  { method: "GET", path: "/studio/render/video?project=proj-1&breakdown=bd-1" },
  // Brief 031.
  { method: "POST", path: "/studio/render/retry", body: { projectId: "proj-1", breakdownId: "bd-1", index: 0, prompt: "x" } },
];

test("brief 027, the Studio routes are the account's: served to the extension, the server's own page and a program on this machine — to no one else, and to no one without a login", async (t) => {
  const fake = await fakeHiggsfield(t);
  const h = await start(t, fake);

  // No login: each says so, in the words the panel shows, and Higgsfield hears nothing.
  for (const route of ROUTES) {
    const res = await h.call(route.method, route.path, route.body, { Origin: EXTENSION });
    assert.equal(res.status, 401, `${route.method} ${route.path}: ${res.text}`);
    assert.deepEqual(res.json, { error: NEED_LOGIN });
  }
  assert.equal(fake.mcp.requests.length, 0);

  await login(h);
  const port = new URL(h.base).port;
  for (const route of ROUTES) {
    const what = `${route.method} ${route.path}`;
    // A page of another site: refused as every route of the server refuses it.
    const foreign = await h.call(route.method, route.path, route.body, { Origin: "https://evil.example" });
    assert.equal(foreign.status, 403, what);
    assert.deepEqual(foreign.json, { error: "origin not allowed" });
    // A page served by something else on this machine: not lent the account.
    for (const origin of ["http://localhost:3000", "http://127.0.0.1:1", `http://localhost:${port}`, "null"]) {
      const other = await h.call(route.method, route.path, route.body, { Origin: origin });
      assert.equal(other.status, 403, `${what} from ${origin}: ${other.text}`);
    }
    // A navigation or a tag of another site sends no Origin; the browser still says where it came from.
    assert.equal((await h.call(route.method, route.path, route.body, { "Sec-Fetch-Site": "cross-site" })).status, 403, what);
    // The server named by anything but a loopback host — a rebound name, a LAN address.
    for (const host of [`vivid.example:${port}`, `192.168.1.20:${port}`]) {
      const bytes = route.body === undefined ? undefined : new TextEncoder().encode(JSON.stringify(route.body));
      const rebound = await raw(h.base, route.method, route.path, { "Content-Type": "application/json", Host: host, Origin: `http://${host}` }, bytes);
      assert.equal(rebound.status, 403, `${what} as ${host}`);
    }
  }
  assert.deepEqual(fake.tools(), [], "nothing that was refused reached Higgsfield: no project was made for a stranger");

  // Who is served: the extension, a page of this server itself, and a caller that is no browser.
  for (const [at, headers] of ([{ Origin: EXTENSION, "Sec-Fetch-Site": "cross-site" }, { Origin: h.base, "Sec-Fetch-Site": "same-origin" }, {}] as Record<string, string>[]).entries()) {
    const started = await h.call("POST", "/studio/start", START, headers);
    assert.equal(started.status, 201, `${JSON.stringify(headers)}: ${started.text}`);
    assert.equal(started.json.projectId, `proj-${at + 1}`);
    assert.equal((await h.call("GET", `/studio/status?project=proj-${at + 1}`, undefined, headers)).status, 200);
  }
  // A method a route does not take.
  const noGet = await h.call("GET", "/studio/start");
  assert.equal(noGet.status, 405);
  assert.equal(noGet.headers.get("allow"), "POST,OPTIONS");
  assert.equal((await h.call("POST", "/studio/status?project=proj-1", {})).status, 405);
  assert.equal((await h.call("GET", "/studio/apply")).status, 405);
  assert.equal((await h.call("DELETE", "/studio/start")).status, 405);
  assertNothingKept(h, "the guard of the Studio routes");

  // A server without the account path has no Studio routes to serve.
  const bare = await start(t, fake, { providers: {} });
  const before = fake.mcp.requests.length;
  for (const route of ROUTES) {
    assert.equal((await bare.call(route.method, route.path, route.body)).status, 501, `${route.method} ${route.path}`);
  }
  assert.equal(fake.mcp.requests.length, before);
});

test("brief 027, POST /studio/start: the selected workspace, a cinematic_studio project in it, the whole text written unchanged in one call, the breakdown started — and { projectId, workspaceId, studioUrl, breakdownId }", async (t) => {
  const fake = await fakeHiggsfield(t);
  const h = await start(t, fake);
  await login(h);

  const text = `${CHAPTER}${MARK}`;
  const started = await h.call("POST", "/studio/start", { text, name: "  第一章\n風起  " }, { Origin: EXTENSION });
  assert.equal(started.status, 201, started.text);
  assert.deepEqual(started.json, { projectId: "proj-1", workspaceId: "ws-mine", studioUrl: "https://higgsfield.invalid/studio/proj-1", breakdownId: "bd-1" });

  // The four calls, in this order, and no other: nothing is generated, no model is asked about, no image is made.
  assert.deepEqual(fake.tools(), ["list_workspaces", "create_project", "update_project_script:write", "update_project_script:start_breakdown"]);
  assert.deepEqual(fake.calls("list_workspaces"), [{}]);
  const [created] = fake.calls("create_project");
  // Exactly the four arguments of the live schema; the workspace is the selected one, not the first.
  assert.deepEqual(Object.keys(created).sort(), ["idempotency_key", "name", "surface", "workspace_id"]);
  assert.equal(created.workspace_id, "ws-mine");
  assert.equal(created.surface, "cinematic_studio");
  assert.equal(created.name, "第一章 風起", "the name on one line");
  assert.match(created.idempotency_key, UUID, "made by the server");
  // The text: one write, exactly as it was sent — white space, quotes and all; no suffix, no characters of our own guessing.
  assert.deepEqual(fake.calls("update_project_script"), [
    { workspace_id: "ws-mine", project_id: "proj-1", action: { type: "write", content: text } },
    { workspace_id: "ws-mine", project_id: "proj-1", action: { type: "start_breakdown" } },
  ]);
  assert.equal(fake.script("proj-1"), text);

  // Without a name the server gives one of its own: the date and time, nothing of the text.
  const unnamed = await h.call("POST", "/studio/start", { text });
  assert.equal(unnamed.status, 201, unnamed.text);
  assert.match(fake.calls("create_project")[1].name, /^ViVid \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  // Each request has a key of its own: two requests are two projects.
  assert.equal(unnamed.json.projectId, "proj-2");
  assert.notEqual(fake.calls("create_project")[1].idempotency_key, created.idempotency_key);

  // A text longer than the 1 MiB the other routes take: 400 000 Chinese characters are 1.2 MB, and go in one write.
  const long = `${"風起雲湧。".repeat(80_000)}\n`;
  assert.ok(Buffer.byteLength(long) > 1024 * 1024);
  const big = await h.call("POST", "/studio/start", { text: long });
  assert.equal(big.status, 201, big.text);
  assert.equal(fake.script(big.json.projectId) === long, true, "all of it, unchanged");
  assert.equal(fake.calls("update_project_script").filter((args) => args.action.type === "write").length, 3, "one write per text: nothing is cut into parts");

  // Another workspace becomes the selected one: the next project goes there, and only there.
  fake.quirks.workspaces = [{ id: "ws-team", is_selected: true }, { id: "ws-mine", is_selected: false }];
  const moved = await h.call("POST", "/studio/start", { text });
  assert.equal(moved.json.workspaceId, "ws-team");
  assert.equal(fake.calls("create_project").at(-1).workspace_id, "ws-team");

  // Nothing but the Studio tools was ever called, and the idempotency keys went nowhere but to Higgsfield.
  assert.deepEqual([...new Set(fake.tools())], ["list_workspaces", "create_project", "update_project_script:write", "update_project_script:start_breakdown"]);
  for (const { idempotency_key } of fake.calls("create_project")) {
    assert.equal([...h.seen, ...h.logs].some((line) => line.includes(idempotency_key)), false, "the key is in no answer and no log line");
  }
  // The log has the path and the status, nothing of the body.
  assert.ok(h.logs.some((line) => /^POST \/studio\/start 201 \d+ms$/.test(line)));
  assertNothingKept(h, "/studio/start");
});

test("brief 027, POST /studio/start refuses what it cannot hand over — empty or oversized text, a field that is not the caller's to set — before Higgsfield hears anything", async (t) => {
  const fake = await fakeHiggsfield(t);
  const h = await start(t, fake);
  await login(h);

  for (const text of ["", "   \n\t ", undefined, null, 7, ["a"], { text: "a" }]) {
    const res = await h.call("POST", "/studio/start", { text });
    assert.equal(res.status, 400, JSON.stringify(text));
    assert.deepEqual(res.json, { error: "text must be a non-empty string: the whole text to hand to Higgsfield Studio" });
  }
  // One character over what the tool takes: said with both numbers. The limit itself is taken (the provider's test sends it).
  assert.equal(HIGGSFIELD_MCP_MAX_SCRIPT_CHARS, 500_000);
  const over = await h.call("POST", "/studio/start", { text: "風".repeat(HIGGSFIELD_MCP_MAX_SCRIPT_CHARS + 1) });
  assert.equal(over.status, 413);
  assert.deepEqual(over.json, { error: "text is too long for Higgsfield Studio: it has 500001 characters, the limit is 500000" });
  // A body larger than the route reads at all.
  const huge = await h.call("POST", "/studio/start", JSON.stringify({ text: "x".repeat(4 * 1024 * 1024) }));
  assert.equal(huge.status, 413);
  assert.deepEqual(huge.json, { error: "request body too large (limit 4 MiB)" });
  assert.equal((await h.call("POST", "/studio/start", "{not json")).status, 400);
  assert.equal((await h.call("POST", "/studio/start", "[1]")).status, 400);

  // The workspace and the project are the server's to choose; a storyboard, characters or a prompt suffix of ours have no field at all.
  for (const field of ["workspace_id", "workspaceId", "project_id", "projectId", "idempotency_key", "surface", "folder_id", "characters", "scenes", "style", "suffix", "prompt", "model"]) {
    const res = await h.call("POST", "/studio/start", { text: "a chapter", [field]: "ws-team" });
    assert.equal(res.status, 400, field);
    assert.deepEqual(res.json, { error: `the body has no field ${JSON.stringify(field)}: it takes text and name — the workspace and the project are the server's to choose` });
  }
  for (const name of ["", "  ", 7, "x".repeat(121), ["a"]]) {
    const res = await h.call("POST", "/studio/start", { text: "a chapter", name });
    assert.equal(res.status, 400, JSON.stringify(name));
    assert.deepEqual(res.json, { error: "name must be a non-empty string of at most 120 characters (or left out)" });
  }
  assert.deepEqual(fake.tools(), [], "none of it reached Higgsfield");
});

test("brief 027, the idempotency key: made by the server for one request, the same on the retry inside it, and gone when the request has returned", async (t) => {
  const fake = await fakeHiggsfield(t);
  const h = await start(t, fake);
  await login(h);

  // A gateway answers the first create_project with a 502: whether the project was made is not known.
  fake.quirks.createStatuses = [502];
  const started = await h.call("POST", "/studio/start", START);
  assert.equal(started.status, 201, started.text);
  const creates = fake.calls("create_project");
  assert.equal(creates.length, 2, "asked again, once");
  assert.match(creates[0].idempotency_key, UUID);
  assert.deepEqual(creates[1], creates[0], "the same call: the same key, name and workspace");
  // The same key is the same project at Higgsfield: one project, written once, broken down once.
  assert.equal(started.json.projectId, "proj-1");
  assert.deepEqual(fake.tools(), ["list_workspaces", "create_project", "create_project", "update_project_script:write", "update_project_script:start_breakdown"]);

  // Never an answer: two tries with one key, then a 502 that says what may have happened — and nothing is written.
  fake.quirks.createStatuses = [503, 503];
  const failed = await h.call("POST", "/studio/start", START);
  assert.equal(failed.status, 502);
  assert.deepEqual(failed.json, { error: "the Studio project could not be created: higgsfield-mcp: tools/call create_project → HTTP 503: bad gateway" });
  const later = fake.calls("create_project").slice(2);
  assert.equal(later.length, 2);
  assert.equal(later[0].idempotency_key, later[1].idempotency_key);
  assert.notEqual(later[0].idempotency_key, creates[0].idempotency_key, "the key of the request before was not kept");
  assert.equal(fake.calls("update_project_script").length, 2, "no write, no breakdown for a project that is not known to exist");

  // The request after that starts over with a new key: nothing of the failed one is remembered.
  const again = await h.call("POST", "/studio/start", START);
  assert.equal(again.status, 201, again.text);
  const keys = fake.calls("create_project").map((args) => args.idempotency_key);
  assert.equal(new Set(keys).size, 3, "three requests, three keys");
  for (const key of keys) {
    assert.equal([...h.seen, ...h.logs].some((line) => line.includes(key)), false);
  }
  assertNothingKept(h, "the retry");
});

test("brief 027, GET /studio/status polls the breakdown to ready or failed — { status, characters, episodes, breakdownId } — for a project this server made, and for no other", async (t) => {
  const fake = await fakeHiggsfield(t);
  const h = await start(t, fake);
  await login(h);
  const { projectId } = (await h.call("POST", "/studio/start", START, { Origin: EXTENSION })).json;
  const status = (): Promise<Reply> => h.call("GET", `/studio/status?project=${projectId}`, undefined, { Origin: EXTENSION });

  // Higgsfield reports no breakdown yet: pending, nothing listed — the id is the one start_breakdown named.
  assert.equal(STUDIO_PENDING, "pending");
  let res = await status();
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.json, { status: "pending", characters: [], episodes: [], breakdownId: "bd-1" });
  // One get_project_script per poll: the breakdown view, of the breakdown that was started. Nothing else.
  assert.deepEqual(fake.calls("get_project_script"), [{ workspace_id: "ws-mine", project_id: "proj-1", view: "breakdown", breakdown_id: "bd-1" }]);

  // Being made: Higgsfield's own word is passed on.
  fake.quirks.breakdown = { status: "processing" };
  assert.deepEqual((await status()).json, { status: "processing", characters: [], episodes: [], breakdownId: "bd-1" });

  // Ready: its characters and episodes, as Higgsfield wrote them — { name, description? } and { key, ordinal, title }.
  fake.quirks.breakdown = READY;
  res = await status();
  assert.deepEqual(res.json, {
    status: "ready",
    characters: [{ name: "林", description: "三十多歲的瘦高男子，灰色羊毛大衣。" }, { name: "Mei" }],
    episodes: [
      { key: "ep-1", ordinal: 1, title: "風起" },
      { key: "ep-2", ordinal: 2, title: "夜雨" },
    ],
    breakdownId: "bd-1",
  });

  // Failed: the status is the answer (200), with the reason — and without the token a careless tool quoted.
  fake.quirks.breakdown = { status: "failed", error: `the script could not be read (${ACCESS})` };
  res = await status();
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { status: "failed", characters: [], episodes: [], breakdownId: "bd-1", error: "the script could not be read ([redacted])" });

  // The tool refuses, or the answer is not one: a 502 with the reason. No status is made up.
  fake.quirks.refuse = { get_project_script: "project not found" };
  res = await status();
  assert.equal(res.status, 502);
  assert.deepEqual(res.json, { error: "higgsfield-mcp: get_project_script (breakdown) was refused: project not found (called with Bearer [redacted])" });
  fake.quirks.refuse = {};

  // A project this server did not make is not asked about: its id never reaches Higgsfield.
  const asked = fake.calls("get_project_script").length;
  for (const id of ["proj-9", "someone-elses-project", "proj-1 ", "../proj-1"]) {
    const other = await h.call("GET", `/studio/status?project=${encodeURIComponent(id)}`);
    assert.equal(other.status, 404, id);
    assert.match(other.json.error, /^unknown Studio project: /);
  }
  for (const query of ["", "?project=", "?id=proj-1", "?workspace=ws-team"]) {
    const none = await h.call("GET", `/studio/status${query}`);
    assert.equal(none.status, 400, query);
    assert.deepEqual(none.json, { error: "the Studio project is not named: its id, as POST /studio/start answered it" });
  }
  assert.equal(fake.calls("get_project_script").length, asked);
  // A workspace in the query changes nothing: the project is asked about in the workspace it was made in.
  await h.call("GET", `/studio/status?project=${projectId}&workspace=ws-team&workspace_id=ws-team`);
  assert.equal(fake.calls("get_project_script").at(-1).workspace_id, "ws-mine");
  // Polling started nothing and applied nothing; the query is in no log line.
  assert.equal(fake.tools().filter((tool) => tool.startsWith("update_project_script")).length, 2);
  assert.ok(h.logs.some((line) => /^GET \/studio\/status 200 \d+ms$/.test(line)));
  assert.equal(h.logs.some((line) => line.includes("project=")), false);
  assertNothingKept(h, "/studio/status");
});

test("brief 027, a breakdown start_breakdown did not name: the first poll asks without an id, and the id Higgsfield reports is the one asked about — and applied — afterwards", async (t) => {
  const fake = await fakeHiggsfield(t);
  const h = await start(t, fake);
  await login(h);
  fake.quirks.started = () => ({ ok: true });
  const started = await h.call("POST", "/studio/start", START);
  assert.equal(started.status, 201, started.text);
  assert.equal(started.json.breakdownId, "", "not named yet: no id is made up");

  fake.quirks.breakdown = { status: "pending" };
  assert.deepEqual((await h.call("GET", "/studio/status?project=proj-1")).json, { status: "pending", characters: [], episodes: [], breakdownId: "bd-1" });
  fake.quirks.breakdown = READY;
  assert.equal((await h.call("GET", "/studio/status?project=proj-1")).json.status, "ready");
  assert.deepEqual(fake.calls("get_project_script"), [
    { workspace_id: "ws-mine", project_id: "proj-1", view: "breakdown" },
    { workspace_id: "ws-mine", project_id: "proj-1", view: "breakdown", breakdown_id: "bd-1" },
  ]);
  const applied = await h.call("POST", "/studio/apply", { projectId: "proj-1", breakdownId: "bd-1", confirm: true });
  assert.equal(applied.status, 200, applied.text);
  assert.equal(fake.calls("update_project_script").at(-1).action.breakdown_id, "bd-1");
});

test("brief 027, POST /studio/apply: apply_preview first, always — and the breakdown is applied only with confirm: true", async (t) => {
  const fake = await fakeHiggsfield(t);
  const h = await start(t, fake);
  await login(h);
  const { projectId, breakdownId } = (await h.call("POST", "/studio/start", START, { Origin: EXTENSION })).json;
  const apply = (body: Record<string, unknown>): Promise<Reply> => h.call("POST", "/studio/apply", body, { Origin: EXTENSION });
  const applies = (): number => fake.tools().filter((tool) => tool === "update_project_script:apply").length;
  const previews = (): number => fake.tools().filter((tool) => tool === "get_project_script:apply_preview").length;

  // Not ready yet — pending, or never polled: nothing is previewed and nothing applied, whatever the caller confirms.
  for (const breakdown of [undefined, { status: "processing" }]) {
    fake.quirks.breakdown = breakdown;
    await h.call("GET", `/studio/status?project=${projectId}`);
    const early = await apply({ projectId, breakdownId, confirm: true });
    assert.equal(early.status, 409, early.text);
    assert.deepEqual(early.json, { error: "this breakdown is not one GET /studio/status has reported as ready for the project: nothing was previewed or applied" });
  }
  assert.equal(previews() + applies(), 0);

  fake.quirks.breakdown = READY;
  assert.equal((await h.call("GET", `/studio/status?project=${projectId}`)).json.status, "ready");

  // Without confirm — left out, or false: the preview, to be read. Nothing is applied.
  const expectedPreview = { apply_preview: { characters: [{ name: "林" }, { name: "Mei" }], episodes: [{ key: "ep-1", title: "風起", scenes: 2 }] } };
  for (const body of [{ projectId, breakdownId }, { projectId, breakdownId, confirm: false }]) {
    const looked = await apply(body);
    assert.equal(looked.status, 200, looked.text);
    // What Higgsfield says applying would create, as it says it — without the script it repeats.
    assert.deepEqual(looked.json, { applied: false, preview: expectedPreview });
  }
  assert.equal(previews(), 2);
  assert.equal(applies(), 0, "a look applies nothing");
  assert.deepEqual(fake.calls("get_project_script").at(-1), { workspace_id: "ws-mine", project_id: "proj-1", view: "apply_preview", breakdown_id: "bd-1" });

  // A confirm that is not `true` is not a yes.
  for (const confirm of ["true", 1, "yes", null, {}]) {
    const res = await apply({ projectId, breakdownId, confirm });
    assert.equal(res.status, 400, JSON.stringify(confirm));
    assert.deepEqual(res.json, { error: "confirm must be true (apply) or false or left out (preview only)" });
  }
  // Another breakdown, another project, a field that is not the caller's: refused before Higgsfield hears of it.
  for (const other of ["bd-2", "bd-1 ", "latest"]) {
    assert.equal((await apply({ projectId, breakdownId: other, confirm: true })).status, 409, other);
  }
  for (const missing of ["", undefined, 7]) {
    assert.equal((await apply({ projectId, breakdownId: missing, confirm: true })).status, 400, JSON.stringify(missing));
  }
  assert.equal((await apply({ projectId: "proj-9", breakdownId, confirm: true })).status, 404);
  assert.equal((await apply({ breakdownId, confirm: true })).status, 400);
  for (const field of ["workspace_id", "workspaceId", "folder_id", "action", "buy", "credits"]) {
    const res = await apply({ projectId, breakdownId, confirm: true, [field]: "ws-team" });
    assert.equal(res.status, 400, field);
    assert.deepEqual(res.json, { error: `the body has no field ${JSON.stringify(field)}: it takes projectId, breakdownId and confirm` });
  }
  assert.equal(previews(), 2);
  assert.equal(applies(), 0);

  // The preview cannot be read: nothing is applied, confirmed or not.
  fake.quirks.refuse = { "get_project_script:apply_preview": "preview is not available" };
  const blind = await apply({ projectId, breakdownId, confirm: true });
  assert.equal(blind.status, 502);
  assert.deepEqual(blind.json, {
    error: "nothing was applied — what applying would create could not be read: higgsfield-mcp: get_project_script (apply_preview) was refused: preview is not available (called with Bearer [redacted])",
  });
  assert.equal(applies(), 0, "no apply without the preview before it");
  fake.quirks.refuse = {};

  // confirm: true — the preview is read first, then the one apply call, with the breakdown the server saw ready.
  const before = fake.tools().length;
  const done = await apply({ projectId, breakdownId, confirm: true });
  assert.equal(done.status, 200, done.text);
  assert.deepEqual(done.json, { applied: true, preview: expectedPreview, studioUrl: "https://higgsfield.invalid/studio/proj-1" });
  assert.deepEqual(fake.tools().slice(before), ["get_project_script:apply_preview", "update_project_script:apply"]);
  assert.deepEqual(fake.calls("update_project_script").at(-1), { workspace_id: "ws-mine", project_id: "proj-1", action: { type: "apply", breakdown_id: "bd-1" } });

  // The apply itself is refused: said, with the reason, and not tried again.
  fake.quirks.refuse = { "update_project_script:apply": "not enough credits" };
  const refused = await apply({ projectId, breakdownId, confirm: true });
  assert.equal(refused.status, 502);
  assert.deepEqual(refused.json, { error: "higgsfield-mcp: update_project_script (apply) was refused: not enough credits (called with Bearer [redacted])" });
  assert.equal(applies(), 2, "once per confirmed request, never again on its own");

  // Through all of it: nothing was generated, nothing bought, no other tool called.
  assert.deepEqual([...new Set(fake.tools())].sort(), ["create_project", "get_project_script:apply_preview", "get_project_script:breakdown", "list_workspaces", "update_project_script:apply", "update_project_script:start_breakdown", "update_project_script:write"]);
  assertNothingKept(h, "/studio/apply");
});

test("GET /studio/projects: a read-only picker list, with an address the panel can hand to adopt", async (t) => {
  const fake = await fakeHiggsfield(t);
  const h = await start(t, fake);
  await login(h);
  fake.quirks.projects = [
    { project_id: "11111111-1111-4111-8111-111111111111", name: "Shelly and Samantha", studio_url: "https://higgsfield.ai/studio/project/one", default_folder_id: "folder-one" },
    { project_id: "22222222-2222-4222-8222-222222222222", name: "Another chapter" },
  ];
  const list = await h.call("GET", "/studio/projects");
  assert.equal(list.status, 200, list.text);
  // Brief 029: the folder list_projects names goes with the entry — what a loaded project is rendered into. None named: "".
  assert.deepEqual(list.json, { projects: [
    { projectId: "11111111-1111-4111-8111-111111111111", name: "Shelly and Samantha", studioUrl: "https://higgsfield.ai/studio/project/one", defaultFolderId: "folder-one" },
    { projectId: "22222222-2222-4222-8222-222222222222", name: "Another chapter", studioUrl: "", defaultFolderId: "" },
  ] });
  assert.deepEqual(fake.calls("list_projects"), [{ workspace_id: "ws-mine", surface: "cinematic_studio", archived: false }]);
  assert.deepEqual([...new Set(fake.tools())], ["list_workspaces", "list_projects"]);
  assertNothingKept(h, "/studio/projects");
});

test("POST /studio/adopt: a restarted server takes back the panel's project from Higgsfield state", async (t) => {
  const fake = await fakeHiggsfield(t);
  const first = await start(t, fake);
  await login(first);
  fake.quirks.breakdown = READY;
  const started = await first.call("POST", "/studio/start", { text: `${CHAPTER}${MARK}` }, { Origin: EXTENSION });
  assert.equal(started.status, 201, started.text);

  // A new server has forgotten everything; the panel still has the id and its Studio address.
  const again = await start(t, fake);
  await login(again);
  assert.equal((await again.call("GET", "/studio/status?project=proj-1")).status, 404);
  const bad = await again.call("POST", "/studio/adopt", { projectId: "proj-1", studioUrl: "https://evil.example/studio" }, { Origin: EXTENSION });
  assert.equal(bad.status, 400, bad.text);

  const beforeAdopt = fake.tools().length;
  const adopted = await again.call("POST", "/studio/adopt", { projectId: "proj-1", studioUrl: "https://higgsfield.ai/studio/proj-1" }, { Origin: EXTENSION });
  assert.equal(adopted.status, 200, adopted.text);
  assert.equal(adopted.json.projectId, "proj-1");
  assert.equal(adopted.json.breakdownId, "bd-1");
  assert.equal(adopted.json.status, "ready");
  assert.equal(adopted.json.scriptChars, CHAPTER.length + MARK.length);
  assert.equal((await again.call("GET", "/studio/status?project=proj-1")).json.status, "ready");
  assert.equal((await again.call("GET", "/studio/last")).json.projectId, "proj-1");
  // Nothing was written, applied or generated — only script views and the workspace check.
  assert.deepEqual([...new Set(fake.tools().slice(beforeAdopt, beforeAdopt + 3))].sort(), ["get_project_script:content", "get_project_script:state", "list_workspaces"]);
  assert.equal(fake.script("proj-1")?.length, CHAPTER.length + MARK.length);
});

test("POST /studio/apply with an 'Outcome unknown' refusal reads state once — never repeats the apply", async (t) => {
  const fake = await fakeHiggsfield(t);
  const h = await start(t, fake);
  await login(h);
  const started = await h.call("POST", "/studio/start", START, { Origin: EXTENSION });
  const projectId = started.json.projectId;
  const breakdownId = started.json.breakdownId;
  fake.quirks.breakdown = READY;
  assert.equal((await h.call("GET", `/studio/status?project=${projectId}`)).json.status, "ready");
  fake.quirks.refuse = { "update_project_script:apply": "Outcome unknown. Check get_project_script before proceeding. Never repeat a script action blindly." };

  // This happened live: the apply landed (5 episodes, 31 elements) but its answer was lost.
  fake.quirks.links = { episodes: { e1: "folder-1", e2: "folder-2" }, elements: { s1: "el-1" }, can_undo: true };
  const landed = await h.call("POST", "/studio/apply", { projectId, breakdownId, confirm: true }, { Origin: EXTENSION });
  assert.equal(landed.status, 200, landed.text);
  assert.equal(landed.json.applied, true);
  assert.equal(landed.json.verified, "state");
  assert.equal(landed.json.episodes, 2);
  assert.equal(landed.json.elements, 1);
  assert.equal(fake.calls("update_project_script").filter((call) => call.action.type === "apply").length, 1, "one apply, never a blind repeat");
  assert.deepEqual(fake.tools().filter((name) => name === "update_project_script:apply"), ["update_project_script:apply"]);

  // With no links, the refusal says plainly that nothing landed and warns against pressing again.
  fake.quirks.links = {};
  const notLanded = await h.call("POST", "/studio/apply", { projectId, breakdownId, confirm: true }, { Origin: EXTENSION });
  assert.equal(notLanded.status, 502);
  assert.match(notLanded.json.error, /the state shows no episodes or elements/);
  assert.match(notLanded.json.error, /Do not press 確認套用 again/);
  assert.equal(fake.calls("update_project_script").filter((call) => call.action.type === "apply").length, 2, "once per confirmed request, never twice for one refusal");
});

test("brief 027, a start that goes wrong says at which step — and a project that was already made is named, not hidden", async (t) => {
  const fake = await fakeHiggsfield(t);
  const h = await start(t, fake);
  await login(h);

  // No workspace is selected: no project is made anywhere — not in the first one, not in any.
  fake.quirks.workspaces = [{ id: "ws-team", is_selected: false }, { id: "ws-mine" }];
  let res = await h.call("POST", "/studio/start", START);
  assert.equal(res.status, 502);
  assert.deepEqual(res.json, {
    error:
      "the selected workspace could not be read: higgsfield-mcp: no workspace is selected in the Higgsfield account (list_workspaces marks none of its 2 as is_selected) — select one at Higgsfield, then try again",
  });
  assert.deepEqual(fake.tools(), ["list_workspaces"]);
  fake.quirks.workspaces = [{ id: "ws-mine", is_selected: true }];

  // The project cannot be made: nothing is written.
  fake.quirks.refuse = { create_project: "no projects on this plan" };
  res = await h.call("POST", "/studio/start", START);
  assert.equal(res.status, 502);
  assert.deepEqual(res.json, { error: "the Studio project could not be created: higgsfield-mcp: create_project was refused: no projects on this plan (called with Bearer [redacted])" });
  assert.equal(fake.calls("update_project_script").length, 0);

  // The project was made, the text was not written: said, with where the empty project is. No breakdown is started on it.
  fake.quirks.refuse = { "update_project_script:write": "script rejected" };
  res = await h.call("POST", "/studio/start", { ...START, name: "風起" });
  assert.equal(res.status, 502);
  assert.deepEqual(res.json, {
    error:
      'the text could not be written into the Studio project: higgsfield-mcp: update_project_script (write) was refused: script rejected (called with Bearer [redacted]) — the project "風起" was created at Higgsfield and is left as it is; starting again makes a new one',
    studioUrl: "https://higgsfield.invalid/studio/proj-1",
  });
  assert.equal(fake.tools().includes("update_project_script:start_breakdown"), false);
  // The text was written, the breakdown was not started.
  fake.quirks.refuse = { "update_project_script:start_breakdown": "breakdowns are paused" };
  res = await h.call("POST", "/studio/start", { ...START, name: "風起" });
  assert.equal(res.status, 502);
  assert.match(res.json.error, /^the breakdown could not be started: higgsfield-mcp: update_project_script \(start_breakdown\) was refused: breakdowns are paused \(called with Bearer \[redacted\]\) — the project "風起" was created at Higgsfield and is left as it is; starting again makes a new one$/);
  assert.equal(res.json.studioUrl, "https://higgsfield.invalid/studio/proj-2");
  fake.quirks.refuse = {};

  // A project that was not finished is not one the server keeps: it cannot be polled or applied.
  for (const id of ["proj-1", "proj-2"]) {
    assert.equal((await h.call("GET", `/studio/status?project=${id}`)).status, 404, id);
  }
  assertNothingKept(h, "a failed start");
});

test("brief 027, Studio projects go with the login: gone after a logout, not there for the next login, and not kept when the login changes on the way", async (t) => {
  const fake = await fakeHiggsfield(t);
  const h = await start(t, fake);
  await login(h);
  const { projectId, breakdownId } = (await h.call("POST", "/studio/start", START)).json;
  fake.quirks.breakdown = READY;
  assert.equal((await h.call("GET", `/studio/status?project=${projectId}`)).json.status, "ready");

  // Logged out: the routes ask for a login, and Higgsfield is not asked about the project.
  assert.equal((await h.call("POST", "/auth/logout")).status, 200);
  const asked = fake.tools().length;
  for (const route of [
    { method: "GET", path: `/studio/status?project=${projectId}` },
    { method: "POST", path: "/studio/apply", body: { projectId, breakdownId, confirm: true } },
    { method: "POST", path: "/studio/start", body: START },
  ]) {
    const res = await h.call(route.method, route.path, route.body);
    assert.equal(res.status, 401, route.path);
    assert.deepEqual(res.json, { error: NEED_LOGIN });
  }

  // Logged in again — the same account or another: the project of the login before is not this one's.
  await login(h);
  assert.equal(fake.logins(), 2);
  assert.equal((await h.call("GET", `/studio/status?project=${projectId}`)).status, 404);
  const gone = await h.call("POST", "/studio/apply", { projectId, breakdownId, confirm: true });
  assert.equal(gone.status, 404);
  assert.equal(fake.tools().length, asked, "nothing of the old login's was asked about, previewed or applied");

  // A relogin without a logout in between forgets them as well.
  const second = (await h.call("POST", "/studio/start", START)).json;
  assert.equal((await h.call("GET", `/studio/status?project=${second.projectId}`)).status, 200);
  await login(h);
  assert.equal((await h.call("GET", `/studio/status?project=${second.projectId}`)).status, 404);

  // The login changes while the text is being written: the project was made for the login before — it is not kept for this one.
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let writing: () => void = () => {};
  const reached = new Promise<void>((resolve) => {
    writing = resolve;
  });
  fake.quirks.duringWrite = async () => {
    writing();
    await held;
  };
  const pending = h.call("POST", "/studio/start", START);
  await reached;
  await login(h);
  release();
  const late = await pending;
  fake.quirks.duringWrite = undefined;
  assert.equal(late.status, 409, late.text);
  assert.deepEqual(late.json, { error: "the Higgsfield login changed while the text was being handed to Studio: start again" });
  assert.equal((await h.call("GET", "/studio/status?project=proj-3")).status, 404);
  assertNothingKept(h, "logout and relogin");
});

test("brief 027, the server keeps track of at most 20 Studio projects: the one made longest ago goes first", async (t) => {
  const fake = await fakeHiggsfield(t);
  const h = await start(t, fake);
  await login(h);
  for (let n = 1; n <= 21; n += 1) {
    assert.equal((await h.call("POST", "/studio/start", { text: `chapter ${n}` })).json.projectId, `proj-${n}`);
  }
  assert.equal((await h.call("GET", "/studio/status?project=proj-1")).status, 404);
  assert.equal((await h.call("GET", "/studio/status?project=proj-2")).status, 200);
  assert.equal((await h.call("GET", "/studio/status?project=proj-21")).status, 200);
});

test("diagnostic GET /studio/last: the last project's script length and raw state, never the text or a token", async (t) => {
  const fake = await fakeHiggsfield(t);
  const h = await start(t, fake);
  assert.equal((await h.call("GET", "/studio/last")).status, 401, "not even a diagnostic without a login");
  await login(h);
  assert.equal((await h.call("GET", "/studio/last")).status, 404, "no project yet");

  fake.quirks.breakdown = { status: "in_progress" };
  const text = `${CHAPTER}${MARK}`;
  const started = await h.call("POST", "/studio/start", { text }, { Origin: EXTENSION });
  assert.equal(started.status, 201, started.text);
  const last = await h.call("GET", "/studio/last");
  assert.equal(last.status, 200, last.text);
  assert.equal(last.json.projectId, started.json.projectId);
  assert.equal(last.json.breakdownId, started.json.breakdownId);
  assert.equal(last.json.script.chars, text.length);
  assert.equal(last.json.script.hasText, true);
  assert.deepEqual(last.json.state.breakdown, { id: "bd-1", status: "in_progress" });
  assert.equal(JSON.stringify(last.json).includes(MARK), false, "no owner text in the answer");
  assertNothingKept(h, "/studio/last");
  assert.deepEqual(fake.tools().filter((name) => name.startsWith("get_project_script")), ["get_project_script:state", "get_project_script:content"]);
});

test("POST /studio/restart: supersede a stuck breakdown with the script already held — no re-upload, no generation", async (t) => {
  const fake = await fakeHiggsfield(t);
  const h = await start(t, fake);
  await login(h);
  const started = await h.call("POST", "/studio/start", { text: `${CHAPTER}${MARK}` }, { Origin: EXTENSION });
  assert.equal(started.status, 201, started.text);

  fake.quirks.started = (id) => ({ breakdown: { id: `${id}-retry`, status: "pending" } });
  const again = await h.call("POST", "/studio/restart", {}, { Origin: EXTENSION });
  assert.equal(again.status, 200, again.text);
  assert.deepEqual(again.json, { breakdownId: "bd-1-retry", status: "pending" });
  assert.deepEqual(fake.tools(), [
    "list_workspaces", "create_project", "update_project_script:write", "update_project_script:start_breakdown",
    "update_project_script:start_breakdown",
  ]);
  assert.equal(fake.calls("update_project_script").filter((call) => call.action.type === "write").length, 1, "the text was not sent twice");
  assert.equal((await h.call("GET", "/studio/last")).json.breakdownId, "bd-1-retry");
  assertNothingKept(h, "/studio/restart");
});

// ---- Brief 028: the clips of a project's breakdown — POST /studio/render, GET /studio/render --------
//
// What the fake's `generate_video_batch` and `jobs_wait` answer is the shape the adapter already
// reads from the live tools (`jobs: [{ index, job_id, status }]`, `result_url`); what an episode
// of a breakdown carries beyond `key`, `ordinal` and `title` is not known from a live answer.

/** The prompt the server writes for an episode of `READY` that says nothing of itself: its title, and the one character Higgsfield described. */
const CAST = "Characters: 林 — 三十多歲的瘦高男子，灰色羊毛大衣。";
const CDN = "https://cdn.higgsfield.invalid/clips";

/** A project whose breakdown the server has seen ready: `{ projectId, breakdownId }`. */
async function readyProject(h: Harness, fake: Fake, breakdown: Record<string, unknown> = READY): Promise<{ projectId: string; breakdownId: string }> {
  const started = await h.call("POST", "/studio/start", START, { Origin: EXTENSION });
  assert.equal(started.status, 201, started.text);
  fake.quirks.breakdown = breakdown;
  assert.equal((await h.call("GET", `/studio/status?project=${started.json.projectId}`)).json.status, "ready");
  return { projectId: started.json.projectId, breakdownId: started.json.breakdownId };
}

test("brief 028, episodePrompt: Higgsfield's words and nothing else — the title, the episode's own text (or the script of a one-episode breakdown), the described characters — never longer than the limit, and no prompt for an episode that says nothing", () => {
  const cast = [{ name: "林", description: "瘦高男子" }, { name: "Mei" }, { name: "老陳", description: "船夫" }];
  // A title only: said as that. A character without a description is not listed — a name says nothing of a look.
  assert.deepEqual(episodePrompt({ title: "風起", text: "" }, cast, "", 2000), { prompt: "風起\n\nCharacters: 林 — 瘦高男子; 老陳 — 船夫", source: "title" });
  // The episode's own text is preferred — over the script too.
  assert.deepEqual(episodePrompt({ title: "風起", text: "林在河邊等人。" }, cast, "全文", 2000), { prompt: "風起\n\n林在河邊等人。\n\nCharacters: 林 — 瘦高男子; 老陳 — 船夫", source: "episode" });
  assert.deepEqual(episodePrompt({ title: "風起", text: "" }, [], "  第一章　全文  ", 2000), { prompt: "風起\n\n第一章　全文", source: "script" });
  assert.deepEqual(episodePrompt({ title: "", text: "林在河邊等人。" }, [], "", 2000), { prompt: "林在河邊等人。", source: "episode" });
  // Nothing to say: no prompt — the characters alone are not an episode, and nothing is invented.
  assert.equal(episodePrompt({ title: "", text: "" }, cast, "", 2000), undefined);
  assert.equal(episodePrompt({ title: "  ", text: " \n" }, cast, "  ", 2000), undefined);

  // The limit holds, whatever the lengths: the text is cut at its end, a character is listed whole or not at all.
  const long = "夜色很深，風從河面上吹過來。".repeat(400);
  const bible = Array.from({ length: 30 }, (_, n) => ({ name: `角色${n}`, description: "灰色羊毛大衣，".repeat(12) }));
  for (const max of [1, 2, 10, 40, 200, 1999, 2000, 5000]) {
    for (const episode of [{ title: "風起", text: long }, { title: "風起".repeat(40), text: "" }, { title: "", text: long }]) {
      const made = episodePrompt(episode, bible, long, max);
      assert.ok(made !== undefined && made.prompt.length <= max && made.prompt.length > 0, `${max}: ${made?.prompt.length}`);
      for (const piece of made.prompt.split("Characters: ")[1]?.split("; ") ?? []) {
        assert.match(piece, /^角色\d+ — (灰色羊毛大衣，){12}$/, "a character is never cut");
      }
    }
  }
  // With a text to tell, the characters get at most half of what the title leaves; the text gets the rest and fills it.
  const filled = episodePrompt({ title: "風起", text: long }, bible, "", 2000);
  assert.equal(filled?.prompt.length, 2000);
  assert.ok((filled?.prompt.split("\n\nCharacters: ")[1]?.length ?? 0) <= 999);
  assert.equal(filled?.prompt.startsWith(`風起\n\n${long.slice(0, 500)}`), true);
  // Half a surrogate pair is never left at a cut.
  assert.equal(episodePrompt({ title: "", text: "😀😀😀" }, [], "", 3)?.prompt, "😀");
  assert.equal(STUDIO_RENDER_MAX_CLIPS, 12);
  assert.equal(STUDIO_PROMPT_FALLBACK_CHARS, 2000);
});

test("brief 028, POST /studio/render: the state read, then ONE generate_video_batch — a request per episode, prompts of Higgsfield's words, the project's folder_id — started once; GET polls the jobs to their end and hands out https addresses only", async (t) => {
  const fake = await fakeHiggsfield(t);
  const h = await start(t, fake);
  await login(h);
  const render = (body: Record<string, unknown>): Promise<Reply> => h.call("POST", "/studio/render", body, { Origin: EXTENSION });
  const batches = (): number => fake.calls("generate_video_batch").length;

  // Before the server has seen the breakdown ready — pending, or never polled — nothing is read and nothing generated.
  const early = await h.call("POST", "/studio/start", START, { Origin: EXTENSION });
  assert.deepEqual((await render({ projectId: early.json.projectId, breakdownId: early.json.breakdownId })).json, {
    error: "this breakdown is not one GET /studio/status has reported as ready for the project: nothing was generated",
  });
  assert.equal((await h.call("GET", `/studio/render?project=${early.json.projectId}`)).status, 404);

  const { projectId, breakdownId } = await readyProject(h, fake);
  assert.equal(projectId, "proj-2");
  // What is not the caller's to say: a prompt, a model, a folder, scenes, a confirm. And what is missing or unknown.
  for (const field of ["prompt", "prompts", "model", "folder_id", "folderId", "scenes", "workspace_id", "confirm", "durationSec"]) {
    const res = await render({ projectId, breakdownId, [field]: "x" });
    assert.equal(res.status, 400, field);
    assert.deepEqual(res.json, { error: `the body has no field ${JSON.stringify(field)}: it takes projectId and breakdownId — the prompts, the model and the folder are not the caller's to name` });
  }
  for (const missing of ["", undefined, 7]) {
    assert.equal((await render({ projectId, breakdownId: missing })).status, 400, JSON.stringify(missing));
  }
  assert.equal((await render({ projectId: "proj-9", breakdownId })).status, 404);
  assert.equal((await render({ breakdownId })).status, 400);
  for (const other of ["bd-1", "bd-2 ", "latest"]) {
    assert.equal((await render({ projectId, breakdownId: other })).status, 409, other);
  }
  assert.equal(batches(), 0);
  assert.equal(fake.tools().includes("get_project_script:state"), false, "nothing was even read for a request that was refused");

  const before = fake.tools().length;
  const started = await render({ projectId, breakdownId });
  assert.equal(started.status, 201, started.text);
  // In order: the breakdown as the state holds it, the prompt limit (this fake has no model list: the server's own cap), one batch.
  // No script is read for a breakdown of two episodes: no part of it is any one episode's, and none is cut out for one.
  assert.deepEqual(fake.tools().slice(before), ["get_project_script:state", "models_explore", "generate_video_batch"]);
  assert.deepEqual(fake.calls("get_project_script").at(-1), { workspace_id: "ws-mine", project_id: "proj-2", view: "state" });
  // The batch, exactly: `{ requests: [{ index, params }] }`, the model left to Higgsfield, the folder the project's own.
  assert.deepEqual(fake.calls("generate_video_batch"), [
    {
      requests: [
        { index: 0, params: { model: "auto", prompt: `風起\n\n${CAST}`, duration: 5, aspect_ratio: "16:9", folder_id: "folder-proj-2" } },
        { index: 1, params: { model: "auto", prompt: `夜雨\n\n${CAST}`, duration: 5, aspect_ratio: "16:9", folder_id: "folder-proj-2" } },
      ],
    },
  ]);
  assert.deepEqual(started.json, {
    projectId: "proj-2",
    breakdownId: "bd-2",
    status: "running",
    clips: [
      { index: 0, jobId: "job-1", status: "queued", episode: 1, title: "風起", promptSource: "title" },
      { index: 1, jobId: "job-2", status: "queued", episode: 2, title: "夜雨", promptSource: "title" },
    ],
    episodes: 2,
    skipped: 0,
    // The names of what Higgsfield's episodes carried, for the owner to see on the first live run — no value of theirs.
    episodeFields: ["key", "ordinal", "title", "scenes"],
    applied: { applied: false, episodes: 0, elements: 0 },
  });

  // Asked again — a retry, a second press, a panel reopened: the render that is held, and nothing generated twice.
  for (let n = 0; n < 3; n += 1) {
    const again = await render({ projectId, breakdownId });
    assert.equal(again.status, 200, again.text);
    assert.deepEqual(again.json, { ...started.json, resumed: true });
  }
  assert.equal(batches(), 1, "one press, one batch");

  // GET: each clip that has not ended is asked about once — `jobs_wait`, not waiting — and its status is the job's.
  const poll = (): Promise<Reply> => h.call("GET", `/studio/render?project=${projectId}`, undefined, { Origin: EXTENSION });
  fake.quirks.jobs = { "job-2": { status: "visuals" } };
  let seen = await poll();
  assert.equal(seen.status, 200, seen.text);
  assert.deepEqual(seen.json.clips.map((clip: any) => [clip.jobId, clip.status, clip.url]), [["job-1", "queued", undefined], ["job-2", "running", undefined]]);
  assert.equal(seen.json.status, "running");
  assert.deepEqual(fake.calls("jobs_wait").map((args) => args).sort((a, b) => a.jobs[0].index - b.jobs[0].index), [
    { jobs: [{ index: 0, job_id: "job-1" }], timeout_seconds: 0 },
    { jobs: [{ index: 1, job_id: "job-2" }], timeout_seconds: 0 },
  ]);

  // One finishes: its address is Higgsfield's own, https — handed out as it is, with no token anywhere near it.
  fake.quirks.jobs = { "job-1": { status: "completed", result_url: `${CDN}/job-1.mp4` }, "job-2": { status: "visuals" } };
  seen = await poll();
  assert.deepEqual(seen.json.clips[0], { index: 0, jobId: "job-1", status: "succeeded", episode: 1, title: "風起", promptSource: "title", url: `${CDN}/job-1.mp4` });
  assert.equal(seen.json.status, "running");
  // A clip that has ended is not asked about again.
  const waits = fake.calls("jobs_wait").length;
  fake.quirks.jobs["job-2"] = { status: "failed", error: `the model gave up (${ACCESS})` };
  seen = await poll();
  assert.equal(fake.calls("jobs_wait").length, waits + 1);
  assert.deepEqual(fake.calls("jobs_wait").at(-1), { jobs: [{ index: 1, job_id: "job-2" }], timeout_seconds: 0 });
  // Brief 031: a clip that failed — and only that one — comes with the prompt it was asked for with, and how long an edit of it may be.
  assert.deepEqual(seen.json.clips[1], { index: 1, jobId: "job-2", status: "failed", episode: 2, title: "夜雨", promptSource: "title", error: "the model gave up ([redacted])", prompt: `夜雨\n\n${CAST}`, promptMax: 2000 });
  assert.equal("prompt" in seen.json.clips[0] || "promptMax" in seen.json.clips[0], false, "a clip that succeeded is answered without its prompt");
  // Every clip has ended, one can be played: done. And from here on Higgsfield is not asked again.
  assert.equal(seen.json.status, "done");
  assert.deepEqual((await poll()).json, seen.json);
  assert.equal(fake.calls("jobs_wait").length, waits + 1);
  assert.equal(batches(), 1);

  // The routes take their methods and no other.
  const wrong = await h.call("DELETE", "/studio/render?project=proj-2");
  assert.equal(wrong.status, 405);
  assert.equal(wrong.headers.get("allow"), "GET,POST,OPTIONS");
  assert.equal((await h.call("GET", "/studio/render")).status, 400);
  assert.equal((await h.call("GET", "/studio/render?project=proj-9")).status, 404);

  // Through all of it: no storyboard of this server's, nothing cut — the tools are Studio's, the model list, the batch and the wait.
  assert.deepEqual([...new Set(fake.tools())].sort(), [
    "create_project", "generate_video_batch", "get_project_script:breakdown", "get_project_script:state", "jobs_wait", "list_workspaces", "models_explore",
    "update_project_script:start_breakdown", "update_project_script:write",
  ]);
  // Neither the owner's text nor a token is in any answer or log line — and a prompt in none but the answers that show
  // the failed clip (brief 031), once each: the prompt of that clip, of no other. No log line carries one.
  const withPrompt = h.seen.filter((text) => text.includes("Characters:"));
  assert.equal(withPrompt.length, 2, "the poll that saw the clip fail, and the one after it");
  for (const text of withPrompt) {
    assert.equal(text.split("Characters:").length - 1, 1);
    assert.equal(text.includes(JSON.stringify(`夜雨\n\n${CAST}`)) && !text.includes(`風起\\n\\n`), true, "the failed clip's prompt, not the other's");
  }
  assert.equal(h.logs.some((line) => line.includes("風起") || line.includes("Characters:")), false);
  assertNothingKept(h, "/studio/render");
});

test("brief 028, the addresses a render hands out: plain https only — a clip that finished anywhere else is failed and says so, and its address is not shown", async (t) => {
  const fake = await fakeHiggsfield(t);
  const h = await start(t, fake);
  await login(h);
  const episodes = ["一", "二", "三", "四", "五", "六"].map((title, at) => ({ key: `ep-${at + 1}`, ordinal: at + 1, title }));
  const { projectId, breakdownId } = await readyProject(h, fake, { ...READY, episodes });
  assert.equal((await h.call("POST", "/studio/render", { projectId, breakdownId })).status, 201);
  const mcpHost = new URL(fake.mcp.base).host;
  fake.quirks.jobs = {
    "job-1": { status: "completed", result_url: `${CDN}/ok.mp4?sig=abc` },
    // Plain http from the MCP host itself: the adapter may download from it; a browser is not handed it.
    "job-2": { status: "completed", result_url: `http://${mcpHost}/clips/2.mp4` },
    "job-3": { status: "completed", result_url: "javascript:alert(1)" },
    "job-4": { status: "completed", result_url: `https://user:${ACCESS}@cdn.higgsfield.invalid/4.mp4` },
    "job-5": { status: "completed" },
    "job-6": { status: "nsfw" },
  };
  const seen = await h.call("GET", `/studio/render?project=${projectId}`);
  assert.equal(seen.status, 200, seen.text);
  assert.deepEqual(seen.json.clips.map((clip: any) => [clip.status, clip.url, clip.error]), [
    ["succeeded", `${CDN}/ok.mp4?sig=abc`, undefined],
    ["failed", undefined, "finished, but its video address is not a plain https one: it is not shown"],
    ["failed", undefined, "completed, but its video URL is not one that may be downloaded (https only)"],
    ["failed", undefined, "finished, but its video address is not a plain https one: it is not shown"],
    ["failed", undefined, "completed without a video URL"],
    ["failed", undefined, "rejected by Higgsfield's content moderation (nsfw)"],
  ]);
  assert.equal(seen.json.status, "done");
  // Every address in the answer is one of those: https, without credentials.
  const urls = seen.json.clips.map((clip: any) => clip.url).filter((url: unknown) => url !== undefined);
  assert.deepEqual(urls, [`${CDN}/ok.mp4?sig=abc`]);
  assert.equal(seen.text.includes("javascript:") || seen.text.includes(`http://${mcpHost}`) || seen.text.includes("user:"), false);
  assertNothingKept(h, "the addresses of a render");

  // None can be played: the render failed, and says so.
  const none = await readyProject(h, fake, { ...READY, episodes: episodes.slice(0, 1) });
  fake.quirks.jobs = {};
  const started = await h.call("POST", "/studio/render", none);
  assert.equal(started.status, 201, started.text);
  fake.quirks.jobs = { [started.json.clips[0].jobId]: { status: "failed" } };
  const failed = await h.call("GET", `/studio/render?project=${none.projectId}`);
  assert.equal(failed.json.status, "failed");
  assert.equal(failed.json.clips[0].error, "generation failed (Higgsfield gave no reason)");
});

test("brief 028, what a prompt is made of: an episode's own text before anything else, the whole script only for a breakdown of one episode, the account's prompt limit — at most 12 clips, and never a made-up prompt", async (t) => {
  const fake = await fakeHiggsfield(t);
  const h = await start(t, fake, { modelListTtlMs: 0 });
  await login(h);
  const prompts = (): string[] => fake.calls("generate_video_batch").at(-1).requests.map((request: any) => request.params.prompt);

  // Episodes that say what happens in them: that is the prompt's text. The script is not read.
  let project = await readyProject(h, fake, {
    ...READY,
    episodes: [
      { key: "ep-1", ordinal: 1, title: "風起", summary: "林在河邊等人，夜色很深。" },
      { key: "ep-2", ordinal: 2, title: "夜雨" },
      { key: "ep-3", ordinal: 3, title: "", description: "Mei 冒雨趕來。" },
      // Neither a title nor a text: no clip, and no prompt of this server's making.
      { key: "ep-4", ordinal: 4 },
    ],
  });
  let before = fake.tools().length;
  let res = await h.call("POST", "/studio/render", project);
  assert.equal(res.status, 201, res.text);
  assert.deepEqual(fake.tools().slice(before), ["get_project_script:state", "models_explore", "generate_video_batch"]);
  assert.deepEqual(prompts(), [`風起\n\n林在河邊等人，夜色很深。\n\n${CAST}`, `夜雨\n\n${CAST}`, `Mei 冒雨趕來。\n\n${CAST}`]);
  assert.deepEqual(fake.calls("generate_video_batch").at(-1).requests.map((request: any) => request.index), [0, 1, 2]);
  assert.deepEqual(res.json.clips.map((clip: any) => [clip.index, clip.jobId, clip.status, clip.promptSource]), [
    [0, "job-1", "queued", "episode"],
    [1, "job-2", "queued", "title"],
    [2, "job-3", "queued", "episode"],
    [3, "", "failed", undefined],
  ]);
  assert.equal(res.json.clips[3].error, "not generated: Higgsfield's breakdown gives this episode neither a title nor a text, and no prompt is made up for it");
  assert.deepEqual(res.json.episodeFields, ["key", "ordinal", "title", "summary", "description"]);
  // The clip that was never submitted is never asked about.
  await h.call("GET", `/studio/render?project=${project.projectId}`);
  assert.deepEqual(fake.calls("jobs_wait").map((args) => args.jobs[0].job_id).sort(), ["job-1", "job-2", "job-3"]);

  // A breakdown of ONE episode that says nothing of itself: the whole script is that episode's — read once, used from its start.
  project = await readyProject(h, fake, { ...READY, episodes: [{ key: "ep-1", ordinal: 1, title: "風起" }] });
  before = fake.tools().length;
  res = await h.call("POST", "/studio/render", project);
  assert.equal(res.status, 201, res.text);
  assert.deepEqual(fake.tools().slice(before), ["get_project_script:state", "models_explore", "get_project_script:content", "generate_video_batch"]);
  assert.deepEqual(prompts(), [`風起\n\n${`${CHAPTER}${MARK}`.trim()}\n\n${CAST}`]);
  assert.equal(res.json.clips[0].promptSource, "script");
  // …and that text went to Higgsfield only: it is in no answer of this server.
  assertNothingKept(h, "a prompt from the script");
  // One episode that has a text of its own needs no script.
  project = await readyProject(h, fake, { ...READY, episodes: [{ key: "ep-1", ordinal: 1, title: "風起", brief: "林在河邊等人。" }] });
  before = fake.tools().length;
  assert.equal((await h.call("POST", "/studio/render", project)).status, 201);
  assert.equal(fake.tools().slice(before).includes("get_project_script:content"), false);
  assert.deepEqual(prompts(), [`風起\n\n林在河邊等人。\n\n${CAST}`]);

  // The account's model list says how long a prompt may be: `auto`'s own limit, else the smallest any model reports.
  const long = "夜色很深，風從河面上吹過來。".repeat(300);
  for (const [models, limit] of [
    [[{ id: "kling-3.0", parameters: [{ name: "prompt", max: 2500 }] }, { id: "wan-3.0", parameters: [{ name: "prompt", max: 300 }] }, { id: "no-limit" }], 300],
    [[{ id: "auto", parameters: [{ name: "prompt", max: 800 }] }, { id: "wan-3.0", parameters: [{ name: "prompt", max: 300 }] }], 800],
    [[{ id: "no-limit" }], STUDIO_PROMPT_FALLBACK_CHARS],
  ] as [Record<string, unknown>[], number][]) {
    fake.quirks.models = models;
    project = await readyProject(h, fake, { ...READY, episodes: [{ key: "ep-1", ordinal: 1, title: "風起", summary: long }, { key: "ep-2", ordinal: 2, title: "夜雨", summary: "短。" }] });
    assert.equal((await h.call("POST", "/studio/render", project)).status, 201);
    const [first, second] = prompts();
    assert.equal(first.length, limit, `filled to the limit of ${limit}`);
    assert.equal(first.startsWith("風起\n\n夜色很深，"), true);
    assert.equal(first.endsWith(CAST), true);
    assert.equal(second, `夜雨\n\n短。\n\n${CAST}`);
  }
  fake.quirks.models = undefined;

  // More episodes than one batch takes: the first 12, in order, in ONE call — and the rest said, not silently dropped.
  const many = Array.from({ length: 15 }, (_, at) => ({ key: `ep-${at + 1}`, ordinal: at + 1, title: `第${at + 1}集` }));
  project = await readyProject(h, fake, { ...READY, episodes: many });
  const batchesBefore = fake.calls("generate_video_batch").length;
  res = await h.call("POST", "/studio/render", project);
  assert.equal(res.status, 201, res.text);
  assert.equal(fake.calls("generate_video_batch").length, batchesBefore + 1);
  assert.equal(fake.calls("generate_video_batch").at(-1).requests.length, 12);
  assert.deepEqual(prompts().map((prompt) => prompt.split("\n")[0]), many.slice(0, 12).map((episode) => episode.title));
  assert.deepEqual([res.json.clips.length, res.json.episodes, res.json.skipped], [12, 15, 3]);
  for (const request of fake.calls("generate_video_batch").at(-1).requests) {
    assert.equal(request.params.folder_id, `folder-${project.projectId}`);
    assert.deepEqual(Object.keys(request.params).sort(), ["aspect_ratio", "duration", "folder_id", "model", "prompt"]);
  }

  // A breakdown none of whose episodes says anything: nothing is generated, and the answer says what the episodes did carry.
  project = await readyProject(h, fake, { ...READY, episodes: [{ key: "ep-1", ordinal: 1, scenes: [{ id: "s-1" }] }, { key: "ep-2", ordinal: 2, range: [0, 400] }] });
  const calls = fake.calls("generate_video_batch").length;
  res = await h.call("POST", "/studio/render", project);
  assert.equal(res.status, 409, res.text);
  assert.deepEqual(res.json, {
    error: "nothing was generated: Higgsfield's breakdown gives none of its 2 episodes a title or a text, and no prompt is made up for one",
    episodeFields: ["key", "ordinal", "scenes", "range"],
  });
  assert.equal(fake.calls("generate_video_batch").length, calls);
  assert.equal((await h.call("GET", `/studio/render?project=${project.projectId}`)).status, 404, "no render is held for it");
  // And the fixed-length cut of before was never asked of anyone: there is no tool for it, and no route was called.
  assert.equal(h.logs.some((line) => /\/split|\/batches|\/generate/.test(line)), false);
});

test("brief 028, a render that goes wrong says at which step — and nothing is generated before everything was read, or twice", async (t) => {
  const fake = await fakeHiggsfield(t);
  const h = await start(t, fake);
  await login(h);
  const batches = (): number => fake.calls("generate_video_batch").length;

  // The state cannot be read: nothing is generated.
  let project = await readyProject(h, fake);
  fake.quirks.refuse = { "get_project_script:state": "project is locked" };
  let res = await h.call("POST", "/studio/render", project);
  assert.equal(res.status, 502);
  assert.deepEqual(res.json, { error: "nothing was generated — the breakdown could not be read: higgsfield-mcp: get_project_script (state) was refused: project is locked (called with Bearer [redacted])" });
  // The script of a one-episode breakdown cannot be read: the same.
  fake.quirks.refuse = { "get_project_script:content": "no script" };
  fake.quirks.breakdown = { ...READY, episodes: [{ key: "ep-1", ordinal: 1, title: "風起" }] };
  res = await h.call("POST", "/studio/render", project);
  assert.equal(res.status, 502);
  assert.deepEqual(res.json, { error: "nothing was generated — the script could not be read: higgsfield-mcp: get_project_script (content) was refused: no script (called with Bearer [redacted])" });
  // Higgsfield's state lists no episodes at all — in neither view.
  fake.quirks.refuse = {};
  fake.quirks.breakdown = { status: "ready", characters: [], episodes: [] };
  res = await h.call("POST", "/studio/render", project);
  assert.equal(res.status, 409);
  assert.deepEqual(res.json, { error: "nothing was generated: Higgsfield's breakdown lists no episodes for this project", episodeFields: [] });
  assert.equal(batches(), 0);
  assert.equal((await h.call("GET", `/studio/render?project=${project.projectId}`)).status, 404);
  // None of those was a render: the same project can still be rendered once what was wrong is not.
  // The state need not repeat the episodes: the breakdown itself is then asked for, as the status poll asks.
  fake.quirks.breakdown = READY;
  fake.quirks.stateBreakdown = null;
  const before = fake.tools().length;
  res = await h.call("POST", "/studio/render", project);
  assert.equal(res.status, 201, res.text);
  assert.deepEqual(fake.tools().slice(before), ["get_project_script:state", "get_project_script:breakdown", "models_explore", "generate_video_batch"]);
  assert.deepEqual(fake.calls("get_project_script").at(-1), { workspace_id: "ws-mine", project_id: project.projectId, view: "breakdown", breakdown_id: project.breakdownId });
  fake.quirks.stateBreakdown = undefined;
  assert.equal(batches(), 1);

  // Higgsfield refuses the batch (no credits, say): every clip says why, nothing is asked about, and the batch is not sent again.
  project = await readyProject(h, fake);
  fake.quirks.refuse = { generate_video_batch: "not enough credits" };
  res = await h.call("POST", "/studio/render", project);
  assert.equal(res.status, 201, res.text);
  assert.equal(res.json.status, "failed");
  assert.deepEqual(res.json.clips.map((clip: any) => [clip.jobId, clip.status, clip.error]), [
    ["", "failed", "not enough credits (called with Bearer [redacted])"],
    ["", "failed", "not enough credits (called with Bearer [redacted])"],
  ]);
  fake.quirks.refuse = {};
  const sent = batches();
  assert.equal((await h.call("GET", `/studio/render?project=${project.projectId}`)).json.status, "failed");
  assert.equal((await h.call("POST", "/studio/render", project)).json.resumed, true);
  assert.equal(batches(), sent, "a refused batch is not repeated on its own: whether it was accepted is Higgsfield's to say");
  assert.equal(fake.calls("jobs_wait").length, 0, "a clip without a job is not asked about");

  // The jobs cannot be asked about: said, the clips are kept, and the next request asks again.
  project = await readyProject(h, fake);
  assert.equal((await h.call("POST", "/studio/render", project)).status, 201);
  fake.quirks.refuse = { jobs_wait: "try later" };
  res = await h.call("GET", `/studio/render?project=${project.projectId}`);
  assert.equal(res.status, 502);
  assert.match(res.json.error, /^higgsfield-mcp: jobs_wait failed for job job-\d+: try later \(called with Bearer \[redacted\]\)$/);
  fake.quirks.refuse = {};
  res = await h.call("GET", `/studio/render?project=${project.projectId}`);
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.clips.map((clip: any) => clip.status), ["queued", "queued"]);

  // Two requests at once — a double click, a retry that crossed the first: ONE batch.
  project = await readyProject(h, fake);
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reached: () => void = () => {};
  const inBatch = new Promise<void>((resolve) => {
    reached = resolve;
  });
  fake.quirks.duringBatch = async () => {
    reached();
    await held;
  };
  const sentBefore = batches();
  const first = h.call("POST", "/studio/render", project);
  await inBatch;
  const second = await h.call("POST", "/studio/render", project);
  assert.equal(second.status, 409, second.text);
  assert.deepEqual(second.json, { error: "the clips of this project are already being started: nothing was generated a second time" });
  release();
  fake.quirks.duringBatch = undefined;
  assert.equal((await first).status, 201);
  assert.equal(batches(), sentBefore + 1);
  assertNothingKept(h, "a render that goes wrong");
});

test("brief 028, the folder is the project's own or there is no render: a project taken back after a restart has none unless Higgsfield's state names it — and a render goes with the login", async (t) => {
  const fake = await fakeHiggsfield(t);
  const first = await start(t, fake);
  await login(first);
  const { projectId, breakdownId } = await readyProject(first, fake);

  // A new server: it never saw create_project answer, so it knows no folder for the project.
  const again = await start(t, fake);
  await login(again);
  assert.equal((await again.call("POST", "/studio/adopt", { projectId, studioUrl: "https://higgsfield.ai/studio/proj-1" }, { Origin: EXTENSION })).status, 200);
  let res = await again.call("POST", "/studio/render", { projectId, breakdownId });
  assert.equal(res.status, 409, res.text);
  assert.match(res.json.error, /^nothing was generated: this server does not know the project's folder \(default_folder_id is answered by create_project, and Higgsfield's state names none for this project\)/);
  assert.equal(fake.calls("generate_video_batch").length, 0, "no clip is generated into no folder, or into a guessed one");
  // When the state itself names the folder, that is the project's.
  fake.quirks.stateExtra = { default_folder_id: "folder-from-state" };
  res = await again.call("POST", "/studio/render", { projectId, breakdownId });
  assert.equal(res.status, 201, res.text);
  assert.deepEqual(fake.calls("generate_video_batch")[0].requests.map((request: any) => request.params.folder_id), ["folder-from-state", "folder-from-state"]);
  fake.quirks.stateExtra = undefined;
  // The folder create_project answered wins over the state's on the server that made the project.
  fake.quirks.stateExtra = { default_folder_id: "folder-other" };
  assert.equal((await first.call("POST", "/studio/render", { projectId, breakdownId })).status, 201);
  assert.deepEqual(fake.calls("generate_video_batch")[1].requests.map((request: any) => request.params.folder_id), ["folder-proj-1", "folder-proj-1"]);
  fake.quirks.stateExtra = undefined;

  // Logged out: the render routes ask for a login, and Higgsfield hears nothing. Logged in again: the render is not this login's.
  assert.equal((await first.call("POST", "/auth/logout")).status, 200);
  const asked = fake.tools().length;
  for (const route of [{ method: "POST", path: "/studio/render", body: { projectId, breakdownId } }, { method: "GET", path: `/studio/render?project=${projectId}` }]) {
    const out = await first.call(route.method, route.path, route.body);
    assert.equal(out.status, 401, route.path);
    assert.deepEqual(out.json, { error: NEED_LOGIN });
  }
  await login(first);
  assert.equal((await first.call("GET", `/studio/render?project=${projectId}`)).status, 404);
  assert.equal((await first.call("POST", "/studio/render", { projectId, breakdownId })).status, 404);
  assert.equal(fake.tools().length, asked);
});

test("brief 028, the whole chain of one press, as the panel drives it: the text handed over once, the breakdown polled to ready, the preview read and the apply confirmed ONCE — an unknown outcome checked against the state, never repeated — then the clips", async (t) => {
  const fake = await fakeHiggsfield(t);
  const h = await start(t, fake);
  await login(h);
  const ext = { Origin: EXTENSION };

  const started = await h.call("POST", "/studio/start", START, ext);
  assert.equal(started.status, 201, started.text);
  const { projectId, breakdownId } = started.json;
  fake.quirks.breakdown = { status: "episode_split" };
  assert.equal((await h.call("GET", `/studio/status?project=${projectId}`, undefined, ext)).json.status, "episode_split");
  fake.quirks.breakdown = READY;
  assert.equal((await h.call("GET", `/studio/status?project=${projectId}`, undefined, ext)).json.status, "ready");

  // The apply, as it went live: it landed, and its answer was lost. The state is read once; the apply is not sent again.
  fake.quirks.refuse = { "update_project_script:apply": "Outcome unknown. Check get_project_script before proceeding. Never repeat a script action blindly." };
  fake.quirks.links = { episodes: { e1: "f-1", e2: "f-2" }, elements: { a: "el-1", b: "el-2", c: "el-3" }, can_undo: true };
  const applied = await h.call("POST", "/studio/apply", { projectId, breakdownId, confirm: true }, ext);
  assert.equal(applied.status, 200, applied.text);
  assert.deepEqual([applied.json.applied, applied.json.verified, applied.json.episodes, applied.json.elements], [true, "state", 2, 3]);
  fake.quirks.refuse = {};

  const rendered = await h.call("POST", "/studio/render", { projectId, breakdownId }, ext);
  assert.equal(rendered.status, 201, rendered.text);
  // The render reads the state too, and says what it shows of the apply.
  assert.deepEqual(rendered.json.applied, { applied: true, episodes: 2, elements: 3 });
  fake.quirks.jobs = { "job-1": { status: "completed", result_url: `${CDN}/1.mp4` }, "job-2": { status: "completed", result_url: `${CDN}/2.mp4` } };
  const done = await h.call("GET", `/studio/render?project=${projectId}`, undefined, ext);
  assert.deepEqual([done.json.status, ...done.json.clips.map((clip: any) => clip.url)], ["done", `${CDN}/1.mp4`, `${CDN}/2.mp4`]);

  // Every tool that was called, in order — nothing else, nothing twice that changes or spends.
  assert.deepEqual(fake.tools(), [
    "list_workspaces", "create_project", "update_project_script:write", "update_project_script:start_breakdown",
    "get_project_script:breakdown", "get_project_script:breakdown",
    "get_project_script:apply_preview", "update_project_script:apply", "get_project_script:state",
    "get_project_script:state", "models_explore", "generate_video_batch",
    "jobs_wait", "jobs_wait",
  ]);
  assert.equal(fake.calls("update_project_script").filter((args) => args.action.type === "write").length, 1, "the text was written once");
  assert.equal(fake.script(projectId), START.text);
  assert.equal(fake.calls("update_project_script").filter((args) => args.action.type === "apply").length, 1, "applied once");
  assert.equal(fake.calls("generate_video_batch").length, 1);
  assert.equal(fake.calls("generate_video_batch")[0].requests.length <= STUDIO_RENDER_MAX_CLIPS, true);
  assertNothingKept(h, "the chain of one press");
});

// ---- Brief 029: a project that was loaded (POST /studio/adopt) is rendered as it is ---------------

const STUDIO_ADDRESS = "https://higgsfield.ai/studio/proj-1";
const APPLIED_LINKS = { episodes: { e1: "f-1", e2: "f-2" }, elements: { a: "el-1", b: "el-2", c: "el-3" }, can_undo: true };

/**
 * A project that exists at Higgsfield with a ready breakdown, and a server that has never heard
 * of it: the one that made it is left behind, as after a restart. Resolves to the new server.
 */
async function forgottenProject(t: TestContext, fake: Fake): Promise<{ h: Harness; projectId: string; breakdownId: string }> {
  const first = await start(t, fake);
  await login(first);
  const { projectId, breakdownId } = await readyProject(first, fake);
  const h = await start(t, fake);
  await login(h);
  assert.equal((await h.call("GET", `/studio/status?project=${projectId}`)).status, 404);
  return { h, projectId, breakdownId };
}

test("brief 029, POST /studio/adopt takes the folder the picker read (defaultFolderId) and keeps it on the project: a loaded project is rendered into it — without the text, a new project or a second batch", async (t) => {
  const fake = await fakeHiggsfield(t);
  const { h, projectId, breakdownId } = await forgottenProject(t, fake);
  const ext = { Origin: EXTENSION };
  const batches = (): any[] => fake.calls("generate_video_batch");
  const before = fake.tools().length;

  // Loaded as the panel loads it: the id, the address and the folder of the entry that was picked.
  const adopted = await h.call("POST", "/studio/adopt", { projectId, studioUrl: STUDIO_ADDRESS, defaultFolderId: "folder-from-list" }, ext);
  assert.equal(adopted.status, 200, adopted.text);
  assert.deepEqual([adopted.json.projectId, adopted.json.breakdownId, adopted.json.status], [projectId, breakdownId, "ready"]);

  const first = await h.call("POST", "/studio/render", { projectId, breakdownId }, ext);
  assert.equal(first.status, 201, first.text);
  assert.equal(batches().length, 1);
  assert.deepEqual(batches()[0].requests.map((request: any) => request.params.folder_id), ["folder-from-list", "folder-from-list"]);
  assert.deepEqual(first.json.clips.map((clip: any) => [clip.jobId, clip.status]), [["job-1", "queued"], ["job-2", "queued"]]);

  // A repeat press: the render that is held, and nothing generated a second time.
  const again = await h.call("POST", "/studio/render", { projectId, breakdownId }, ext);
  assert.equal(again.status, 200, again.text);
  assert.deepEqual(again.json, { ...first.json, resumed: true });
  assert.equal(batches().length, 1, "one batch for the breakdown, however often it is pressed");

  // Loaded again — from the picker, or by a panel that was reopened, with or without the folder: the same record.
  // Its clips are still its clips, so loading a project is not a way to generate it twice.
  for (const body of [{ projectId, studioUrl: STUDIO_ADDRESS, defaultFolderId: "folder-from-list" }, { projectId, studioUrl: STUDIO_ADDRESS }, { projectId }]) {
    assert.equal((await h.call("POST", "/studio/adopt", body, ext)).status, 200, JSON.stringify(body));
    const repeat = await h.call("POST", "/studio/render", { projectId, breakdownId }, ext);
    assert.equal(repeat.status, 200, repeat.text);
    assert.equal(repeat.json.resumed, true);
    assert.deepEqual(repeat.json.clips, first.json.clips);
  }
  assert.equal(batches().length, 1);
  assert.equal((await h.call("GET", `/studio/render?project=${projectId}`, undefined, ext)).status, 200);

  // Nothing of this wrote a text, made a project or started a breakdown: reads, and the one batch.
  const used = [...new Set(fake.tools().slice(before))].sort();
  assert.deepEqual(used, ["generate_video_batch", "get_project_script:content", "get_project_script:state", "jobs_wait", "list_workspaces", "models_explore"]);
  assert.equal(fake.calls("create_project").length, 1, "only the project made before the restart");
  assert.equal(fake.calls("update_project_script").filter((args) => args.action.type === "write").length, 1, "the text was written once, by the server before");
  assertNothingKept(h, "a loaded project");
});

test("brief 029, POST /studio/adopt still registers only what Higgsfield knows for the login — and a folder that is not a plain id is refused before Higgsfield hears anything", async (t) => {
  const fake = await fakeHiggsfield(t);
  const { h, projectId, breakdownId } = await forgottenProject(t, fake);
  const ext = { Origin: EXTENSION };

  // Not a folder id: refused, nothing asked, nothing registered.
  const asked = fake.tools().length;
  for (const bad of [7, true, { id: "folder-1" }, ["folder-1"], "a folder with spaces", "https://higgsfield.ai/folder/1", "x".repeat(201), "folder\n1"]) {
    const res = await h.call("POST", "/studio/adopt", { projectId, studioUrl: STUDIO_ADDRESS, defaultFolderId: bad }, ext);
    assert.equal(res.status, 400, JSON.stringify(bad));
    assert.deepEqual(res.json, { error: "defaultFolderId, when given, must be a plain folder id: the default_folder_id GET /studio/projects listed for the project" });
  }
  assert.equal(fake.tools().length, asked);
  assert.equal((await h.call("GET", `/studio/status?project=${projectId}`)).status, 404);

  // A project Higgsfield does not answer for under this login: not registered, with or without a folder — and nothing can be rendered.
  fake.quirks.stateExtra = { project_id: "someone-elses" };
  const unknown = await h.call("POST", "/studio/adopt", { projectId, studioUrl: STUDIO_ADDRESS, defaultFolderId: "folder-from-list" }, ext);
  assert.equal(unknown.status, 404, unknown.text);
  assert.deepEqual(unknown.json, { error: "Higgsfield does not know that project for this login: nothing was registered" });
  fake.quirks.stateExtra = undefined;
  assert.equal((await h.call("GET", `/studio/status?project=${projectId}`)).status, 404);
  assert.equal((await h.call("POST", "/studio/render", { projectId, breakdownId }, ext)).status, 404);
  fake.quirks.refuse = { "get_project_script:state": "project not found" };
  assert.equal((await h.call("POST", "/studio/adopt", { projectId, defaultFolderId: "folder-from-list" }, ext)).status, 502);
  fake.quirks.refuse = {};
  assert.equal((await h.call("GET", `/studio/status?project=${projectId}`)).status, 404);
  assert.equal(fake.calls("generate_video_batch").length, 0);

  // The login changes while the project is being read: it was read for the login before, and is not registered for this one.
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reading: () => void = () => {};
  const reached = new Promise<void>((resolve) => {
    reading = resolve;
  });
  fake.quirks.duringState = async () => {
    reading();
    await held;
  };
  const pending = h.call("POST", "/studio/adopt", { projectId, studioUrl: STUDIO_ADDRESS, defaultFolderId: "folder-from-list" }, ext);
  await reached;
  await login(h);
  release();
  const late = await pending;
  fake.quirks.duringState = undefined;
  assert.equal(late.status, 409, late.text);
  assert.deepEqual(late.json, { error: "the Higgsfield login changed while the project was being read: nothing was registered" });
  assert.equal((await h.call("GET", `/studio/status?project=${projectId}`)).status, 404);

  // No folder from the picker and none in the state: still the honest refusal — and it says where a folder comes from now.
  assert.equal((await h.call("POST", "/studio/adopt", { projectId, studioUrl: STUDIO_ADDRESS, defaultFolderId: "" }, ext)).status, 200, "an empty folder is no folder, as the picker sends it for an entry without one");
  const none = await h.call("POST", "/studio/render", { projectId, breakdownId }, ext);
  assert.equal(none.status, 409, none.text);
  assert.match(none.json.error, /^nothing was generated: this server does not know the project's folder \(default_folder_id is answered by create_project, and Higgsfield's state names none for this project\)/);
  assert.match(none.json.error, /其他專案/);
  assert.equal(fake.calls("generate_video_batch").length, 0, "no clip is generated into no folder, or into a guessed one");
  // The same project, loaded with its folder: it renders.
  assert.equal((await h.call("POST", "/studio/adopt", { projectId, studioUrl: STUDIO_ADDRESS, defaultFolderId: "folder-from-list" }, ext)).status, 200);
  assert.equal((await h.call("POST", "/studio/render", { projectId, breakdownId }, ext)).status, 201);
  assert.deepEqual(fake.calls("generate_video_batch")[0].requests.map((request: any) => request.params.folder_id), ["folder-from-list", "folder-from-list"]);
  assertNothingKept(h, "/studio/adopt");
});

test("brief 029, a project this server made and then loaded from the picker keeps what the server knew of it: the folder create_project answered, and the clips already started", async (t) => {
  const fake = await fakeHiggsfield(t);
  const h = await start(t, fake);
  await login(h);
  const ext = { Origin: EXTENSION };
  const { projectId, breakdownId } = await readyProject(h, fake);
  const first = await h.call("POST", "/studio/render", { projectId, breakdownId }, ext);
  assert.equal(first.status, 201, first.text);

  // Picked from the list, whose entry names no folder (or another one): the render that is held is answered.
  assert.equal((await h.call("POST", "/studio/adopt", { projectId, studioUrl: STUDIO_ADDRESS }, ext)).status, 200);
  const again = await h.call("POST", "/studio/render", { projectId, breakdownId }, ext);
  assert.equal(again.status, 200, again.text);
  assert.equal(again.json.resumed, true);
  assert.equal(fake.calls("generate_video_batch").length, 1, "loading the project did not make its clips forgettable");
  assert.deepEqual(fake.calls("generate_video_batch")[0].requests.map((request: any) => request.params.folder_id), ["folder-proj-1", "folder-proj-1"]);

  // A second project, made here and loaded before anything was rendered: the folder create_project answered is still known.
  const other = await readyProject(h, fake);
  assert.equal((await h.call("POST", "/studio/adopt", { projectId: other.projectId }, ext)).status, 200);
  assert.equal((await h.call("POST", "/studio/render", other, ext)).status, 201);
  assert.deepEqual(fake.calls("generate_video_batch")[1].requests.map((request: any) => request.params.folder_id), ["folder-proj-2", "folder-proj-2"]);

  // And a folder a caller hands over for a project this server made does not replace the one Higgsfield answered when it was made.
  const third = await readyProject(h, fake);
  assert.equal((await h.call("POST", "/studio/adopt", { projectId: third.projectId, defaultFolderId: "folder-of-the-callers-choosing" }, ext)).status, 200);
  assert.equal((await h.call("POST", "/studio/render", third, ext)).status, 201);
  assert.deepEqual(fake.calls("generate_video_batch")[2].requests.map((request: any) => request.params.folder_id), ["folder-proj-3", "folder-proj-3"]);
});

test("brief 029, whose word the folder is: what create_project answered, else what Higgsfield's state names, else — last — what /studio/adopt was handed from the list", async (t) => {
  const fake = await fakeHiggsfield(t);
  const { h, projectId, breakdownId } = await forgottenProject(t, fake);
  const ext = { Origin: EXTENSION };
  const folders = (): string[] => fake.calls("generate_video_batch").at(-1).requests.map((request: any) => request.params.folder_id);

  // The state names the project's folder: that is Higgsfield's own word, and it is used — not the id a caller relayed.
  assert.equal((await h.call("POST", "/studio/adopt", { projectId, studioUrl: STUDIO_ADDRESS, defaultFolderId: "folder-from-list" }, ext)).status, 200);
  fake.quirks.stateExtra = { default_folder_id: "folder-from-state" };
  assert.equal((await h.call("POST", "/studio/render", { projectId, breakdownId }, ext)).status, 201);
  assert.deepEqual(folders(), ["folder-from-state", "folder-from-state"]);
  fake.quirks.stateExtra = undefined;

  // The state names none: the folder the picker read from Higgsfield's list is what is left — on a server that has not rendered it yet.
  const again = await start(t, fake);
  await login(again);
  assert.equal((await again.call("POST", "/studio/adopt", { projectId, studioUrl: STUDIO_ADDRESS, defaultFolderId: "folder-from-list" }, ext)).status, 200);
  assert.equal((await again.call("POST", "/studio/render", { projectId, breakdownId }, ext)).status, 201);
  assert.deepEqual(folders(), ["folder-from-list", "folder-from-list"]);
  assert.equal(fake.calls("generate_video_batch").length, 2);
});

test("brief 029, POST /studio/apply for a loaded project asks Higgsfield's state first: a breakdown that was applied before is not applied a second time", async (t) => {
  const fake = await fakeHiggsfield(t);
  const { h, projectId, breakdownId } = await forgottenProject(t, fake);
  const ext = { Origin: EXTENSION };
  const applies = (): number => fake.calls("update_project_script").filter((args) => args.action.type === "apply").length;
  assert.equal((await h.call("POST", "/studio/adopt", { projectId, studioUrl: STUDIO_ADDRESS, defaultFolderId: "folder-from-list" }, ext)).status, 200);

  // Not applied yet (the state holds no links): the state, the preview, then the one apply.
  let before = fake.tools().length;
  const first = await h.call("POST", "/studio/apply", { projectId, breakdownId, confirm: true }, ext);
  assert.equal(first.status, 200, first.text);
  assert.deepEqual([first.json.applied, first.json.already], [true, undefined]);
  assert.deepEqual(fake.tools().slice(before), ["get_project_script:state", "get_project_script:apply_preview", "update_project_script:apply"]);
  assert.equal(applies(), 1);

  // Applied — by that request, in Studio, or by a server before this one: Higgsfield's state says so, and nothing is sent again.
  fake.quirks.links = APPLIED_LINKS;
  before = fake.tools().length;
  for (let n = 0; n < 2; n += 1) {
    const again = await h.call("POST", "/studio/apply", { projectId, breakdownId, confirm: true }, ext);
    assert.equal(again.status, 200, again.text);
    assert.deepEqual(again.json, { applied: true, already: true, verified: "state", episodes: 2, elements: 3, preview: {}, studioUrl: STUDIO_ADDRESS });
  }
  assert.deepEqual(fake.tools().slice(before), ["get_project_script:state", "get_project_script:state"]);
  assert.equal(applies(), 1, "a loaded project is never applied twice");

  // Looking (no confirm) is as it was: the preview, and nothing else.
  before = fake.tools().length;
  const preview = await h.call("POST", "/studio/apply", { projectId, breakdownId }, ext);
  assert.deepEqual([preview.status, preview.json.applied], [200, false]);
  assert.deepEqual(fake.tools().slice(before), ["get_project_script:apply_preview"]);

  // The state cannot be read: nothing is applied on a guess.
  fake.quirks.refuse = { "get_project_script:state": "try later" };
  const blind = await h.call("POST", "/studio/apply", { projectId, breakdownId, confirm: true }, ext);
  assert.equal(blind.status, 502, blind.text);
  assert.match(blind.json.error, /^nothing was applied — whether this project's breakdown was applied before could not be read: /);
  fake.quirks.refuse = {};
  assert.equal(applies(), 1);
  assertNothingKept(h, "the apply of a loaded project");
});

test("brief 029, the whole chain of one press on a loaded project, as the panel drives it: adopt with the folder, one look at the breakdown, the apply, the clips — no project made, no text sent, and a second press spends nothing", async (t) => {
  const fake = await fakeHiggsfield(t);
  const { h, projectId, breakdownId } = await forgottenProject(t, fake);
  const ext = { Origin: EXTENSION };
  const before = fake.tools().length;
  const press = async (): Promise<Reply> => {
    assert.equal((await h.call("GET", `/studio/status?project=${projectId}`, undefined, ext)).json.status, "ready");
    const applied = await h.call("POST", "/studio/apply", { projectId, breakdownId, confirm: true }, ext);
    assert.equal(applied.json.applied, true, applied.text);
    return h.call("POST", "/studio/render", { projectId, breakdownId }, ext);
  };

  // 進階 → 其他專案… → 載入這個專案.
  assert.equal((await h.call("POST", "/studio/adopt", { projectId, studioUrl: STUDIO_ADDRESS, defaultFolderId: "folder-from-list" }, ext)).status, 200);
  // 一鍵產出影片.
  const first = await press();
  assert.equal(first.status, 201, first.text);
  // Higgsfield's state now shows what the apply left; the same button again.
  fake.quirks.links = APPLIED_LINKS;
  const second = await press();
  assert.equal(second.status, 200, second.text);
  assert.equal(second.json.resumed, true);
  assert.deepEqual(second.json.clips, first.json.clips);

  assert.deepEqual(fake.tools().slice(before), [
    // adopt: the workspace, and the project's state and script length — reads.
    "list_workspaces", "get_project_script:state", "get_project_script:content",
    // the first press: the breakdown, whether it was applied, the preview, the apply, then the state, the prompt limit and the batch.
    "get_project_script:breakdown", "get_project_script:state", "get_project_script:apply_preview", "update_project_script:apply",
    "get_project_script:state", "models_explore", "generate_video_batch",
    // the second press: the breakdown, the state — and nothing that changes or spends.
    "get_project_script:breakdown", "get_project_script:state",
  ]);
  assert.equal(fake.calls("generate_video_batch").length, 1);
  assert.deepEqual(fake.calls("generate_video_batch")[0].requests.map((request: any) => request.params.folder_id), ["folder-from-list", "folder-from-list"]);
  assert.equal(fake.calls("update_project_script").filter((args) => args.action.type === "apply").length, 1);
  assert.equal(fake.calls("create_project").length, 1, "only the project that was there before");
  assert.equal(fake.calls("update_project_script").filter((args) => args.action.type === "write").length, 1, "its text was written once, before — never again");
  assertNothingKept(h, "one press on a loaded project");
});

test("brief 029, the server keeps track of at most 20 Studio projects when they are loaded too: the one held longest goes first", async (t) => {
  const fake = await fakeHiggsfield(t);
  const h = await start(t, fake);
  await login(h);
  for (let n = 1; n <= 21; n += 1) {
    assert.equal((await h.call("POST", "/studio/adopt", { projectId: `loaded-${n}`, defaultFolderId: `folder-${n}` }, { Origin: EXTENSION })).status, 200);
  }
  assert.equal((await h.call("GET", "/studio/status?project=loaded-1")).status, 404);
  assert.equal((await h.call("GET", "/studio/status?project=loaded-2")).status, 200);
  assert.equal((await h.call("GET", "/studio/status?project=loaded-21")).status, 200);
});

// ---- Brief 030: the clips of a render in one MP4 — `/studio/render/stitch`, `/studio/render/video` ----
//
// The CDN is a stand-in handed to the server as the adapter's `fetch` (`mcp.fetch`): an https
// address is answered from memory and never leaves this process; anything else goes on to the
// guarded `fetch` above. ffmpeg is a stand-in too (`glue`) — except in the one test that runs
// the real one, on clips made here, and skips itself where there is none.

const HAS_FFMPEG = ["ffmpeg", "ffprobe"].every((tool) => spawnSync(tool, ["-version"]).status === 0);
const FTYP = Buffer.concat([Buffer.from([0, 0, 0, 16]), Buffer.from("ftypisom\0\0\0\0", "latin1")]);
/** A clip for these tests: it begins as an MP4 file does — a box named `ftyp`, then another (`free`) — and what that one holds is `label`, so a film says which clips it is made of, in which order. */
const bytesOfText = (label: string): Uint8Array => {
  const held = Buffer.from(label, "utf8");
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + held.byteLength, 0);
  header.write("free", 4, "latin1");
  return Buffer.concat([FTYP, header, held]);
};
/** What `glue` makes of the clips `labels`, read as text. */
const filmOf = (...labels: string[]): string => Buffer.concat(labels.map(bytesOfText)).toString("utf8");

/** Stands in for ffmpeg: "stitches" by gluing the listed files together, byte for byte, in the order of the list. */
const glue: FfmpegRunner = async (args) => {
  const listPath = args[args.indexOf("-i") + 1];
  const list = await readFile(listPath, "utf8");
  const names = [...list.matchAll(/^file '(.+)'$/gm)].map((match) => match[1]);
  const parts = await Promise.all(names.map((name) => readFile(path.join(path.dirname(listPath), name))));
  await writeFile(args[args.length - 1], Buffer.concat(parts));
};

type CdnFile = Uint8Array | number | (() => Response | Promise<Response>);

/** Higgsfield's CDN, in memory: `files` by address — the bytes, a status it refuses with, or an answer of its own. What was asked, and with what, is kept. */
function cdnOf(files: Record<string, CdnFile> = {}) {
  const asked: { url: string; init: RequestInit | undefined }[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith("https://")) {
      return fetch(input, init);
    }
    asked.push({ url, init });
    const file = files[url];
    if (file === undefined) {
      return new Response("no such clip", { status: 404 });
    }
    return typeof file === "number" ? new Response("refused", { status: file }) : typeof file === "function" ? file() : new Response(file);
  };
  return { fetch: fetchImpl, asked, files };
}

/** The clips of `projectId` as `/studio/render` started them, ended: `urls[index]` is where a clip finished, `undefined` that it failed. Resolves to the render as GET answers it. */
async function endRender(h: Harness, fake: Fake, projectId: string, started: any, urls: (string | undefined)[]): Promise<any> {
  for (const [at, entry] of started.clips.entries()) {
    fake.quirks.jobs[entry.jobId] = urls[at] === undefined ? { status: "failed", error: "the model gave up" } : { status: "completed", result_url: urls[at] };
  }
  const seen = await h.call("GET", `/studio/render?project=${projectId}`, undefined, { Origin: EXTENSION });
  assert.equal(seen.status, 200, seen.text);
  return seen.json;
}

/** A GET whose answer is bytes: the status, the headers and the body as it came. Kept in `h.seen` like every other answer. */
async function download(h: Harness, pathname: string, headers: Record<string, string> = { Origin: EXTENSION }): Promise<{ status: number; headers: Headers; bytes: Uint8Array; text: string }> {
  const res = await fetch(h.base + pathname, { headers });
  const bytes = new Uint8Array(await res.arrayBuffer());
  const text = Buffer.from(bytes).toString("utf8");
  h.seen.push(JSON.stringify([...res.headers]) + text);
  return { status: res.status, headers: res.headers, bytes, text };
}

const stitchOf = (h: Harness, body: Record<string, unknown>): Promise<Reply> => h.call("POST", "/studio/render/stitch", body, { Origin: EXTENSION });
const videoPath = (projectId: string, breakdownId: string): string => `/studio/render/video?project=${projectId}&breakdown=${breakdownId}`;

test("brief 030, POST /studio/render/stitch: the clips that succeeded — and no other — downloaded in episode order without a token, glued into one MP4 held in memory and served by this server; asked again, nothing is downloaded, generated or bought", async (t) => {
  const fake = await fakeHiggsfield(t);
  const cdn = cdnOf();
  const h = await start(t, fake, { ffmpeg: glue, mcp: { fetch: cdn.fetch } });
  await login(h);
  // Higgsfield lists the episodes out of their order: the film follows the episodes' numbers, not the list.
  const episodes = [
    { key: "ep-2", ordinal: 2, title: "夜雨" },
    { key: "ep-1", ordinal: 1, title: "風起" },
    { key: "ep-3", ordinal: 3, title: "三" },
    { key: "ep-4", ordinal: 4, title: "四" },
    { key: "ep-5", ordinal: 5, title: "五" },
  ];
  const { projectId, breakdownId } = await readyProject(h, fake, { ...READY, episodes });
  const body = { projectId, breakdownId };

  // Before there are clips, and while they are being made: refused, and nothing is fetched.
  assert.equal((await stitchOf(h, body)).status, 409);
  const started = await h.call("POST", "/studio/render", body, { Origin: EXTENSION });
  assert.equal(started.status, 201, started.text);
  const early = await stitchOf(h, body);
  assert.equal(early.status, 409);
  assert.deepEqual(early.json, { error: "nothing was stitched: the clips are still being made — ask GET /studio/render until every clip has ended" });
  assert.equal((await download(h, videoPath(projectId, breakdownId))).status, 409);

  // They end: episodes 2, 1 and 5 succeed; 3 fails; 4 finishes at an address the panel is not shown (plain http, the MCP host).
  const mcpHost = new URL(fake.mcp.base).host;
  const urls = [`${CDN}/ep-2.mp4?sig=two`, `${CDN}/ep-1.mp4?sig=one`, undefined, `http://${mcpHost}/clips/4.mp4`, `${CDN}/ep-5.mp4`];
  cdn.files[urls[0] as string] = bytesOfText("<two>");
  cdn.files[urls[1] as string] = bytesOfText("<one>");
  cdn.files[urls[4] as string] = bytesOfText("<five>");
  const render = await endRender(h, fake, projectId, started.json, urls);
  assert.deepEqual(render.clips.map((clip: any) => [clip.episode, clip.status]), [[2, "succeeded"], [1, "succeeded"], [3, "failed"], [4, "failed"], [5, "succeeded"]]);
  assert.equal(render.status, "done");

  // What is not the caller's to say, and what is missing or unknown.
  for (const field of ["urls", "clips", "videoUrl", "order", "token", "confirm"]) {
    const res = await stitchOf(h, { ...body, [field]: "x" });
    assert.equal(res.status, 400, field);
    assert.deepEqual(res.json, { error: `the body has no field ${JSON.stringify(field)}: it takes projectId and breakdownId — which clips go into the film, and from where, is not the caller's to name` });
  }
  for (const missing of ["", undefined, 7]) {
    assert.equal((await stitchOf(h, { projectId, breakdownId: missing })).status, 400, JSON.stringify(missing));
  }
  assert.equal((await stitchOf(h, { breakdownId })).status, 400);
  assert.equal((await stitchOf(h, { projectId: "proj-9", breakdownId })).status, 404);
  for (const other of ["bd-9", `${breakdownId} `, "latest"]) {
    assert.equal((await stitchOf(h, { projectId, breakdownId: other })).status, 409, other);
  }
  assert.deepEqual(cdn.asked, [], "nothing was downloaded for a request that was refused");

  const tools = fake.tools().length;
  const batches = fake.calls("generate_video_batch").length;
  const stitched = await stitchOf(h, body);
  assert.equal(stitched.status, 200, stitched.text);
  // The answer names this server's own route — a path, no address of a CDN — and the size of what it holds.
  const FILM = filmOf("<one>", "<two>", "<five>");
  assert.deepEqual(stitched.json, { status: "done", videoUrl: `/studio/render/video?project=${projectId}&breakdown=${breakdownId}`, bytes: FILM.length, clips: 3 });
  // Downloaded: the three that succeeded, in episode order — each with a bare GET: no header, so no token; redirects not followed blindly.
  assert.deepEqual(cdn.asked, [urls[1], urls[0], urls[4]].map((url) => ({ url, init: { method: "GET", redirect: "manual" } })));
  assert.equal(JSON.stringify(cdn.asked).includes(ACCESS) || JSON.stringify(cdn.asked).toLowerCase().includes("authorization"), false);

  // GET /studio/render/video: the film, from memory — video/mp4, with a file name; `download=1` asks for a save-as answer.
  const film = await download(h, videoPath(projectId, breakdownId));
  assert.equal(film.status, 200);
  assert.equal(film.text, FILM);
  assert.equal(film.headers.get("content-type"), "video/mp4");
  assert.equal(film.headers.get("content-length"), String(FILM.length));
  assert.equal(film.headers.get("content-disposition"), `inline; filename="vivid-${projectId}.mp4"`);
  assert.equal(film.headers.get("cache-control"), "no-store");
  const saved = await download(h, `${videoPath(projectId, breakdownId)}&download=1`);
  assert.equal(saved.headers.get("content-disposition"), `attachment; filename="vivid-${projectId}.mp4"`);
  assert.equal(saved.text, film.text);
  // Chrome sends an extension page's GET without an Origin, as `Sec-Fetch-Site: none` (seen on the wire in the real-Chrome smoke of this brief): served.
  assert.equal((await download(h, videoPath(projectId, breakdownId), { "Sec-Fetch-Site": "none" })).text, film.text);
  // It is the account's, like every Studio route: a page of another site, or a tag of one, is not served it.
  assert.equal((await download(h, videoPath(projectId, breakdownId), { Origin: "https://evil.example" })).status, 403);
  assert.equal((await download(h, videoPath(projectId, breakdownId), { "Sec-Fetch-Site": "cross-site" })).status, 403);
  // A project this server does not hold, a breakdown no film is held for, and what is not named at all.
  const unknown = await download(h, videoPath("proj-9", breakdownId));
  assert.equal(unknown.status, 404);
  assert.match(unknown.text, /unknown Studio project/);
  assert.equal((await download(h, videoPath(projectId, "bd-9"))).status, 409);
  assert.equal((await download(h, "/studio/render/video")).status, 400);
  assert.equal((await download(h, `/studio/render/video?project=${projectId}`)).status, 400);
  // The routes take their methods and no other: nothing is written through the video route.
  for (const [method, route, allow] of [["POST", videoPath(projectId, breakdownId), "GET,OPTIONS"], ["PUT", videoPath(projectId, breakdownId), "GET,OPTIONS"], ["GET", "/studio/render/stitch", "POST,OPTIONS"]]) {
    const wrong = await h.call(method, route, method === "GET" ? undefined : {});
    assert.equal(wrong.status, 405, `${method} ${route}`);
    assert.equal(wrong.headers.get("allow"), allow);
  }

  // Asked again — a retry, a panel reopened: the film that is held, said as that. Nothing is downloaded a second time.
  for (let n = 0; n < 3; n += 1) {
    const again = await stitchOf(h, body);
    assert.equal(again.status, 200, again.text);
    assert.deepEqual(again.json, { ...stitched.json, resumed: true });
  }
  assert.equal(cdn.asked.length, 3);
  // And through all of it Higgsfield was asked nothing: no tool was called, so nothing was generated, polled, applied or bought.
  assert.equal(fake.tools().length, tools, JSON.stringify(fake.tools().slice(tools)));
  assert.equal(fake.calls("generate_video_batch").length, batches);
  assert.equal(batches, 1);
  // The clips are as they were, each with its own address.
  const after = await h.call("GET", `/studio/render?project=${projectId}`, undefined, { Origin: EXTENSION });
  assert.deepEqual(after.json, render);
  // No token in any answer or log line — and no log line carries the query of the video route.
  assert.equal(h.logs.some((line) => line.includes("breakdown=") || line.includes("project=")), false);
  assert.equal(h.logs.some((line) => line.startsWith("POST /studio/render/stitch 200 ")) && h.logs.some((line) => line.startsWith("GET /studio/render/video 200 ")), true);
  assertNothingKept(h, "/studio/render/stitch");
});

test("brief 030, a stitch that cannot be made says why and keeps nothing: a clip that is refused or redirected away from https, a machine without ffmpeg, ffmpeg failing — the clips stay as they were, nothing is generated, and asking again tries again", async (t) => {
  const fake = await fakeHiggsfield(t);
  const cdn = cdnOf();
  let runner: FfmpegRunner = glue;
  let runs = 0;
  const h = await start(t, fake, {
    ffmpeg: (args) => {
      runs += 1;
      return runner(args);
    },
    mcp: { fetch: cdn.fetch },
    stitchLimits: { downloadTimeoutMs: 5, maxClipBytes: 200, maxFilmBytes: 300 },
  });
  await login(h);
  const { projectId, breakdownId } = await readyProject(h, fake);
  const body = { projectId, breakdownId };
  const started = await h.call("POST", "/studio/render", body, { Origin: EXTENSION });
  const urls = [`${CDN}/a.mp4?X-Signature=SIGNED-a`, `${CDN}/b.mp4?X-Signature=SIGNED-b`];
  const render = await endRender(h, fake, projectId, started.json, urls);
  const tools = fake.tools().length;
  const KEPT = "the clips are as they were: each can still be played and downloaded on its own";
  /** After a stitch that failed: no film is served, and the clips are what they were. */
  const nothingKept = async (what: string): Promise<void> => {
    assert.equal((await download(h, videoPath(projectId, breakdownId))).status, 409, what);
    assert.deepEqual((await h.call("GET", `/studio/render?project=${projectId}`, undefined, { Origin: EXTENSION })).json, render, what);
  };

  // The address of the second clip has expired: the CDN refuses it. Said with its episode — and without the signature of the address.
  cdn.files[urls[0]] = bytesOfText("<a>");
  cdn.files[urls[1]] = 403;
  const refused = await stitchOf(h, body);
  assert.equal(refused.status, 502);
  assert.deepEqual(refused.json, { error: `nothing was stitched — the clip of episode 2 could not be downloaded (higgsfield-mcp: GET ${CDN}/b.mp4 → HTTP 403); ${KEPT}`, episode: 2 });
  assert.equal(refused.text.includes("SIGNED"), false);
  await nothingKept("a refused clip");
  // It answers with a redirect to plain http somewhere else: not followed.
  cdn.files[urls[1]] = () => new Response(null, { status: 302, headers: { location: "http://elsewhere.invalid/b.mp4" } });
  const redirected = await stitchOf(h, body);
  assert.equal(redirected.status, 502);
  assert.match(redirected.json.error, /^nothing was stitched — the clip of episode 2 could not be downloaded \(.*a redirect that is not followed/);
  assert.equal(cdn.asked.some(({ url }) => url.startsWith("http://") || url.includes("elsewhere")), false);
  // It answers with nothing.
  cdn.files[urls[1]] = new Uint8Array(0);
  assert.match((await stitchOf(h, body)).json.error, /episode 2 could not be downloaded \(the download was empty\)/);
  await nothingKept("an empty clip");
  // It never answers (a firewall that is still deciding): the film is given up on after the time it is allowed, not waited for without end.
  cdn.files[urls[1]] = () => new Promise<Response>(() => {});
  const stalled = await stitchOf(h, body);
  assert.equal(stalled.status, 502);
  assert.deepEqual(stalled.json, { error: `nothing was stitched — the clip of episode 2 could not be downloaded (no answer within 0.005 s); ${KEPT}`, episode: 2 });
  // What comes back is not a video: a playlist, which ffmpeg would read and follow to other files and hosts; a web page; an MP4 cut short.
  // …or one that only begins with the four letters: a first box and nothing after, a first box and then a playlist, a first box said to be longer than the file, or of a size no such box has.
  const first = FTYP.toString("latin1");
  const notMp4s = [
    "#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:1.0,\nfile:///etc/passwd\n#EXT-X-ENDLIST\n",
    "ffconcat version 1.0\nfile /etc/passwd\n",
    "<!doctype html><title>Access denied</title>",
    "\0\0\0\u0010ftyp",
    first,
    `${first}#EXTM3U\n#EXTINF:1.0,\nfile:///etc/passwd\n`,
    `${first}\0\0\0\u0004free`,
    `\0\0\u0001\0ftypisom\0\0\0\0\0\0\0\u0008free`,
    `\0\0\0\u0011ftypisom\0\0\0\0!\0\0\0\u0008free`,
    `\0\0\0\u000cftypisom\0\0\0\u0008free\0\0\0\u0008free`,
  ];
  for (const notMp4 of notMp4s) {
    cdn.files[urls[1]] = Buffer.from(notMp4, "latin1");
    const refusedFile = await stitchOf(h, body);
    assert.equal(refusedFile.status, 502, notMp4.slice(0, 12));
    assert.deepEqual(refusedFile.json, { error: `nothing was stitched — the clip of episode 2 could not be downloaded (what was downloaded is not an MP4 file); ${KEPT}`, episode: 2 });
  }
  // It is larger than a stitch takes; or the clips together are larger than a film may be (the limits of this server: 200 and 300 bytes).
  cdn.files[urls[1]] = bytesOfText("x".repeat(200));
  assert.match((await stitchOf(h, body)).json.error, /episode 2 could not be downloaded \(it is 0 MB, and a stitch takes clips of at most 0 MB\)/);
  cdn.files[urls[0]] = bytesOfText("a".repeat(150));
  cdn.files[urls[1]] = bytesOfText("b".repeat(150));
  const tooMuch = await stitchOf(h, body);
  assert.equal(tooMuch.status, 502);
  assert.match(tooMuch.json.error, /episode 2 could not be downloaded \(with it the clips come to more than the 0 MB one film may hold\)/);
  await nothingKept("clips that are too large");
  assert.equal(runs, 0, "ffmpeg is run on none of it: not on half a film, not on a file that is no MP4, not on more than a film may hold");
  cdn.files[urls[0]] = bytesOfText("<a>");
  cdn.files[urls[1]] = bytesOfText("<b>");

  // This machine has no ffmpeg: a normal outcome, explained — 409, with the word the panel goes by.
  runner = async () => {
    throw new FfmpegMissingError();
  };
  const missing = await stitchOf(h, body);
  assert.equal(missing.status, 409);
  assert.deepEqual(missing.json, { error: `nothing was stitched — ${FFMPEG_MISSING_MESSAGE}; ${KEPT}`, code: STITCH_NEEDS_FFMPEG });
  assert.equal(STITCH_NEEDS_FFMPEG, "ffmpeg_missing");
  await nothingKept("no ffmpeg");
  // ffmpeg runs and fails, on the copy and on the re-encode; or writes nothing.
  runner = async () => {
    throw new FfmpegError(`ffmpeg exited with code 1: Invalid data found when processing input (${ACCESS})`);
  };
  const broken = await stitchOf(h, body);
  assert.equal(broken.status, 502);
  assert.equal(broken.json.error, `nothing was stitched — ffmpeg exited with code 1: Invalid data found when processing input ([redacted]); ${KEPT}`);
  await nothingKept("ffmpeg failed");
  runner = async (args) => writeFile(args[args.length - 1], new Uint8Array(0));
  assert.match((await stitchOf(h, body)).json.error, /^nothing was stitched — ffmpeg wrote an empty file/);
  await nothingKept("an empty film");

  // None of it was remembered: with ffmpeg there, the same request makes the film.
  runner = glue;
  const stitched = await stitchOf(h, body);
  assert.equal(stitched.status, 200, stitched.text);
  assert.deepEqual([stitched.json.status, stitched.json.bytes, stitched.json.clips, stitched.json.resumed], ["done", filmOf("<a>", "<b>").length, 2, undefined]);
  assert.equal((await download(h, videoPath(projectId, breakdownId))).text, filmOf("<a>", "<b>"));
  // Every attempt downloaded from the two addresses Higgsfield gave, and from nowhere else; Higgsfield itself heard nothing.
  assert.deepEqual([...new Set(cdn.asked.map(({ url }) => url))], urls);
  assert.equal(fake.tools().length, tools);
  assert.equal(fake.calls("generate_video_batch").length, 1);
  assertNothingKept(h, "a stitch that failed");
});

test("brief 030, one clip is its own film: a render with fewer than two clips that succeeded is not stitched, and nothing is downloaded for it", async (t) => {
  const fake = await fakeHiggsfield(t);
  const cdn = cdnOf();
  const h = await start(t, fake, { ffmpeg: glue, mcp: { fetch: cdn.fetch } });
  await login(h);
  const one = await readyProject(h, fake);
  const first = await h.call("POST", "/studio/render", one, { Origin: EXTENSION });
  const seen = await endRender(h, fake, one.projectId, first.json, [`${CDN}/only.mp4`, undefined]);
  assert.equal(seen.status, "done");
  const single = await stitchOf(h, one);
  assert.equal(single.status, 409);
  assert.deepEqual(single.json, { error: "nothing was stitched: only one clip succeeded — it is the whole film already, and can be downloaded as it is" });

  const none = await readyProject(h, fake);
  const second = await h.call("POST", "/studio/render", none, { Origin: EXTENSION });
  assert.equal((await endRender(h, fake, none.projectId, second.json, [undefined, undefined])).status, "failed");
  const failed = await stitchOf(h, none);
  assert.equal(failed.status, 409);
  assert.deepEqual(failed.json, { error: "nothing was stitched: no clip succeeded" });
  assert.deepEqual(cdn.asked, []);
  assert.equal((await download(h, videoPath(one.projectId, one.breakdownId))).status, 409);
});

test("brief 030, a new render discards the film of the one before — also one that was still being stitched — and a film goes with the login", async (t) => {
  const fake = await fakeHiggsfield(t);
  const cdn = cdnOf();
  let runner: FfmpegRunner = glue;
  const h = await start(t, fake, { ffmpeg: (args) => runner(args), mcp: { fetch: cdn.fetch } });
  await login(h);
  const { projectId, breakdownId } = await readyProject(h, fake);
  /** The clips of the project's render of `breakdown`, ended at addresses of their own; resolves once GET has seen them done. */
  const rendered = async (breakdown: string): Promise<void> => {
    const started = await h.call("POST", "/studio/render", { projectId, breakdownId: breakdown }, { Origin: EXTENSION });
    assert.equal(started.status, 201, started.text);
    const urls = [`${CDN}/${breakdown}-1.mp4`, `${CDN}/${breakdown}-2.mp4`];
    cdn.files[urls[0]] = bytesOfText(`<${breakdown}:1>`);
    cdn.files[urls[1]] = bytesOfText(`<${breakdown}:2>`);
    assert.equal((await endRender(h, fake, projectId, started.json, urls)).status, "done");
  };
  /** The project analysed again at Higgsfield: a breakdown with a new id, seen ready by this server. */
  const analysedAgain = async (id: string): Promise<void> => {
    fake.quirks.started = () => ({ breakdown: { id, status: "pending" } });
    assert.equal((await h.call("POST", "/studio/restart", {}, { Origin: EXTENSION })).json.breakdownId, id);
    fake.quirks.breakdown = { ...READY, id };
    assert.deepEqual((await h.call("GET", `/studio/status?project=${projectId}`)).json.breakdownId, id);
  };

  await rendered(breakdownId);
  assert.equal((await stitchOf(h, { projectId, breakdownId })).status, 200);
  assert.equal((await download(h, videoPath(projectId, breakdownId))).text, filmOf(`<${breakdownId}:1>`, `<${breakdownId}:2>`));

  // The breakdown is made again, and its clips: the film of the clips before is gone — not served, and not to be asked for.
  await analysedAgain("bd-second");
  // Until the new clips are started the old render, and its film, are what the server holds.
  assert.equal((await download(h, videoPath(projectId, breakdownId))).status, 200);
  await rendered("bd-second");
  const stale = await download(h, videoPath(projectId, breakdownId));
  assert.equal(stale.status, 409);
  assert.match(stale.text, /no stitched video is held for that breakdown/);
  assert.equal((await stitchOf(h, { projectId, breakdownId })).status, 409);
  assert.equal((await download(h, videoPath(projectId, "bd-second"))).status, 409, "the new clips are not stitched by being made");

  // A stitch of the second render is on its way — ffmpeg is running — when a third render takes its place: what it cut is not kept.
  let entered!: () => void;
  const running = new Promise<void>((resolve) => (entered = resolve));
  let finish!: () => void;
  const held = new Promise<void>((resolve) => (finish = resolve));
  runner = async (args) => {
    entered();
    await held;
    await glue(args);
  };
  const late = stitchOf(h, { projectId, breakdownId: "bd-second" });
  await running;
  await analysedAgain("bd-third");
  await rendered("bd-third");
  finish();
  const answered = await late;
  assert.equal(answered.status, 409);
  assert.deepEqual(answered.json, { error: "the clips changed while they were being stitched: nothing was kept — ask again for the clips there are now" });
  assert.equal((await download(h, videoPath(projectId, "bd-second"))).status, 409);
  assert.equal((await download(h, videoPath(projectId, "bd-third"))).status, 409);
  // The clips there are now are stitched when they are asked for.
  runner = glue;
  const third = await stitchOf(h, { projectId, breakdownId: "bd-third" });
  assert.equal(third.status, 200, third.text);
  assert.equal(third.json.videoUrl, `/studio/render/video?project=${projectId}&breakdown=bd-third`);
  assert.equal((await download(h, videoPath(projectId, "bd-third"))).text, filmOf("<bd-third:1>", "<bd-third:2>"));
  assert.equal(fake.calls("generate_video_batch").length, 3, "one batch per render, none for a stitch");

  // Logged out, and in again: the project, its clips and its film are the login's — gone with it.
  assert.equal((await h.call("POST", "/auth/logout", {})).status, 200);
  assert.equal((await download(h, videoPath(projectId, "bd-third"))).status, 401);
  await login(h);
  assert.equal((await download(h, videoPath(projectId, "bd-third"))).status, 404);
  assert.equal((await stitchOf(h, { projectId, breakdownId: "bd-third" })).status, 404);
  assertNothingKept(h, "a film and the render after it");
});

test("brief 030, two requests for the same film at once are one stitch: the second waits for the first and downloads nothing", async (t) => {
  const fake = await fakeHiggsfield(t);
  const cdn = cdnOf();
  let entered!: () => void;
  const running = new Promise<void>((resolve) => (entered = resolve));
  let finish!: () => void;
  const held = new Promise<void>((resolve) => (finish = resolve));
  let runs = 0;
  const h = await start(t, fake, {
    ffmpeg: async (args) => {
      runs += 1;
      entered();
      await held;
      await glue(args);
    },
    mcp: { fetch: cdn.fetch },
  });
  await login(h);
  const body = await readyProject(h, fake);
  const started = await h.call("POST", "/studio/render", body, { Origin: EXTENSION });
  const urls = [`${CDN}/x.mp4`, `${CDN}/y.mp4`];
  cdn.files[urls[0]] = bytesOfText("<x>");
  cdn.files[urls[1]] = bytesOfText("<y>");
  await endRender(h, fake, body.projectId, started.json, urls);

  const first = stitchOf(h, body);
  await running;
  const second = stitchOf(h, body);
  // Let the second request reach the server while the first is still inside ffmpeg.
  const video = await download(h, videoPath(body.projectId, body.breakdownId));
  assert.equal(video.status, 409, "nothing is served before the film exists");
  finish();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.status, 200, a.text);
  assert.deepEqual(b.json, a.json);
  assert.equal(runs, 1);
  assert.deepEqual(cdn.asked.map(({ url }) => url), urls);
  assert.equal((await download(h, videoPath(body.projectId, body.breakdownId))).text, filmOf("<x>", "<y>"));
});

test(`brief 030, the server keeps the last ${MAX_HELD_STUDIO_STITCHES} films: the one made longest ago goes, and is made again when it is asked for — without a new clip`, async (t) => {
  const fake = await fakeHiggsfield(t);
  const cdn = cdnOf();
  const h = await start(t, fake, { ffmpeg: glue, mcp: { fetch: cdn.fetch } });
  await login(h);
  assert.equal(MAX_HELD_STUDIO_STITCHES, 3);
  const projects: { projectId: string; breakdownId: string }[] = [];
  for (let n = 0; n <= MAX_HELD_STUDIO_STITCHES; n += 1) {
    const project = await readyProject(h, fake);
    const started = await h.call("POST", "/studio/render", project, { Origin: EXTENSION });
    const urls = [`${CDN}/${project.projectId}-1.mp4`, `${CDN}/${project.projectId}-2.mp4`];
    cdn.files[urls[0]] = bytesOfText(`<${project.projectId}:1>`);
    cdn.files[urls[1]] = bytesOfText(`<${project.projectId}:2>`);
    await endRender(h, fake, project.projectId, started.json, urls);
    assert.equal((await stitchOf(h, project)).status, 200);
    projects.push(project);
  }
  const held = async (): Promise<number[]> => Promise.all(projects.map(async (project) => (await download(h, videoPath(project.projectId, project.breakdownId))).status));
  assert.deepEqual(await held(), [409, 200, 200, 200]);
  // The first is asked for again: downloaded and stitched again — not generated again — and now the second is the oldest.
  const batches = fake.calls("generate_video_batch").length;
  const again = await stitchOf(h, projects[0]);
  assert.equal(again.status, 200, again.text);
  assert.equal(again.json.resumed, undefined);
  assert.deepEqual(await held(), [200, 409, 200, 200]);
  assert.equal(fake.calls("generate_video_batch").length, batches);
});

test("brief 030, with the real ffmpeg: two clips made here, served by the stand-in CDN, come back from /studio/render/video as one playable MP4 of both", async (t) => {
  if (!HAS_FFMPEG) {
    return t.skip("ffmpeg/ffprobe not installed");
  }
  const run = promisify(execFile);
  const dir = await mkdtemp(path.join(os.tmpdir(), "vivid-studio-stitch-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fake = await fakeHiggsfield(t);
  const cdn = cdnOf();
  const h = await start(t, fake, { mcp: { fetch: cdn.fetch } });
  await login(h);
  const body = await readyProject(h, fake);
  const started = await h.call("POST", "/studio/render", body, { Origin: EXTENSION });
  const urls: string[] = [];
  for (const color of ["red", "blue"]) {
    const file = path.join(dir, `${color}.mp4`);
    await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `color=c=${color}:s=160x120:r=10:d=1`, "-pix_fmt", "yuv420p", file]);
    urls.push(`${CDN}/${color}.mp4`);
    cdn.files[urls.at(-1) as string] = new Uint8Array(await readFile(file));
  }
  await endRender(h, fake, body.projectId, started.json, urls);
  const stitched = await stitchOf(h, body);
  assert.equal(stitched.status, 200, stitched.text);
  const film = await fetch(h.base + stitched.json.videoUrl, { headers: { Origin: EXTENSION } });
  assert.equal(film.headers.get("content-type"), "video/mp4");
  const bytes = new Uint8Array(await film.arrayBuffer());
  assert.equal(bytes.byteLength, stitched.json.bytes);
  const out = path.join(dir, "film.mp4");
  await writeFile(out, bytes);
  const probe = await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", out]);
  const seconds = Number(probe.stdout.trim());
  assert.ok(seconds > 1.8 && seconds < 2.3, `the film lasts ${seconds} s`);
});

test("brief 030, with the real ffmpeg: a clip that begins as an MP4 but cannot be read is no film of the others — ffmpeg left to itself skips it and exits 0", async (t) => {
  if (!HAS_FFMPEG) {
    return t.skip("ffmpeg/ffprobe not installed");
  }
  const run = promisify(execFile);
  const dir = await mkdtemp(path.join(os.tmpdir(), "vivid-studio-stitch-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fake = await fakeHiggsfield(t);
  const cdn = cdnOf();
  const h = await start(t, fake, { mcp: { fetch: cdn.fetch } });
  await login(h);
  const body = await readyProject(h, fake);
  const started = await h.call("POST", "/studio/render", body, { Origin: EXTENSION });
  const clips: Uint8Array[] = [];
  for (const color of ["red", "blue"]) {
    const file = path.join(dir, `${color}.mp4`);
    await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `color=c=${color}:s=160x120:r=10:d=1`, "-pix_fmt", "yuv420p", file]);
    clips.push(new Uint8Array(await readFile(file)));
  }
  const urls = [`${CDN}/red.mp4`, `${CDN}/blue.mp4`];
  cdn.files[urls[0]] = clips[0];
  // The second download stopped early: its first boxes are there (`ftyp`, the start of the next), the film itself is not.
  cdn.files[urls[1]] = clips[1].subarray(0, 64);
  await endRender(h, fake, body.projectId, started.json, urls);
  const cut = await stitchOf(h, body);
  assert.equal(cut.status, 502, `a film of one clip was answered as the film of two: ${cut.text}`);
  assert.match(cut.json.error, /^nothing was stitched — ffmpeg exited with code \d+: .*; the clips are as they were: each can still be played and downloaded on its own$/s);
  assert.match(cut.json.error, /Impossible to open 'clip-001\.mp4'/, "the clip is said by its place in the film");
  assert.equal(cut.text.includes(os.tmpdir()) || cut.text.includes("vivid-stitch-"), false, "no path of this machine in the answer");
  assert.equal((await download(h, videoPath(body.projectId, body.breakdownId))).status, 409);
  // Cut in the middle instead: the same.
  cdn.files[urls[1]] = clips[1].subarray(0, Math.floor(clips[1].byteLength / 2));
  assert.equal((await stitchOf(h, body)).status, 502);
  assert.equal((await download(h, videoPath(body.projectId, body.breakdownId))).status, 409);
  // Whole again: the film of both.
  cdn.files[urls[1]] = clips[1];
  const whole = await stitchOf(h, body);
  assert.equal(whole.status, 200, whole.text);
  assert.equal(whole.json.clips, 2);
});

test("brief 030, ffmpeg is told to stop at the first error, to open local files only and to read them as MP4 only — on the copy and on the re-encode", async (t) => {
  const fake = await fakeHiggsfield(t);
  const cdn = cdnOf();
  const ran: string[][] = [];
  const h = await start(t, fake, {
    mcp: { fetch: cdn.fetch },
    ffmpeg: async (args) => {
      ran.push(args);
      // The copy fails, as it does for clips that differ: the re-encode is held to the same.
      if (ran.length === 1) {
        throw new FfmpegError("ffmpeg exited with code 1");
      }
      return glue(args);
    },
  });
  await login(h);
  const body = await readyProject(h, fake);
  const started = await h.call("POST", "/studio/render", body, { Origin: EXTENSION });
  const urls = [`${CDN}/a.mp4`, `${CDN}/b.mp4`];
  cdn.files[urls[0]] = bytesOfText("<a>");
  cdn.files[urls[1]] = bytesOfText("<b>");
  await endRender(h, fake, body.projectId, started.json, urls);
  const stitched = await stitchOf(h, body);
  assert.equal(stitched.status, 200, stitched.text);
  assert.equal(ran.length, 2);
  for (const args of ran) {
    const input = args.indexOf("-i");
    assert.deepEqual(args.slice(0, 5), ["-xerror", "-protocol_whitelist", "file", "-format_whitelist", "concat,mov,mp4,m4a,3gp,3g2,mj2"]);
    assert.ok(input > 4, "the three come before the input they are about");
    assert.deepEqual(args.slice(5, input), ["-y", "-f", "concat", "-safe", "0"], "the rest is what stitchClips asks for, unchanged");
  }
  assert.deepEqual([ran[0].slice(-3, -1), ran[1].slice(-5, -1)], [["-c", "copy"], ["-c:v", "libx264", "-c:a", "aac"]]);
});

// ---- Brief 031: a failed clip, sent again with the prompt the owner corrected ----------------------
//
// `POST /studio/render/retry`. The fake's `generate_video` answers as the adapter's fixtures have the
// tool answer (`results[0].id`, `wait_args`); what the live tool says of a refused prompt is not
// known from a live answer. Nothing here reaches Higgsfield.

const retryOf = (h: Harness, body: Record<string, unknown>): Promise<Reply> => h.call("POST", "/studio/render/retry", body, { Origin: EXTENSION });
const THREE_EPISODES = [
  { key: "ep-1", ordinal: 1, title: "風起" },
  { key: "ep-2", ordinal: 2, title: "夜雨" },
  { key: "ep-3", ordinal: 3, title: "三" },
];

/** A render of three episodes that has ended — the first and the third at addresses the stand-in CDN serves (`<one>`, `<three>`), the second failed — as GET answers it. */
async function renderWithOneFailed(h: Harness, fake: Fake, cdn: ReturnType<typeof cdnOf>): Promise<{ projectId: string; breakdownId: string; render: any }> {
  const { projectId, breakdownId } = await readyProject(h, fake, { ...READY, episodes: THREE_EPISODES });
  const started = await h.call("POST", "/studio/render", { projectId, breakdownId }, { Origin: EXTENSION });
  assert.equal(started.status, 201, started.text);
  const urls = [`${CDN}/${projectId}-1.mp4`, undefined, `${CDN}/${projectId}-3.mp4`];
  cdn.files[urls[0] as string] = bytesOfText("<one>");
  cdn.files[urls[2] as string] = bytesOfText("<three>");
  const render = await endRender(h, fake, projectId, started.json, urls);
  assert.deepEqual(render.clips.map((clip: any) => clip.status), ["succeeded", "failed", "succeeded"]);
  return { projectId, breakdownId, render };
}

test("brief 031, retryPrompt: an edited prompt is plain text within the render's limit — line breaks made one kind, no white space around it, never cut to fit — or it is refused with the reason", () => {
  assert.deepEqual(retryPrompt("  夜雨，林撐著傘走過石橋。\r\n第二行\r第三行\n ", 2000), { prompt: "夜雨，林撐著傘走過石橋。\n第二行\n第三行" });
  // Markup is text like any other: it is kept as written — and whoever shows it puts it into a text field.
  assert.deepEqual(retryPrompt("<script>alert(1)</script> & <img src=x onerror=alert(1)>", 2000), { prompt: "<script>alert(1)</script> & <img src=x onerror=alert(1)>" });
  assert.deepEqual(retryPrompt("a\tb", 3), { prompt: "a\tb" });
  // The limit is the render's own, counted as the render counted it; a prompt over it is refused, not cut.
  assert.deepEqual(retryPrompt("x".repeat(40), 40), { prompt: "x".repeat(40) });
  assert.deepEqual(retryPrompt("x".repeat(41), 40), { error: "prompt is 41 characters, and this render takes at most 40: shorten it. Nothing was generated" });
  assert.deepEqual(retryPrompt(`  ${"x".repeat(40)}  `, 40), { prompt: "x".repeat(40) }, "what is trimmed away does not count");
  // Not a text, nothing to say, or not plain.
  for (const value of [undefined, null, 7, true, ["a"], { prompt: "a" }]) {
    assert.deepEqual(retryPrompt(value, 2000), { error: "prompt must be a string: the plain text to generate this clip from" }, JSON.stringify(value));
  }
  for (const value of ["", "   ", "\n\r\n\t "]) {
    assert.deepEqual(retryPrompt(value, 2000), { error: "prompt must not be empty: nothing was generated" }, JSON.stringify(value));
  }
  for (const value of ["a\u0000b", "a\u0007b", "a\u001bb[31m", "a\u007fb", "a\u000bb"]) {
    assert.deepEqual(retryPrompt(value, 2000), { error: "prompt must be plain text: it holds a control character. Nothing was generated" }, JSON.stringify(value));
  }
});

test("brief 031, POST /studio/render/retry: the prompt answered for a failed clip is the one it was sent with; the retry is ONE generate_video for that clip, with the edited prompt and the project's folder_id — no project, no apply, no batch, no other clip; it is polled to its end, and when it succeeds the others are as they were and the film is let go of", async (t) => {
  const fake = await fakeHiggsfield(t);
  const cdn = cdnOf();
  const h = await start(t, fake, { ffmpeg: glue, mcp: { fetch: cdn.fetch } });
  await login(h);
  const { projectId, breakdownId, render } = await renderWithOneFailed(h, fake, cdn);
  const body = { projectId, breakdownId };
  const poll = (): Promise<Reply> => h.call("GET", `/studio/render?project=${projectId}`, undefined, { Origin: EXTENSION });

  // The prompt the failed clip is answered with is, to the character, what the batch sent for it — and only that clip has one.
  const sent = fake.calls("generate_video_batch")[0].requests.map((request: any) => request.params);
  assert.equal(sent[1].prompt, `夜雨\n\n${CAST}`);
  assert.deepEqual(render.clips[1], { index: 1, jobId: "job-2", status: "failed", episode: 2, title: "夜雨", promptSource: "title", error: "the model gave up", prompt: sent[1].prompt, promptMax: STUDIO_PROMPT_FALLBACK_CHARS });
  assert.deepEqual(render.clips.map((clip: any) => "prompt" in clip), [false, true, false]);
  assert.equal(sent[1].folder_id, `folder-${projectId}`);

  // The film of the two clips that succeeded, as brief 030 makes it.
  const first = await stitchOf(h, body);
  assert.equal(first.status, 200, first.text);
  assert.equal((await download(h, videoPath(projectId, breakdownId))).text, filmOf("<one>", "<three>"));
  const downloads = cdn.asked.length;

  // Refused, and Higgsfield hears nothing: what is not the caller's to say, what is missing, a clip that is not there, a clip that succeeded, a prompt that is no prompt.
  const tools = fake.tools().length;
  const good = { ...body, index: 1, prompt: "夜雨，林撐著傘走過石橋。" };
  for (const field of ["model", "folder_id", "folderId", "url", "videoUrl", "clips", "confirm", "durationSec", "providerOptions", "jobId"]) {
    const res = await retryOf(h, { ...good, [field]: "x" });
    assert.equal(res.status, 400, field);
    assert.deepEqual(res.json, { error: `the body has no field ${JSON.stringify(field)}: it takes projectId, breakdownId, index and prompt — the model, the folder and the other clips are not the caller's to name` });
  }
  for (const missing of ["", undefined, 7]) {
    assert.equal((await retryOf(h, { ...good, breakdownId: missing })).status, 400, JSON.stringify(missing));
  }
  for (const index of [undefined, "1", 1.5, -1, null, [1]]) {
    assert.equal((await retryOf(h, { ...good, index })).status, 400, JSON.stringify(index));
  }
  assert.equal((await retryOf(h, { ...good, projectId: undefined })).status, 400);
  assert.equal((await retryOf(h, { ...good, projectId: "proj-9" })).status, 404);
  for (const other of ["bd-9", `${breakdownId} `, "latest"]) {
    assert.equal((await retryOf(h, { ...good, breakdownId: other })).status, 409, other);
  }
  const unknown = await retryOf(h, { ...good, index: 7 });
  assert.equal(unknown.status, 404);
  assert.deepEqual(unknown.json, { error: "nothing was generated: the render has no clip 7" });
  for (const index of [0, 2]) {
    const done = await retryOf(h, { ...good, index });
    assert.equal(done.status, 409, String(index));
    assert.deepEqual(done.json, { error: `nothing was generated: the clip of episode ${index + 1} succeeded — only a clip that failed is sent again` });
  }
  for (const [prompt, said] of [[7, /must be a string/], [undefined, /must be a string/], ["", /must not be empty/], [" \n ", /must not be empty/], ["a\u0000b", /plain text/], ["x".repeat(STUDIO_PROMPT_FALLBACK_CHARS + 1), /is 2001 characters, and this render takes at most 2000/]] as const) {
    const res = await retryOf(h, { ...good, prompt });
    assert.equal(res.status, 400, JSON.stringify(prompt)?.slice(0, 20));
    assert.match(res.json.error, said);
  }
  assert.equal(fake.tools().length, tools, "no tool was called for a request that was refused");
  assert.deepEqual((await poll()).json, render, "and the clips are as they were");

  // The retry: the owner's words — markup and all, as text — trimmed, its line breaks made one kind.
  const edited = "夜雨，林撐著傘走過石橋。\n<img src=x onerror=alert(1)>";
  const retried = await retryOf(h, { ...body, index: 1, prompt: `  夜雨，林撐著傘走過石橋。\r\n<img src=x onerror=alert(1)>  ` });
  assert.equal(retried.status, 201, retried.text);
  assert.match(retried.headers.get("content-type") ?? "", /^application\/json/);
  // ONE tool call, and it is generate_video: the model, the length and the format of the render's batch, the edited prompt, the project's own folder.
  assert.deepEqual(fake.tools().slice(tools + 0), ["generate_video"]);
  assert.deepEqual(fake.calls("generate_video"), [{ params: { model: "auto", prompt: edited, duration: 5, aspect_ratio: "16:9", folder_id: `folder-${projectId}` } }]);
  // The clip is queued under its new job and marked as the owner's edit; the others are untouched — the same jobs, the same addresses.
  assert.deepEqual(retried.json.clips[1], { index: 1, jobId: "job-4", status: "queued", episode: 2, title: "夜雨", promptSource: "title", edited: true });
  assert.deepEqual([retried.json.clips[0], retried.json.clips[2]], [render.clips[0], render.clips[2]]);
  assert.equal(retried.json.status, "running");
  assert.equal(retried.text.includes("onerror"), false, "a clip that is being made is answered without its prompt");

  // While it is being made: not sent a second time, whoever asks — and the film is still the film of the clips there are.
  const again = await retryOf(h, { ...body, index: 1, prompt: "another" });
  assert.equal(again.status, 409);
  assert.deepEqual(again.json, { error: "nothing was generated: the clip of episode 2 is still being made — only a clip that failed is sent again" });
  assert.equal(fake.calls("generate_video").length, 1);
  assert.deepEqual((await stitchOf(h, body)).json, { ...first.json, resumed: true });
  assert.equal((await download(h, videoPath(projectId, breakdownId))).status, 200);

  // GET asks about it with jobs_wait — the new job, and no clip that had ended — until it has ended.
  const waits = fake.calls("jobs_wait").length;
  fake.quirks.jobs["job-4"] = { status: "visuals" };
  let seen = await poll();
  assert.deepEqual(seen.json.clips.map((clip: any) => [clip.jobId, clip.status]), [["job-1", "succeeded"], ["job-4", "running"], ["job-3", "succeeded"]]);
  assert.deepEqual(fake.calls("jobs_wait").slice(waits), [{ jobs: [{ index: 0, job_id: "job-4" }], timeout_seconds: 0 }]);
  assert.equal((await download(h, videoPath(projectId, breakdownId))).status, 200, "a clip on its way changes no film");
  const retriedUrl = `${CDN}/${projectId}-2-again.mp4?sig=two`;
  cdn.files[retriedUrl] = bytesOfText("<two, again>");
  fake.quirks.jobs["job-4"] = { status: "completed", result_url: retriedUrl };
  seen = await poll();
  assert.equal(seen.status, 200, seen.text);
  // It succeeded: an https address of its own, shown like any other clip — and the other two exactly as they were.
  assert.deepEqual(seen.json.clips[1], { index: 1, jobId: "job-4", status: "succeeded", episode: 2, title: "夜雨", promptSource: "title", url: retriedUrl, edited: true });
  assert.deepEqual([seen.json.clips[0], seen.json.clips[2]], [render.clips[0], render.clips[2]]);
  assert.equal(seen.json.status, "done");

  // The film was of two clips; there are three now. It is let go of — not served, not answered as held — and made again only when asked.
  const stale = await download(h, videoPath(projectId, breakdownId));
  assert.equal(stale.status, 409);
  assert.match(stale.text, /no stitched video is held for that breakdown/);
  assert.equal(cdn.asked.length, downloads, "nothing was downloaded by the retry or by letting go of the film");
  const second = await stitchOf(h, body);
  assert.equal(second.status, 200, second.text);
  assert.deepEqual(second.json, { status: "done", videoUrl: videoPath(projectId, breakdownId), bytes: filmOf("<one>", "<two, again>", "<three>").length, clips: 3 });
  assert.equal("resumed" in second.json, false, "a new film, not the one of before");
  assert.equal((await download(h, videoPath(projectId, breakdownId))).text, filmOf("<one>", "<two, again>", "<three>"));
  assert.deepEqual(cdn.asked.slice(downloads).map(({ url }) => url), [`${CDN}/${projectId}-1.mp4`, retriedUrl, `${CDN}/${projectId}-3.mp4`]);

  // A retry that is done is not repeated: the clip succeeded, and is not sent again.
  assert.equal((await retryOf(h, { ...body, index: 1, prompt: edited })).status, 409);
  // Counted over all of it: one project, one batch, one generate_video — and nothing was ever applied or previewed.
  assert.equal(fake.calls("generate_video").length, 1);
  assert.equal(fake.calls("generate_video_batch").length, 1);
  assert.equal(fake.calls("create_project").length, 1);
  assert.deepEqual(fake.tools().filter((tool) => tool.startsWith("update_project_script:apply") || tool === "get_project_script:apply_preview" || tool === "list_projects"), []);
  // The route takes POST and no other; no log line carries a prompt, an id or a token.
  const wrong = await h.call("GET", "/studio/render/retry");
  assert.equal(wrong.status, 405);
  assert.equal(wrong.headers.get("allow"), "POST,OPTIONS");
  assert.equal(h.logs.some((line) => line.includes("石橋") || line.includes("onerror") || line.includes("Characters:")), false);
  assert.equal(h.logs.some((line) => line.startsWith("POST /studio/render/retry 201 ")), true);
  assertNothingKept(h, "/studio/render/retry");
});

test("brief 031, a retry that fails keeps the edited prompt and says why — refused by Higgsfield at once, failed while it was made, or a call that got no answer — so it can be corrected again; the film of the other clips stays", async (t) => {
  const fake = await fakeHiggsfield(t);
  const cdn = cdnOf();
  const h = await start(t, fake, { ffmpeg: glue, mcp: { fetch: cdn.fetch } });
  await login(h);
  const { projectId, breakdownId, render } = await renderWithOneFailed(h, fake, cdn);
  const body = { projectId, breakdownId };
  const poll = (): Promise<Reply> => h.call("GET", `/studio/render?project=${projectId}`, undefined, { Origin: EXTENSION });
  const film = await stitchOf(h, body);
  assert.equal(film.status, 200, film.text);
  const downloads = cdn.asked.length;
  /** The film of before is still the one held: answered as held, served, and nothing downloaded for it. */
  const filmStays = async (what: string): Promise<void> => {
    assert.deepEqual((await stitchOf(h, body)).json, { ...film.json, resumed: true }, what);
    assert.equal((await download(h, videoPath(projectId, breakdownId))).text, filmOf("<one>", "<three>"), what);
    assert.equal(cdn.asked.length, downloads, what);
  };

  // 1. Higgsfield refuses the prompt at once (and, carelessly, quotes the credential): 200 — the clip is still failed, with the new reason and the edit.
  fake.quirks.refuse.generate_video = "this prompt is not allowed";
  const refused = await retryOf(h, { ...body, index: 1, prompt: "第一次修改" });
  assert.equal(refused.status, 200, refused.text);
  assert.deepEqual(refused.json.clips[1], { index: 1, jobId: "", status: "failed", episode: 2, title: "夜雨", promptSource: "title", error: "this prompt is not allowed (called with Bearer [redacted])", prompt: "第一次修改", promptMax: 2000, edited: true });
  assert.deepEqual([refused.json.clips[0], refused.json.clips[2]], [render.clips[0], render.clips[2]]);
  assert.equal(refused.json.status, "done");
  assert.deepEqual((await poll()).json, refused.json, "a clip Higgsfield gave no job for is not asked about");
  await filmStays("after a refusal");

  // 2. Corrected again: taken this time — and rejected while it is made. Failed, with Higgsfield's reason and the second edit.
  delete fake.quirks.refuse.generate_video;
  const taken = await retryOf(h, { ...body, index: 1, prompt: "第二次修改" });
  assert.equal(taken.status, 201, taken.text);
  const { jobId } = taken.json.clips[1];
  fake.quirks.jobs[jobId] = { status: "nsfw" };
  const rejected = await poll();
  assert.deepEqual(rejected.json.clips[1], { index: 1, jobId, status: "failed", episode: 2, title: "夜雨", promptSource: "title", error: "rejected by Higgsfield's content moderation (nsfw)", prompt: "第二次修改", promptMax: 2000, edited: true });
  assert.equal(rejected.json.status, "done");
  await filmStays("after a retry that failed at Higgsfield");

  // 3. The call gets no answer that can be read (a gateway in the way): 502, said as unknown — once, not tried again by itself — and the edit is kept.
  fake.quirks.generateStatuses = [502];
  const calls = fake.calls("generate_video").length;
  const lost = await retryOf(h, { ...body, index: 1, prompt: "第三次修改" });
  assert.equal(lost.status, 502, lost.text);
  assert.match(lost.json.error, /^the clip of episode 2 could not be sent again: /);
  assert.equal(fake.calls("generate_video").length, calls + 1, "one call: a generation is never repeated on its own");
  const after = await poll();
  assert.deepEqual(after.json.clips[1], { index: 1, jobId: "", status: "failed", episode: 2, title: "夜雨", promptSource: "title", error: lost.json.error, prompt: "第三次修改", promptMax: 2000, edited: true });
  await filmStays("after a call that was lost");

  // 4. And once more: it can always be corrected again — this time it is made.
  const fourth = await retryOf(h, { ...body, index: 1, prompt: "第四次修改" });
  assert.equal(fourth.status, 201, fourth.text);
  const url = `${CDN}/${projectId}-2-fourth.mp4`;
  cdn.files[url] = bytesOfText("<two>");
  fake.quirks.jobs[fourth.json.clips[1].jobId] = { status: "completed", result_url: url };
  assert.deepEqual((await poll()).json.clips.map((clip: any) => clip.status), ["succeeded", "succeeded", "succeeded"]);
  // Every press was one generate_video, with that press's words; the first and the third clip were never sent again.
  assert.deepEqual(fake.calls("generate_video").map((args) => [args.params.prompt, args.params.folder_id]), ["第一次修改", "第二次修改", "第三次修改", "第四次修改"].map((prompt) => [prompt, `folder-${projectId}`]));
  assert.equal(fake.calls("generate_video_batch").length, 1);
  assert.equal(fake.calls("create_project").length, 1);
  assertNothingKept(h, "a retry that fails");
});

test("brief 031, one press is one generation: a second retry of a clip whose retry is on its way is refused, another failed clip is sent on its own, a stitch overtaken by a retry that succeeded keeps nothing — and a retry outlived by its login writes nothing", async (t) => {
  const fake = await fakeHiggsfield(t);
  const cdn = cdnOf();
  const h = await start(t, fake, { ffmpeg: glue, mcp: { fetch: cdn.fetch } });
  await login(h);
  // Four episodes: the first and the last succeed, the two in the middle fail.
  const episodes = [...THREE_EPISODES, { key: "ep-4", ordinal: 4, title: "四" }];
  const { projectId, breakdownId } = await readyProject(h, fake, { ...READY, episodes });
  const body = { projectId, breakdownId };
  const started = await h.call("POST", "/studio/render", body, { Origin: EXTENSION });
  const urls = [`${CDN}/a.mp4`, undefined, undefined, `${CDN}/d.mp4`];
  cdn.files[urls[0] as string] = bytesOfText("<a>");
  cdn.files[urls[3] as string] = bytesOfText("<d>");
  await endRender(h, fake, projectId, started.json, urls);
  const poll = (): Promise<Reply> => h.call("GET", `/studio/render?project=${projectId}`, undefined, { Origin: EXTENSION });

  // generate_video is slow to answer: the first retry of clip 1 is on its way…
  let release!: () => void;
  let gate = new Promise<void>((resolve) => (release = resolve));
  fake.quirks.duringGenerate = () => gate;
  const arrived = async (count: number): Promise<void> => {
    while (fake.calls("generate_video").length < count) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  const one = retryOf(h, { ...body, index: 1, prompt: "二，改過" });
  await arrived(1);
  // …when the same clip is asked for again — a double press, a second panel: refused, nothing sent.
  const twice = await retryOf(h, { ...body, index: 1, prompt: "二，改過" });
  assert.equal(twice.status, 409);
  assert.deepEqual(twice.json, { error: "nothing was generated a second time: the clip of episode 2 is already being sent again" });
  // Another failed clip is another matter: sent on its own while the first is still on its way.
  const other = retryOf(h, { ...body, index: 2, prompt: "三，改過" });
  await arrived(2);
  release();
  const [a, b] = await Promise.all([one, other]);
  assert.deepEqual([a.status, b.status], [201, 201], a.text + b.text);
  assert.deepEqual(fake.calls("generate_video").map((args) => args.params.prompt), ["二，改過", "三，改過"]);
  fake.quirks.duringGenerate = undefined;
  const jobOf = (reply: Reply, index: number): string => reply.json.clips[index].jobId;
  assert.notEqual(jobOf(b, 1), jobOf(b, 2));

  // A stitch of the two clips that succeeded is downloading when the retry of clip 1 succeeds: a film without that clip is not kept as the film.
  let entered!: () => void;
  const downloading = new Promise<void>((resolve) => (entered = resolve));
  let finish!: () => void;
  const heldBack = new Promise<void>((resolve) => (finish = resolve));
  cdn.files[urls[0] as string] = async () => {
    entered();
    await heldBack;
    return new Response(bytesOfText("<a>"));
  };
  // (Both retries must have ended for a stitch to start: clip 2 fails again, clip 1 is still being made — so it cannot start yet.)
  fake.quirks.jobs[jobOf(b, 2)] = { status: "failed", error: "the model gave up again" };
  await poll();
  assert.equal((await stitchOf(h, body)).status, 409, "a clip is still being made");
  // Clip 1 ends at an address that is not shown: failed as the panel sees it, so the stitch may start — of <a> and <d>.
  fake.quirks.jobs[jobOf(b, 1)] = { status: "completed", result_url: `http://${new URL(fake.mcp.base).host}/clips/1.mp4` };
  const unshown = await poll();
  assert.deepEqual(unshown.json.clips[1].status, "failed");
  assert.equal(unshown.json.clips[1].prompt, "二，改過", "finished where it cannot be shown: failed, with its prompt — it may be sent again");
  const late = stitchOf(h, body);
  await downloading;
  const third = await retryOf(h, { ...body, index: 1, prompt: "二，再改" });
  assert.equal(third.status, 201, third.text);
  const good = `${CDN}/b.mp4`;
  cdn.files[good] = bytesOfText("<b>");
  fake.quirks.jobs[jobOf(third, 1)] = { status: "completed", result_url: good };
  assert.deepEqual((await poll()).json.clips.map((clip: any) => clip.status), ["succeeded", "succeeded", "failed", "succeeded"]);
  finish();
  const overtaken = await late;
  assert.equal(overtaken.status, 409);
  assert.deepEqual(overtaken.json, { error: "the clips changed while they were being stitched: nothing was kept — ask again for the clips there are now" });
  assert.equal((await download(h, videoPath(projectId, breakdownId))).status, 409);
  // Asked again: the film of the three clips there are now.
  cdn.files[urls[0] as string] = bytesOfText("<a>");
  const film = await stitchOf(h, body);
  assert.equal(film.status, 200, film.text);
  assert.equal(film.json.clips, 3);
  assert.equal((await download(h, videoPath(projectId, breakdownId))).text, filmOf("<a>", "<b>", "<d>"));

  // The login ends while a retry is on its way: whatever Higgsfield answers, nothing is written — the clips went with the login.
  gate = new Promise<void>((resolve) => (release = resolve));
  fake.quirks.duringGenerate = () => gate;
  const sentBefore = fake.calls("generate_video").length;
  const orphan = retryOf(h, { ...body, index: 2, prompt: "三，再改" });
  await arrived(sentBefore + 1);
  assert.equal((await h.call("POST", "/auth/logout", {})).status, 200);
  release();
  const ended = await orphan;
  assert.equal(ended.status, 409, ended.text);
  assert.deepEqual(ended.json, { error: "the Higgsfield login or the clips changed on the way: the clip that was sent is not shown here — look in the project's folder at Higgsfield before sending it again" });
  await login(h);
  assert.equal((await poll()).status, 404);
  assert.equal((await retryOf(h, { ...body, index: 2, prompt: "三" })).status, 404);
  assert.equal(fake.calls("generate_video").length, sentBefore + 1);
  assert.equal(fake.calls("generate_video_batch").length, 1);
  assert.equal(fake.calls("create_project").length, 1);
  assertNothingKept(h, "retries side by side");
});

test("brief 031, the limit and the folder are the render's own: an edit is held to the account's prompt limit as the render read it, an episode no prompt could be made for can be given one, and a loaded project's retry goes to the folder its render went to", async (t) => {
  const fake = await fakeHiggsfield(t);
  const h = await start(t, fake, { modelListTtlMs: 0 });
  await login(h);
  // The account's list gives `auto` a limit of 60: the render's prompts were written to it, and so is an edit — also after the list has changed.
  fake.quirks.models = [{ id: "auto", type: "video", parameters: [{ name: "prompt", max: 60 }] }];
  const episodes = [{ key: "ep-1", ordinal: 1, title: "風起" }, { key: "ep-2", ordinal: 2, title: "" }];
  const { projectId, breakdownId } = await readyProject(h, fake, { ...READY, episodes });
  const body = { projectId, breakdownId };
  const started = await h.call("POST", "/studio/render", body, { Origin: EXTENSION });
  assert.equal(started.status, 201, started.text);
  // The second episode has neither a title nor a text: nothing was made up for it, so it failed without a job — and its prompt is empty.
  assert.deepEqual(started.json.clips[1], {
    index: 1, jobId: "", status: "failed", episode: 2, title: "",
    error: "not generated: Higgsfield's breakdown gives this episode neither a title nor a text, and no prompt is made up for it",
    prompt: "", promptMax: 60,
  });
  fake.quirks.models = [{ id: "auto", type: "video", parameters: [{ name: "prompt", max: 5000 }] }];
  const long = await retryOf(h, { ...body, index: 1, prompt: "雨".repeat(61) });
  assert.equal(long.status, 400);
  assert.deepEqual(long.json, { error: "prompt is 61 characters, and this render takes at most 60: shorten it. Nothing was generated" });
  assert.equal(fake.calls("generate_video").length, 0);
  // The owner writes one — theirs, exactly 60 characters: sent as it is, into the project's folder.
  const written = await retryOf(h, { ...body, index: 1, prompt: "雨".repeat(60) });
  assert.equal(written.status, 201, written.text);
  assert.deepEqual(fake.calls("generate_video"), [{ params: { model: "auto", prompt: "雨".repeat(60), duration: 5, aspect_ratio: "16:9", folder_id: `folder-${projectId}` } }]);
  const { jobId: writtenJob } = written.json.clips[1];
  assert.match(writtenJob, /^job-\d+$/);
  assert.deepEqual(written.json.clips[1], { index: 1, jobId: writtenJob, status: "queued", episode: 2, title: "", edited: true });
  assert.equal(written.json.clips[0].jobId, started.json.clips[0].jobId, "the clip that was already started is not started again");

  // A project that was loaded (brief 029): its render went to the folder the picker read — and so does the retry. No folder is made up.
  const loaded = await forgottenProject(t, fake);
  const adopted = await loaded.h.call("POST", "/studio/adopt", { projectId: loaded.projectId, studioUrl: STUDIO_ADDRESS, defaultFolderId: "folder-from-the-list" }, { Origin: EXTENSION });
  assert.equal(adopted.status, 200, adopted.text);
  assert.equal((await loaded.h.call("GET", `/studio/status?project=${loaded.projectId}`)).json.status, "ready");
  const target = { projectId: loaded.projectId, breakdownId: adopted.json.breakdownId };
  const batchesBefore = fake.calls("generate_video_batch").length;
  const rendered = await loaded.h.call("POST", "/studio/render", target, { Origin: EXTENSION });
  assert.equal(rendered.status, 201, rendered.text);
  assert.equal(fake.calls("generate_video_batch").at(-1).requests[0].params.folder_id, "folder-from-the-list");
  fake.quirks.jobs[rendered.json.clips[0].jobId] = { status: "failed", error: "the model gave up" };
  assert.equal((await loaded.h.call("GET", `/studio/render?project=${loaded.projectId}`)).json.clips[0].status, "failed");
  const projects = fake.calls("create_project").length;
  const retried = await retryOf(loaded.h, { ...target, index: 0, prompt: "風起，改過" });
  assert.equal(retried.status, 201, retried.text);
  assert.deepEqual(fake.calls("generate_video").at(-1), { params: { model: "auto", prompt: "風起，改過", duration: 5, aspect_ratio: "16:9", folder_id: "folder-from-the-list" } });
  assert.equal(fake.calls("create_project").length, projects, "no project is made for a retry");
  assert.equal(fake.calls("generate_video_batch").length, batchesBefore + 1, "and no second batch");
  assert.deepEqual(fake.tools().filter((tool) => tool === "update_project_script:apply"), []);
  assertNothingKept(h, "the limit and the folder of a retry");
  assertNothingKept(loaded.h, "a loaded project's retry");
});

test("brief 027, nothing in this file tried to leave this machine", () => {
  assert.deepEqual(LEFT_THE_MACHINE, []);
});
