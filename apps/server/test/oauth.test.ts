import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import test from "node:test";
import type { TestContext } from "node:test";

import {
  HIGGSFIELD_CLIENT_ID,
  HIGGSFIELD_MCP_URL,
  HIGGSFIELD_OAUTH_METADATA_URL,
  HIGGSFIELD_REDIRECT_URI,
  HIGGSFIELD_SCOPE,
  challengeFor,
  createOAuthClient,
  createVerifier,
  isLoopbackAddress,
} from "../src/oauth.ts";
import { isLoopbackUrl } from "../src/llm.ts";
import { createServer } from "../src/server.ts";
import type { ServerOptions } from "../src/server.ts";

// Hermetic by construction: in this file a request that would leave this machine fails before
// it is made. (This process runs this file only; the server under test picks `fetch` up when it is built.)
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
/** An MCP endpoint nobody listens on: these tests are about the login, and must never reach a real one. */
const NO_MCP = "http://127.0.0.1:1/mcp";

// Made up for these tests: nothing here was ever issued by anyone.
const CODE = "code-SECRET-9f3c1e";
const ACCESS_1 = "at1-SECRET-4b7d0a2c";
const REFRESH_1 = "rt1-SECRET-81aa39f0";
const ACCESS_2 = "at2-SECRET-c05e77d1";
const REFRESH_2 = "rt2-SECRET-2d6b914e";
const ACCESS_3 = "at3-SECRET-e1f8a6b3";

interface Reply {
  status: number;
  headers: Headers;
  text: string;
  json: any;
}

interface Harness {
  server: http.Server;
  base: string;
  call(method: string, path: string, headers?: Record<string, string>): Promise<Reply>;
  /** Every response seen so far: headers and body, as text. */
  seen: string[];
  logs: string[];
}

interface Seen {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  /** The body, form-decoded. */
  form: Record<string, string>;
}

/** Stands in for Higgsfield's authorization server on loopback: metadata, token and revocation endpoints. */
interface FakeAuth {
  base: string;
  requests: Seen[];
  /** The metadata document; a test may change it before the first login starts. */
  metadata: Record<string, unknown>;
  /** What `/token` answers; the default issues `ACCESS_1` for a code and `ACCESS_2`, `ACCESS_3` for refreshes. */
  token: (form: Record<string, string>) => [number, unknown] | Promise<[number, unknown]>;
  revokeStatus: number;
  tokens(): Seen[];
  revocations(): Seen[];
}

async function fakeAuth(t: TestContext): Promise<FakeAuth> {
  const requests: Seen[] = [];
  let refreshes = 0;
  const fake: FakeAuth = {
    base: "",
    requests,
    metadata: {},
    token: (form) => {
      if (form.grant_type === "authorization_code") {
        return [200, { access_token: ACCESS_1, refresh_token: REFRESH_1, token_type: "Bearer", expires_in: 3600, id_token: "idt-SECRET-not-kept" }];
      }
      refreshes += 1;
      return refreshes === 1
        ? [200, { access_token: ACCESS_2, refresh_token: REFRESH_2, token_type: "bearer", expires_in: 3600 }]
        : [200, { access_token: ACCESS_3, token_type: "Bearer", expires_in: 3600 }]; // no rotation this time
    },
    revokeStatus: 200,
    tokens: () => requests.filter((request) => request.path === "/oauth/token"),
    revocations: () => requests.filter((request) => request.path === "/oauth/revoke"),
  };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const form = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString("utf8")));
      const seen: Seen = { method: req.method ?? "", path: req.url ?? "", headers: req.headers, form };
      requests.push(seen);
      const answer = (status: number, body: unknown): void => {
        res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
      };
      if (seen.method === "GET" && seen.path === "/.well-known/oauth-authorization-server") {
        return answer(200, fake.metadata);
      }
      if (seen.method === "POST" && seen.path === "/oauth/token") {
        return void Promise.resolve(fake.token(form)).then(([status, body]) => answer(status, body));
      }
      if (seen.method === "POST" && seen.path === "/oauth/revoke") {
        return answer(fake.revokeStatus, {});
      }
      answer(404, { error: "not_found" });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  fake.base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  fake.metadata = {
    issuer: fake.base,
    authorization_endpoint: `${fake.base}/oauth/authorize`,
    token_endpoint: `${fake.base}/oauth/token`,
    revocation_endpoint: `${fake.base}/oauth/revoke`,
    code_challenge_methods_supported: ["S256"],
    grant_types_supported: ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:device_code"],
    scopes_supported: ["openid", "email", "offline_access", "profile"],
    client_id_metadata_document_supported: true,
  };
  return fake;
}

/** Boot a ViVid server on an ephemeral loopback port, its account login pointed at `fake`. */
async function start(t: TestContext, fake: FakeAuth, opts: ServerOptions = {}): Promise<Harness> {
  const logs: string[] = [];
  const seen: string[] = [];
  const server = createServer({
    log: (line) => logs.push(line),
    ...opts,
    oauth: { metadataUrl: `${fake.base}/.well-known/oauth-authorization-server`, ...opts.oauth },
    mcp: { url: NO_MCP, ...opts.mcp },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  async function call(method: string, path: string, headers: Record<string, string> = {}): Promise<Reply> {
    const res = await fetch(base + path, { method, headers });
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

  return { server, base, call, seen, logs };
}

/** `/auth/start`, then the redirect Higgsfield would send the browser on: the code and the state come back. */
async function login(h: Harness, code = CODE): Promise<{ url: URL; state: string; done: Reply }> {
  const started = await h.call("GET", "/auth/start");
  assert.equal(started.status, 200, started.text);
  const { url, state } = started.json;
  const done = await h.call("GET", `/oauth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`);
  return { url: new URL(url), state, done };
}

/** Nothing a browser or a log reader gets to see may hold a code, a verifier or a token. */
function assertNoSecret(h: Harness, fake: FakeAuth, what: string): void {
  const secrets = [CODE, ACCESS_1, REFRESH_1, ACCESS_2, REFRESH_2, ACCESS_3, "idt-SECRET"];
  for (const request of fake.tokens()) {
    if (request.form.code_verifier) {
      secrets.push(request.form.code_verifier);
    }
  }
  for (const text of [...h.seen, ...h.logs]) {
    for (const secret of secrets) {
      assert.equal(text.includes(secret), false, `${what}: a response or log line carries ${secret.slice(0, 6)}…`);
    }
  }
}

/** A clock a test moves by hand. */
function clock(start = Date.parse("2026-12-29T10:00:00Z")) {
  const time = { now: start };
  return { time, now: () => time.now };
}

// ---- PKCE ---------------------------------------------------------------------------------------

test("PKCE: the challenge is base64url(SHA-256(verifier)) — RFC 7636's own example — and a verifier is 43 unreserved characters, new every time", () => {
  // RFC 7636, appendix B.
  assert.equal(challengeFor("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  const verifiers = Array.from({ length: 20 }, createVerifier);
  for (const verifier of verifiers) {
    assert.match(verifier, /^[A-Za-z0-9_-]{43}$/);
    assert.match(challengeFor(verifier), /^[A-Za-z0-9_-]{43}$/, "no padding, no + or /");
    assert.notEqual(challengeFor(verifier), verifier);
  }
  assert.equal(new Set(verifiers).size, verifiers.length);
});

test("the client is the frozen CIMD document: docs/.well-known/higgsfield-client.json, field for field", () => {
  const text = readFileSync(new URL("../../../docs/.well-known/higgsfield-client.json", import.meta.url), "utf8");
  const document = JSON.parse(text);
  assert.deepEqual(document, {
    client_id: "https://bo2970.github.io/vi-vid/.well-known/higgsfield-client.json",
    client_name: "ViVid",
    client_uri: "https://github.com/bo2970/vi-vid",
    redirect_uris: ["http://127.0.0.1:8787/oauth/callback"],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  });
  // The server asks as exactly this client, for exactly this redirect — and there is no secret in the document.
  assert.equal(HIGGSFIELD_CLIENT_ID, document.client_id);
  assert.deepEqual([HIGGSFIELD_REDIRECT_URI], document.redirect_uris);
  assert.equal(/secret/i.test(text), false);
  // Where the document says it is: GitHub Pages serves /docs of this repo at that URL.
  assert.equal(new URL(HIGGSFIELD_CLIENT_ID).pathname, "/vi-vid/.well-known/higgsfield-client.json");
  assert.equal(HIGGSFIELD_OAUTH_METADATA_URL, "https://higgsfield.ai/_clerk/.well-known/oauth-authorization-server");
  assert.equal(HIGGSFIELD_MCP_URL, "https://mcp.higgsfield.ai/mcp");
});

// ---- Before a login -----------------------------------------------------------------------------

test("/auth/status before any login says false — and asks nobody", async (t) => {
  const fake = await fakeAuth(t);
  const h = await start(t, fake);
  const status = await h.call("GET", "/auth/status");
  assert.equal(status.status, 200);
  assert.deepEqual(status.json, { authenticated: false });
  // Nothing is discovered, and nothing else is called, until a login starts.
  assert.equal(fake.requests.length, 0);
  // Logging out of nothing is not an error, and revokes nothing.
  assert.deepEqual((await h.call("POST", "/auth/logout")).json, { ok: true, revoked: false });
  assert.equal(fake.requests.length, 0);
  // The existing answers are as they were.
  assert.deepEqual((await h.call("GET", "/health")).json, { ok: true, providers: ["fal", "pika", "comfy"] });
});

// ---- The login ------------------------------------------------------------------------------------

test("/auth/start: an authorization URL for the CIMD client with an S256 challenge, a fresh state — and no verifier in sight", async (t) => {
  const fake = await fakeAuth(t);
  const h = await start(t, fake);

  const first = await h.call("GET", "/auth/start");
  assert.equal(first.status, 200);
  assert.deepEqual(Object.keys(first.json).sort(), ["state", "url"]);
  const url = new URL(first.json.url);
  assert.equal(url.origin + url.pathname, `${fake.base}/oauth/authorize`, "the endpoint comes from the metadata document");
  const params = Object.fromEntries(url.searchParams);
  assert.deepEqual(Object.keys(params).sort(), ["client_id", "code_challenge", "code_challenge_method", "redirect_uri", "resource", "response_type", "scope", "state"]);
  assert.equal(params.response_type, "code");
  assert.equal(params.client_id, HIGGSFIELD_CLIENT_ID);
  assert.equal(params.redirect_uri, HIGGSFIELD_REDIRECT_URI);
  assert.equal(params.code_challenge_method, "S256");
  assert.match(params.code_challenge, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(params.scope, HIGGSFIELD_SCOPE);
  assert.equal(params.resource, HIGGSFIELD_MCP_URL);
  assert.equal(params.state, first.json.state);
  assert.match(first.json.state, /^[A-Za-z0-9_-]{43}$/, "256 bits of state");

  // A second login is a different one: its own state, its own challenge. The metadata was read once.
  const second = await h.call("GET", "/auth/start");
  const other = new URL(second.json.url).searchParams;
  assert.notEqual(second.json.state, first.json.state);
  assert.notEqual(other.get("code_challenge"), params.code_challenge);
  assert.equal(fake.requests.filter((request) => request.path === "/.well-known/oauth-authorization-server").length, 1);
  // Starting is not being logged in, and no token was asked for.
  assert.deepEqual((await h.call("GET", "/auth/status")).json, { authenticated: false });
  assert.equal(fake.tokens().length, 0);

  // Only GET.
  const posted = await h.call("POST", "/auth/start");
  assert.equal(posted.status, 405);
  assert.equal(posted.headers.get("allow"), "GET,OPTIONS");
});

test("the scope is narrowed to what the authorization server lists; an unlisted one is not asked for", async (t) => {
  const fake = await fakeAuth(t);
  fake.metadata.scopes_supported = ["offline_access", "profile", "openid"];
  const narrowed = await start(t, fake);
  assert.equal(new URL((await narrowed.call("GET", "/auth/start")).json.url).searchParams.get("scope"), "openid offline_access");

  // A server that lists none is asked for the default as it is; `resource: ""` leaves that parameter out.
  const silent = await fakeAuth(t);
  delete silent.metadata.scopes_supported;
  const plain = await start(t, silent, { oauth: { resource: "" } });
  const params = new URL((await plain.call("GET", "/auth/start")).json.url).searchParams;
  assert.equal(params.get("scope"), HIGGSFIELD_SCOPE);
  assert.equal(params.has("resource"), false);
});

test("/oauth/callback trades the code: client_id is the CIMD URL, the redirect_uri matches, the verifier fits the challenge — and there is no secret", async (t) => {
  const fake = await fakeAuth(t);
  const time = clock();
  const h = await start(t, fake, { oauth: { now: time.now } });

  const { url, done } = await login(h);
  assert.equal(done.status, 200);
  assert.match(done.headers.get("content-type") ?? "", /^text\/html; charset=utf-8$/);
  assert.ok(done.text.includes("登入成功，可關閉此分頁"));
  assert.equal(done.headers.get("cache-control"), "no-store");
  assert.equal(done.headers.get("referrer-policy"), "no-referrer");
  assert.equal(done.headers.get("content-security-policy"), "default-src 'none'");
  assert.equal(/<script|https?:\/\//i.test(done.text), false, "the page loads nothing and links nowhere");

  // What the token endpoint got: one form POST from a public client.
  assert.equal(fake.tokens().length, 1);
  const [exchange] = fake.tokens();
  assert.equal(exchange.method, "POST");
  assert.equal(exchange.headers["content-type"], "application/x-www-form-urlencoded");
  assert.deepEqual(Object.keys(exchange.form).sort(), ["client_id", "code", "code_verifier", "grant_type", "redirect_uri", "resource"]);
  assert.equal(exchange.form.grant_type, "authorization_code");
  assert.equal(exchange.form.code, CODE);
  assert.equal(exchange.form.client_id, HIGGSFIELD_CLIENT_ID);
  assert.equal(exchange.form.client_id, "https://bo2970.github.io/vi-vid/.well-known/higgsfield-client.json");
  assert.equal(exchange.form.redirect_uri, "http://127.0.0.1:8787/oauth/callback");
  assert.equal(exchange.form.redirect_uri, url.searchParams.get("redirect_uri"), "the same redirect_uri as in the authorization request");
  assert.equal(exchange.form.resource, HIGGSFIELD_MCP_URL);
  // PKCE: the verifier only ever went to the token endpoint, and it is the one the challenge was made from.
  assert.match(exchange.form.code_verifier, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(challengeFor(exchange.form.code_verifier), url.searchParams.get("code_challenge"));
  assert.equal(url.toString().includes(exchange.form.code_verifier), false);
  // No client secret, in the form or in a header.
  assert.equal(Object.hasOwn(exchange.form, "client_secret"), false);
  assert.equal(exchange.headers.authorization, undefined);
  assert.equal(/secret/i.test(Object.keys(exchange.form).join(",")), false);

  // Logged in — and the answer says until when, not with what.
  const status = await h.call("GET", "/auth/status");
  assert.deepEqual(status.json, { authenticated: true, expiresAt: new Date(time.time.now + 3600 * 1000).toISOString() });

  // The code and the state were in the request's query, and nowhere else: the log has the path alone.
  assert.ok(h.logs.some((line) => /^GET \/oauth\/callback 200 \d+ms$/.test(line)), h.logs.join("\n"));
  assert.equal(h.logs.some((line) => line.includes("?") || line.includes("state")), false);
  assertNoSecret(h, fake, "a login");
});

test("the state is single-use: a wrong one, a replayed one, an expired one and a refused login all end at 登入失敗, with no token asked for", async (t) => {
  const fake = await fakeAuth(t);
  const time = clock();
  const h = await start(t, fake, { oauth: { now: time.now } });

  // A state this server never issued.
  const started = await h.call("GET", "/auth/start");
  const forged = await h.call("GET", `/oauth/callback?code=${CODE}&state=${"A".repeat(43)}`);
  assert.equal(forged.status, 400);
  assert.ok(forged.text.includes("登入失敗"));
  assert.equal(forged.text.includes("登入成功"), false);
  assert.match(forged.headers.get("content-type") ?? "", /^text\/html/);
  // No state at all, and nothing at all.
  assert.equal((await h.call("GET", `/oauth/callback?code=${CODE}`)).status, 400);
  assert.equal((await h.call("GET", "/oauth/callback")).status, 400);
  assert.equal(fake.tokens().length, 0, "nothing was sent to the token endpoint");
  assert.deepEqual((await h.call("GET", "/auth/status")).json, { authenticated: false });

  // The real one works — once.
  const state = encodeURIComponent(started.json.state);
  assert.equal((await h.call("GET", `/oauth/callback?code=${CODE}&state=${state}`)).status, 200);
  assert.equal(fake.tokens().length, 1);
  const replayed = await h.call("GET", `/oauth/callback?code=${CODE}&state=${state}`);
  assert.equal(replayed.status, 400);
  assert.ok(replayed.text.includes("登入失敗"));
  assert.equal(fake.tokens().length, 1, "a replayed redirect is not exchanged again");
  // The replay did not undo the login it replayed.
  assert.equal((await h.call("GET", "/auth/status")).json.authenticated, true);

  // A state is spent by its first use even when that use fails: here the redirect came back without a code.
  const second = await h.call("GET", "/auth/start");
  assert.equal((await h.call("GET", `/oauth/callback?state=${encodeURIComponent(second.json.state)}`)).status, 400);
  assert.equal((await h.call("GET", `/oauth/callback?code=${CODE}&state=${encodeURIComponent(second.json.state)}`)).status, 400);
  assert.equal(fake.tokens().length, 1);

  // Ten minutes, and not a moment longer.
  const late = await h.call("GET", "/auth/start");
  const inTime = await h.call("GET", "/auth/start");
  time.time.now += 10 * 60 * 1000 - 1;
  assert.equal((await h.call("GET", `/oauth/callback?code=${CODE}&state=${encodeURIComponent(inTime.json.state)}`)).status, 200);
  time.time.now += 1;
  const expired = await h.call("GET", `/oauth/callback?code=${CODE}&state=${encodeURIComponent(late.json.state)}`);
  assert.equal(expired.status, 400);
  assert.equal(fake.tokens().length, 2);

  // The user said no at Higgsfield: the reason is shown — escaped — and the state is spent.
  const denied = await h.call("GET", "/auth/start");
  const deniedState = encodeURIComponent(denied.json.state);
  const refusal = await h.call("GET", `/oauth/callback?error=access_denied&error_description=${encodeURIComponent('<img src=x onerror="alert(1)">')}&state=${deniedState}`);
  assert.equal(refusal.status, 400);
  assert.ok(refusal.text.includes("access_denied"));
  assert.equal(refusal.text.includes("<img"), false, "what the redirect carries is text, never markup");
  assert.equal((await h.call("GET", `/oauth/callback?code=${CODE}&state=${deniedState}`)).status, 400);
  assert.equal(fake.tokens().length, 2);
  assertNoSecret(h, fake, "refused logins");
});

test("only ten logins wait at once: the eleventh /auth/start retires the oldest state", async (t) => {
  const fake = await fakeAuth(t);
  const h = await start(t, fake);
  const states: string[] = [];
  for (let i = 0; i < 11; i += 1) {
    states.push((await h.call("GET", "/auth/start")).json.state);
  }
  assert.equal(new Set(states).size, 11);
  assert.equal((await h.call("GET", `/oauth/callback?code=${CODE}&state=${encodeURIComponent(states[0])}`)).status, 400);
  assert.equal((await h.call("GET", `/oauth/callback?code=${CODE}&state=${encodeURIComponent(states[10])}`)).status, 200);
});

// ---- Refresh --------------------------------------------------------------------------------------

test("the token is refreshed before it ends: one refresh_token grant from the same public client, the rotated token kept, the old one never sent again", async (t) => {
  const fake = await fakeAuth(t);
  const time = clock();
  const h = await start(t, fake, { oauth: { now: time.now } });
  await login(h);
  const loggedInAt = time.time.now;

  // Well before the end: nothing is refreshed.
  time.time.now = loggedInAt + 3600 * 1000 - 61 * 1000;
  assert.equal((await h.call("GET", "/auth/status")).json.expiresAt, new Date(loggedInAt + 3600 * 1000).toISOString());
  assert.equal(fake.tokens().length, 1);

  // Inside the last minute: refreshed first. Several askers at once share the one refresh.
  time.time.now = loggedInAt + 3600 * 1000 - 30 * 1000;
  const answers = await Promise.all([h.call("GET", "/auth/status"), h.call("GET", "/auth/status"), h.call("GET", "/auth/status")]);
  for (const answer of answers) {
    assert.deepEqual(answer.json, { authenticated: true, expiresAt: new Date(time.time.now + 3600 * 1000).toISOString() });
  }
  assert.equal(fake.tokens().length, 2, "one refresh, not three");
  const refresh = fake.tokens()[1];
  assert.equal(refresh.method, "POST");
  assert.equal(refresh.headers["content-type"], "application/x-www-form-urlencoded");
  assert.deepEqual(Object.keys(refresh.form).sort(), ["client_id", "grant_type", "refresh_token", "resource"]);
  assert.equal(refresh.form.grant_type, "refresh_token");
  assert.equal(refresh.form.refresh_token, REFRESH_1);
  assert.equal(refresh.form.client_id, HIGGSFIELD_CLIENT_ID);
  assert.equal(refresh.headers.authorization, undefined);
  assert.equal(Object.hasOwn(refresh.form, "client_secret"), false);

  // The next refresh uses the rotated refresh token; its answer rotates nothing, so that one is kept.
  time.time.now += 3600 * 1000;
  assert.equal((await h.call("GET", "/auth/status")).json.authenticated, true);
  assert.equal(fake.tokens()[2].form.refresh_token, REFRESH_2);
  time.time.now += 3600 * 1000;
  assert.equal((await h.call("GET", "/auth/status")).json.authenticated, true);
  assert.equal(fake.tokens()[3].form.refresh_token, REFRESH_2);
  assert.equal(fake.tokens().filter((request) => request.form.refresh_token === REFRESH_1).length, 1);
  assertNoSecret(h, fake, "refreshing");
});

test("a refused refresh ends the login; one that could not be asked for does not", async (t) => {
  const fake = await fakeAuth(t);
  const time = clock();
  const h = await start(t, fake, { oauth: { now: time.now } });
  await login(h);

  // The authorization server is briefly unwell: the token in hand is still good, and stays.
  fake.token = () => [503, { error: "temporarily_unavailable" }];
  time.time.now += 3600 * 1000 - 30 * 1000;
  assert.equal((await h.call("GET", "/auth/status")).json.authenticated, true);
  // invalid_grant: the refresh token is spent or revoked. The login is over, and says so.
  fake.token = (form) => [400, { error: "invalid_grant", error_description: `refresh token ${form.refresh_token} is revoked` }];
  assert.deepEqual((await h.call("GET", "/auth/status")).json, { authenticated: false });
  const tools = await h.call("GET", "/mcp/tools");
  assert.equal(tools.status, 401);
  assert.match(tools.json.error, /^not logged in/);
  assertNoSecret(h, fake, "a refused refresh");
});

test("a login without a refresh token simply ends when its token does", async (t) => {
  const fake = await fakeAuth(t);
  fake.token = () => [200, { access_token: ACCESS_1, token_type: "Bearer", expires_in: "600" }]; // seconds as a string: taken as well
  const time = clock();
  const h = await start(t, fake, { oauth: { now: time.now } });
  await login(h);
  time.time.now += 600 * 1000 - 1;
  assert.equal((await h.call("GET", "/auth/status")).json.authenticated, true);
  time.time.now += 1;
  assert.deepEqual((await h.call("GET", "/auth/status")).json, { authenticated: false });
  assert.equal(fake.tokens().length, 1, "there was nothing to refresh with");
});

// ---- Logout ---------------------------------------------------------------------------------------

test("/auth/logout revokes the refresh token and the access token at Higgsfield, and forgets both", async (t) => {
  const fake = await fakeAuth(t);
  const h = await start(t, fake);
  await login(h);
  const pending = await h.call("GET", "/auth/start"); // a login that was begun and not finished

  const out = await h.call("POST", "/auth/logout");
  assert.equal(out.status, 200);
  assert.deepEqual(out.json, { ok: true, revoked: true });
  assert.deepEqual(
    fake.revocations().map((request) => [request.method, request.form.token, request.form.token_type_hint, request.form.client_id]),
    [
      ["POST", REFRESH_1, "refresh_token", HIGGSFIELD_CLIENT_ID],
      ["POST", ACCESS_1, "access_token", HIGGSFIELD_CLIENT_ID],
    ],
  );
  for (const request of fake.revocations()) {
    assert.equal(request.headers["content-type"], "application/x-www-form-urlencoded");
    assert.equal(request.headers.authorization, undefined);
    assert.equal(Object.hasOwn(request.form, "client_secret"), false);
  }

  // Cleared: not logged in, nothing to list tools with, and the half-made login went with it.
  assert.deepEqual((await h.call("GET", "/auth/status")).json, { authenticated: false });
  assert.equal((await h.call("GET", "/mcp/tools")).status, 401);
  assert.equal((await h.call("GET", `/oauth/callback?code=${CODE}&state=${encodeURIComponent(pending.json.state)}`)).status, 400);
  assert.equal(fake.tokens().length, 1);
  // A second logout has nothing to revoke.
  assert.deepEqual((await h.call("POST", "/auth/logout")).json, { ok: true, revoked: false });
  assert.equal(fake.revocations().length, 2);
  // Only POST.
  const got = await h.call("GET", "/auth/logout");
  assert.equal(got.status, 405);
  assert.equal(got.headers.get("allow"), "POST,OPTIONS");
  assertNoSecret(h, fake, "logging out");
});

test("/auth/logout forgets the tokens even when Higgsfield will not revoke them — and says that it did not", async (t) => {
  const fake = await fakeAuth(t);
  fake.revokeStatus = 500;
  const h = await start(t, fake);
  await login(h);
  assert.deepEqual((await h.call("POST", "/auth/logout")).json, { ok: true, revoked: false });
  assert.deepEqual((await h.call("GET", "/auth/status")).json, { authenticated: false });

  // An authorization server without a revocation endpoint: cleared here, nothing to call there.
  const bare = await fakeAuth(t);
  delete bare.metadata.revocation_endpoint;
  const other = await start(t, bare);
  await login(other);
  assert.deepEqual((await other.call("POST", "/auth/logout")).json, { ok: true, revoked: false });
  assert.deepEqual((await other.call("GET", "/auth/status")).json, { authenticated: false });
  assert.equal(bare.revocations().length, 0);
});

// ---- Nothing leaks ----------------------------------------------------------------------------------

test("no token, code or verifier reaches an error or a log — even when the authorization server quotes them back", async (t) => {
  const fake = await fakeAuth(t);
  const time = clock();
  const h = await start(t, fake, { oauth: { now: time.now } });

  // The token endpoint refuses the code, and repeats everything it was sent.
  fake.token = (form) => [400, { error: "invalid_request", error_description: `bad exchange: code=${form.code} verifier=${form.code_verifier}` }];
  const refused = await login(h);
  assert.equal(refused.done.status, 502);
  assert.ok(refused.done.text.includes("登入失敗"));
  assert.ok(refused.done.text.includes("invalid_request"));
  assert.ok(refused.done.text.includes("[redacted]"));
  assert.deepEqual((await h.call("GET", "/auth/status")).json, { authenticated: false });

  // It answers with something that is not a token response at all.
  fake.token = () => [200, { token_type: "Bearer" }];
  assert.equal((await login(h)).done.status, 502);
  fake.token = () => [200, { access_token: ACCESS_1, token_type: "mac" }];
  assert.equal((await login(h)).done.status, 502);
  assert.deepEqual((await h.call("GET", "/auth/status")).json, { authenticated: false });

  // Logged in; the token then runs out, and the refresh fails with the tokens quoted back.
  fake.token = () => [200, { access_token: ACCESS_1, refresh_token: REFRESH_1, token_type: "Bearer", expires_in: 3600 }];
  assert.equal((await login(h)).done.status, 200);
  time.time.now += 3600 * 1000 + 1;
  fake.token = (form) => [500, { error: "server_error", error_description: `could not refresh ${form.refresh_token} for ${ACCESS_1}` }];
  const tools = await h.call("GET", "/mcp/tools");
  assert.equal(tools.status, 502);
  assert.equal(tools.json.error, "Higgsfield's token endpoint refused (server_error: could not refresh [redacted] for [redacted])");
  // With a token still in hand, the MCP server is what fails — here nobody listens — and that says nothing of the token either.
  time.time.now -= 3600 * 1000;
  const unreachable = await h.call("GET", "/mcp/tools");
  assert.equal(unreachable.status, 502);
  assert.equal(unreachable.json.error, "could not reach the MCP server for initialize (the request failed)");

  assertNoSecret(h, fake, "failures");
  // And every log line is a method, a path without a query, a status and a time — nothing else.
  for (const line of h.logs) {
    assert.match(line, /^(GET|POST) \/[a-z/-]* \d{3} \d+ms$/, line);
  }
});

test("the client's own errors never hold what it holds: redact() cuts tokens out of any text", async (t) => {
  const fake = await fakeAuth(t);
  const client = createOAuthClient({ metadataUrl: `${fake.base}/.well-known/oauth-authorization-server` });
  const { state } = await client.start();
  await client.finish(new URLSearchParams({ code: CODE, state }));
  assert.equal(await client.accessToken(), ACCESS_1);
  assert.equal(client.redact(`Bearer ${ACCESS_1} / ${REFRESH_1} / plain`), "Bearer [redacted] / [redacted] / plain");
  await client.logout();
  await assert.rejects(client.accessToken(), (err: Error & { status?: number }) => err.status === 401 && /^not logged in/.test(err.message));
});

// ---- Discovery --------------------------------------------------------------------------------------

test("/auth/start refuses to begin on metadata it cannot use: unreadable, no endpoints, a plain-http endpoint, or no S256", async (t) => {
  const cases: [string, (fake: FakeAuth) => void, RegExp][] = [
    ["no endpoints", (fake) => delete fake.metadata.token_endpoint, /no usable authorization_endpoint and token_endpoint/],
    ["plain http, not this machine", (fake) => (fake.metadata.authorization_endpoint = "http://auth.example/oauth/authorize"), /no usable authorization_endpoint/],
    ["not a URL", (fake) => (fake.metadata.token_endpoint = "javascript:alert(1)"), /no usable authorization_endpoint/],
    ["PKCE without S256", (fake) => (fake.metadata.code_challenge_methods_supported = ["plain"]), /does not list S256/],
  ];
  for (const [name, change, expected] of cases) {
    const fake = await fakeAuth(t);
    change(fake);
    const h = await start(t, fake);
    const refused = await h.call("GET", "/auth/start");
    assert.equal(refused.status, 502, name);
    assert.match(refused.json.error, expected, name);
    assert.equal(Object.hasOwn(refused.json, "url"), false, name);
  }

  // The document is not there, or nobody answers at all.
  const fake = await fakeAuth(t);
  const missing = await start(t, fake, { oauth: { metadataUrl: `${fake.base}/nowhere` } });
  const notFound = await missing.call("GET", "/auth/start");
  assert.equal(notFound.status, 502);
  assert.match(notFound.json.error, /OAuth metadata could not be read \(HTTP 404\)/);
  const dead = await start(t, fake, { oauth: { metadataUrl: "http://127.0.0.1:1/.well-known/oauth-authorization-server" } });
  const unreachable = await dead.call("GET", "/auth/start");
  assert.equal(unreachable.status, 502);
  assert.match(unreachable.json.error, /^could not reach Higgsfield's OAuth metadata/);

  // An https endpoint is what the real document has, and is taken as it is.
  const real = await fakeAuth(t);
  real.metadata.authorization_endpoint = "https://auth.example/oauth/authorize?tenant=a";
  const ok = await start(t, real);
  const url = new URL((await ok.call("GET", "/auth/start")).json.url);
  assert.equal(url.origin + url.pathname, "https://auth.example/oauth/authorize");
  assert.equal(url.searchParams.get("tenant"), "a", "a query the endpoint already has is kept");
});

test("a stalled authorization server is given up on, and the message says what a stall on this machine usually is", async (t) => {
  const hung = http.createServer(() => {
    // Never answers: an undecided firewall prompt looks like this.
  });
  await new Promise<void>((resolve) => hung.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    hung.closeAllConnections();
    hung.close();
  });
  const fake = await fakeAuth(t);
  const h = await start(t, fake, { oauth: { metadataUrl: `http://127.0.0.1:${(hung.address() as AddressInfo).port}/meta`, timeoutMs: 20 } });
  const refused = await h.call("GET", "/auth/start");
  assert.equal(refused.status, 502);
  assert.match(refused.json.error, /no answer within 0 s — if a firewall prompt for node is waiting/);
});

// ---- Who may ask ------------------------------------------------------------------------------------

test("the CORS allowlist applies to the account routes: the extension and this machine's pages, no other site", async (t) => {
  const fake = await fakeAuth(t);
  const h = await start(t, fake);
  for (const [method, path] of [["GET", "/auth/start"], ["GET", "/auth/status"], ["POST", "/auth/logout"], ["GET", "/oauth/callback?code=x&state=y"], ["GET", "/mcp/tools"]]) {
    const foreign = await h.call(method, path, { Origin: "https://evil.example" });
    assert.equal(foreign.status, 403, `${method} ${path}`);
    assert.deepEqual(foreign.json, { error: "origin not allowed" });
    assert.equal(foreign.headers.get("access-control-allow-origin"), null);
  }
  assert.equal(fake.requests.length, 0, "a refused origin starts nothing");
  const extension = await h.call("GET", "/auth/status", { Origin: "chrome-extension://abcdefghijklmnop" });
  assert.equal(extension.status, 200);
  assert.equal(extension.headers.get("access-control-allow-origin"), "*");
  assert.equal((await h.call("GET", "/auth/start", { Origin: "chrome-extension://abcdefghijklmnop" })).status, 200);
  // The preflight of the one POST.
  const preflight = await h.call("OPTIONS", "/auth/logout", { Origin: "chrome-extension://abcdefghijklmnop", "Access-Control-Request-Method": "POST" });
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get("access-control-allow-methods") ?? "", /POST/);
});

test("isLoopbackAddress: this machine, in the three ways a socket spells it — and nothing else", () => {
  for (const local of ["127.0.0.1", "127.8.9.10", "::1", "::ffff:127.0.0.1"]) {
    assert.equal(isLoopbackAddress(local), true, local);
  }
  for (const other of ["192.168.1.50", "10.0.0.7", "::ffff:192.168.1.50", "fe80::1", "0.0.0.0", "::", "", "localhost", undefined]) {
    assert.equal(isLoopbackAddress(other), false, String(other));
  }
});

/** Hand the server a request as if it had come in from `remoteAddress`; resolves to the status it answered with. */
async function askFrom(server: http.Server, remoteAddress: string, method: string, url: string, host: string): Promise<number> {
  // A socket that was never connected: all the server reads off it is who is on the other end.
  const socket = new net.Socket();
  Object.defineProperty(socket, "remoteAddress", { value: remoteAddress });
  const req = new http.IncomingMessage(socket);
  req.method = method;
  req.url = url;
  req.headers = { host };
  const res = new http.ServerResponse(req);
  server.emit("request", req, res);
  req.push(null);
  for (let i = 0; i < 50 && !res.writableEnded; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(res.writableEnded, true, `${method} ${url} from ${remoteAddress} was answered`);
  socket.destroy();
  return res.statusCode;
}


test("the account routes answer this machine only: not a caller from the LAN, not a page that reached the server under another host name", async (t) => {
  const fake = await fakeAuth(t);
  const h = await start(t, fake);
  await login(h);
  const port = new URL(h.base).port;
  const routes: [string, string][] = [["GET", "/auth/start"], ["GET", "/auth/status"], ["POST", "/auth/logout"], ["GET", "/oauth/callback?code=x&state=y"], ["GET", "/mcp/tools"]];

  // From another machine (a server started with HOST=0.0.0.0): the rest of the API answers, the account does not.
  const before = fake.requests.length;
  for (const [method, path] of routes) {
    assert.equal(await askFrom(h.server, "192.168.1.50", method, path, `192.168.1.20:${port}`), 403, `${method} ${path} from the LAN`);
    assert.equal(await askFrom(h.server, "::ffff:192.168.1.50", method, path, `127.0.0.1:${port}`), 403, `${method} ${path} from the LAN, naming loopback`);
  }
  assert.equal(await askFrom(h.server, "192.168.1.50", "GET", "/health", `192.168.1.20:${port}`), 200, "the rest of the server is as open as it was");
  assert.equal(await askFrom(h.server, "127.0.0.1", "GET", "/auth/status", `127.0.0.1:${port}`), 200, "the same stand-in request from this machine is answered");

  // From this machine, but under a name that is not this machine's (DNS rebinding): refused as well.
  const rebound = await new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: "/auth/start", headers: { Host: `evil.example:${port}` } }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
  assert.equal(rebound.status, 403);
  assert.match(JSON.parse(rebound.body).error, /only served on this machine/);
  assert.equal(fake.requests.length, before, "none of it reached the authorization server");

  // Nobody logged the owner out along the way; localhost is this machine too.
  assert.equal((await h.call("GET", "/auth/status")).json.authenticated, true);
  const viaLocalhost = await new Promise<number>((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: "/auth/status", headers: { Host: `localhost:${port}` } }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
    });
    req.on("error", reject);
    req.end();
  });
  assert.equal(viaLocalhost, 200);
});

/** Let other work run until `done()` holds; no clock is waited on. */
async function until(done: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 500 && !done(); i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(done(), true, what);
}

/** A token endpoint that holds its answer until the test lets go. */
function heldToken(answer: [number, unknown]) {
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  return { token: async (): Promise<[number, unknown]> => (await gate, answer), release };
}

test("a logout while a login is still being finished wins: the tokens that arrive afterwards are not kept, and are revoked", async (t) => {
  const fake = await fakeAuth(t);
  const h = await start(t, fake);
  const held = heldToken([200, { access_token: ACCESS_1, refresh_token: REFRESH_1, token_type: "Bearer", expires_in: 3600 }]);
  fake.token = held.token;

  const { state } = (await h.call("GET", "/auth/start")).json;
  const finishing = h.call("GET", `/oauth/callback?code=${CODE}&state=${encodeURIComponent(state)}`);
  await until(() => fake.tokens().length === 1, "the code is at the token endpoint");
  // The user logs out now. There is nothing to revoke yet.
  assert.deepEqual((await h.call("POST", "/auth/logout")).json, { ok: true, revoked: false });
  held.release();

  const done = await finishing;
  assert.equal(done.status, 409);
  assert.ok(done.text.includes("登入失敗"));
  assert.equal(done.text.includes("登入成功"), false);
  assert.deepEqual((await h.call("GET", "/auth/status")).json, { authenticated: false }, "logged out means logged out");
  assert.equal((await h.call("GET", "/mcp/tools")).status, 401);
  // What Higgsfield issued in the meantime is not left alive.
  await until(() => fake.revocations().length === 2, "the late tokens are revoked");
  assert.deepEqual(fake.revocations().map((request) => [request.form.token, request.form.token_type_hint]), [[REFRESH_1, "refresh_token"], [ACCESS_1, "access_token"]]);
  assertNoSecret(h, fake, "a logout during a login");
});

test("a logout while a refresh is under way revokes what the refresh brought, not only what it replaced", async (t) => {
  // On the client itself, so the order is exact: the refresh is at the token endpoint when logout() is called.
  const fake = await fakeAuth(t);
  const time = clock();
  const client = createOAuthClient({ metadataUrl: `${fake.base}/.well-known/oauth-authorization-server`, now: time.now });
  const { state } = await client.start();
  await client.finish(new URLSearchParams({ code: CODE, state }));
  const held = heldToken([200, { access_token: ACCESS_2, refresh_token: REFRESH_2, token_type: "Bearer", expires_in: 3600 }]);
  fake.token = held.token;

  time.time.now += 3600 * 1000 - 30 * 1000;
  const asking = client.accessToken().catch(() => "refused"); // inside the last minute: a refresh starts
  await until(() => fake.tokens().length === 2, "the refresh is at the token endpoint");
  const leaving = client.logout();
  held.release();
  await asking;
  assert.deepEqual(await leaving, { revoked: true });

  assert.deepEqual(await client.status(), { authenticated: false });
  // The refresh token Higgsfield rotated to is the one that is still good there: that is the one to revoke.
  const revoked = fake.revocations().map((request) => request.form.token);
  assert.equal(revoked.includes(REFRESH_2), true, "the rotated refresh token is revoked");
  assert.equal(revoked.includes(ACCESS_2), true, "and the access token that came with it");
  assert.equal(fake.tokens().length, 2, "nothing was refreshed again");
});

test("a secret that a cut would split is cut out first: no half of a token is left in an error", async (t) => {
  const fake = await fakeAuth(t);
  const time = clock();
  const h = await start(t, fake, { oauth: { now: time.now } });
  await login(h);
  // The description is kept to 200 characters: the refresh token sits right across that line.
  time.time.now += 3600 * 1000 + 1;
  fake.token = (form) => [500, { error: "server_error", error_description: `${"x".repeat(190)}${form.refresh_token} and more` }];
  const tools = await h.call("GET", "/mcp/tools");
  assert.equal(tools.status, 502);
  assert.equal(tools.text.includes(REFRESH_1.slice(0, 6)), false, "not even the start of the refresh token");
  assert.equal(tools.json.error, `Higgsfield's token endpoint refused (server_error: ${"x".repeat(190)}[redacted])`);
});

test("the account routes refuse a cross-site request that names no origin: an image tag or a link on another site starts nothing", async (t) => {
  const fake = await fakeAuth(t);
  const h = await start(t, fake);
  await login(h);
  const before = fake.requests.length;
  // What a browser sends for <img src>, a link or a form GET on another site: no Origin, and Sec-Fetch-Site says where from.
  for (const [method, path] of [["GET", "/auth/start"], ["GET", "/auth/status"], ["GET", "/mcp/tools"], ["POST", "/auth/logout"]]) {
    const crossSite = await h.call(method, path, { "Sec-Fetch-Site": "cross-site" });
    assert.equal(crossSite.status, 403, `${method} ${path}`);
    assert.match(crossSite.json.error, /cross-site/);
  }
  assert.equal(fake.requests.length, before, "none of them reached the authorization server");
  assert.equal((await h.call("GET", "/auth/status")).json.authenticated, true, "and nobody was logged out");

  // The extension says who it is; a tab opened by hand, curl and a page of this machine are not cross-site.
  assert.equal((await h.call("GET", "/auth/status", { "Sec-Fetch-Site": "cross-site", Origin: "chrome-extension://abcdefghijklmnop" })).status, 200);
  assert.equal((await h.call("GET", "/auth/status", { "Sec-Fetch-Site": "none" })).status, 200);
  assert.equal((await h.call("GET", "/auth/status", { "Sec-Fetch-Site": "same-origin" })).status, 200);
  assert.equal((await h.call("GET", "/auth/status", { "Sec-Fetch-Site": "same-site" })).status, 200);
  assert.equal((await h.call("GET", "/auth/status")).status, 200);
  // The redirect back from Higgsfield is a cross-site navigation by its nature: it is let in, and judged by its state.
  const started = await h.call("GET", "/auth/start");
  const back = await h.call("GET", `/oauth/callback?code=${CODE}&state=${encodeURIComponent(started.json.state)}`, { "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate" });
  assert.equal(back.status, 200);
  // The rest of the server is as it was.
  assert.equal((await h.call("GET", "/health", { "Sec-Fetch-Site": "cross-site" })).status, 200);
});

test("these tests never left this machine", () => {
  // Runs last: every request above went to a loopback address, or was refused before it was made.
  assert.deepEqual(LEFT_THE_MACHINE, []);
});
