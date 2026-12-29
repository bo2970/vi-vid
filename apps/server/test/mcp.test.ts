import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import type { TestContext } from "node:test";

import { isLoopbackUrl } from "../src/llm.ts";
import { MCP_CLIENT_INFO, MCP_PROTOCOL_VERSION, McpError, listMcpTools } from "../src/mcp.ts";
import { createServer } from "../src/server.ts";

// Hermetic by construction: in this file a request that would leave this machine fails before
// it is made. (This process runs this file only; the code under test picks `fetch` up when it is called.)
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
const TOKEN = "at-SECRET-mcp-7c21e9";
const REFRESHED = "at-SECRET-mcp-refreshed-55d0";

/** What a server might really send: nested schemas, fields this client has never heard of, text in two scripts. */
const TOOLS = [
  {
    name: "generate_video",
    title: "Generate video",
    description: "Text → video. 文字轉影片。",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", minLength: 1 },
        model: { enum: ["wan-3.0", "kling-3.0"], default: "wan-3.0" },
        duration: { type: "integer", minimum: 2, maximum: 30 },
        options: { type: "object", properties: { seed: { type: ["integer", "null"] } }, additionalProperties: false },
      },
      required: ["prompt"],
      $schema: "http://json-schema.org/draft-07/schema#",
    },
    outputSchema: { type: "object", properties: { job_id: { type: "string" } } },
    annotations: { readOnlyHint: false, openWorldHint: true },
    _meta: { "higgsfield/credits": 12.5, order: [3, 1, 2] },
    somethingNew: null,
  },
  { name: "get_job", description: "", inputSchema: { type: "object", properties: { job_id: { type: "string" } }, required: ["job_id"] } },
];
const MORE_TOOLS = [{ name: "list_models", inputSchema: { type: "object" } }];
const INIT = {
  protocolVersion: "2025-03-26",
  capabilities: { tools: { listChanged: true }, logging: {} },
  serverInfo: { name: "higgsfield-mcp", version: "9.9.9" },
  instructions: "Use generate_video, then poll get_job.",
};

interface Seen {
  method: string;
  headers: http.IncomingHttpHeaders;
  body: any;
}

type Handler = (seen: Seen, res: http.ServerResponse) => void;

function json(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "Content-Type": "application/json", ...headers }).end(JSON.stringify(body));
}

/** A streamable-HTTP MCP server on loopback: `initialize` as JSON with a session, `tools/list` as an event stream in two pages. */
const wellBehaved: Handler = (seen, res) => {
  if (seen.method === "DELETE") {
    return void res.writeHead(405).end();
  }
  const { id, method, params } = seen.body;
  if (method === "initialize") {
    return json(res, 200, { jsonrpc: "2.0", id, result: INIT }, { "Mcp-Session-Id": "session-abc" });
  }
  if (method === "notifications/initialized") {
    return void res.writeHead(202).end();
  }
  if (method === "tools/list") {
    const page = params?.cursor === "page-2" ? { tools: MORE_TOOLS } : { tools: TOOLS, nextCursor: "page-2" };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    // A notification and a request of the server's own come first; CRLF line ends; the data in two lines.
    res.write(`event: message\r\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info", data: "listing" } })}\r\n\r\n`);
    res.write(`: a comment\r\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 99, method: "ping" })}\r\n\r\n`);
    const [head, tail] = JSON.stringify({ jsonrpc: "2.0", id, result: page }).split(/(?<="tools":)/);
    res.write(`id: e1\r\nevent: message\r\ndata: ${head}\r`);
    res.write(`\ndata: ${tail}\r\n\r\n`);
    return; // the stream is left open: a server need not close it after the response
  }
  json(res, 200, { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
};

async function fakeMcp(t: TestContext, handler: Handler = wellBehaved) {
  const requests: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const seen: Seen = { method: req.method ?? "", headers: req.headers, body: text === "" ? undefined : JSON.parse(text) };
      assert.equal(req.url, "/mcp");
      requests.push(seen);
      handler(seen, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, requests, posts: () => requests.filter((request) => request.method === "POST") };
}

test("listMcpTools: initialize, notifications/initialized, tools/list — JSON-RPC 2.0 over POST, the bearer token on every request", async (t) => {
  const mcp = await fakeMcp(t);
  const list = await listMcpTools(TOKEN, { url: mcp.url });

  // What went out, in order.
  assert.deepEqual(
    mcp.posts().map((request) => request.body),
    [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: MCP_CLIENT_INFO } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/list", params: { cursor: "page-2" } },
    ],
  );
  assert.equal(MCP_PROTOCOL_VERSION, "2025-06-18");
  assert.deepEqual(MCP_CLIENT_INFO, { name: "vivid", version: "0.0.0" });
  for (const request of mcp.requests) {
    assert.equal(request.headers.authorization, `Bearer ${TOKEN}`, "the token goes in the Authorization header");
  }
  for (const request of mcp.posts()) {
    assert.equal(request.headers["content-type"], "application/json");
    assert.equal(request.headers.accept, "application/json, text/event-stream");
  }
  // The session and the revision the server chose ride along from the second request on — not on the first.
  const [first, ...later] = mcp.posts();
  assert.equal(first.headers["mcp-session-id"], undefined);
  assert.equal(first.headers["mcp-protocol-version"], undefined);
  for (const request of later) {
    assert.equal(request.headers["mcp-session-id"], "session-abc");
    assert.equal(request.headers["mcp-protocol-version"], "2025-03-26");
  }
  // The session is ended afterwards; a server that answers 405 to that is no problem.
  const last = mcp.requests[mcp.requests.length - 1];
  assert.equal(last.method, "DELETE");
  assert.equal(last.headers["mcp-session-id"], "session-abc");
  assert.equal(mcp.requests.length, 5);
  // Nothing was called: listing is all this does.
  assert.equal(mcp.posts().some((request) => request.body.method === "tools/call"), false);

  // What came back: the tools of both pages exactly as sent, and the initialize result as sent.
  assert.deepEqual(list, { initialize: INIT, tools: [...TOOLS, ...MORE_TOOLS] });
  assert.equal(JSON.stringify(list.tools), JSON.stringify([...TOOLS, ...MORE_TOOLS]), "unchanged: same fields, same order, same values");
});

test("listMcpTools reads a plain JSON answer too, a batch included, and needs neither a session nor a second page", async (t) => {
  const mcp = await fakeMcp(t, (seen, res) => {
    const { id, method } = seen.body;
    if (method === "initialize") {
      return json(res, 200, { jsonrpc: "2.0", id, result: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, serverInfo: { name: "plain" } } });
    }
    if (method === "notifications/initialized") {
      return void res.writeHead(202).end();
    }
    json(res, 200, [{ jsonrpc: "2.0", method: "notifications/progress", params: {} }, { jsonrpc: "2.0", id, result: { tools: TOOLS } }]);
  });
  const list = await listMcpTools(TOKEN, { url: mcp.url });
  assert.deepEqual(list.tools, TOOLS);
  assert.deepEqual(list.initialize.serverInfo, { name: "plain" });
  assert.equal(mcp.requests.length, 3, "no session was given, so there is none to end");
  assert.equal(mcp.requests.some((request) => request.method === "DELETE"), false);
  assert.equal(mcp.posts()[2].headers["mcp-protocol-version"], MCP_PROTOCOL_VERSION);
});

/** `listMcpTools` against `handler`, expected to fail: resolves to the error. */
async function failure(t: TestContext, handler: Handler, timeoutMs?: number): Promise<McpError> {
  const mcp = await fakeMcp(t, handler);
  try {
    await listMcpTools(TOKEN, { url: mcp.url, timeoutMs });
  } catch (err) {
    assert.ok(err instanceof McpError, String(err));
    assert.equal(err.message.includes(TOKEN), false, "the error does not hold the token");
    return err;
  }
  assert.fail("listMcpTools did not fail");
}

test("listMcpTools: what goes wrong is said plainly, with a status — and never with the token", async (t) => {
  // The server does not take the token, and its challenge quotes it back.
  const unauthorized = await failure(t, (_seen, res) => {
    res.writeHead(401, { "WWW-Authenticate": `Bearer error="invalid_token", error_description="token ${TOKEN} has the wrong audience", scope="mcp:tools"` }).end();
  });
  assert.equal(unauthorized.status, 401);
  assert.equal(
    unauthorized.message,
    'the MCP server did not accept the login for initialize (HTTP 401: Bearer error="invalid_token", error_description="token [redacted] has the wrong audience", scope="mcp:tools")',
  );
  const forbidden = await failure(t, (_seen, res) => {
    res.writeHead(403, { "WWW-Authenticate": 'Bearer error="insufficient_scope", scope="mcp:tools"' }).end();
  });
  assert.equal(forbidden.status, 502);
  assert.match(forbidden.message, /HTTP 403: Bearer error="insufficient_scope", scope="mcp:tools"/);

  // A JSON-RPC error, with the token in its message.
  const rpc = await failure(t, (seen, res) => json(res, 200, { jsonrpc: "2.0", id: seen.body.id, error: { code: -32603, message: `internal error for ${TOKEN}` } }));
  assert.equal(rpc.status, 502);
  assert.equal(rpc.message, "MCP initialize failed (-32603): internal error for [redacted]");

  // An HTTP error with a body, and answers that are not JSON-RPC responses to this request.
  const down = await failure(t, (_seen, res) => void res.writeHead(503, { "Content-Type": "text/plain" }).end(`upstream down (${TOKEN})`));
  assert.equal(down.message, "the MCP server answered initialize with HTTP 503: upstream down ([redacted])");
  for (const body of ["<html>login</html>", JSON.stringify({ jsonrpc: "2.0", id: 77, result: {} }), JSON.stringify({ jsonrpc: "2.0", id: 1 })]) {
    const odd = await failure(t, (_seen, res) => void res.writeHead(200, { "Content-Type": "application/json" }).end(body));
    assert.equal(odd.message, "the MCP server's answer to initialize is not a JSON-RPC response");
  }
  // A redirect is not followed: the token goes to the one URL it was meant for.
  const moved = await failure(t, (_seen, res) => void res.writeHead(307, { Location: "http://127.0.0.1:1/elsewhere" }).end());
  assert.match(moved.message, /answered initialize with HTTP 307/);

  // tools/list fails after a good initialize: the session is still ended.
  const mcp = await fakeMcp(t, (seen, res) => {
    if (seen.method === "DELETE") {
      return void res.writeHead(200).end();
    }
    if (seen.body.method === "tools/list") {
      return json(res, 200, { jsonrpc: "2.0", id: seen.body.id, result: { tools: "none" } });
    }
    wellBehaved(seen, res);
  });
  await assert.rejects(listMcpTools(TOKEN, { url: mcp.url }), /answer to tools\/list has no tools array/);
  assert.equal(mcp.requests[mcp.requests.length - 1].method, "DELETE");

  // A server that never stops paging is given up on.
  const endless = await failure(t, (seen, res) => {
    if (seen.method === "DELETE" || seen.body.method !== "tools/list") {
      return wellBehaved(seen, res);
    }
    json(res, 200, { jsonrpc: "2.0", id: seen.body.id, result: { tools: [], nextCursor: "again" } });
  });
  assert.match(endless.message, /kept paging tools\/list after 20 pages/);

  // Nobody there at all.
  await assert.rejects(listMcpTools(TOKEN, { url: "http://127.0.0.1:1/mcp" }), (err: McpError) => err.status === 502 && err.message === "could not reach the MCP server for initialize (the request failed)");
});

test("listMcpTools gives up on a server that stalls — before the headers, or in the middle of a stream", async (t) => {
  const silent = await failure(t, () => {}, 20);
  assert.equal(silent.status, 502);
  assert.match(silent.message, /^could not reach the MCP server for initialize \(no answer within 0 s — if a firewall prompt for node is waiting/);

  const halfway = await failure(
    t,
    (seen, res) => {
      if (seen.method === "DELETE" || seen.body.method !== "tools/list") {
        return wellBehaved(seen, res);
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(": still thinking\n\n"); // and then nothing
    },
    20,
  );
  assert.match(halfway.message, /^the MCP server's answer to tools\/list could not be read \(no answer within 0 s/);
});

test("listMcpTools: a token that a cut would split is cut out first — no half of it is left in an error", async (t) => {
  // Each message keeps 300 characters of what the server said: the token sits right across that line.
  const pad = "x".repeat(292);
  const start = TOKEN.slice(0, 6);
  const challenged = await failure(t, (_seen, res) => void res.writeHead(401, { "WWW-Authenticate": `Bearer error_description="${pad.slice(0, 266)}${TOKEN}"` }).end());
  assert.equal(challenged.message.includes(start), false, "the challenge");
  const body = await failure(t, (_seen, res) => void res.writeHead(500, { "Content-Type": "text/plain" }).end(`${pad}${TOKEN} trailing`));
  assert.equal(body.message.includes(start), false, "an error body");
  const rpc = await failure(t, (seen, res) => json(res, 200, { jsonrpc: "2.0", id: seen.body.id, error: { code: -1, message: `${pad}${TOKEN} trailing` } }));
  assert.equal(rpc.message.includes(start), false, "a JSON-RPC error message");
});

// ---- GET /mcp/tools ---------------------------------------------------------------------------------

/** A minimal authorization server on loopback: enough for a login and a refresh. */
async function fakeAuth(t: TestContext) {
  const grants: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      if (req.url === "/meta") {
        return json(res, 200, { authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, code_challenge_methods_supported: ["S256"] });
      }
      const grant = new URLSearchParams(Buffer.concat(chunks).toString("utf8")).get("grant_type") ?? "";
      grants.push(grant);
      json(res, 200, { access_token: grant === "refresh_token" ? REFRESHED : TOKEN, refresh_token: "rt-SECRET-mcp", token_type: "Bearer", expires_in: 3600 });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { metadataUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/meta`, grants };
}

async function startServer(t: TestContext, mcpUrl: string) {
  const auth = await fakeAuth(t);
  const logs: string[] = [];
  const seen: string[] = [];
  const time = { now: Date.parse("2026-12-29T10:00:00Z") };
  const server = createServer({ log: (line) => logs.push(line), oauth: { metadataUrl: auth.metadataUrl, now: () => time.now }, mcp: { url: mcpUrl } });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string) => {
    const res = await fetch(base + path, { method });
    const text = await res.text();
    seen.push(JSON.stringify([...res.headers]) + text);
    return { status: res.status, headers: res.headers, text, json: JSON.parse(text.startsWith("{") ? text : "null") };
  };
  const login = async () => {
    const { state } = (await call("GET", "/auth/start")).json;
    assert.equal((await fetch(`${base}/oauth/callback?code=c&state=${encodeURIComponent(state)}`)).status, 200);
  };
  return { call, login, logs, seen, time, auth };
}

test("GET /mcp/tools: 401 before a login; after it, the account's tools exactly as Higgsfield's MCP server lists them", async (t) => {
  const mcp = await fakeMcp(t);
  const h = await startServer(t, mcp.url);

  const before = await h.call("GET", "/mcp/tools");
  assert.equal(before.status, 401);
  assert.deepEqual(before.json, { error: "not logged in: log in with Higgsfield in the extension's settings first" });
  assert.equal(mcp.requests.length, 0, "without a login the MCP server is not called at all");

  await h.login();
  const listed = await h.call("GET", "/mcp/tools");
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.json, { initialize: INIT, tools: [...TOOLS, ...MORE_TOOLS] });
  // Byte for byte what the MCP server sent for each tool: names, schemas, and the fields nobody here knows.
  assert.ok(listed.text.includes(JSON.stringify(TOOLS[0])));
  assert.ok(listed.text.includes(JSON.stringify(MORE_TOOLS[0])));
  for (const request of mcp.requests) {
    assert.equal(request.headers.authorization, `Bearer ${TOKEN}`);
  }
  assert.deepEqual(mcp.posts().map((request) => request.body.method), ["initialize", "notifications/initialized", "tools/list", "tools/list"]);

  // A token inside its last minute is refreshed first: the MCP server sees the new one.
  h.time.now += 3600 * 1000 - 10 * 1000;
  const sent = mcp.requests.length;
  assert.equal((await h.call("GET", "/mcp/tools")).status, 200);
  assert.deepEqual(h.auth.grants, ["authorization_code", "refresh_token"]);
  for (const request of mcp.requests.slice(sent)) {
    assert.equal(request.headers.authorization, `Bearer ${REFRESHED}`);
  }

  // Only GET; and neither token is in anything that was answered or logged.
  assert.equal((await h.call("POST", "/mcp/tools")).status, 405);
  for (const text of [...h.seen, ...h.logs]) {
    assert.equal(/SECRET/.test(text), false, text.slice(0, 80));
  }
  assert.ok(h.logs.includes(h.logs.find((line) => /^GET \/mcp\/tools 200 \d+ms$/.test(line)) ?? "missing"));
});

test("GET /mcp/tools passes on why the MCP server refused — its status and its challenge, without the token", async (t) => {
  const mcp = await fakeMcp(t, (_seen, res) => {
    res.writeHead(401, { "WWW-Authenticate": `Bearer error="invalid_token", error_description="no such token: ${TOKEN}"` }).end();
  });
  const h = await startServer(t, mcp.url);
  await h.login();
  const refused = await h.call("GET", "/mcp/tools");
  assert.equal(refused.status, 401);
  assert.equal(refused.json.error, 'the MCP server did not accept the login for initialize (HTTP 401: Bearer error="invalid_token", error_description="no such token: [redacted]")');
  // Still logged in as far as this server knows: the refusal is reported, not acted on.
  assert.equal((await h.call("GET", "/auth/status")).json.authenticated, true);

  const broken = await fakeMcp(t, (seen, res) => json(res, 200, { jsonrpc: "2.0", id: seen.body.id, error: { code: -32000, message: "boom" } }));
  const other = await startServer(t, broken.url);
  await other.login();
  const failed = await other.call("GET", "/mcp/tools");
  assert.equal(failed.status, 502);
  assert.deepEqual(failed.json, { error: "MCP initialize failed (-32000): boom" });
  for (const text of [...h.seen, ...h.logs, ...other.seen, ...other.logs]) {
    assert.equal(/SECRET/.test(text), false, text.slice(0, 80));
  }
});

test("these tests never left this machine", () => {
  // Runs last: every request above went to a loopback address, or was refused before it was made.
  assert.deepEqual(LEFT_THE_MACHINE, []);
});
