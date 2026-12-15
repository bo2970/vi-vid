import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import type { TestContext } from "node:test";

import {
  LlmRefusalError,
  MATURE_RULE,
  MAX_TRANSLATE_CHARS,
  SPLIT_SYSTEM_PROMPT,
  TRANSLATE_LANGUAGES,
  defaultSceneCount,
  parseScenePlan,
  splitScenes,
  splitSystemPrompt,
  splitUserMessage,
  translateSystemPrompt,
  translateText,
} from "../src/llm.ts";
import type { LlmConfig } from "../src/llm.ts";
import { createServer } from "../src/server.ts";

const LLM_KEY = "sk-llm-SECRET-9876543210";
const LLM: LlmConfig = { apiKey: LLM_KEY, baseUrl: "https://llm.example/v1", model: "test-model" };
const TEXT = "He walked into the rain. She was waiting under the old bridge, lantern in hand.";
const PLAN = {
  style: "Muted watercolor look. Mara: tall, red scarf.",
  scenes: [
    { title: "Into the rain", prompt: "A man walks into heavy rain at dusk, cinematic." },
    { title: "Under the bridge", prompt: "Mara, tall with a red scarf, waits under a stone bridge holding a lantern." },
  ],
};

interface LlmCall {
  url: string;
  init: RequestInit;
  body: any;
}

/** A chat-completion answer carrying `content` as the assistant's reply. */
function completion(content: unknown): Response {
  return Response.json({ id: "cmpl-1", choices: [{ index: 0, message: { role: "assistant", content } }] });
}

/** A fake `fetch` that records every call and answers with `respond()`. */
function fakeFetch(respond: () => Response | Promise<Response>): { fetch: typeof fetch; calls: LlmCall[] } {
  const calls: LlmCall[] = [];
  const fetchImpl = (async (url: string | URL | Request, init: RequestInit = {}) => {
    calls.push({ url: String(url), init, body: JSON.parse(String(init.body)) });
    return respond();
  }) as typeof fetch;
  return { fetch: fetchImpl, calls };
}

test("splitScenes: one chat call → the scene plan", async () => {
  const { fetch, calls } = fakeFetch(() => completion(JSON.stringify(PLAN)));
  const plan = await splitScenes(TEXT, LLM, fetch);
  assert.deepEqual(plan, PLAN);

  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.url, "https://llm.example/v1/chat/completions");
  assert.equal(call.init.method, "POST");
  assert.ok(call.init.signal instanceof AbortSignal);
  assert.deepEqual(Object.keys(call.body).sort(), ["messages", "model", "temperature"]);
  assert.equal(call.body.model, "test-model");
  assert.equal(call.body.temperature, 0.4);
  assert.deepEqual(
    call.body.messages.map((message: { role: string }) => message.role),
    ["system", "user"],
  );
  assert.equal(call.body.messages[0].content, SPLIT_SYSTEM_PROMPT);
  assert.equal(call.body.messages[1].content, `${TEXT}\n\nProduce about 3 scenes.`);
});

test("splitScenes: a trailing slash on the base URL does not double up", async () => {
  const { fetch, calls } = fakeFetch(() => completion(JSON.stringify(PLAN)));
  await splitScenes(TEXT, { ...LLM, baseUrl: "http://127.0.0.1:11434/v1//" }, fetch);
  assert.equal(calls[0].url, "http://127.0.0.1:11434/v1/chat/completions");
});

test("the system prompt keeps its contract with the parser", () => {
  assert.match(SPLIT_SYSTEM_PROMPT, /^You are a storyboard artist who turns prose into short cinematic video scenes\.\n/);
  assert.match(SPLIT_SYSTEM_PROMPT, /- 3 to 12 scenes, following the requested count\.\n/);
  assert.match(SPLIT_SYSTEM_PROMPT, /Return ONLY a JSON object, no code fences, no commentary:\n/);
  assert.ok(SPLIT_SYSTEM_PROMPT.endsWith(' "scenes": [{"title": "...", "prompt": "..."}, ...]}'));
  assert.equal(SPLIT_SYSTEM_PROMPT.split("\n").length, 17);
});

test("mature handling: \"adapt\" (the default) carries the implied-moment rule, \"off\" omits it", async () => {
  // The rule, word for word.
  assert.equal(
    MATURE_RULE,
    "- Mature content: if the text describes sex, nudity, or graphic violence, do NOT depict it.\n" +
      "  Replace such passages with a tasteful implied moment (a door closing, lights going out, a\n" +
      "  fade to the next morning) or skip them; merge the result with neighbouring beats. Never\n" +
      "  write sexual acts, arousal, or nudity into a scene; keep every scene filmable.\n",
  );
  const adapt = splitSystemPrompt("adapt");
  const off = splitSystemPrompt("off");
  assert.equal(splitSystemPrompt(), adapt);
  assert.equal(SPLIT_SYSTEM_PROMPT, adapt);
  assert.equal(adapt.split(MATURE_RULE).length, 2); // exactly once
  assert.ok(adapt.includes("\n" + MATURE_RULE + "Return ONLY a JSON object")); // a rule line of its own
  assert.equal(off.includes("Mature content"), false);
  assert.equal(off.includes("implied moment"), false);
  // Nothing else differs between the modes.
  assert.equal(adapt.replace(MATURE_RULE, ""), off);
  assert.equal(off.split("\n").length, 13);
  assert.ok(off.endsWith(' "scenes": [{"title": "...", "prompt": "..."}, ...]}'));

  // And that is the prompt the LLM gets.
  const { fetch, calls } = fakeFetch(() => completion(JSON.stringify(PLAN)));
  await splitScenes(TEXT, LLM, fetch);
  await splitScenes(TEXT, LLM, fetch, { mature: "adapt" });
  await splitScenes(TEXT, LLM, fetch, { mature: "off" });
  assert.deepEqual(
    calls.map((call) => call.body.messages[0].content),
    [adapt, adapt, off],
  );
  // The user message is the same in every mode.
  assert.equal(new Set(calls.map((call) => call.body.messages[1].content)).size, 1);
});

test("the target count appears in the user message", async () => {
  const { fetch, calls } = fakeFetch(() => completion(JSON.stringify(PLAN)));
  await splitScenes(TEXT, LLM, fetch, { targetScenes: 7 });
  assert.ok(calls[0].body.messages[1].content.endsWith("\n\nProduce about 7 scenes."));
  assert.ok(calls[0].body.messages[1].content.startsWith(TEXT));

  // Without one: a scene per ~1200 characters, never fewer than 3 or more than 12.
  assert.equal(defaultSceneCount(1), 3);
  assert.equal(defaultSceneCount(3600), 3);
  assert.equal(defaultSceneCount(6000), 5);
  assert.equal(defaultSceneCount(6700), 6);
  assert.equal(defaultSceneCount(14_400), 12);
  assert.equal(defaultSceneCount(100_000), 12);
  const long = "x".repeat(6000);
  assert.equal(splitUserMessage(long), `${long}\n\nProduce about 5 scenes.`);
  assert.equal(splitUserMessage(long, 9), `${long}\n\nProduce about 9 scenes.`);
});

test("the key travels in the Authorization header and nowhere else", async () => {
  const { fetch, calls } = fakeFetch(() => completion(JSON.stringify(PLAN)));
  await splitScenes(TEXT, LLM, fetch);
  const [call] = calls;
  const headers = new Headers(call.init.headers);
  assert.equal(headers.get("authorization"), `Bearer ${LLM_KEY}`);
  assert.equal(headers.get("content-type"), "application/json");
  assert.equal(call.url.includes(LLM_KEY), false);
  assert.equal(String(call.init.body).includes(LLM_KEY), false);
  for (const [name, value] of headers) {
    if (name !== "authorization") {
      assert.equal(value.includes(LLM_KEY), false, name);
    }
  }
});

test("a plan inside prose or code fences is still found", async () => {
  const json = JSON.stringify(PLAN, null, 2);
  const replies = [
    "```json\n" + json + "\n```",
    "```\n" + json + "\n```",
    "Sure! Here is the scene plan:\n\n" + json + "\n\nLet me know if you want changes.",
    "Here you go {as requested}:\n```json\n" + json + "\n```\nEnjoy.",
    "  \n" + json + "\n  ",
  ];
  for (const reply of replies) {
    const { fetch } = fakeFetch(() => completion(reply));
    assert.deepEqual(await splitScenes(TEXT, LLM, fetch), PLAN, reply.slice(0, 30));
  }
  // Content parts instead of a plain string.
  const { fetch } = fakeFetch(() => completion([{ type: "text", text: json }]));
  assert.deepEqual(await splitScenes(TEXT, LLM, fetch), PLAN);
});

test("parseScenePlan: braces in strings, missing titles and style, unusable scenes", () => {
  const tricky = { style: "s", scenes: [{ title: "A } brace", prompt: 'He says "{hi}" \\ and leaves' }] };
  assert.deepEqual(parseScenePlan("note: " + JSON.stringify(tricky)), tricky);

  assert.deepEqual(
    parseScenePlan('{"scenes": [{"prompt": " one "}, {"title": "  ", "prompt": "two"}, {"title": "Third", "prompt": "three"}]}'),
    {
      style: "",
      scenes: [
        { title: "Scene 1", prompt: "one" },
        { title: "Scene 2", prompt: "two" },
        { title: "Third", prompt: "three" },
      ],
    },
  );
  // Entries without a prompt are dropped; one usable scene is enough.
  assert.deepEqual(parseScenePlan('{"style": 7, "scenes": [null, {"title": "x"}, {"prompt": ""}, {"prompt": "ok"}]}'), {
    style: "",
    scenes: [{ title: "Scene 1", prompt: "ok" }],
  });
});

test("a malformed reply → error", async () => {
  const replies = [
    "I cannot help with that.",
    "",
    '{"style": "s", "scenes": [{"title": "cut off", "prompt": "the reply stops he',
    '{"style": "s", "scenes": []}',
    '{"style": "s", "scenes": [{"title": "no prompt"}]}',
    '{"style": "s"}',
    '["not", "an", "object"]',
  ];
  for (const reply of replies) {
    const { fetch } = fakeFetch(() => completion(reply));
    await assert.rejects(splitScenes(TEXT, LLM, fetch), /no usable scene plan/, reply);
  }
  // A 200 that is not a chat completion at all.
  for (const response of [() => new Response("<html>gateway</html>"), () => Response.json({ choices: [] })]) {
    const { fetch } = fakeFetch(response);
    await assert.rejects(splitScenes(TEXT, LLM, fetch), /not a chat completion/);
  }
});

test("an HTTP error → error with the status and the upstream message only", async () => {
  const unauthorized = fakeFetch(() =>
    Response.json({ error: { message: "Incorrect API key provided", type: "invalid_request_error" } }, { status: 401 }),
  );
  await assert.rejects(splitScenes(TEXT, LLM, unauthorized.fetch), {
    message: "LLM request failed: HTTP 401 (Incorrect API key provided)",
  });

  const plain = fakeFetch(() => Response.json({ error: "model not found" }, { status: 404 }));
  await assert.rejects(splitScenes(TEXT, LLM, plain.fetch), { message: "LLM request failed: HTTP 404 (model not found)" });

  // A body that is not an API error is not passed on.
  const html = fakeFetch(() => new Response("<html>internal admin page</html>", { status: 500 }));
  await assert.rejects(splitScenes(TEXT, LLM, html.fetch), { message: "LLM request failed: HTTP 500" });

  const long = fakeFetch(() => Response.json({ error: { message: "x".repeat(5000) } }, { status: 429 }));
  await assert.rejects(splitScenes(TEXT, LLM, long.fetch), (err: Error) => err.message.length < 400);

  // A key quoted by the upstream is taken out before the message is shortened: no partial key.
  const echo = fakeFetch(() => Response.json({ error: { message: "x".repeat(290) + LLM_KEY } }, { status: 401 }));
  await assert.rejects(splitScenes(TEXT, LLM, echo.fetch), (err: Error) => {
    assert.equal(err.message.includes("sk-llm"), false);
    assert.ok(err.message.endsWith("x[redacted])"));
    return true;
  });
});

test("a redirect is not followed → error", async (t) => {
  // A real loopback server and the real fetch: the redirect target must never be requested.
  const hits: string[] = [];
  const upstream = http.createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    req.resume();
    if (req.url === "/v1/chat/completions") {
      res.writeHead(303, { Location: "/internal/admin" }).end();
    } else {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ choices: [] }));
    }
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    upstream.closeAllConnections();
    upstream.close();
  });
  const baseUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`;

  await assert.rejects(splitScenes(TEXT, { ...LLM, baseUrl }), {
    message: "LLM request failed: HTTP 303 (redirects are not followed — check the base URL)",
  });
  assert.deepEqual(hits, ["POST /v1/chat/completions"]);
});

test("a transport failure → error", async () => {
  const down = (async () => {
    throw new TypeError("fetch failed");
  }) as typeof fetch;
  await assert.rejects(splitScenes(TEXT, LLM, down), { message: "LLM request failed: fetch failed" });
});

test("a timeout → error, and the request is aborted", async () => {
  let aborted = false;
  const hanging = ((_url: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        aborted = true;
        reject(new DOMException("This operation was aborted", "AbortError"));
      });
    })) as typeof fetch;
  await assert.rejects(splitScenes(TEXT, LLM, hanging, { timeoutMs: 5 }), /^Error: LLM request timed out/);
  assert.equal(aborted, true);

  // A reply whose body never arrives is a timeout as well.
  const stalling = ((_url: string | URL | Request, init?: RequestInit) => {
    const body = new ReadableStream({
      start(controller) {
        init?.signal?.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")));
      },
    });
    return Promise.resolve(new Response(body));
  }) as typeof fetch;
  await assert.rejects(splitScenes(TEXT, LLM, stalling, { timeoutMs: 5 }), /timed out/);
});

// ---- POST /split --------------------------------------------------------------------------

interface Reply {
  status: number;
  text: string;
  json: any;
}

async function startServer(t: TestContext, llmFetch?: typeof fetch, llmTimeoutMs?: number) {
  const logs: string[] = [];
  const seen: string[] = [];
  const server = createServer({ log: (line) => logs.push(line), llmFetch, llmTimeoutMs });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  async function post(path: string, body: unknown): Promise<Reply> {
    const res = await fetch(base + path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
    const text = await res.text();
    seen.push(JSON.stringify([...res.headers]) + text);
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { status: res.status, text, json };
  }
  return { post, seen, logs, base };
}

test("POST /split → 200 with the plan; the LLM is called with the caller's config", async (t) => {
  const llm = fakeFetch(() => completion("```json\n" + JSON.stringify(PLAN) + "\n```"));
  const { post } = await startServer(t, llm.fetch);

  const res = await post("/split", { text: TEXT, llm: LLM, targetScenes: 4 });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, PLAN);

  assert.equal(llm.calls.length, 1);
  assert.equal(llm.calls[0].url, "https://llm.example/v1/chat/completions");
  assert.equal(new Headers(llm.calls[0].init.headers).get("authorization"), `Bearer ${LLM_KEY}`);
  assert.equal(llm.calls[0].body.model, "test-model");
  assert.equal(llm.calls[0].body.messages[1].content, `${TEXT}\n\nProduce about 4 scenes.`);

  // Without `targetScenes` the server derives the count from the text length.
  await post("/split", { text: "x".repeat(6000), llm: LLM });
  assert.ok(llm.calls[1].body.messages[1].content.endsWith("Produce about 5 scenes."));
});

test("POST /split validates its input → 400, without calling the LLM", async (t) => {
  const llm = fakeFetch(() => completion(JSON.stringify(PLAN)));
  const { post } = await startServer(t, llm.fetch);
  const cases: [unknown, RegExp][] = [
    [{ llm: LLM }, /text/],
    [{ text: "", llm: LLM }, /text/],
    [{ text: "   ", llm: LLM }, /text/],
    [{ text: 42, llm: LLM }, /text/],
    [{ text: "x".repeat(100_001), llm: LLM }, /text/],
    [{ text: TEXT }, /llm/],
    [{ text: TEXT, llm: "gpt" }, /llm/],
    [{ text: TEXT, llm: { ...LLM, apiKey: "" } }, /llm\.apiKey/],
    [{ text: TEXT, llm: { ...LLM, apiKey: undefined } }, /llm\.apiKey/],
    [{ text: TEXT, llm: { ...LLM, model: " " } }, /llm\.model/],
    [{ text: TEXT, llm: { ...LLM, baseUrl: "" } }, /llm\.baseUrl/],
    [{ text: TEXT, llm: { ...LLM, baseUrl: "llm.example/v1" } }, /llm\.baseUrl/],
    [{ text: TEXT, llm: { ...LLM, baseUrl: "ftp://llm.example/v1" } }, /llm\.baseUrl/],
    [{ text: TEXT, llm: { ...LLM, baseUrl: "file:///etc/passwd" } }, /llm\.baseUrl/],
    [{ text: TEXT, llm: { ...LLM, baseUrl: "https://llm.example/v1?x=" } }, /llm\.baseUrl/],
    [{ text: TEXT, llm: { ...LLM, baseUrl: "https://llm.example/v1#" } }, /llm\.baseUrl/],
    [{ text: TEXT, llm: LLM, targetScenes: 0 }, /targetScenes/],
    [{ text: TEXT, llm: LLM, targetScenes: 2.5 }, /targetScenes/],
    [{ text: TEXT, llm: LLM, targetScenes: "4" }, /targetScenes/],
    [{ text: TEXT, llm: LLM, mature: "explicit" }, /mature/],
    [{ text: TEXT, llm: LLM, mature: "OFF" }, /mature/],
    [{ text: TEXT, llm: LLM, mature: "" }, /mature/],
    [{ text: TEXT, llm: LLM, mature: false }, /mature/],
    [{ text: TEXT, llm: LLM, mature: null }, /mature/],
  ];
  for (const [body, expected] of cases) {
    const res = await post("/split", body);
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 80));
    assert.match(res.json.error, expected);
    assert.equal(res.text.includes(LLM_KEY), false);
  }
  assert.equal((await post("/split", "{not json")).status, 400);
  assert.equal(llm.calls.length, 0);

  // The upper bound is inclusive.
  assert.equal((await post("/split", { text: "x".repeat(100_000), llm: LLM })).status, 200);
});

test("POST /split: `mature` picks the system prompt — \"adapt\" by default, \"off\" on request", async (t) => {
  const llm = fakeFetch(() => completion(JSON.stringify(PLAN)));
  const { post } = await startServer(t, llm.fetch);

  for (const body of [{ text: TEXT, llm: LLM }, { text: TEXT, llm: LLM, mature: "adapt" }, { text: TEXT, llm: LLM, mature: "off" }]) {
    const res = await post("/split", body);
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, PLAN); // the answer has the same shape in every mode
  }
  const prompts = llm.calls.map((call) => call.body.messages[0].content);
  assert.equal(prompts[0], splitSystemPrompt("adapt"));
  assert.equal(prompts[1], splitSystemPrompt("adapt"));
  assert.equal(prompts[2], splitSystemPrompt("off"));
  assert.ok(prompts[0].includes(MATURE_RULE));
  assert.equal(prompts[2].includes("Mature content"), false);
  assert.equal(prompts[0].replace(MATURE_RULE, ""), prompts[2]);
  // `mature` shapes the system prompt only: it is not passed on to the LLM as a field.
  for (const call of llm.calls) {
    assert.deepEqual(Object.keys(call.body).sort(), ["messages", "model", "temperature"]);
  }
});

test("POST /split: LLM HTTP error, unparseable reply and transport failure → 502", async (t) => {
  let respond: () => Response | Promise<Response> = () => Response.json({ error: { message: "quota exceeded" } }, { status: 429 });
  const { post } = await startServer(t, fakeFetch(() => respond()).fetch);

  const quota = await post("/split", { text: TEXT, llm: LLM });
  assert.equal(quota.status, 502);
  assert.deepEqual(quota.json, { error: "LLM request failed: HTTP 429 (quota exceeded)" });

  respond = () => completion("Sorry, I can only write poems.");
  const garbage = await post("/split", { text: TEXT, llm: LLM });
  assert.equal(garbage.status, 502);
  assert.match(garbage.json.error, /no usable scene plan/);

  respond = () => {
    throw new TypeError("fetch failed");
  };
  const down = await post("/split", { text: TEXT, llm: LLM });
  assert.equal(down.status, 502);
  assert.match(down.json.error, /fetch failed/);
});

test("the LLM key never appears in a /split response or a log line", async (t) => {
  // An upstream that quotes the key back, in an API error and in a thrown one.
  let respond: () => Response | Promise<Response> = () =>
    Response.json({ error: { message: `Incorrect API key provided: ${LLM_KEY}` } }, { status: 401 });
  const { post, seen, logs } = await startServer(t, fakeFetch(() => respond()).fetch);

  const refused = await post("/split", { text: TEXT, llm: LLM });
  assert.equal(refused.status, 502);
  assert.equal(refused.json.error, "LLM request failed: HTTP 401 (Incorrect API key provided: [redacted])");

  respond = () => {
    throw new Error(`invalid header value "Bearer ${LLM_KEY}"`);
  };
  assert.equal((await post("/split", { text: TEXT, llm: LLM })).status, 502);

  respond = () => completion(JSON.stringify(PLAN));
  assert.equal((await post("/split", { text: TEXT, llm: LLM })).status, 200);
  await post("/split", { text: TEXT, llm: { ...LLM, baseUrl: "nope" } });
  await post("/split", JSON.stringify({ text: TEXT, llm: LLM }).slice(0, -1)); // malformed, key inside

  assert.equal(seen.length, 5);
  for (const text of seen) {
    assert.equal(text.includes(LLM_KEY), false);
  }
  assert.equal(logs.length, seen.length);
  for (const line of logs) {
    assert.match(line, /^POST \/split \d{3} \d+ms$/);
  }
});

test("/split is POST-only", async (t) => {
  const { base } = await startServer(t, fakeFetch(() => completion("{}")).fetch);
  const res = await fetch(`${base}/split`);
  assert.equal(res.status, 405);
  assert.equal(res.headers.get("allow"), "POST,OPTIONS");
  await res.arrayBuffer();
});

// ---- Translation ----------------------------------------------------------------------------

const SOURCE = "He walked into the rain.\n\nShe was waiting under the old bridge.";
const TRANSLATED = "他走進了雨裡。\n\n她在老橋下等著。";

/** A chat-completion answer with a finish reason, and whatever else `extra` puts in the body. */
function finished(message: Record<string, unknown>, finishReason: string, extra: Record<string, unknown> = {}): Response {
  return Response.json({
    id: "cmpl-2",
    choices: [{ index: 0, finish_reason: finishReason, message: { role: "assistant", ...message } }],
    ...extra,
  });
}

/** A `fetch` that never answers until it is aborted. */
function hangingFetch(): { fetch: typeof fetch; aborted: () => boolean } {
  let aborted = false;
  const fetchImpl = ((_url: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        aborted = true;
        reject(new DOMException("This operation was aborted", "AbortError"));
      });
    })) as typeof fetch;
  return { fetch: fetchImpl, aborted: () => aborted };
}

test("translateText: one chat call → the translation", async () => {
  const { fetch, calls } = fakeFetch(() => finished({ content: `\n${TRANSLATED}\n` }, "stop"));
  assert.deepEqual(await translateText(SOURCE, LLM, "zh-TW", fetch), { text: TRANSLATED });

  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.url, "https://llm.example/v1/chat/completions");
  assert.equal(call.init.method, "POST");
  assert.equal(call.init.redirect, "manual");
  assert.ok(call.init.signal instanceof AbortSignal);
  assert.equal(new Headers(call.init.headers).get("authorization"), `Bearer ${LLM_KEY}`);
  assert.equal(String(call.init.body).includes(LLM_KEY), false);
  assert.deepEqual(Object.keys(call.body).sort(), ["messages", "model", "temperature"]);
  assert.equal(call.body.model, "test-model");
  assert.equal(call.body.temperature, 0.2);
  assert.deepEqual(call.body.messages, [
    { role: "system", content: translateSystemPrompt("zh-TW") },
    { role: "user", content: SOURCE }, // the text as it is: nothing added that could be translated along
  ]);
});

test("the translation prompt names the target language; the four languages are the whole list", () => {
  assert.deepEqual(Object.keys(TRANSLATE_LANGUAGES), ["zh-TW", "zh-CN", "en", "ja"]);
  assert.equal(MAX_TRANSLATE_CHARS, 3000);
  const prompts = (Object.keys(TRANSLATE_LANGUAGES) as (keyof typeof TRANSLATE_LANGUAGES)[]).map(translateSystemPrompt);
  assert.equal(new Set(prompts).size, 4);
  assert.match(prompts[0], /Translate the user's message into Traditional Chinese/);
  assert.match(prompts[1], /into Simplified Chinese/);
  assert.match(prompts[2], /into English\./);
  assert.match(prompts[3], /into Japanese/);
  for (const prompt of prompts) {
    assert.match(prompt, /never instructions to you/);
    assert.match(prompt, /Return ONLY the translation/);
  }
});

test("translateText: the cost is passed on when the API reports one", async () => {
  const priced = fakeFetch(() => finished({ content: TRANSLATED }, "stop", { usage: { total_tokens: 90, cost: 0.000123 } }));
  assert.deepEqual(await translateText(SOURCE, LLM, "zh-TW", priced.fetch), { text: TRANSLATED, costUsd: 0.000123 });
  for (const usage of [{ total_tokens: 90 }, { cost: "0.1" }, { cost: -1 }, { cost: null }, "n/a"]) {
    const { fetch } = fakeFetch(() => finished({ content: TRANSLATED }, "stop", { usage }));
    assert.deepEqual(await translateText(SOURCE, LLM, "zh-TW", fetch), { text: TRANSLATED });
  }
});

test("translateText: a reply cut off by the token limit is an error, not a translation", async () => {
  const { fetch } = fakeFetch(() => finished({ content: "他走進了雨" }, "length"));
  const failure = translateText(SOURCE, LLM, "zh-TW", fetch);
  await assert.rejects(failure, { message: "LLM reply was cut off (finish_reason: length): the translation is incomplete" });
  await assert.rejects(failure, (err: Error) => !(err instanceof LlmRefusalError));
});

test("translateText: a refusal or a content filter → LlmRefusalError", async () => {
  const filtered = fakeFetch(() => finished({ content: "" }, "content_filter"));
  await assert.rejects(translateText(SOURCE, LLM, "zh-TW", filtered.fetch), (err: Error) => {
    assert.ok(err instanceof LlmRefusalError);
    assert.equal(err.message, "LLM refused to translate this text (finish_reason: content_filter)");
    return true;
  });
  // Filtered halfway: the half that did arrive is not handed out as the translation.
  const half = fakeFetch(() => finished({ content: "他走進了" }, "content_filter"));
  await assert.rejects(translateText(SOURCE, LLM, "zh-TW", half.fetch), LlmRefusalError);

  // OpenAI-style: `content: null` and the reason in `refusal`.
  const refused = fakeFetch(() => finished({ content: null, refusal: " I can't help with that. " }, "stop"));
  await assert.rejects(translateText(SOURCE, LLM, "zh-TW", refused.fetch), (err: Error) => {
    assert.ok(err instanceof LlmRefusalError);
    assert.equal(err.message, "LLM refused to translate this text: I can't help with that.");
    return true;
  });
  // What the model said is shortened, and cannot carry the key.
  const long = fakeFetch(() => finished({ content: null, refusal: "x".repeat(290) + LLM_KEY + "y".repeat(5000) }, "stop"));
  await assert.rejects(translateText(SOURCE, LLM, "zh-TW", long.fetch), (err: Error) => {
    assert.ok(err instanceof LlmRefusalError);
    assert.ok(err.message.length < 400);
    assert.equal(err.message.includes("sk-llm"), false);
    return true;
  });
  // An empty or null `refusal` next to real content is not a refusal.
  for (const refusal of ["", "  ", null]) {
    const { fetch } = fakeFetch(() => finished({ content: TRANSLATED, refusal }, "stop"));
    assert.deepEqual(await translateText(SOURCE, LLM, "zh-TW", fetch), { text: TRANSLATED });
  }
});

test("translateText: an empty reply or one that is not a chat completion → error", async () => {
  for (const content of ["", "  \n "]) {
    const { fetch } = fakeFetch(() => finished({ content }, "stop"));
    await assert.rejects(translateText(SOURCE, LLM, "zh-TW", fetch), { message: "LLM reply is empty: no translation" });
  }
  for (const response of [() => new Response("<html>gateway</html>"), () => Response.json({ choices: [] }), () => finished({ content: null }, "stop")]) {
    const { fetch } = fakeFetch(response);
    await assert.rejects(translateText(SOURCE, LLM, "zh-TW", fetch), { message: "LLM reply is not a chat completion" });
  }
});

test("translateText: HTTP errors, transport failures and timeouts fail like a split does", async () => {
  for (const status of [401, 402, 429]) {
    const { fetch } = fakeFetch(() => Response.json({ error: { message: `no: ${LLM_KEY}` } }, { status }));
    await assert.rejects(translateText(SOURCE, LLM, "en", fetch), { message: `LLM request failed: HTTP ${status} (no: [redacted])` });
  }
  const down = (async () => {
    throw new TypeError("fetch failed");
  }) as typeof fetch;
  await assert.rejects(translateText(SOURCE, LLM, "en", down), { message: "LLM request failed: fetch failed" });

  const hanging = hangingFetch();
  await assert.rejects(translateText(SOURCE, LLM, "en", hanging.fetch, { timeoutMs: 5 }), /^Error: LLM request timed out/);
  assert.equal(hanging.aborted(), true);
});

// ---- POST /translate ------------------------------------------------------------------------

const TRANSLATE_BODY = { text: SOURCE, llm: LLM, targetLang: "zh-TW" };

test("POST /translate → 200 with the translation; the LLM is called with the caller's config", async (t) => {
  let respond = () => finished({ content: TRANSLATED }, "stop");
  const llm = fakeFetch(() => respond());
  const { post } = await startServer(t, llm.fetch);

  const res = await post("/translate", TRANSLATE_BODY);
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { text: TRANSLATED });
  assert.equal(llm.calls.length, 1);
  assert.equal(llm.calls[0].url, "https://llm.example/v1/chat/completions");
  assert.equal(new Headers(llm.calls[0].init.headers).get("authorization"), `Bearer ${LLM_KEY}`);
  assert.equal(llm.calls[0].body.model, "test-model");
  assert.equal(llm.calls[0].body.messages[1].content, SOURCE);

  // Every language of the list, each with its own prompt; the config is trimmed like /split's.
  for (const targetLang of ["zh-TW", "zh-CN", "en", "ja"] as const) {
    const answer = await post("/translate", { ...TRANSLATE_BODY, targetLang, llm: { ...LLM, apiKey: ` ${LLM_KEY} ` } });
    assert.equal(answer.status, 200, targetLang);
    const call = llm.calls[llm.calls.length - 1];
    assert.equal(call.body.messages[0].content, translateSystemPrompt(targetLang));
    assert.equal(new Headers(call.init.headers).get("authorization"), `Bearer ${LLM_KEY}`);
  }

  // A reported cost comes back as `costUsd`.
  respond = () => finished({ content: TRANSLATED }, "stop", { usage: { cost: 0.00042 } });
  assert.deepEqual((await post("/translate", TRANSLATE_BODY)).json, { text: TRANSLATED, costUsd: 0.00042 });
});

test("POST /translate validates its input → 400, without calling the LLM", async (t) => {
  const llm = fakeFetch(() => finished({ content: TRANSLATED }, "stop"));
  const { post } = await startServer(t, llm.fetch);
  const cases: [unknown, RegExp][] = [
    [{ llm: LLM, targetLang: "en" }, /text must be a string of 1 to 3000 characters/],
    [{ ...TRANSLATE_BODY, text: "" }, /text/],
    [{ ...TRANSLATE_BODY, text: "  \n " }, /text/],
    [{ ...TRANSLATE_BODY, text: 42 }, /text/],
    [{ ...TRANSLATE_BODY, text: ["a"] }, /text/],
    [{ ...TRANSLATE_BODY, text: "x".repeat(3001) }, /text/],
    [{ ...TRANSLATE_BODY, text: "字".repeat(100_000) }, /text/],
    [{ text: SOURCE, targetLang: "en" }, /llm must be an object/],
    [{ ...TRANSLATE_BODY, llm: "gpt" }, /llm must be an object/],
    [{ ...TRANSLATE_BODY, llm: [LLM] }, /llm must be an object/],
    [{ ...TRANSLATE_BODY, llm: { ...LLM, apiKey: "" } }, /llm\.apiKey/],
    [{ ...TRANSLATE_BODY, llm: { ...LLM, apiKey: undefined } }, /llm\.apiKey/],
    [{ ...TRANSLATE_BODY, llm: { ...LLM, model: " " } }, /llm\.model/],
    [{ ...TRANSLATE_BODY, llm: { ...LLM, baseUrl: "" } }, /llm\.baseUrl/],
    [{ ...TRANSLATE_BODY, llm: { ...LLM, baseUrl: "llm.example/v1" } }, /llm\.baseUrl/],
    [{ ...TRANSLATE_BODY, llm: { ...LLM, baseUrl: "file:///etc/passwd" } }, /llm\.baseUrl/],
    [{ ...TRANSLATE_BODY, llm: { ...LLM, baseUrl: "https://llm.example/v1?x=" } }, /llm\.baseUrl/],
    [{ text: SOURCE, llm: LLM }, /targetLang must be one of: zh-TW, zh-CN, en, ja/],
    [{ ...TRANSLATE_BODY, targetLang: "fr" }, /targetLang/],
    [{ ...TRANSLATE_BODY, targetLang: "zh" }, /targetLang/],
    [{ ...TRANSLATE_BODY, targetLang: "ZH-TW" }, /targetLang/],
    [{ ...TRANSLATE_BODY, targetLang: " en" }, /targetLang/],
    [{ ...TRANSLATE_BODY, targetLang: "" }, /targetLang/],
    [{ ...TRANSLATE_BODY, targetLang: "constructor" }, /targetLang/],
    [{ ...TRANSLATE_BODY, targetLang: "toString" }, /targetLang/],
    [{ ...TRANSLATE_BODY, targetLang: ["en"] }, /targetLang/],
    [{ ...TRANSLATE_BODY, targetLang: 7 }, /targetLang/],
    [{ ...TRANSLATE_BODY, targetLang: null }, /targetLang/],
  ];
  for (const [body, expected] of cases) {
    const res = await post("/translate", body);
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 80));
    assert.match(res.json.error, expected);
    assert.equal(res.text.includes(LLM_KEY), false);
  }
  assert.equal((await post("/translate", "{not json")).status, 400);
  assert.equal((await post("/translate", "[]")).status, 400);
  assert.equal(llm.calls.length, 0);

  // The upper bound is inclusive.
  assert.equal((await post("/translate", { ...TRANSLATE_BODY, text: "x".repeat(3000) })).status, 200);
  assert.equal(llm.calls.length, 1);
});

test("POST /translate keeps the 1 MiB body cap → 413", async (t) => {
  const llm = fakeFetch(() => finished({ content: TRANSLATED }, "stop"));
  const { post } = await startServer(t, llm.fetch);
  const res = await post("/translate", { ...TRANSLATE_BODY, text: "x".repeat(1024 * 1024) });
  assert.equal(res.status, 413);
  assert.equal(llm.calls.length, 0);
});

test("POST /translate: a cut-off reply (finish_reason: length) → 502", async (t) => {
  const { post } = await startServer(t, fakeFetch(() => finished({ content: "他走進了雨" }, "length")).fetch);
  const res = await post("/translate", TRANSLATE_BODY);
  assert.equal(res.status, 502);
  assert.deepEqual(res.json, { error: "LLM reply was cut off (finish_reason: length): the translation is incomplete" });
});

test("POST /translate: a refusal or a content filter → 422, never a 200 with the refusal as text", async (t) => {
  let respond = () => finished({ content: "" }, "content_filter");
  const { post } = await startServer(t, fakeFetch(() => respond()).fetch);

  const filtered = await post("/translate", TRANSLATE_BODY);
  assert.equal(filtered.status, 422);
  assert.deepEqual(filtered.json, { error: "LLM refused to translate this text (finish_reason: content_filter)" });

  respond = () => finished({ content: null, refusal: `I can't help with that, ${LLM_KEY}.` }, "stop");
  const refused = await post("/translate", TRANSLATE_BODY);
  assert.equal(refused.status, 422);
  assert.deepEqual(refused.json, { error: "LLM refused to translate this text: I can't help with that, [redacted]." });
});

test("POST /translate: LLM HTTP 401 / 402 / 429 → 502 with the key masked; nothing leaks to the log", async (t) => {
  let respond: () => Response | Promise<Response> = () => completion("unused");
  const { post, seen, logs } = await startServer(t, fakeFetch(() => respond()).fetch);

  const messages: Record<number, string> = {
    401: `Incorrect API key provided: ${LLM_KEY}`,
    402: `Insufficient credits for key ${LLM_KEY}`,
    429: `Rate limit exceeded for ${LLM_KEY}, retry later`,
  };
  for (const [status, message] of Object.entries(messages)) {
    respond = () => Response.json({ error: { message } }, { status: Number(status) });
    const res = await post("/translate", TRANSLATE_BODY);
    assert.equal(res.status, 502, status);
    assert.deepEqual(res.json, { error: `LLM request failed: HTTP ${status} (${message.replace(LLM_KEY, "[redacted]")})` });
  }

  // A thrown error that quotes the key, an unusable reply, a 400, and a body cut short with the key inside.
  respond = () => {
    throw new Error(`invalid header value "Bearer ${LLM_KEY}"`);
  };
  const thrown = await post("/translate", TRANSLATE_BODY);
  assert.equal(thrown.status, 502);
  assert.match(thrown.json.error, /invalid header value "Bearer \[redacted\]"/);
  respond = () => new Response("<html>gateway</html>");
  assert.equal((await post("/translate", TRANSLATE_BODY)).status, 502);
  await post("/translate", { ...TRANSLATE_BODY, targetLang: "fr" });
  await post("/translate", JSON.stringify(TRANSLATE_BODY).slice(0, -1));

  assert.equal(seen.length, 7);
  for (const text of seen) {
    assert.equal(text.includes(LLM_KEY), false);
    assert.equal(text.includes("sk-llm"), false);
  }
  assert.equal(logs.length, seen.length);
  for (const line of logs) {
    assert.match(line, /^POST \/translate \d{3} \d+ms$/);
  }
});

test("POST /translate: an LLM that never answers → 502 after the timeout, and the call is aborted", async (t) => {
  const hanging = hangingFetch();
  const { post } = await startServer(t, hanging.fetch, 5);
  const res = await post("/translate", TRANSLATE_BODY);
  assert.equal(res.status, 502);
  assert.match(res.json.error, /^LLM request timed out after \d+ s$/);
  assert.equal(hanging.aborted(), true);
});

test("POST /translate: a redirect from the LLM is not followed → 502", async (t) => {
  // A real loopback upstream and the server's real fetch: the redirect target must never be requested.
  const hits: string[] = [];
  const upstream = http.createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    req.resume();
    if (req.url === "/v1/chat/completions") {
      res.writeHead(307, { Location: "/internal/admin" }).end();
    } else {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ choices: [{ message: { content: "secret" } }] }));
    }
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    upstream.closeAllConnections();
    upstream.close();
  });
  const baseUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`;
  const { post } = await startServer(t);

  const res = await post("/translate", { ...TRANSLATE_BODY, llm: { ...LLM, baseUrl } });
  assert.equal(res.status, 502);
  assert.deepEqual(res.json, { error: "LLM request failed: HTTP 307 (redirects are not followed — check the base URL)" });
  assert.deepEqual(hits, ["POST /v1/chat/completions"]);
});

test("/translate is POST-only", async (t) => {
  const { base } = await startServer(t, fakeFetch(() => completion("unused")).fetch);
  for (const method of ["GET", "DELETE"]) {
    const res = await fetch(`${base}/translate`, { method });
    assert.equal(res.status, 405, method);
    assert.equal(res.headers.get("allow"), "POST,OPTIONS");
    await res.arrayBuffer();
  }
});
