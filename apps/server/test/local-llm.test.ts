// Brief 014 — the zero-key local path: an LLM on this machine needs no API key, and it is
// unloaded before local video generation starts. Hermetic: the "local LLM" is an HTTP server on
// an ephemeral loopback port (or a fake fetch), ComfyUI is simulated, nothing leaves the machine.
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import type { TestContext } from "node:test";

import { ComfyProvider, MockProvider } from "../../../packages/providers/src/index.ts";
import {
  LOCAL_SPLIT_TIMEOUT_MS,
  MATURE_RULE,
  OLLAMA_DEFAULT_URL,
  SPLIT_TIMEOUT_MS,
  createLlmUnloader,
  isLoopbackUrl,
  parseScenePlan,
  splitScenes,
  splitSystemPrompt,
} from "../src/llm.ts";
import type { LocalLlmHint } from "../src/llm.ts";
import { createServer } from "../src/server.ts";
import type { ServerOptions } from "../src/server.ts";

const TEXT = "他推開門，走進了雨裡。她在舊橋下等著，手裡提著燈。";
const PLAN = {
  style: "Muted watercolor look. Mara: tall, red scarf.",
  scenes: [
    { title: "Into the rain", prompt: "A man walks into heavy rain at dusk, cinematic." },
    { title: "Under the bridge", prompt: "Mara, tall with a red scarf, waits under a stone bridge holding a lantern." },
  ],
};
const LOCAL_MODEL = "any-local-model:latest";
const CLOUD_KEY = "sk-llm-SECRET-9876543210";

interface Reply {
  status: number;
  text: string;
  json: any;
}

/** Boot a ViVid server on an ephemeral loopback port; it is torn down when the test ends. */
async function start(t: TestContext, opts: ServerOptions = {}) {
  const logs: string[] = [];
  const server = createServer({ log: (line) => logs.push(line), ...opts });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  async function call(method: string, path: string, body?: unknown): Promise<Reply> {
    const init: RequestInit = { method };
    if (body !== undefined) {
      init.headers = { "Content-Type": "application/json" };
      init.body = JSON.stringify(body);
    }
    const res = await fetch(base + path, init);
    const text = await res.text();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { status: res.status, text, json };
  }
  return { call, logs };
}

interface LlmRequest {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: any;
}

/**
 * A stand-in for a local OpenAI-compatible LLM server (Ollama's `/v1`): a real HTTP server on
 * loopback that takes no key and answers every chat completion with `reply()`.
 */
async function localLlmServer(t: TestContext, reply: () => string) {
  const requests: LlmRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      requests.push({ method: req.method ?? "", path: req.url ?? "", headers: req.headers, body: raw === "" ? undefined : JSON.parse(raw) });
      if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
        res.writeHead(404, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "not found" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "chatcmpl-1", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: reply() } }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, requests };
}

/** A fake `fetch` for the LLM call that records what it was asked and answers with the plan. */
function recordingLlm() {
  const calls: { url: string; headers: Headers; body: any }[] = [];
  const impl = (async (url: string | URL | Request, init: RequestInit = {}) => {
    calls.push({ url: String(url), headers: new Headers(init.headers), body: JSON.parse(String(init.body)) });
    return Response.json({ choices: [{ message: { role: "assistant", content: JSON.stringify(PLAN) } }] });
  }) as typeof fetch;
  return { fetch: impl, calls };
}

// ---- Which base URLs are "this machine" ---------------------------------------------------------

test("isLoopbackUrl: localhost, 127.0.0.0/8 and [::1] are this machine; nothing else is", () => {
  for (const local of [
    "http://127.0.0.1:11434/v1",
    "http://127.0.0.1:11434/v1/",
    "http://localhost:11434/v1",
    "http://LOCALHOST:8080/v1",
    "http://[::1]:11434/v1",
    "http://127.8.9.10/v1",
    "http://127.1:11434/v1", // the URL parser reads it as 127.0.0.1
    "https://localhost/v1",
  ]) {
    assert.equal(isLoopbackUrl(local), true, local);
  }
  for (const remote of [
    "https://openrouter.ai/api/v1",
    "http://192.168.1.50:11434/v1",
    "http://10.0.0.7:11434/v1",
    "http://0.0.0.0:11434/v1",
    "http://spark.local:11434/v1",
    "http://localhost.example.com/v1",
    "http://127.0.0.1.example.com/v1",
    "http://example.com/127.0.0.1",
    "http://example.com/?u=http://127.0.0.1",
    "http://user@example.com:11434/v1",
    "ftp://127.0.0.1/v1",
    "file:///etc/passwd",
    "127.0.0.1:11434/v1",
    "localhost",
    "",
  ]) {
    assert.equal(isLoopbackUrl(remote), false, remote);
  }
});

// ---- /split without a key ------------------------------------------------------------------------

test("zero keys: POST /split to a mocked local OpenAI-compatible server works with no apiKey at all, in mature \"off\" mode", async (t) => {
  const llm = await localLlmServer(t, () => JSON.stringify(PLAN));
  const { call, logs } = await start(t); // the real fetch: the request really goes to the loopback server

  const res = await call("POST", "/split", { text: TEXT, llm: { baseUrl: llm.baseUrl, model: LOCAL_MODEL }, mature: "off" });
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.json, PLAN);

  assert.equal(llm.requests.length, 1);
  const [request] = llm.requests;
  assert.equal(request.method, "POST");
  assert.equal(request.path, "/v1/chat/completions");
  // No key was given, so no credential of any kind was sent — not even an empty `Bearer`.
  assert.equal(request.headers.authorization, undefined);
  assert.equal(Object.keys(request.headers).some((name) => /auth|key|token/i.test(name)), false);
  assert.equal(request.body.model, LOCAL_MODEL);
  // `mature: "off"` — the faithful mode: the implied-moment rule is not in the prompt.
  assert.equal(request.body.messages[0].content, splitSystemPrompt("off"));
  assert.equal(request.body.messages[0].content.includes("Mature content"), false);
  assert.equal(request.body.messages[1].content.startsWith(TEXT), true);
  assert.deepEqual(logs, [logs[0]]);
  assert.match(logs[0], /^POST \/split 200 \d+ms$/);

  // The default is still "adapt", local or not.
  const adapted = await call("POST", "/split", { text: TEXT, llm: { baseUrl: llm.baseUrl, model: LOCAL_MODEL } });
  assert.equal(adapted.status, 200);
  assert.ok(llm.requests[1].body.messages[0].content.includes(MATURE_RULE));
});

test("a loopback LLM base URL needs no key: omitted, empty, blank or null all go through keyless", async (t) => {
  const llm = recordingLlm();
  const { call } = await start(t, { llmFetch: llm.fetch });
  const bases = ["http://127.0.0.1:11434/v1", "http://localhost:11434/v1", "http://[::1]:11434/v1", "http://127.0.0.1:8080/v1/"];
  const keyless: Record<string, unknown>[] = [{}, { apiKey: "" }, { apiKey: "   " }, { apiKey: null }];
  for (const baseUrl of bases) {
    for (const key of keyless) {
      const res = await call("POST", "/split", { text: TEXT, llm: { baseUrl, model: LOCAL_MODEL, ...key } });
      assert.equal(res.status, 200, `${baseUrl} ${JSON.stringify(key)}: ${res.text}`);
      assert.deepEqual(res.json, PLAN);
    }
  }
  assert.equal(llm.calls.length, bases.length * keyless.length);
  for (const sent of llm.calls) {
    assert.equal(sent.headers.has("authorization"), false, sent.url);
    assert.match(sent.url, /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+\/v1\/chat\/completions$/);
  }

  // A key given for a local server is still passed on (llama.cpp's --api-key, a proxy in front).
  const withKey = await call("POST", "/split", { text: TEXT, llm: { baseUrl: bases[0], model: LOCAL_MODEL, apiKey: " local-secret-key " } });
  assert.equal(withKey.status, 200);
  assert.equal(llm.calls.at(-1)?.headers.get("authorization"), "Bearer local-secret-key");

  // Everything else about `llm` is validated as before.
  const before = llm.calls.length;
  for (const [body, expected] of [
    [{ baseUrl: bases[0] }, /llm\.model/],
    [{ baseUrl: bases[0], model: " " }, /llm\.model/],
    [{ baseUrl: bases[0], model: LOCAL_MODEL, apiKey: 42 }, /llm\.apiKey/],
    [{ baseUrl: bases[0], model: LOCAL_MODEL, apiKey: { secret: true } }, /llm\.apiKey/],
    [{ baseUrl: "http://127.0.0.1:11434/v1?x=1", model: LOCAL_MODEL }, /llm\.(apiKey|baseUrl)/],
    [{ model: LOCAL_MODEL }, /llm\.(apiKey|baseUrl)/],
  ] as [unknown, RegExp][]) {
    const res = await call("POST", "/split", { text: TEXT, llm: body });
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.match(res.json.error, expected);
  }
  assert.equal(llm.calls.length, before);
});

test("a non-loopback LLM base URL still requires a key — cloud stays BYOK", async (t) => {
  const llm = recordingLlm();
  const { call } = await start(t, { llmFetch: llm.fetch });
  const remotes = [
    "https://openrouter.ai/api/v1",
    "https://api.openai.com/v1",
    "http://192.168.1.50:11434/v1", // an Ollama on the LAN is not this machine
    "http://0.0.0.0:11434/v1",
    "http://spark.local:11434/v1",
    "http://localhost.example.com/v1",
    "http://127.0.0.1.example.com/v1",
  ];
  for (const baseUrl of remotes) {
    for (const key of [{}, { apiKey: "" }, { apiKey: "  " }, { apiKey: null }, { apiKey: 7 }]) {
      const res = await call("POST", "/split", { text: TEXT, llm: { baseUrl, model: "deepseek/deepseek-chat", ...key } });
      assert.equal(res.status, 400, `${baseUrl} ${JSON.stringify(key)}`);
      assert.match(res.json.error, /llm\.apiKey must be a non-empty string/);
    }
  }
  assert.equal(llm.calls.length, 0, "nothing was sent anywhere without a key");

  const ok = await call("POST", "/split", { text: TEXT, llm: { baseUrl: remotes[0], model: "deepseek/deepseek-chat", apiKey: CLOUD_KEY } });
  assert.equal(ok.status, 200);
  assert.equal(llm.calls[0].headers.get("authorization"), `Bearer ${CLOUD_KEY}`);
});

test("keyless errors read normally: without a key there is nothing to redact, and the message is not shredded", async (t) => {
  const failing = (async () => Response.json({ error: { message: "model 'nope' not found, try pulling it first" } }, { status: 404 })) as typeof fetch;
  await assert.rejects(splitScenes(TEXT, { apiKey: "", baseUrl: "http://127.0.0.1:11434/v1", model: "nope" }, failing), {
    message: "LLM request failed: HTTP 404 (model 'nope' not found, try pulling it first)",
  });

  const { call } = await start(t, { llmFetch: failing });
  const res = await call("POST", "/split", { text: TEXT, llm: { baseUrl: "http://127.0.0.1:11434/v1", model: "nope" } });
  assert.equal(res.status, 502);
  assert.deepEqual(res.json, { error: "LLM request failed: HTTP 404 (model 'nope' not found, try pulling it first)" });

  // An LLM server that is not running at all: a 502 that says so.
  const down = (async () => {
    throw new TypeError("fetch failed");
  }) as typeof fetch;
  const other = await start(t, { llmFetch: down });
  const refused = await other.call("POST", "/split", { text: TEXT, llm: { baseUrl: "http://127.0.0.1:11434/v1", model: LOCAL_MODEL } });
  assert.equal(refused.status, 502);
  assert.match(refused.json.error, /LLM request failed: fetch failed/);
});

test("a local model that appends a canned refusal after the plan still yields the plan", async (t) => {
  // What docs/research records for the default local model on explicit text: the full plan, then a refusal.
  const reply = `${JSON.stringify(PLAN, null, 2)}\n\nI'm sorry, but I can't help with explicit sexual content. {If you'd like}, I can offer a toned-down version.`;
  assert.deepEqual(parseScenePlan(reply), PLAN);
  assert.deepEqual(parseScenePlan(`<think>\nThe user wants {"scenes": "?"} …\n</think>\n${reply}`), PLAN);

  const llm = await localLlmServer(t, () => reply);
  const { call } = await start(t);
  const res = await call("POST", "/split", { text: TEXT, llm: { baseUrl: llm.baseUrl, model: LOCAL_MODEL }, mature: "off" });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, PLAN);

  // A refusal with no plan at all is an error the popup can show, not an empty plan.
  const refusing = await localLlmServer(t, () => "I'm sorry, but I can't assist with that request.");
  const refused = await call("POST", "/split", { text: TEXT, llm: { baseUrl: refusing.baseUrl, model: LOCAL_MODEL } });
  assert.equal(refused.status, 502);
  assert.match(refused.json.error, /no usable scene plan/);
});

test("a local LLM gets a longer deadline than a cloud one, unless the server sets its own", async () => {
  assert.equal(SPLIT_TIMEOUT_MS, 120_000);
  assert.ok(LOCAL_SPLIT_TIMEOUT_MS >= 5 * SPLIT_TIMEOUT_MS);

  const real = globalThis.setTimeout;
  const delays: number[] = [];
  // Record the deadline each call arms, without waiting for it.
  globalThis.setTimeout = ((handler: () => void, ms?: number, ...rest: unknown[]) => {
    delays.push(ms ?? 0);
    return real(handler, 60_000, ...rest); // cleared as soon as the call returns
  }) as typeof setTimeout;
  try {
    const llm = recordingLlm();
    await splitScenes(TEXT, { apiKey: "", baseUrl: "http://127.0.0.1:11434/v1", model: LOCAL_MODEL }, llm.fetch);
    await splitScenes(TEXT, { apiKey: CLOUD_KEY, baseUrl: "https://openrouter.ai/api/v1", model: "m" }, llm.fetch);
    await splitScenes(TEXT, { apiKey: "", baseUrl: "http://127.0.0.1:11434/v1", model: LOCAL_MODEL }, llm.fetch, { timeoutMs: 5000 });
  } finally {
    globalThis.setTimeout = real;
  }
  assert.deepEqual(delays, [LOCAL_SPLIT_TIMEOUT_MS, SPLIT_TIMEOUT_MS, 5000]);
});

// ---- The unloader --------------------------------------------------------------------------------

/** A fake Ollama: `/api/ps` lists what is loaded, `/api/generate {keep_alive: 0}` unloads after `lag` more looks. */
function fakeOllama(loadedModels: string[], options: { lag?: number; stuck?: boolean; origin?: string } = {}) {
  const origin = options.origin ?? OLLAMA_DEFAULT_URL;
  const loaded = new Set(loadedModels);
  const leaving = new Map<string, number>();
  const calls: { method: string; url: string; body: any; redirect: unknown }[] = [];
  const impl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, url, body, redirect: init.redirect });
    assert.ok(init.signal instanceof AbortSignal, "every call has a deadline");
    if (method === "GET" && url === `${origin}/api/ps`) {
      for (const [name, looks] of leaving) {
        if (looks <= 0 && !options.stuck) {
          loaded.delete(name);
          leaving.delete(name);
        } else {
          leaving.set(name, looks - 1);
        }
      }
      return Response.json({ models: [...loaded].map((name) => ({ name, model: name, size: 24_600_000_000, size_vram: 24_600_000_000 })) });
    }
    if (method === "POST" && url === `${origin}/api/generate`) {
      assert.equal(body.keep_alive, 0);
      leaving.set(body.model, options.lag ?? 0);
      return Response.json({ model: body.model, response: "", done: true, done_reason: "unload" });
    }
    throw new Error(`fake Ollama: unscripted ${method} ${url}`);
  }) as typeof fetch;
  return { fetch: impl, calls, loaded };
}

test("unloader (ollama): asks what is loaded, unloads each with keep_alive: 0, and waits until nothing is listed", async () => {
  const ollama = fakeOllama(["qwen-local:35b", "other-model:latest"], { lag: 2 });
  const unload = createLlmUnloader({ fetch: ollama.fetch, settleDelayMs: 1 });
  await unload();

  assert.equal(ollama.loaded.size, 0);
  assert.deepEqual(
    ollama.calls.slice(0, 3).map(({ method, url, body }) => [method, url, body]),
    [
      ["GET", "http://127.0.0.1:11434/api/ps", undefined],
      ["POST", "http://127.0.0.1:11434/api/generate", { model: "qwen-local:35b", keep_alive: 0 }],
      ["POST", "http://127.0.0.1:11434/api/generate", { model: "other-model:latest", keep_alive: 0 }],
    ],
  );
  // It did not take the answer to keep_alive: 0 for the memory being back: it looked again until the list was empty.
  const looks = ollama.calls.slice(3);
  assert.ok(looks.length >= 3, `looked ${looks.length} more times`);
  assert.ok(looks.every(({ method, url }) => method === "GET" && url.endsWith("/api/ps")));
  // No call carries a credential or follows a redirect.
  assert.ok(ollama.calls.every((entry) => entry.redirect === "manual"));
});

test("unloader (ollama): nothing loaded → one look, nothing else; the model of the last local /split tells it where to look", async () => {
  const idle = fakeOllama([]);
  await createLlmUnloader({ fetch: idle.fetch })();
  assert.deepEqual(idle.calls.map(({ method, url }) => `${method} ${url}`), ["GET http://127.0.0.1:11434/api/ps"]);

  // Without a configured URL, the server root comes from the base URL the last keyless /split used.
  const elsewhere = fakeOllama(["m"], { origin: "http://localhost:11500" });
  await createLlmUnloader({ fetch: elsewhere.fetch, settleDelayMs: 1 })({ baseUrl: "http://localhost:11500/v1", model: "m" });
  assert.equal(elsewhere.loaded.size, 0);
  assert.ok(elsewhere.calls.every(({ url }) => url.startsWith("http://localhost:11500/api/")));

  // A configured URL wins over the hint (trailing slashes dropped).
  const fixed = fakeOllama(["m"], { origin: "http://127.0.0.1:11434" });
  await createLlmUnloader({ fetch: fixed.fetch, url: "http://127.0.0.1:11434/", settleDelayMs: 1 })({ baseUrl: "http://localhost:9999/v1", model: "m" });
  assert.equal(fixed.loaded.size, 0);
});

test("unloader: every way it can fail is a rejection that says what happened — never a silent pass", async () => {
  // The model will not leave.
  const stuck = fakeOllama(["qwen-local:35b"], { stuck: true });
  await assert.rejects(createLlmUnloader({ fetch: stuck.fetch, settleChecks: 3, settleDelayMs: 1 })(), {
    message: "http://127.0.0.1:11434 still has qwen-local:35b in memory after being asked to unload",
  });

  // The server is not there.
  const down = (async () => {
    throw new TypeError("fetch failed");
  }) as typeof fetch;
  await assert.rejects(createLlmUnloader({ fetch: down })(), { message: "GET http://127.0.0.1:11434/api/ps failed (fetch failed)" });

  // It answers, but not like Ollama (llama.cpp on that port, say).
  const notFound = (async () => Response.json({ error: "not found" }, { status: 404 })) as typeof fetch;
  await assert.rejects(createLlmUnloader({ fetch: notFound })(), { message: "GET http://127.0.0.1:11434/api/ps answered HTTP 404" });
  const odd = (async () => Response.json({ status: "ok" })) as typeof fetch;
  await assert.rejects(createLlmUnloader({ fetch: odd })(), /did not answer like Ollama .*LLM_UNLOAD_KIND=post/);
  const redirecting = (async () => new Response(null, { status: 302, headers: { Location: "http://elsewhere.example/" } })) as typeof fetch;
  await assert.rejects(createLlmUnloader({ fetch: redirecting })(), /answered HTTP 302/);

  // The unload request itself is refused.
  const refusing = (async (_url: string | URL | Request, init: RequestInit = {}) =>
    (init.method ?? "GET") === "GET" ? Response.json({ models: [{ name: "m" }] }) : new Response("no", { status: 500 })) as typeof fetch;
  await assert.rejects(createLlmUnloader({ fetch: refusing })(), { message: "POST http://127.0.0.1:11434/api/generate answered HTTP 500" });

  // It never answers.
  const hanging = ((_url: string | URL | Request, init: RequestInit = {}) =>
    new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    })) as typeof fetch;
  await assert.rejects(createLlmUnloader({ fetch: hanging, timeoutMs: 5 })(), /GET http:\/\/127\.0\.0\.1:11434\/api\/ps failed \(no answer within \d+ s\)/);
});

test("unloader (post): one POST to the configured URL with the configured body, for a server that is not Ollama", async () => {
  const calls: { method: string; url: string; body: unknown; type: string | null }[] = [];
  let status = 200;
  const impl = (async (url: string | URL | Request, init: RequestInit = {}) => {
    calls.push({ method: init.method ?? "GET", url: String(url), body: JSON.parse(String(init.body)), type: new Headers(init.headers).get("content-type") });
    return new Response("{}", { status });
  }) as typeof fetch;

  await createLlmUnloader({ kind: "post", url: "http://127.0.0.1:8080/models/unload", body: { model: "local" }, fetch: impl })({ baseUrl: "http://127.0.0.1:1/v1", model: "x" });
  assert.deepEqual(calls, [{ method: "POST", url: "http://127.0.0.1:8080/models/unload", body: { model: "local" }, type: "application/json" }]);
  await createLlmUnloader({ kind: "post", url: "http://127.0.0.1:8080/unload", fetch: impl })();
  assert.deepEqual(calls[1].body, {});

  status = 503;
  await assert.rejects(createLlmUnloader({ kind: "post", url: "http://127.0.0.1:8080/unload", fetch: impl })(), {
    message: "POST http://127.0.0.1:8080/unload answered HTTP 503",
  });

  // Misconfiguration is caught when the hook is built — at server start, not at the first batch.
  assert.throws(() => createLlmUnloader({ kind: "post" }), /needs the URL/);
  assert.throws(() => createLlmUnloader({ kind: "vllm" as "post", url: "http://127.0.0.1:8000" }), /kind must be/);
  for (const bad of ["", "127.0.0.1:11434", "ftp://127.0.0.1", "http://user:pw@127.0.0.1:11434", "http://127.0.0.1:11434/#x"]) {
    assert.throws(() => createLlmUnloader({ url: bad }), /LLM unload: the URL must be/, bad);
  }
});

// ---- The server runs the hook before local generation ---------------------------------------------

const COMFY_BASE = "http://127.0.0.1:8188";
const GIB = 1024 ** 3;

/** A simulated ComfyUI behind the real `comfy` adapter, writing what happens into a shared event log. */
function fakeComfyUi(events: string[]) {
  const pending: string[] = [];
  const history: Record<string, unknown> = {};
  let count = 0;
  const impl = (async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    assert.equal(url.origin, COMFY_BASE);
    if (method === "POST" && url.pathname === "/prompt") {
      count += 1;
      const id = `prompt-${count}`;
      pending.push(id);
      events.push(`comfy:prompt:${JSON.parse(String(init.body)).prompt["6"].inputs.text}`);
      return Response.json({ prompt_id: id, number: count, node_errors: {} });
    }
    if (url.pathname === "/queue") {
      return Response.json({ queue_running: pending.map((id, i) => [i, id, {}, {}, []]), queue_pending: [] });
    }
    if (url.pathname === "/system_stats") {
      return Response.json({ system: { ram_free: 100 * GIB }, devices: [{ name: "cuda:0 NVIDIA GB10", vram_free: 100 * GIB }] });
    }
    if (url.pathname.startsWith("/history/")) {
      const id = url.pathname.slice("/history/".length);
      return Response.json(Object.hasOwn(history, id) ? { [id]: history[id] } : {});
    }
    throw new Error(`fake ComfyUI: unscripted fetch: ${method} ${url}`);
  }) as typeof fetch;
  return {
    fetch: impl,
    pending,
    /** The clip ComfyUI is rendering ends with a saved mp4. */
    finish(): void {
      const id = pending.shift();
      assert.ok(id, "fake ComfyUI: nothing to finish");
      history[id] = {
        outputs: { "58": { images: [{ filename: `${id}.mp4`, subfolder: "video", type: "output" }], animated: [true] } },
        status: { status_str: "success", completed: true, messages: [] },
      };
    },
  };
}

/** A ViVid server whose `comfy` is the real adapter on a simulated ComfyUI, with `llmUnload` writing to the same log. */
async function startLocalStack(t: TestContext, unload: (hint?: LocalLlmHint) => Promise<void>, extra: ServerOptions = {}) {
  const events: string[] = [];
  const comfyUi = fakeComfyUi(events);
  const comfy = new ComfyProvider({ baseUrl: COMFY_BASE, fetch: comfyUi.fetch, pumpIntervalMs: 0 });
  const cloud = new MockProvider();
  const hints: (LocalLlmHint | undefined)[] = [];
  const harness = await start(t, {
    providers: { comfy: () => comfy, pika: () => cloud },
    llmUnload: async (hint) => {
      hints.push(hint);
      events.push("llm:unload");
      await unload(hint);
      events.push("llm:unloaded");
    },
    ...extra,
  });
  return { ...harness, events, hints, comfyUi };
}

test("memory orchestration: the local LLM is unloaded before a comfy batch — before ComfyUI is given anything", async (t) => {
  const { call, events, comfyUi } = await startLocalStack(t, async () => {
    await new Promise((resolve) => setTimeout(resolve, 2)); // an unload takes a moment; nothing may overtake it
  });

  const created = await call("POST", "/batches", { provider: "comfy", scenes: [{ prompt: "scene one" }, { prompt: "scene two" }] });
  assert.equal(created.status, 201, created.text);
  assert.deepEqual(created.json.scenes.map((scene: { status: string }) => scene.status), ["queued", "queued"]);
  // Once for the whole batch, finished before the first prompt reached ComfyUI; clips still go one at a time.
  assert.deepEqual(events, ["llm:unload", "llm:unloaded", "comfy:prompt:scene one"]);

  comfyUi.finish();
  await call("GET", `/batches/${created.json.id}`);
  assert.deepEqual(events, ["llm:unload", "llm:unloaded", "comfy:prompt:scene one", "comfy:prompt:scene two"]);

  // A single local clip and a regenerated scene are local generation too: the hook runs for each.
  const single = await call("POST", "/generate", { provider: "comfy", request: { model: "wan2.2-ti2v-5b", prompt: "one clip" } });
  assert.equal(single.status, 201);
  assert.equal(events.filter((event) => event === "llm:unload").length, 2);
  comfyUi.finish();
  await call("GET", `/batches/${created.json.id}`);
  const again = await call("POST", `/batches/${created.json.id}/scenes/${created.json.scenes[0].id}`, { prompt: "scene one, again" });
  assert.equal(again.status, 200, again.text);
  assert.equal(events.filter((event) => event === "llm:unload").length, 3);

  // A cloud batch has nothing to do with this machine's memory: no unload.
  const cloud = await call("POST", "/batches", { provider: "pika", apiKey: "sk-cloud-key-0123456789", scenes: [{ prompt: "cloud scene" }] });
  assert.equal(cloud.status, 201);
  assert.equal((await call("POST", "/generate", { provider: "pika", apiKey: "sk-cloud-key-0123456789", request: { model: "m", prompt: "p" } })).status, 201);
  assert.equal(events.filter((event) => event === "llm:unload").length, 3);
});

test("memory orchestration: when the unload fails the batch fails — a clear 503, and nothing reaches ComfyUI", async (t) => {
  let fail = true;
  const { call, events, comfyUi } = await startLocalStack(t, async () => {
    if (fail) {
      throw new Error("GET http://127.0.0.1:11434/api/ps failed (fetch failed)");
    }
  });

  const refused = await call("POST", "/batches", { provider: "comfy", scenes: [{ prompt: "scene one" }, { prompt: "scene two" }] });
  assert.equal(refused.status, 503);
  assert.match(refused.json.error, /^not started: the local LLM could not be unloaded first \(GET http:\/\/127\.0\.0\.1:11434\/api\/ps failed \(fetch failed\)\)/);
  assert.match(refused.json.error, /one memory pool/);
  assert.match(refused.json.error, /freezes/);
  assert.match(refused.json.error, /LLM_UNLOAD_URL=off/);
  assert.equal(refused.json.id, undefined, "no batch was created");
  assert.deepEqual(events, ["llm:unload"]);
  assert.equal(comfyUi.pending.length, 0);

  // The same for a single clip.
  const single = await call("POST", "/generate", { provider: "comfy", request: { model: "wan2.2-ti2v-5b", prompt: "one clip" } });
  assert.equal(single.status, 503);
  assert.equal(events.some((event) => event.startsWith("comfy:")), false);

  // Input is validated first: a bad request is a 400 and does not touch the LLM at all.
  const before = events.length;
  assert.equal((await call("POST", "/batches", { provider: "comfy", scenes: [] })).status, 400);
  assert.equal((await call("POST", "/generate", { provider: "comfy", request: { model: "wan2.2-ti2v-5b" } })).status, 400);
  assert.equal(events.length, before);

  // Once the LLM can be unloaded, the same batch goes through — and a regenerate that cannot unload replaces nothing.
  fail = false;
  const created = await call("POST", "/batches", { provider: "comfy", scenes: [{ prompt: "scene one" }] });
  assert.equal(created.status, 201);
  comfyUi.finish();
  const done = await call("GET", `/batches/${created.json.id}`);
  assert.equal(done.json.scenes[0].status, "succeeded");
  fail = true;
  const again = await call("POST", `/batches/${created.json.id}/scenes/${created.json.scenes[0].id}`, { prompt: "again" });
  assert.equal(again.status, 503);
  assert.equal((await call("GET", `/batches/${created.json.id}`)).json.scenes[0].status, "succeeded", "the scene kept its clip");
  assert.equal(events.filter((event) => event.startsWith("comfy:prompt:")).length, 1);
});

test("memory orchestration: before any local /split the hook gets no hint and falls back to its own default", async (t) => {
  const llm = recordingLlm();
  const { call, hints } = await startLocalStack(t, async () => {}, { llmFetch: llm.fetch });

  // Nothing local was split yet: no hint.
  assert.equal((await call("POST", "/generate", { provider: "comfy", request: { model: "wan2.2-ti2v-5b", prompt: "p" } })).status, 201);
  assert.deepEqual(hints, [undefined]);
});

test("memory orchestration: a keyless /split is refused while local clips are still rendering, and allowed again once they are done", async (t) => {
  const llm = recordingLlm();
  const { call, hints, comfyUi } = await startLocalStack(t, async () => {}, { llmFetch: llm.fetch });
  const local = { baseUrl: "http://127.0.0.1:11434/v1", model: LOCAL_MODEL };

  // Before any generation: the plan is made, and the server remembers where the local LLM is.
  assert.equal((await call("POST", "/split", { text: TEXT, llm: { ...local, apiKey: "local-secret-key" } })).status, 200);
  const created = await call("POST", "/batches", { provider: "comfy", scenes: [{ prompt: "scene one" }, { prompt: "scene two" }] });
  assert.equal(created.status, 201);
  assert.deepEqual(hints, [local]);
  assert.equal(JSON.stringify(hints).includes("local-secret-key"), false);

  // While the batch renders, a local LLM must not load back in next to the video model.
  const blocked = await call("POST", "/split", { text: TEXT, llm: local });
  assert.equal(blocked.status, 409);
  assert.match(blocked.json.error, /local video generation is still running/);
  assert.equal(llm.calls.length, 1, "the LLM was not called");
  // A cloud LLM uses none of this machine's memory: it is not held back.
  assert.equal((await call("POST", "/split", { text: TEXT, llm: { baseUrl: "https://openrouter.ai/api/v1", model: "m", apiKey: CLOUD_KEY } })).status, 200);

  // The first clip ends, the second starts: still running.
  comfyUi.finish();
  assert.equal((await call("POST", "/split", { text: TEXT, llm: local })).status, 409);
  // The last clip ends. Nobody polled the batch — the server finds out by itself before it answers.
  comfyUi.finish();
  const after = await call("POST", "/split", { text: TEXT, llm: local });
  assert.equal(after.status, 200, after.text);
  assert.deepEqual(after.json, PLAN);
});

test("without an unload hook (the default for an embedded server) local generation starts as before", async (t) => {
  const events: string[] = [];
  const comfyUi = fakeComfyUi(events);
  const comfy = new ComfyProvider({ baseUrl: COMFY_BASE, fetch: comfyUi.fetch, pumpIntervalMs: 0 });
  const { call } = await start(t, { providers: { comfy: () => comfy } });
  const created = await call("POST", "/batches", { provider: "comfy", scenes: [{ prompt: "scene one" }] });
  assert.equal(created.status, 201);
  assert.deepEqual(events, ["comfy:prompt:scene one"]);
});

// ---- Found in review before the first commit -------------------------------------------------------

/** A bare HTTP server on an ephemeral loopback port, for the cases `localLlmServer` does not script. */
async function rawServer(t: TestContext, handler: http.RequestListener) {
  const paths: string[] = [];
  const server = http.createServer((req, res) => {
    paths.push(`${req.method} ${req.url}`);
    req.resume();
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  return { origin: `http://127.0.0.1:${port}`, baseUrl: `http://127.0.0.1:${port}/v1`, paths, port, server };
}

test("a local LLM is not reached through the built-in fetch — its 300 s wait for response headers would cut the 10-minute deadline short", async (t) => {
  // The limit itself cannot be shown in a hermetic test (it takes 300 s). What can: an LLM on
  // loopback is reached without the built-in fetch at all, so that limit is not in the way,
  // and the deadline that does apply is the caller's.
  const llm = await localLlmServer(t, () => JSON.stringify(PLAN));
  const builtin = globalThis.fetch;
  const viaBuiltin: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    viaBuiltin.push(String(input));
    if (String(input).startsWith("https://openrouter.ai/")) {
      return Response.json({ choices: [{ message: { role: "assistant", content: JSON.stringify(PLAN) } }] });
    }
    throw new TypeError("fetch failed"); // what the built-in fetch says after 300 s without headers
  }) as typeof fetch;
  try {
    assert.deepEqual(await splitScenes(TEXT, { apiKey: "", baseUrl: llm.baseUrl, model: LOCAL_MODEL }), PLAN);
    assert.deepEqual(viaBuiltin, []);
    // A cloud LLM (and anything over https) goes through fetch as before.
    assert.deepEqual(await splitScenes(TEXT, { apiKey: CLOUD_KEY, baseUrl: "https://openrouter.ai/api/v1", model: "m" }), PLAN);
    assert.deepEqual(viaBuiltin, ["https://openrouter.ai/api/v1/chat/completions"]);
  } finally {
    globalThis.fetch = builtin;
  }
  assert.equal(llm.requests.length, 1);
  assert.equal(llm.requests[0].headers["content-type"], "application/json");
  assert.equal(llm.requests[0].headers.authorization, undefined);
  assert.equal(llm.requests[0].body.model, LOCAL_MODEL);
});

test("the local LLM transport: the caller's deadline is the one that applies, errors read as before, a redirect is not followed", async (t) => {
  const local = (baseUrl: string) => ({ apiKey: "", baseUrl, model: LOCAL_MODEL });

  // It never answers: the deadline given is what ends the wait, and the connection is dropped.
  let closed: () => void = () => {};
  const dropped = new Promise<void>((resolve) => (closed = resolve));
  const silent = await rawServer(t, (req) => req.socket.on("close", closed));
  // Only ever fires in a failing run: a transport that ignores the deadline would otherwise wait for good.
  const within = async <T>(promise: Promise<T>, what: string): Promise<T> => {
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_resolve, reject) => {
      watchdog = setTimeout(() => reject(new Error(`${what}: nothing happened long after the 30 ms deadline`)), 2000);
    });
    try {
      return await Promise.race([promise, late]);
    } finally {
      clearTimeout(watchdog);
    }
  };
  await assert.rejects(within(splitScenes(TEXT, local(silent.baseUrl), undefined, { timeoutMs: 30 }), "the split"), {
    message: "LLM request timed out after 0 s",
  });
  await within(dropped, "the connection");

  // An error status: the upstream's own message, as with fetch.
  const failing = await rawServer(t, (_req, res) => {
    res.writeHead(500, { "Content-Type": "application/json" }).end(JSON.stringify({ error: { message: "model not found, try pulling it first" } }));
  });
  await assert.rejects(splitScenes(TEXT, local(failing.baseUrl)), { message: "LLM request failed: HTTP 500 (model not found, try pulling it first)" });

  // A redirect is an error, and its target is never asked.
  const target = await rawServer(t, (_req, res) => void res.writeHead(200).end("{}"));
  const redirecting = await rawServer(t, (_req, res) => void res.writeHead(302, { Location: `${target.origin}/v1/chat/completions` }).end());
  await assert.rejects(splitScenes(TEXT, local(redirecting.baseUrl)), /^Error: LLM request failed: HTTP 302 \(redirects are not followed/);
  assert.deepEqual(target.paths, []);

  // Nothing listens there (Ollama is not running).
  const gone = await rawServer(t, () => {});
  await new Promise<void>((resolve) => gone.server.close(() => resolve()));
  await assert.rejects(splitScenes(TEXT, local(gone.baseUrl)), /^Error: LLM request failed: .*ECONNREFUSED/);

  // The reply is cut off half-way.
  const cut = await rawServer(t, (_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json", "Content-Length": "500" });
    res.write('{"choices": [');
    setImmediate(() => res.destroy());
  });
  await assert.rejects(splitScenes(TEXT, local(cut.baseUrl)), /^Error: LLM request failed: /);
});

test("unloader (ollama): a loaded entry it cannot name is not read as \"nothing loaded\"", async () => {
  const nameless = (async () => Response.json({ models: [{ size: 24_600_000_000 }] })) as typeof fetch;
  await assert.rejects(createLlmUnloader({ fetch: nameless })(), /GET http:\/\/127\.0\.0\.1:11434\/api\/ps lists a loaded model without a name/);
});

test("memory orchestration: local generation is refused while a keyless /split is still waiting for the local LLM", async (t) => {
  let reached: () => void = () => {};
  const waiting = new Promise<void>((resolve) => (reached = resolve));
  let answer: () => void = () => {};
  const held = new Promise<void>((resolve) => (answer = resolve));
  t.after(() => answer()); // a failed run must not leave the split's 10-minute deadline armed
  const slowLlm = (async (url: string | URL | Request) => {
    if (String(url).startsWith("http://127.0.0.1:11434/")) {
      reached();
      await held; // the local model is still loading / still writing
    }
    return Response.json({ choices: [{ message: { role: "assistant", content: JSON.stringify(PLAN) } }] });
  }) as typeof fetch;
  const { call, events, comfyUi } = await startLocalStack(t, async () => {}, { llmFetch: slowLlm });
  const local = { baseUrl: "http://127.0.0.1:11434/v1", model: LOCAL_MODEL };

  const planning = call("POST", "/split", { text: TEXT, llm: local });
  await waiting;

  // The LLM is in memory and busy: nothing local may start next to it — and it is not unloaded under the plan either.
  for (const [path, body] of [
    ["/batches", { provider: "comfy", scenes: [{ prompt: "scene one" }] }],
    ["/generate", { provider: "comfy", request: { model: "wan2.2-ti2v-5b", prompt: "one clip" } }],
  ] as [string, unknown][]) {
    const refused = await call("POST", path, body);
    assert.equal(refused.status, 409, `${path}: ${refused.text}`);
    assert.match(refused.json.error, /^not started: a scene plan is still being made by the local LLM/);
  }
  assert.deepEqual(events, []);
  assert.equal(comfyUi.pending.length, 0);
  // Cloud generation and a cloud plan have nothing to do with it.
  assert.equal((await call("POST", "/generate", { provider: "pika", apiKey: "sk-cloud-key-0123456789", request: { model: "m", prompt: "p" } })).status, 201);
  assert.equal((await call("POST", "/split", { text: TEXT, llm: { baseUrl: "https://openrouter.ai/api/v1", model: "m", apiKey: CLOUD_KEY } })).status, 200);

  answer();
  assert.equal((await planning).status, 200);
  // The plan is there: now the batch starts, after the unload.
  const created = await call("POST", "/batches", { provider: "comfy", scenes: [{ prompt: "scene one" }] });
  assert.equal(created.status, 201, created.text);
  assert.deepEqual(events, ["llm:unload", "llm:unloaded", "comfy:prompt:scene one"]);

  // A plan that failed frees the way as well.
  comfyUi.finish();
  const failingLlm = (async () => {
    throw new TypeError("fetch failed");
  }) as typeof fetch;
  const second = await startLocalStack(t, async () => {}, { llmFetch: failingLlm });
  assert.equal((await second.call("POST", "/split", { text: TEXT, llm: local })).status, 502);
  assert.equal((await second.call("POST", "/generate", { provider: "comfy", request: { model: "wan2.2-ti2v-5b", prompt: "p" } })).status, 201);
});

test("memory orchestration: a keyless /split is refused while local generation is being started — between the unload and the first clip", async (t) => {
  let reached: () => void = () => {};
  const unloading = new Promise<void>((resolve) => (reached = resolve));
  let finish: () => void = () => {};
  const held = new Promise<void>((resolve) => (finish = resolve));
  t.after(() => finish());
  const llm = recordingLlm();
  const { call, events } = await startLocalStack(
    t,
    async () => {
      reached();
      await held;
    },
    { llmFetch: llm.fetch },
  );
  const local = { baseUrl: "http://127.0.0.1:11434/v1", model: LOCAL_MODEL };

  const starting = call("POST", "/batches", { provider: "comfy", scenes: [{ prompt: "scene one" }] });
  await unloading;
  // No job exists yet — but the LLM is on its way out for one: it must not be loaded back in.
  const blocked = await call("POST", "/split", { text: TEXT, llm: local });
  assert.equal(blocked.status, 409);
  assert.match(blocked.json.error, /local video generation is still running/);
  assert.equal(llm.calls.length, 0);

  finish();
  assert.equal((await starting).status, 201);
  assert.deepEqual(events, ["llm:unload", "llm:unloaded", "comfy:prompt:scene one"]);

  // A start that was refused (the unload failed) does not leave the door shut.
  const second = await startLocalStack(t, async () => Promise.reject(new Error("no Ollama here")), { llmFetch: llm.fetch });
  assert.equal((await second.call("POST", "/batches", { provider: "comfy", scenes: [{ prompt: "scene one" }] })).status, 503);
  assert.equal((await second.call("POST", "/split", { text: TEXT, llm: local })).status, 200);
});

test("memory orchestration: a clip ComfyUI is still rendering counts as running after its scene was deleted or replaced", async (t) => {
  const llm = recordingLlm();
  const { call, comfyUi, events } = await startLocalStack(t, async () => {}, { llmFetch: llm.fetch });
  const local = { baseUrl: "http://127.0.0.1:11434/v1", model: LOCAL_MODEL };

  const created = await call("POST", "/batches", { provider: "comfy", scenes: [{ prompt: "scene one" }, { prompt: "scene two" }] });
  assert.equal(created.status, 201);
  const [one, two] = created.json.scenes as { id: string }[];
  assert.equal((await call("POST", "/split", { text: TEXT, llm: local })).status, 409);

  // Both scenes are deleted. The one that was waiting is dropped; the one ComfyUI has keeps rendering —
  // the comfy adapter cannot interrupt it — and the memory is as taken as before.
  assert.equal((await call("DELETE", `/batches/${created.json.id}/scenes/${two.id}`)).status, 200);
  assert.equal((await call("DELETE", `/batches/${created.json.id}/scenes/${one.id}`)).status, 200);
  assert.equal((await call("GET", `/batches/${created.json.id}`)).json.scenes.length, 0);
  const stillBusy = await call("POST", "/split", { text: TEXT, llm: local });
  assert.equal(stillBusy.status, 409, "the deleted scene's clip is still rendering");
  assert.equal(llm.calls.length, 0);

  // It ends: now the plan can be made, and the dropped scene never reached ComfyUI.
  comfyUi.finish();
  assert.equal((await call("POST", "/split", { text: TEXT, llm: local })).status, 200);
  assert.deepEqual(events.filter((event) => event.startsWith("comfy:prompt:")), ["comfy:prompt:scene one"]);

  // The same for a scene regenerated while its first clip is still rendering: two clips are owed, not one.
  const again = await call("POST", "/batches", { provider: "comfy", scenes: [{ prompt: "scene three" }] });
  assert.equal(again.status, 201);
  const replaced = await call("POST", `/batches/${again.json.id}/scenes/${again.json.scenes[0].id}`, { prompt: "scene three, again" });
  assert.equal(replaced.status, 200, replaced.text);
  comfyUi.finish(); // the replaced clip ends; its replacement starts
  assert.equal((await call("POST", "/split", { text: TEXT, llm: local })).status, 409);
  comfyUi.finish();
  assert.equal((await call("POST", "/split", { text: TEXT, llm: local })).status, 200);
});
