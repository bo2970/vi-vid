import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import type { TestContext } from "node:test";

import { HIGGSFIELD_MCP_MAX_SCRIPT_CHARS } from "../../../packages/providers/src/higgsfield-mcp.ts";
import { isLoopbackUrl } from "../src/llm.ts";
import { NEED_LOGIN, STUDIO_PENDING, createServer } from "../src/server.ts";
import type { ServerOptions } from "../src/server.ts";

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
    preview: { apply_preview: { characters: [{ name: "林" }, { name: "Mei" }], episodes: [{ key: "ep-1", title: "風起", scenes: 2 }] } },
  };
  /** Project id by idempotency key: the same key is the same project, as the tool promises. */
  const byKey = new Map<string, string>();
  const scripts = new Map<string, string>();
  let logins = 0;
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
        return answer({ project_id: args.project_id, script: { length: scripts.get(args.project_id)?.length ?? 0 }, ...(quirks.breakdown ? { breakdown: { id: breakdownId, ...quirks.breakdown } } : {}), links: quirks.links ?? {} });
      }
      if (args.view === "apply_preview") {
        // As the live tool may: the whole script comes back with it.
        return answer({ script: { content: scripts.get(args.project_id) ?? "" }, ...quirks.preview });
      }
      return answer({ script: { length: scripts.get(args.project_id)?.length ?? 0 }, ...(quirks.breakdown ? { breakdown: { id: breakdownId, ...quirks.breakdown } } : {}), links: quirks.links ?? {} });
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
    { project_id: "11111111-1111-4111-8111-111111111111", name: "Shelly and Samantha", studio_url: "https://higgsfield.ai/studio/project/one" },
    { project_id: "22222222-2222-4222-8222-222222222222", name: "Another chapter" },
  ];
  const list = await h.call("GET", "/studio/projects");
  assert.equal(list.status, 200, list.text);
  assert.deepEqual(list.json, { projects: [
    { projectId: "11111111-1111-4111-8111-111111111111", name: "Shelly and Samantha", studioUrl: "https://higgsfield.ai/studio/project/one" },
    { projectId: "22222222-2222-4222-8222-222222222222", name: "Another chapter", studioUrl: "https://higgsfield.ai/studio/project/22222222-2222-4222-8222-222222222222" },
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

test("brief 027, nothing in this file tried to leave this machine", () => {
  assert.deepEqual(LEFT_THE_MACHINE, []);
});
