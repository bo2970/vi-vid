import { HIGGSFIELD_MCP_URL } from "./oauth.ts";

/**
 * The least of an MCP client that shows what a server offers: `initialize`, then `tools/list`,
 * over streamable HTTP with a bearer token. Nothing is called here — no `tools/call` — so
 * nothing is generated and nothing is spent. (Generation through MCP is the `higgsfield-mcp`
 * adapter's, `packages/providers/src/higgsfield-mcp.ts`: brief 019.)
 */

/** The protocol revision this client asks for; the server answers with the one it will speak. */
export const MCP_PROTOCOL_VERSION = "2025-06-18";
export const MCP_CLIENT_INFO = { name: "vivid", version: "0.0.0" };

const REQUEST_TIMEOUT_MS = 30 * 1000;
/** `tools/list` pages followed before giving up on a server that never stops handing out cursors. */
const MAX_PAGES = 20;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

export interface McpOptions {
  /** The MCP endpoint. Default: `HIGGSFIELD_MCP_URL`. */
  url?: string;
  /** Default: the built-in `fetch`. */
  fetch?: typeof fetch;
  /** Give up on one request after this long. Default: 30 s. */
  timeoutMs?: number;
}

/** A failure with the HTTP status the server answers it with. The message never holds the token. */
export class McpError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "McpError";
    this.status = status;
  }
}

export interface McpToolList {
  /** The result of `initialize`, as the server sent it: `protocolVersion`, `capabilities`, `serverInfo`, `instructions`. */
  initialize: Record<string, unknown>;
  /** Every tool of `tools/list`, all pages, exactly as the server sent them. */
  tools: unknown[];
}

/**
 * Open a session with `accessToken`, list the tools, close the session. Throws `McpError`:
 * `401` when the server does not take the token, `502` for anything else that goes wrong.
 */
export async function listMcpTools(accessToken: string, options: McpOptions = {}): Promise<McpToolList> {
  const url = options.url ?? HIGGSFIELD_MCP_URL;
  const fetchImpl = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const redact = (text: string): string => text.split(accessToken).join("[redacted]");
  /** What every request after `initialize` carries besides the token: the session, and the revision agreed on. */
  const session: Record<string, string> = {};
  let nextId = 1;

  /** POST one JSON-RPC message. A request resolves to its `result`; a notification (no `id`) to `undefined`. */
  async function post(method: string, params: Record<string, unknown> | undefined, notification = false): Promise<Record<string, unknown> | undefined> {
    const id = notification ? undefined : nextId++;
    const message: Record<string, unknown> = { jsonrpc: "2.0", ...(id === undefined ? {} : { id }), method, ...(params === undefined ? {} : { params }) };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      let res: Response;
      try {
        res = await fetchImpl(url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            ...session,
          },
          body: JSON.stringify(message),
          // Never followed: a redirect would carry the bearer token somewhere else.
          redirect: "manual",
          signal: controller.signal,
        });
      } catch {
        throw new McpError(502, `could not reach the MCP server for ${method} (${unreachable(controller, timeoutMs)})`);
      }
      const sessionId = res.headers.get("mcp-session-id");
      if (sessionId !== null && sessionId !== "") {
        session["Mcp-Session-Id"] = sessionId;
      }
      if (res.status === 401 || res.status === 403) {
        await res.body?.cancel().catch(() => {});
        const challenge = res.headers.get("www-authenticate");
        // The token is cut out first, then the text to length: a cut through a token would leave half of it unrecognized.
        const why = challenge ? `: ${redact(challenge).slice(0, 300)}` : "";
        throw new McpError(res.status === 401 ? 401 : 502, `the MCP server did not accept the login for ${method} (HTTP ${res.status}${why})`);
      }
      if (notification) {
        await res.body?.cancel().catch(() => {});
        if (!res.ok) {
          throw new McpError(502, `the MCP server refused ${method} (HTTP ${res.status})`);
        }
        return undefined;
      }
      if (!res.ok) {
        const detail = redact(await readText(res).catch(() => "")).slice(0, 300);
        throw new McpError(502, `the MCP server answered ${method} with HTTP ${res.status}${detail ? `: ${detail}` : ""}`);
      }
      let reply: Record<string, unknown> | undefined;
      try {
        reply = (res.headers.get("content-type") ?? "").includes("text/event-stream") ? await readEventStream(res, id as number) : pick(parse(await readText(res)), id as number);
      } catch (err) {
        if (err instanceof McpError) {
          throw err;
        }
        throw new McpError(502, `the MCP server's answer to ${method} could not be read (${unreachable(controller, timeoutMs)})`);
      }
      if (!reply) {
        throw new McpError(502, `the MCP server's answer to ${method} is not a JSON-RPC response`);
      }
      const failure = asRecord(reply.error);
      if (failure) {
        const text = typeof failure.message === "string" ? redact(failure.message).slice(0, 300) : "no message";
        throw new McpError(502, `MCP ${method} failed (${redact(String(failure.code)).slice(0, 40)}): ${text}`);
      }
      const result = asRecord(reply.result);
      if (!result) {
        throw new McpError(502, `the MCP server's answer to ${method} has no result`);
      }
      return result;
    } finally {
      clearTimeout(timer);
    }
  }

  const initialize = (await post("initialize", {
    protocolVersion: MCP_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: MCP_CLIENT_INFO,
  })) as Record<string, unknown>;
  if (typeof initialize.protocolVersion === "string" && /^[\x21-\x7e]{1,40}$/.test(initialize.protocolVersion)) {
    session["MCP-Protocol-Version"] = initialize.protocolVersion;
  }
  try {
    await post("notifications/initialized", undefined, true);
    const tools: unknown[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const result = (await post("tools/list", cursor === undefined ? undefined : { cursor })) as Record<string, unknown>;
      if (!Array.isArray(result.tools)) {
        throw new McpError(502, "the MCP server's answer to tools/list has no tools array");
      }
      tools.push(...result.tools);
      if (typeof result.nextCursor !== "string" || result.nextCursor === "") {
        return { initialize, tools };
      }
      cursor = result.nextCursor;
    }
    throw new McpError(502, `the MCP server kept paging tools/list after ${MAX_PAGES} pages`);
  } finally {
    // The session was only for this look: say goodbye when the server gave one. Best effort — it may answer 405.
    if (session["Mcp-Session-Id"] !== undefined) {
      await fetchImpl(url, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${accessToken}`, ...session },
        redirect: "manual",
        signal: AbortSignal.timeout(Math.min(timeoutMs, 5000)),
      })
        .then((res) => res.body?.cancel())
        .catch(() => {});
    }
  }
}

function unreachable(controller: AbortController, timeoutMs: number): string {
  return controller.signal.aborted
    ? `no answer within ${Math.round(timeoutMs / 1000)} s — if a firewall prompt for node is waiting, answer it and try again`
    : "the request failed";
}

/** The body as text, up to `MAX_RESPONSE_BYTES`; more than that is not an answer this client reads. */
async function readText(res: Response): Promise<string> {
  let text = "";
  await readChunks(res, (chunk) => {
    text += chunk;
    return false;
  });
  return text;
}

/** Feed the decoded body to `onChunk` until it returns `true` or the body ends; the rest is cancelled. */
async function readChunks(res: Response, onChunk: (chunk: string) => boolean): Promise<void> {
  if (!res.body) {
    return;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        onChunk(decoder.decode());
        return;
      }
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) {
        throw new McpError(502, "the MCP server's answer is larger than 4 MiB");
      }
      if (onChunk(decoder.decode(value, { stream: true }))) {
        return;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/**
 * Read a `text/event-stream` body until the JSON-RPC response to request `id` arrives. The
 * server may send its own requests and notifications first (they are skipped), and need not
 * close the stream afterwards — so the reading stops at the response, not at the end.
 */
async function readEventStream(res: Response, id: number): Promise<Record<string, unknown> | undefined> {
  const seen: { reply?: Record<string, unknown> } = {};
  /** Complete lines not yet made into an event, with `\n` endings. */
  let buffer = "";
  /** A `\r` at the very end of a chunk: whether it is half of a `\r\n` shows with the next chunk. */
  let carry = "";
  const take = (event: string): void => {
    const data: string[] = [];
    for (const line of event.split("\n")) {
      if (line.startsWith("data:")) {
        data.push(line.slice(line.startsWith("data: ") ? 6 : 5));
      }
    }
    if (data.length > 0) {
      seen.reply ??= pick(parse(data.join("\n")), id);
    }
  };
  await readChunks(res, (chunk) => {
    let text = carry + chunk;
    carry = text.endsWith("\r") ? "\r" : "";
    text = carry === "" ? text : text.slice(0, -1);
    buffer += text.replace(/\r\n?/g, "\n");
    let end = buffer.indexOf("\n\n");
    while (end !== -1 && !seen.reply) {
      take(buffer.slice(0, end));
      buffer = buffer.slice(end + 2);
      end = buffer.indexOf("\n\n");
    }
    return seen.reply !== undefined;
  });
  if (!seen.reply && buffer.trim() !== "") {
    take(buffer); // a last event the server did not end with a blank line
  }
  return seen.reply;
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The JSON-RPC response to request `id` in `value`: a single message, or one of a batch. */
function pick(value: unknown, id: number): Record<string, unknown> | undefined {
  for (const candidate of Array.isArray(value) ? value : [value]) {
    const message = asRecord(candidate);
    if (message && message.id === id && (Object.hasOwn(message, "result") || Object.hasOwn(message, "error"))) {
      return message;
    }
  }
  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}
