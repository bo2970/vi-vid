import { createHash, randomBytes } from "node:crypto";

import { isLoopbackUrl } from "./llm.ts";

/**
 * Higgsfield account login: OAuth 2.1 authorization code + PKCE (S256), as a public client
 * identified by a Client ID Metadata Document (CIMD). No client secret exists anywhere.
 *
 * The tokens live in this module's memory and nowhere else: not on disk, not in a response,
 * not in a log line, not in an error message. A server restart means logging in again.
 */

/**
 * The client id: the URL of the metadata document, served by GitHub Pages from
 * `docs/.well-known/higgsfield-client.json`. Frozen — changing it makes a different client.
 */
export const HIGGSFIELD_CLIENT_ID = "https://bo2970.github.io/vi-vid/.well-known/higgsfield-client.json";
/** The one redirect URI the metadata document registers: this server, on this machine, on its default port. */
export const HIGGSFIELD_REDIRECT_URI = "http://127.0.0.1:8787/oauth/callback";
/** Higgsfield's authorization server metadata (RFC 8414): where the endpoints are read from, at login. */
export const HIGGSFIELD_OAUTH_METADATA_URL = "https://higgsfield.ai/_clerk/.well-known/oauth-authorization-server";
/** The protected resource the tokens are for (RFC 8707): Higgsfield's MCP endpoint. */
export const HIGGSFIELD_MCP_URL = "https://mcp.higgsfield.ai/mcp";
/**
 * Scopes asked for: an identity for the MCP server to go by, and `offline_access` for a
 * refresh token. Narrowed to what the authorization server lists, when it lists any.
 */
export const HIGGSFIELD_SCOPE = "openid email offline_access";

const STATE_TTL_MS = 10 * 60 * 1000;
/** A token this close to its end is refreshed before it is used. */
const REFRESH_SKEW_MS = 60 * 1000;
const REQUEST_TIMEOUT_MS = 30 * 1000;
/** Logins that may be waiting for their redirect at once; the oldest gives way. */
const MAX_PENDING = 10;
const MAX_RESPONSE_CHARS = 256 * 1024;

export interface OAuthOptions {
  /** Default: `HIGGSFIELD_CLIENT_ID`. */
  clientId?: string;
  /** Default: `HIGGSFIELD_REDIRECT_URI`. */
  redirectUri?: string;
  /** The RFC 8414 metadata document. Default: `HIGGSFIELD_OAUTH_METADATA_URL`. */
  metadataUrl?: string;
  /** The `resource` the tokens are asked for; `""` leaves the parameter out. Default: `HIGGSFIELD_MCP_URL`. */
  resource?: string;
  /** Default: `HIGGSFIELD_SCOPE`. */
  scope?: string;
  /** Default: the built-in `fetch`. */
  fetch?: typeof fetch;
  /** The clock, in ms. Default: `Date.now`. */
  now?: () => number;
  /** How long a login may take between `/auth/start` and the redirect. Default: 10 min. */
  stateTtlMs?: number;
  /** Give up on a request to the authorization server after this long. Default: 30 s. */
  timeoutMs?: number;
}

/** A refusal with the HTTP status the server answers it with. The message is safe to show: it never holds a token. */
export class OAuthError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "OAuthError";
    this.status = status;
  }
}

export interface AuthStatus {
  authenticated: boolean;
  /** When the access token in use ends (ISO 8601), if the authorization server said. */
  expiresAt?: string;
}

export interface OAuthClient {
  /** A new login: the URL to open in the browser, and the single-use `state` that comes back with the code. */
  start(): Promise<{ url: string; state: string }>;
  /** The redirect's query: checks the state (once), trades the code for tokens and keeps them. Throws `OAuthError`. */
  finish(query: URLSearchParams): Promise<void>;
  /** Whether a login is held. A token about to end is refreshed first, when there is a refresh token. */
  status(): Promise<AuthStatus>;
  /** A bearer token good for at least the next minute. Throws `OAuthError` (401) without a login. */
  accessToken(): Promise<string>;
  /** Revoke what is held, as far as the authorization server lets us, and forget it either way. */
  logout(): Promise<{ revoked: boolean }>;
  /** `text` with every secret this client knows cut out of it. */
  redact(text: string): string;
}

interface Endpoints {
  authorization: string;
  token: string;
  revocation?: string;
  /** `scopes_supported`, when the document has it. */
  scopes?: string[];
}

interface Pending {
  verifier: string;
  expiresAt: number;
}

interface Tokens {
  accessToken: string;
  refreshToken?: string;
  /** ms; `undefined` when the authorization server gave no `expires_in`. */
  expiresAt?: number;
}

/** RFC 7636: 32 random bytes, base64url — a 43-character verifier of unreserved characters. */
export function createVerifier(): string {
  return randomBytes(32).toString("base64url");
}

/** RFC 7636, `S256`: base64url(SHA-256(verifier)), no padding. */
export function challengeFor(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

/** Whether a socket's remote address is this machine (`127.0.0.0/8`, `::1`, or the first as an IPv4-mapped address). */
export function isLoopbackAddress(address: string | undefined): boolean {
  if (address === undefined) {
    return false;
  }
  const plain = address.startsWith("::ffff:") ? address.slice("::ffff:".length) : address;
  return plain === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(plain);
}

export function createOAuthClient(options: OAuthOptions = {}): OAuthClient {
  const clientId = options.clientId ?? HIGGSFIELD_CLIENT_ID;
  const redirectUri = options.redirectUri ?? HIGGSFIELD_REDIRECT_URI;
  const metadataUrl = options.metadataUrl ?? HIGGSFIELD_OAUTH_METADATA_URL;
  const resource = options.resource ?? HIGGSFIELD_MCP_URL;
  const scope = options.scope ?? HIGGSFIELD_SCOPE;
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const stateTtlMs = options.stateTtlMs ?? STATE_TTL_MS;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;

  let endpoints: Endpoints | undefined;
  /** Insertion-ordered, so the first entry is the oldest login still waiting. */
  const pending = new Map<string, Pending>();
  let tokens: Tokens | undefined;
  /** Bumped whenever the tokens are replaced or dropped: a refresh that started before that does not write its answer. */
  let generation = 0;
  let refreshing: Promise<void> | undefined;
  /** Bumped by every logout: a login that was still being finished when one happened is not kept. */
  let logouts = 0;
  /** Secrets seen in flight (a code, a verifier) that an error message must not repeat. */
  const transient = new Set<string>();

  function redact(text: string): string {
    let clean = text;
    for (const secret of [tokens?.accessToken, tokens?.refreshToken, ...transient]) {
      if (secret !== undefined && secret !== "") {
        clean = clean.split(secret).join("[redacted]");
      }
    }
    return clean;
  }

  /** One request to the authorization server; the answer's status and body text. Throws `OAuthError` (502) when it cannot be reached. */
  async function request(what: string, url: string, init: RequestInit): Promise<{ status: number; text: string }> {
    try {
      // Never followed: a redirect would carry the form — code, verifier or token — somewhere else.
      const res = await fetchImpl(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
      const text = (await res.text()).slice(0, MAX_RESPONSE_CHARS);
      return { status: res.status, text };
    } catch (err) {
      const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
      const reason = timedOut
        ? `no answer within ${Math.round(timeoutMs / 1000)} s — if a firewall prompt for node is waiting, answer it and try again`
        : "the request failed";
      throw new OAuthError(502, `could not reach Higgsfield's ${what} (${reason})`);
    }
  }

  /** The endpoints, read from the metadata document once and kept. Throws `OAuthError` (502). */
  async function discover(): Promise<Endpoints> {
    if (endpoints) {
      return endpoints;
    }
    const { status, text } = await request("OAuth metadata", metadataUrl, { headers: { Accept: "application/json" } });
    const document = status === 200 ? parseObject(text) : undefined;
    if (!document) {
      throw new OAuthError(502, `Higgsfield's OAuth metadata could not be read (HTTP ${status})`);
    }
    const authorization = endpointOf(document, "authorization_endpoint");
    const token = endpointOf(document, "token_endpoint");
    if (authorization === undefined || token === undefined) {
      throw new OAuthError(502, "Higgsfield's OAuth metadata has no usable authorization_endpoint and token_endpoint (https is required)");
    }
    const methods = document.code_challenge_methods_supported;
    if (Array.isArray(methods) && !methods.includes("S256")) {
      throw new OAuthError(502, "Higgsfield's OAuth metadata does not list S256 for PKCE: login is not attempted without it");
    }
    const scopes = document.scopes_supported;
    endpoints = {
      authorization,
      token,
      revocation: endpointOf(document, "revocation_endpoint"),
      scopes: Array.isArray(scopes) ? scopes.filter((entry): entry is string => typeof entry === "string") : undefined,
    };
    return endpoints;
  }

  function forgetExpired(): void {
    const time = now();
    for (const [state, entry] of pending) {
      if (entry.expiresAt <= time) {
        pending.delete(state);
        transient.delete(entry.verifier);
      }
    }
  }

  async function start(): Promise<{ url: string; state: string }> {
    const found = await discover();
    forgetExpired();
    const state = randomBytes(32).toString("base64url");
    const verifier = createVerifier();
    pending.set(state, { verifier, expiresAt: now() + stateTtlMs });
    transient.add(verifier);
    while (pending.size > MAX_PENDING) {
      const oldest = pending.entries().next().value;
      if (oldest === undefined) {
        break;
      }
      pending.delete(oldest[0]);
      transient.delete(oldest[1].verifier);
    }

    const url = new URL(found.authorization);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", clientId);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", challengeFor(verifier));
    url.searchParams.set("code_challenge_method", "S256");
    const wanted = scope.split(/\s+/).filter((entry) => entry !== "" && (found.scopes === undefined || found.scopes.includes(entry)));
    if (wanted.length > 0) {
      url.searchParams.set("scope", wanted.join(" "));
    }
    if (resource !== "") {
      url.searchParams.set("resource", resource);
    }
    return { url: url.toString(), state };
  }

  /** POST a grant to the token endpoint and keep what comes back. Throws `OAuthError`; `invalid_grant` is a 400. */
  async function grant(form: Record<string, string>, keepRefreshToken?: string): Promise<Tokens> {
    const found = await discover();
    const body = new URLSearchParams({ ...form, client_id: clientId });
    if (resource !== "") {
      body.set("resource", resource);
    }
    const { status, text } = await request("token endpoint", found.token, {
      method: "POST",
      // A public client: no Authorization header and no client_secret — PKCE is what proves who asks.
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: body.toString(),
    });
    const answer = parseObject(text);
    if (status !== 200 || !answer) {
      // Cut the secrets out first, then to length: a cut through the middle of a token would leave half of it unrecognized.
      const code = typeof answer?.error === "string" ? redact(answer.error).slice(0, 80) : `HTTP ${status}`;
      const detail = typeof answer?.error_description === "string" ? `: ${redact(answer.error_description).slice(0, 200)}` : "";
      throw new OAuthError(answer?.error === "invalid_grant" ? 400 : 502, `Higgsfield's token endpoint refused (${code}${detail})`);
    }
    const accessToken = answer.access_token;
    if (typeof accessToken !== "string" || accessToken === "") {
      throw new OAuthError(502, "Higgsfield's token endpoint answered without an access_token");
    }
    if (typeof answer.token_type === "string" && answer.token_type.toLowerCase() !== "bearer") {
      throw new OAuthError(502, "Higgsfield's token endpoint issued a token that is not a bearer token");
    }
    // A number of seconds by the spec; some servers send it as a string of digits.
    const expiresIn = typeof answer.expires_in === "string" && /^\d+$/.test(answer.expires_in) ? Number(answer.expires_in) : answer.expires_in;
    const refreshToken = typeof answer.refresh_token === "string" && answer.refresh_token !== "" ? answer.refresh_token : keepRefreshToken;
    return {
      accessToken,
      refreshToken,
      expiresAt: typeof expiresIn === "number" && Number.isFinite(expiresIn) && expiresIn > 0 ? now() + expiresIn * 1000 : undefined,
    };
  }

  async function finish(query: URLSearchParams): Promise<void> {
    forgetExpired();
    const state = query.get("state") ?? "";
    const entry = pending.get(state);
    if (!entry) {
      throw new OAuthError(400, "this login link is not valid any more: the state is unknown, already used, or older than 10 minutes");
    }
    // Single use: whatever happens next, this state is spent.
    pending.delete(state);
    try {
      const refused = query.get("error");
      if (refused !== null) {
        const detail = query.get("error_description");
        throw new OAuthError(400, `Higgsfield did not authorize the login (${redact(refused).slice(0, 80)}${detail ? `: ${redact(detail).slice(0, 200)}` : ""})`);
      }
      const code = query.get("code") ?? "";
      if (code === "") {
        throw new OAuthError(400, "the redirect carried no authorization code");
      }
      transient.add(code);
      const loggedOut = logouts;
      try {
        const fresh = await grant({ grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: entry.verifier });
        if (logouts !== loggedOut) {
          // Someone logged out while the code was being traded: that stands. What just arrived is given back, not kept.
          await revoke(fresh);
          throw new OAuthError(409, "logged out while this login was being finished: nothing was kept — log in again");
        }
        generation += 1;
        tokens = fresh;
      } finally {
        transient.delete(code);
      }
    } finally {
      transient.delete(entry.verifier);
    }
  }

  function due(held: Tokens): boolean {
    return held.expiresAt !== undefined && held.expiresAt - now() <= REFRESH_SKEW_MS;
  }

  /** Refresh once, however many callers are waiting for it: a rotated refresh token must not be sent twice. */
  function refresh(): Promise<void> {
    if (refreshing) {
      return refreshing;
    }
    const held = tokens;
    if (!held?.refreshToken) {
      return Promise.resolve();
    }
    const started = generation;
    const { refreshToken } = held;
    const run = (async () => {
      try {
        const fresh = await grant({ grant_type: "refresh_token", refresh_token: refreshToken }, refreshToken);
        if (generation === started) {
          generation += 1;
          tokens = fresh;
        }
      } catch (err) {
        // The refresh token is spent or revoked: this login is over. Anything else may pass — the tokens stay.
        if (err instanceof OAuthError && err.status === 400 && generation === started) {
          generation += 1;
          tokens = undefined;
        }
        throw err;
      }
    })();
    refreshing = run.finally(() => {
      refreshing = undefined;
    });
    return refreshing;
  }

  async function accessToken(): Promise<string> {
    if (tokens && due(tokens) && tokens.refreshToken) {
      try {
        await refresh();
      } catch (err) {
        if (!tokens) {
          throw new OAuthError(401, "the Higgsfield login has ended (the refresh was refused): log in again");
        }
        // Could not ask: the token in hand is used while it lasts.
        if (tokens.expiresAt !== undefined && tokens.expiresAt <= now()) {
          throw err;
        }
      }
    }
    if (tokens && tokens.expiresAt !== undefined && tokens.expiresAt <= now() && !tokens.refreshToken) {
      generation += 1;
      tokens = undefined;
    }
    if (!tokens) {
      throw new OAuthError(401, "not logged in: log in with Higgsfield in the extension's settings first");
    }
    return tokens.accessToken;
  }

  async function status(): Promise<AuthStatus> {
    try {
      await accessToken();
    } catch {
      // Not logged in, or the refresh could not be asked for right now: what is held decides below.
    }
    if (!tokens) {
      return { authenticated: false };
    }
    return tokens.expiresAt === undefined ? { authenticated: true } : { authenticated: true, expiresAt: new Date(tokens.expiresAt).toISOString() };
  }

  /**
   * Revoke `held` at the authorization server (RFC 7009): the refresh token first — revoking it
   * ends the grant — and the access token as well, for a server that keeps them apart.
   * Resolves to whether both were confirmed; `false` when there is no revocation endpoint.
   */
  async function revoke(held: Tokens): Promise<boolean> {
    const revocation = endpoints?.revocation;
    if (revocation === undefined) {
      return false;
    }
    const targets: [string, string][] = [];
    if (held.refreshToken) {
      targets.push([held.refreshToken, "refresh_token"]);
    }
    targets.push([held.accessToken, "access_token"]);
    let revoked = true;
    for (const [token, hint] of targets) {
      try {
        const { status: answered } = await request("revocation endpoint", revocation, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
          body: new URLSearchParams({ token, token_type_hint: hint, client_id: clientId }).toString(),
        });
        revoked &&= answered === 200;
      } catch {
        revoked = false;
      }
    }
    return revoked;
  }

  async function logout(): Promise<{ revoked: boolean }> {
    // A refresh under way is let finish first: what it brings is what is alive at Higgsfield, and so what has to be revoked.
    if (refreshing) {
      await refreshing.catch(() => {});
    }
    const held = tokens;
    // Forgotten before anything is asked of the authorization server: whatever it says, this server holds nothing afterwards.
    logouts += 1;
    generation += 1;
    tokens = undefined;
    for (const entry of pending.values()) {
      transient.delete(entry.verifier);
    }
    pending.clear();
    return { revoked: held ? await revoke(held) : false };
  }

  return { start, finish, status, accessToken, logout, redact };
}

/** An endpoint of the metadata document: an `https://` URL (plain http only on this machine, for tests), else `undefined`. */
function endpointOf(document: Record<string, unknown>, name: string): string | undefined {
  const value = document[name];
  if (typeof value !== "string") {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  return url.protocol === "https:" || (url.protocol === "http:" && isLoopbackUrl(value)) ? value : undefined;
}

function parseObject(text: string): Record<string, unknown> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
}
