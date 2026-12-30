import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import type { TestContext } from "node:test";

import {
  MATURE_RULE,
  SPLIT_SYSTEM_PROMPT,
  defaultSceneCount,
  parseScenePlan,
  splitScenes,
  splitSystemPrompt,
  splitUserMessage,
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

test("POST /split: an LLM that never answers → 502 after the timeout, and the call is aborted", async (t) => {
  let aborted = false;
  const hanging = ((_url: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        aborted = true;
        reject(new DOMException("This operation was aborted", "AbortError"));
      });
    })) as typeof fetch;
  const { post } = await startServer(t, hanging, 5);
  const res = await post("/split", { text: TEXT, llm: LLM });
  assert.equal(res.status, 502);
  assert.match(res.json.error, /^LLM request timed out after \d+ s$/);
  assert.equal(aborted, true);
});

// ---- Brief 025: the plan's characters as a list, and the names of those seen in each scene ------------

import { MAX_CHARACTER_DESCRIPTION_CHARS, MAX_CHARACTER_NAME_CHARS, MAX_PLAN_CHARACTERS } from "../src/llm.ts";

const CAST_PLAN = {
  style: "Ink-wash look. LIN: a lean man, grey wool coat. MEI: a young woman, red scarf.",
  characters: [
    { name: "LIN", description: "A lean man in his thirties, grey wool coat, short black hair." },
    { name: "MEI", description: "A young woman with a red scarf and a long braid." },
  ],
  scenes: [
    { title: "Into the rain", prompt: "A lean man in a grey wool coat walks into heavy rain at dusk.", characters: ["LIN"] },
    { title: "Under the bridge", prompt: "A young woman with a red scarf waits under a stone bridge as the lean man arrives.", characters: ["MEI", "LIN"] },
    { title: "The empty road", prompt: "Rain falls on an empty road, lantern light fading.", characters: [] },
  ],
};

test("brief 025, parseScenePlan: the characters and each scene's names are kept — and a reply without them parses exactly as it did", () => {
  // As asked for: the list as written, each scene with the names it gave (its own order); a scene that names nobody has no field.
  assert.deepEqual(parseScenePlan(JSON.stringify(CAST_PLAN)), {
    style: CAST_PLAN.style,
    scenes: [
      { title: "Into the rain", prompt: CAST_PLAN.scenes[0].prompt, characters: ["LIN"] },
      { title: "Under the bridge", prompt: CAST_PLAN.scenes[1].prompt, characters: ["MEI", "LIN"] },
      { title: "The empty road", prompt: CAST_PLAN.scenes[2].prompt },
    ],
    characters: CAST_PLAN.characters,
  });

  // An old reply — no `characters` anywhere — is the plan it always was: the same keys, nothing added, not even empty lists.
  const old = parseScenePlan(JSON.stringify(PLAN));
  assert.deepEqual(old, PLAN);
  assert.deepEqual(Object.keys(old), ["style", "scenes"]);
  assert.deepEqual(old.scenes.map((scene) => Object.keys(scene)), [["title", "prompt"], ["title", "prompt"]]);
  // Scene names without a list to stand on are not kept: there is no look to go with them.
  const unlisted = parseScenePlan(JSON.stringify({ ...PLAN, scenes: PLAN.scenes.map((scene) => ({ ...scene, characters: ["Mara"] })) }));
  assert.deepEqual(unlisted, PLAN);

  // A character list that is not one, or holds nothing usable, is no list — and still a plan.
  for (const characters of [null, "LIN", 7, {}, [], [null, 7, "LIN", ["LIN"]], [{ name: "LIN" }], [{ description: "a man" }], [{ name: "  ", description: "a man" }], [{ name: 7, description: "x" }], [{ name: "LIN", description: "   " }], [{ name: "LIN", description: ["a man"] }]]) {
    assert.deepEqual(parseScenePlan(JSON.stringify({ ...CAST_PLAN, characters })), { style: CAST_PLAN.style, scenes: CAST_PLAN.scenes.map(({ title, prompt }) => ({ title, prompt })) }, JSON.stringify(characters));
  }

  // Names are tidied and listed once; a scene's names are matched to the list whatever their case, a name the plan does not list is dropped.
  const messy = parseScenePlan(
    JSON.stringify({
      style: "",
      characters: [
        { name: "  Lin \n Wei ", description: "  a lean man  " },
        { name: "lin wei", description: "the same man, listed twice" },
        { name: "MEI", description: "a young woman" },
        { name: "x".repeat(MAX_CHARACTER_NAME_CHARS + 1), description: "a name that is not one" },
        { name: "y".repeat(MAX_CHARACTER_NAME_CHARS), description: "d".repeat(MAX_CHARACTER_DESCRIPTION_CHARS + 500) },
      ],
      scenes: [
        { prompt: "one", characters: ["LIN WEI", "mei", "Lin Wei", "A stranger", 7, null, { name: "MEI" }] },
        { prompt: "two", characters: "MEI" },
        { prompt: "three", characters: ["nobody listed"] },
      ],
    }),
  );
  assert.deepEqual(messy.characters?.map((character) => character.name), ["Lin Wei", "MEI", "y".repeat(MAX_CHARACTER_NAME_CHARS)]);
  assert.equal(messy.characters?.[0].description, "a lean man");
  assert.equal(messy.characters?.[2].description.length, MAX_CHARACTER_DESCRIPTION_CHARS);
  assert.deepEqual(messy.scenes.map((scene) => scene.characters), [["Lin Wei", "MEI"], undefined, undefined]);

  // Never more than the route that makes their images takes.
  assert.equal(MAX_PLAN_CHARACTERS, 8);
  assert.equal(MAX_CHARACTER_DESCRIPTION_CHARS, 1000);
  const crowd = parseScenePlan(JSON.stringify({ characters: Array.from({ length: 12 }, (_, i) => ({ name: `Person ${i + 1}`, description: "someone" })), scenes: [{ prompt: "a crowd", characters: ["Person 1", "Person 8", "Person 9"] }] }));
  assert.deepEqual(crowd.characters?.map((character) => character.name), ["Person 1", "Person 2", "Person 3", "Person 4", "Person 5", "Person 6", "Person 7", "Person 8"]);
  assert.deepEqual(crowd.scenes[0].characters, ["Person 1", "Person 8"]);
});

test("brief 025, parseScenePlan: a scene that says nothing about who is in it gets the listed characters its prompt names — as a word of their own, and only then", () => {
  const plan = parseScenePlan(
    JSON.stringify({
      characters: [
        { name: "Li", description: "a tall woman in a blue coat" },
        { name: "Old Chen", description: "an old man with a cane" },
        { name: "美", description: "a girl with a red scarf" },
      ],
      scenes: [
        { prompt: "LI, a tall woman in a blue coat, walks through the market." },
        { prompt: "Lighting flickers over the old Chenoweth bridge." },
        { prompt: "old chen leans on his cane while Li's shadow crosses the wall." },
        { prompt: "美走進雨裡, a girl with a red scarf." },
        { prompt: "Li waits alone.", characters: [] },
        { prompt: "Li waits with someone.", characters: ["Old Chen"] },
      ],
    }),
  );
  assert.deepEqual(plan.scenes.map((scene) => scene.characters), [
    ["Li"],
    undefined, // "Lighting" is not Li, "Chenoweth" is not Old Chen
    ["Li", "Old Chen"],
    ["美"],
    undefined, // the scene said nobody: its word, not the prompt's
    ["Old Chen"], // the scene said who: its word, not the prompt's
  ]);
});

test("brief 025, the system prompt asks for the characters as a list and for each scene's names — and keeps every line it was held to", () => {
  for (const prompt of [splitSystemPrompt("adapt"), splitSystemPrompt("off")]) {
    assert.match(prompt, /- Also list the recurring characters \(at most 8\) in "characters": a short unique name and a one-sentence\n  look for each\. Give every scene a "characters" array too: the names, exactly as listed, of those seen in it\.\n/);
    assert.ok(prompt.includes('"characters": [{"name": "...", "description": "..."}, ...],\n "scenes": [{"title": "...", "prompt": "..."}, ...]}'));
    // The rule of brief 024 stands: the look is described once and repeated in every scene's prompt.
    assert.match(prompt, /- Keep recurring characters consistent: describe each one's key look once in "style", and\n  repeat those key descriptors in every scene prompt where they appear\.\n/);
    assert.match(prompt, /^You are a storyboard artist who turns prose into short cinematic video scenes\.\n/);
    assert.match(prompt, /- 3 to 12 scenes, following the requested count\.\n/);
    assert.ok(prompt.endsWith(' "scenes": [{"title": "...", "prompt": "..."}, ...]}'));
  }
  assert.equal(SPLIT_SYSTEM_PROMPT.split("\n").length, 17);
});

test("brief 025, POST /split answers with the characters when the LLM listed them — and with exactly { style, scenes } when it did not", async (t) => {
  let reply: unknown = CAST_PLAN;
  const llm = fakeFetch(() => completion(JSON.stringify(reply)));
  const { post } = await startServer(t, llm.fetch);

  const withCast = await post("/split", { text: TEXT, llm: LLM });
  assert.equal(withCast.status, 200);
  assert.deepEqual(withCast.json, {
    style: CAST_PLAN.style,
    scenes: [
      { title: "Into the rain", prompt: CAST_PLAN.scenes[0].prompt, characters: ["LIN"] },
      { title: "Under the bridge", prompt: CAST_PLAN.scenes[1].prompt, characters: ["MEI", "LIN"] },
      { title: "The empty road", prompt: CAST_PLAN.scenes[2].prompt },
    ],
    characters: CAST_PLAN.characters,
  });

  reply = PLAN;
  const old = await post("/split", { text: TEXT, llm: LLM });
  assert.equal(old.status, 200);
  assert.deepEqual(old.json, PLAN);
  assert.deepEqual(Object.keys(old.json), ["style", "scenes"]);
});
