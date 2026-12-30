// Brief 026 — the storyboard written in the browser (WebGPU). The rules of it, away from the panel:
// the prompt and the parser (held to the server's own), the context window, the engine's document
// run with a stand-in for WebLLM, what a failure says, and the files the extension ships for it.
// The panel's side — the selector, the default, what reaches #chapterStatus — is in api.test.js,
// which has the harness that runs popup.js.
import assert from "node:assert/strict";
import test from "node:test";

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

// Hermetic by construction: nothing in this file may reach a network — least of all a model
// download. `fetch` refuses and keeps a note; the last test of the file checks the notes.
const USED_THE_REAL_FETCH = [];
globalThis.fetch = (input) => {
  USED_THE_REAL_FETCH.push(String(input?.url ?? input));
  return Promise.reject(new Error("a test tried to use the real fetch"));
};

import {
  OFFSCREEN_JUSTIFICATION,
  OFFSCREEN_PAGE,
  OFFSCREEN_REASON,
  SPLIT_ENGINES,
  SPLIT_ENGINE_LOCAL,
  SPLIT_ENGINE_SETTINGS,
  SPLIT_ENGINE_WEBGPU,
  STORYBOARD_HOST,
  STORYBOARD_NOTE,
  STORYBOARD_PANEL,
  STORYBOARD_PROGRESS,
  STORYBOARD_REQUEST,
  STORYBOARD_WAITING,
  WEBGPU_CONTEXT_WINDOWS,
  WEBGPU_ENRICH_SYSTEM,
  WEBGPU_MODEL,
  WEBGPU_NOTE,
  WEBGPU_REPAIR_SYSTEM,
  WEBGPU_TEMPERATURE,
  WEBGPU_WAITING,
  createStoryboardHost,
  describeStoryboardProgress,
  estimateTokens,
  parseStoryboard,
  splitEngineFor,
  storyboardBudget,
  storyboardNote,
  storyboardSceneCount,
  storyboardWaiting,
  usableSettings,
  webgpuHostProblem,
  webgpuProblem,
  webgpuStoryboard,
  webgpuSystemPrompt,
  webgpuUserMessage,
} from "../api.js";
// The server's own prompt and parser: what the browser's are a port of.
import { MATURE_RULE, SPLIT_TEMPERATURE, defaultSceneCount, parseScenePlan, splitSystemPrompt, splitUserMessage } from "../../server/src/llm.ts";
import { LAZY_SHOT_SUFFIX } from "../../server/src/lazy-split.ts";

const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
const MANIFEST = JSON.parse(read("manifest.json"));
const OFFSCREEN_JS = read("offscreen.js");
const OFFSCREEN_HTML = read("offscreen.html");

const LIN = { name: "LIN", description: "A lean man in his thirties, grey wool coat, short black hair." };
const MEI = { name: "MEI", description: "A young woman with a red scarf and a long braid." };
const BIBLE = "Ink-wash look, muted greys, soft rain light. LIN: a lean man in his thirties, grey wool coat. MEI: a young woman, red scarf, long braid.";
/** A plan as a model would write it, in the shape the prompt asks for. */
const PLAN = {
  style: BIBLE,
  characters: [LIN, MEI],
  scenes: [
    { title: "At the gate", prompt: "LIN, a lean man in a grey wool coat, and MEI, a young woman with a red scarf, meet at the city gate in soft rain.", characters: ["LIN", "MEI"] },
    { title: "Alone", prompt: "LIN, a lean man in a grey wool coat, walks alone along the canal at dusk.", characters: ["LIN"] },
    { title: "The empty road", prompt: "An empty road at dusk, lantern light fading into the rain.", characters: [] },
  ],
};
/** What `parseStoryboard` makes of it: a scene that names nobody has no `characters` at all. */
const PARSED = { style: BIBLE, scenes: [PLAN.scenes[0], PLAN.scenes[1], { title: "The empty road", prompt: PLAN.scenes[2].prompt }], characters: [LIN, MEI] };
const TEXT = "夜色很深。林推開門，走進了雨裡。\n\n梅在城門下等他，手裡提著一盞燈。";

// ---- The engines ---------------------------------------------------------------------------------

test("brief 026, the engines: the browser's own model is the default — only a stored \"local\" means the LLM on this machine", () => {
  assert.deepEqual(SPLIT_ENGINES, ["webgpu", "local"]);
  assert.equal(SPLIT_ENGINES[0], SPLIT_ENGINE_WEBGPU, "the first is what a fresh install starts with");
  assert.equal(SPLIT_ENGINE_LOCAL, "local");
  // Nothing stored, or anything that is not exactly "local": the browser.
  for (const value of [undefined, null, "", "webgpu", "WEBGPU", "Local", " local", "lazy", "llm", "split-lazy", 0, 1, true, {}, []]) {
    assert.equal(splitEngineFor(value), "webgpu", JSON.stringify(value));
  }
  assert.equal(splitEngineFor("local"), "local");
  // A stored choice comes back only when it is one of the two; anything else leaves the page's default.
  assert.deepEqual(usableSettings({ splitEngine: "local" }), { splitEngine: "local" });
  assert.deepEqual(usableSettings({ splitEngine: "webgpu" }), { splitEngine: "webgpu" });
  for (const value of ["lazy", "llm", "LOCAL", "", 7, null]) {
    assert.deepEqual(usableSettings({ splitEngine: value }), {}, JSON.stringify(value));
  }
  // The mechanical cut is not an engine, by any name.
  assert.equal(SPLIT_ENGINES.some((engine) => /lazy|mechanical/i.test(engine)), false);
  // What stands under 製作影片 and in the status line follows the engine; brief 024's words are the local engine's.
  assert.equal(storyboardNote("local"), STORYBOARD_NOTE);
  assert.equal(storyboardWaiting("local"), STORYBOARD_WAITING);
  for (const value of ["webgpu", undefined, "", "lazy"]) {
    assert.equal(storyboardNote(value), WEBGPU_NOTE);
    assert.equal(storyboardWaiting(value), WEBGPU_WAITING);
  }
  for (const part of ["瀏覽器裡的小模型", "WebGPU", "免安裝", "不需要 key", "不花錢", "約 1 GB", "「開始生成」才開始計費"]) {
    assert.ok(WEBGPU_NOTE.includes(part), part);
  }
  for (const said of [WEBGPU_NOTE, WEBGPU_WAITING]) {
    assert.equal(/\$0|估計|預估|USD|本機/.test(said), false, said);
  }
  assert.ok(WEBGPU_WAITING.includes("模型還不能用"), "before it is loaded the status does not say the model is ready");
});

// ---- The prompt and the parser: the server's, ported ------------------------------------------------

test("brief 026, the prompt: the server's own rules word for word — the character bible in style, its descriptors repeated in every scene, 18+ adapted, JSON only — and one line of its own, the example scene's characters", () => {
  const server = splitSystemPrompt("adapt").split("\n");
  const browser = webgpuSystemPrompt().split("\n");
  assert.equal(browser.length, server.length);
  // Two lines differ from the server's: the browser covers up to 20 scenes (the batch cap) and its
  // example shows the extra `characters`/`source` fields. Every other line stays word for word.
  const sceneRule = server.findIndex((line) => line.includes("3 to 12 scenes"));
  assert.ok(sceneRule >= 0);
  assert.match(browser[sceneRule], /3 to 20 scenes/);
  assert.match(browser[sceneRule], /covering the whole text/);
  assert.deepEqual(
    browser.filter((_, at) => at !== sceneRule && at !== browser.length - 1),
    server.filter((_, at) => at !== sceneRule && at !== server.length - 1),
  );
  // The last: the same example, with the scene's `characters` array shown (the server's leaves it to a rule).
  assert.equal(server.at(-1), ' "scenes": [{"title": "...", "prompt": "..."}, ...]}');
  assert.equal(browser.at(-1), ' "scenes": [{"title": "...", "prompt": "...", "characters": ["<name>", ...], "source": "<a short verbatim excerpt from the text>"}, ...]}');
  const prompt = webgpuSystemPrompt();
  // The character-bible rules, by their own words.
  assert.match(prompt, /describe each one's key look once in "style"/);
  assert.match(prompt, /repeat those key descriptors in every scene prompt where they appear/);
  assert.match(prompt, /list the recurring characters \(at most 8\) in "characters": a short unique name and a one-sentence\n  look for each/);
  assert.match(prompt, /Give every scene a "characters" array too: the names, exactly as listed, of those seen in it/);
  assert.match(prompt, /3 to 20 scenes/);
  // 18+ is adapted, always: the server's rule, whole. There is no mode without it.
  assert.ok(prompt.includes(MATURE_RULE));
  assert.equal(webgpuSystemPrompt.length, 0, "no argument a mode could come in by");
  // JSON, and nothing else.
  assert.ok(prompt.includes("Return ONLY a JSON object, no code fences, no commentary:"));
  assert.ok(prompt.includes('{"style": "<one paragraph: overall look + recurring character descriptors>", "characters": [{"name": "...", "description": "..."}, ...],'));
  // Nothing of the mechanical cut: its fixed shot description is not in the prompt.
  assert.equal(prompt.includes(LAZY_SHOT_SUFFIX), false);
  assert.equal(/cinematic shot|lazy/i.test(prompt.replace("short cinematic video scenes", "")), false);
  assert.equal(WEBGPU_TEMPERATURE, SPLIT_TEMPERATURE);
});

test("brief 026, the user message and the scene count: the whole text, one scene per 1200 characters, up to 20 (the batch cap)", () => {
  for (const length of [0, 1, 599, 1799, 1800, 3000, 4200, 9000, 14399, 14400, 50000, 100000]) {
    const expected = Math.min(20, Math.max(3, Math.round(length / 1200)));
    assert.equal(storyboardSceneCount(length), expected, String(length));
    if (length <= 14400) {
      assert.equal(storyboardSceneCount(length), defaultSceneCount(length), String(length));
    }
    const text = "字".repeat(length);
    assert.equal(webgpuUserMessage(text), `${text}\n\nProduce about ${expected} scenes.`, String(length));
  }
  assert.deepEqual([0, 1800, 4200, 6000, 14400, 100000].map(storyboardSceneCount), [3, 3, 4, 5, 12, 20]);
  assert.equal(webgpuUserMessage(TEXT), `${TEXT}\n\nProduce about 3 scenes.`);
  assert.equal(webgpuUserMessage(undefined), "\n\nProduce about 3 scenes.");
});

test("brief 026, parseStoryboard: the plan shape of briefs 024 and 025 out of what a model actually sends — code fences, prose around the JSON, scenes without a title — the same answer the server's parser gives", () => {
  const json = JSON.stringify(PLAN);
  // The shape, literally: { style, scenes: [{ title, prompt, characters: [name] }], characters: [{ name, description }] }.
  assert.deepEqual(parseStoryboard(json), PARSED);
  assert.deepEqual(Object.keys(parseStoryboard(json)), ["style", "scenes", "characters"]);
  const replies = [
    json,
    // Code fences, with and without a language; prose before and after; both.
    "```json\n" + json + "\n```",
    "```\n" + json + "\n```",
    `Here is the scene plan you asked for:\n\n${json}\n\nLet me know if you want changes.`,
    "Sure!\n```json\n" + json + "\n```\nI kept LIN and MEI consistent {as requested}.",
    // A stray brace in the prose before it, and a block that is not a plan before the one that is.
    `Note: {this is not JSON\n${json}`,
    `{"thought": "three scenes"}\n${json}`,
    `{"scenes": "none yet"} ${json}`,
    // Indented, as a model pretty-prints it.
    JSON.stringify(PLAN, null, 2),
    // Scenes without a title, with an empty one, with one that is not text: numbered by their place among the kept.
    JSON.stringify({ style: BIBLE, scenes: [{ prompt: "A man walks into heavy rain." }, { title: "  ", prompt: "A lantern under a bridge." }, { title: 7, prompt: "Dawn over the canal." }, { title: " Kept ", prompt: " The gate closes. " }] }),
    // Entries that are not scenes are left out: no prompt, an empty one, not an object.
    JSON.stringify({ style: 3, scenes: [null, "a scene", { title: "No prompt" }, { title: "Empty", prompt: "   " }, { title: "Real", prompt: "Rain on a tiled roof." }, ["x"]] }),
    // No style at all, and no characters: a plan all the same.
    JSON.stringify({ scenes: [{ title: "Only", prompt: "A door closes; the light goes out." }] }),
    // Characters: a name twice (whatever its case) once, one without a look left out, white space collapsed, at most eight.
    JSON.stringify({
      style: BIBLE,
      characters: [LIN, { name: "lin", description: "again" }, { name: "  The   Ferryman ", description: " An old man in a straw hat. " }, { name: "Nobody" }, { name: "", description: "x" }, "MEI", null, ...Array.from({ length: 9 }, (_, i) => ({ name: `Extra ${i}`, description: "a passer-by" }))],
      scenes: [{ title: "One", prompt: "LIN waits.", characters: ["lin", "THE FERRYMAN", "Nobody", 7, "LIN"] }],
    }),
    // A scene that gives no list: the characters its prompt names — an ASCII name as a word of its own, any other script as it stands.
    JSON.stringify({
      style: "x",
      characters: [{ name: "Li", description: "a boy" }, { name: "林", description: "a man in grey" }, MEI],
      scenes: [{ title: "A", prompt: "Lighting falls on MEI; 林走進雨裡." }, { title: "B", prompt: "Li runs. mei follows." }, { title: "C", prompt: "Nobody is here.", characters: [] }],
    }),
  ];
  for (const reply of replies) {
    assert.deepEqual(parseStoryboard(reply), parseScenePlan(reply), reply.slice(0, 80));
  }
  // A few of those, said out loud.
  assert.deepEqual(parseStoryboard(replies[4]), PARSED, "fences and prose around the JSON");
  assert.deepEqual(parseStoryboard(replies[9]).scenes.map((scene) => [scene.title, scene.prompt]), [["Scene 1", "A man walks into heavy rain."], ["Scene 2", "A lantern under a bridge."], ["Scene 3", "Dawn over the canal."], ["Kept", "The gate closes."]]);
  assert.deepEqual(parseStoryboard(replies[10]), { style: "", scenes: [{ title: "Real", prompt: "Rain on a tiled roof." }] });
  assert.equal(parseStoryboard(replies[12]).characters.length, 8);
  assert.deepEqual(parseStoryboard(replies[12]).scenes[0].characters, ["LIN", "The Ferryman"]);
  assert.deepEqual(parseStoryboard(replies[13]).scenes.map((scene) => scene.characters), [["林", "MEI"], ["Li", "MEI"], undefined]);
  // The prompt is the model's, as written: nothing is appended to it (the mechanical cut's shot description least of all).
  for (const scene of parseStoryboard(json).scenes) {
    assert.ok(PLAN.scenes.some((written) => written.prompt === scene.prompt));
    assert.equal(scene.prompt.includes(LAZY_SHOT_SUFFIX), false);
  }

  // A scene's verbatim source excerpt is kept for the panel but is never part of its generation prompt.
  const withSource = JSON.stringify({ style: BIBLE, characters: [LIN], scenes: [{ title: "A", prompt: "A visual shot", source: "原文片段" }] });
  assert.equal(parseStoryboard(withSource).scenes[0].source, "原文片段");
  assert.equal(parseStoryboard(withSource).scenes[0].prompt, "A visual shot");

  // No plan to be found: both parsers throw.
  for (const reply of ["", "I cannot help with that.", "{}", '{"scenes": []}', '{"scenes": [{"title": "No prompt"}]}', '{"style": "x"}', "[1, 2, 3]", '{"scenes": [{"prompt": "cut off', "```json\n{broken\n```", undefined, null, 7]) {
    assert.throws(() => parseStoryboard(reply), /^Error: 模型的回覆裡沒有可用的分鏡$/, String(reply));
    if (typeof reply === "string") {
      assert.throws(() => parseScenePlan(reply), /no usable scene plan/, reply);
    }
  }
});

// ---- The context window ----------------------------------------------------------------------------

test("brief 026, the context window: a text is counted on the high side and loaded with the first window it fits — 4096 for a passage, more for a chapter, none past 32768", () => {
  // One token for every character outside ASCII, one for every three inside it.
  assert.equal(estimateTokens(""), 0);
  assert.equal(estimateTokens("夜色很深。"), 5);
  assert.equal(estimateTokens("abc"), 1);
  assert.equal(estimateTokens("abcd"), 2);
  assert.equal(estimateTokens("夜 rain 雨"), 2 + 2);
  assert.equal(estimateTokens("😀"), 1, "a character, not its two code units");
  assert.equal(estimateTokens(undefined), 0);
  assert.deepEqual(WEBGPU_CONTEXT_WINDOWS, [4096, 8192, 16384, 32768]);
  assert.deepEqual(WEBGPU_CONTEXT_WINDOWS, [...WEBGPU_CONTEXT_WINDOWS].sort((a, b) => a - b), "smallest first");

  const system = estimateTokens(webgpuSystemPrompt());
  const budgetOf = (length) => storyboardBudget("字".repeat(length));
  // What is counted: both messages, the room for the answer (a style paragraph, the characters, 200 tokens a scene), a margin.
  const short = budgetOf(600);
  assert.equal(short.system, webgpuSystemPrompt());
  assert.equal(short.user, webgpuUserMessage("字".repeat(600)));
  assert.equal(short.replyTokens, 700 + 200 * 3);
  assert.equal(short.tokens, system + estimateTokens(short.user) + short.replyTokens + 64);
  assert.equal(budgetOf(14400).replyTokens, 700 + 200 * 12);
  // The window: the first that holds all of it.
  assert.deepEqual([600, 1500, 3000, 5000, 6000, 12000, 13000, 29000].map((length) => budgetOf(length).window), [4096, 4096, 8192, 8192, 16384, 16384, 32768, undefined]);
  for (const length of [600, 3000, 12000, 20000]) {
    const { tokens, window } = budgetOf(length);
    assert.ok(tokens <= window, `${length}: ${tokens} tokens fit in ${window}`);
    assert.ok(window === 4096 || tokens > window / 2, `${length}: and not in the window before it`);
  }
  assert.equal(budgetOf(29000).window, undefined, "a chapter past the largest window is too long, not silently cut");
  // Past the largest there is none: the text is too long for this model, and that is said (the host's test).
  assert.equal(budgetOf(30000).window, undefined);
  assert.equal(budgetOf(100000).window, undefined);
  // English is cheaper to read: 4500 characters of it fit the smallest window, 4500 of Chinese do not.
  assert.equal(storyboardBudget("rain ".repeat(900)).window, 4096);
  assert.equal(budgetOf(4500).window, 8192);
});

// ---- The engine's document, with a stand-in for WebLLM ---------------------------------------------

/** A `navigator.gpu` with an adapter that has shader-f16: what the model needs. */
const GPU = { requestAdapter: async () => ({ features: new Set(["shader-f16"]) }) };
const LOAD_PROGRESS = [
  { progress: 0.25, timeElapsed: 2, text: "Fetching param cache[10/40]: 250MB fetched. 25% completed, 2 secs elapsed." },
  { progress: 1, timeElapsed: 9, text: "Finish loading on WebGPU - apple" },
];

/** An error as WebLLM throws them: told apart by `name`. */
function named(name, message) {
  const err = new Error(message);
  err.name = name;
  return err;
}

/**
 * A stand-in for WebLLM's `CreateMLCEngine` — not a model. It reports `progress`, waits for `gate`,
 * fails with `loadError`, or resolves to an engine whose streamed chat completion is `reply(request,
 * chatOpts)` (a string, or an `Error` to throw), sixty characters a chunk, ending with `finish`.
 */
function fakeWebLlm({ reply = () => JSON.stringify(PLAN), progress = LOAD_PROGRESS, gate, loadError, finish = "stop" } = {}) {
  const calls = { loaded: 0, created: [], requests: [], unloaded: 0 };
  const create = async (modelId, engineConfig, chatOpts) => {
    calls.created.push({ modelId, chatOpts });
    for (const report of progress) {
      engineConfig.initProgressCallback(report);
    }
    await gate;
    const failure = typeof loadError === "function" ? loadError(calls.created.length) : loadError;
    if (failure) {
      throw failure;
    }
    return {
      unload: async () => {
        calls.unloaded += 1;
      },
      chat: {
        completions: {
          create: async (request) => {
            calls.requests.push(request);
            const content = reply(request, chatOpts);
            if (content instanceof Error) {
              throw content;
            }
            return (async function* stream() {
              for (let at = 0; at < content.length; at += 60) {
                yield { choices: [{ delta: { content: content.slice(at, at + 60) }, finish_reason: null }] };
              }
              yield { choices: [{ delta: {}, finish_reason: finish }] };
            })();
          },
        },
      },
    };
  };
  const loadFactory = async () => {
    calls.loaded += 1;
    return create;
  };
  return { loadFactory, calls };
}

/** A host as offscreen.js builds it, with the stand-ins (`gpu` given, even as `undefined`, is the `navigator.gpu` it sees); `notes` is everything it told the panel. */
function hostWith(engine, ...given) {
  const gpu = given.length > 0 ? given[0] : GPU;
  const notes = [];
  const host = createStoryboardHost({ gpu: () => gpu, loadFactory: engine.loadFactory, send: async (note) => void notes.push(note) });
  return { host, notes, ask: (text, id = "r1") => host.run({ target: STORYBOARD_HOST, type: STORYBOARD_REQUEST, id, text }) };
}

test("brief 026, the engine: one storyboard — the pinned model, the ported prompt, JSON asked for, streamed — and the panel is told each step, ready only once the engine exists", async () => {
  const engine = fakeWebLlm();
  const { notes, ask } = hostWith(engine);
  const answer = await ask(TEXT);
  assert.deepEqual(answer, { ok: true, plan: PARSED });

  // Loaded once: the model of the brief, by the id the vendored WebLLM knows it by, with the smallest window this text fits.
  assert.equal(WEBGPU_MODEL, "Qwen2.5-1.5B-Instruct-q4f16_1-MLC");
  assert.deepEqual(engine.calls.created, [{ modelId: WEBGPU_MODEL, chatOpts: { context_window_size: 4096 } }]);
  assert.equal(engine.calls.loaded, 1);
  // One request: the two messages, the server's temperature, room for the answer, JSON, streamed.
  assert.deepEqual(engine.calls.requests, [
    {
      messages: [
        { role: "system", content: webgpuSystemPrompt() },
        { role: "user", content: `${TEXT}\n\nProduce about 3 scenes.` },
      ],
      temperature: 0.4,
      max_tokens: 1300,
      stream: true,
    },
  ]);
  // No JSON grammar: WebLLM's matcher throws "Cannot pass non-string to std::string" on some
  // q4f16 models. The prompt asks for JSON and the tolerant parser handles the rest.
  assert.equal(engine.calls.requests[0].response_format, undefined);
  // What the panel was told, in order — every note addressed to it, about this request.
  assert.ok(notes.every((note) => note.target === STORYBOARD_PANEL && note.type === STORYBOARD_PROGRESS && note.id === "r1"));
  assert.deepEqual(notes.map(({ phase, progress, chars }) => [phase, progress ?? chars]), [
    ["load", 0],
    ["load", 0.25],
    ["load", 1],
    ["ready", undefined],
    ["read", undefined],
    ...Array.from({ length: Math.floor(JSON.stringify(PLAN).length / 120) }, (_, i) => ["write", (i + 1) * 120]),
  ]);
  assert.equal(notes[1].text, LOAD_PROGRESS[0].text, "WebLLM's own line goes along");
  assert.ok(notes.some((note) => note.phase === "write"), "the panel hears that the plan is being written");

  // The next one finds the engine loaded: nothing is loaded again, and nothing says it is.
  notes.length = 0;
  assert.deepEqual(await ask("雨停了。", "r2"), { ok: true, plan: PARSED });
  assert.equal(engine.calls.created.length, 1);
  assert.equal(engine.calls.unloaded, 0);
  assert.deepEqual(notes.filter((note) => note.phase !== "write").map((note) => [note.phase, note.id]), [["read", "r2"]]);
});

test("brief 026, the engine: the model is never called ready before CreateMLCEngine resolves — at 100% it is still loading", async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const engine = fakeWebLlm({ gate });
  const { notes, ask } = hostWith(engine);
  const pending = ask(TEXT);
  await new Promise((resolve) => setImmediate(resolve));
  // WebLLM has reported 100%, and has not handed over an engine yet.
  assert.deepEqual(notes.map((note) => [note.phase, note.progress]), [["load", 0], ["load", 0.25], ["load", 1]]);
  assert.equal(engine.calls.requests.length, 0);
  for (const note of notes) {
    const line = describeStoryboardProgress(note, "r1");
    assert.match(line, /^載入瀏覽器裡的模型中… \d+%（第一次使用要下載約 1 GB；模型還沒準備好）/);
    assert.equal(/已載入|準備好了|ready/i.test(line.split("\n")[0]), false, line);
  }
  assert.equal(describeStoryboardProgress(notes.at(-1), "r1"), "載入瀏覽器裡的模型中… 100%（第一次使用要下載約 1 GB；模型還沒準備好）\nFinish loading on WebGPU - apple");
  release();
  assert.equal((await pending).ok, true);
  assert.deepEqual(notes.slice(3, 5).map((note) => note.phase), ["ready", "read"]);
  assert.equal(describeStoryboardProgress(notes[3], "r1"), "模型已載入，正在讀全文、整理角色設定…");
});

test("brief 026, the engine: no WebGPU, no adapter or no shader-f16 is said before anything is downloaded — the bundle is not even read", async () => {
  for (const [gpu, said] of [
    [undefined, "這個瀏覽器沒有 WebGPU（navigator.gpu 不存在）"],
    [{}, "這個瀏覽器沒有 WebGPU（navigator.gpu 不存在）"],
    [{ requestAdapter: async () => null }, "WebGPU 找不到可用的顯示卡（requestAdapter 沒有回傳任何 adapter）"],
    [{ requestAdapter: async () => Promise.reject(new Error("GPU process crashed")) }, "WebGPU 找不到可用的顯示卡（GPU process crashed）"],
    [{ requestAdapter: async () => ({ features: new Set(["timestamp-query"]) }) }, "這台電腦的 WebGPU 不支援 shader-f16，這個模型需要它"],
  ]) {
    const engine = fakeWebLlm();
    const { notes, ask } = hostWith(engine, gpu);
    assert.deepEqual(await ask(TEXT), { ok: false, code: "webgpu-unsupported", error: said });
    assert.equal(engine.calls.loaded, 0, "the vendored bundle was not read");
    assert.equal(engine.calls.created.length, 0, "no model was asked for: nothing was downloaded");
    assert.deepEqual(notes, [], "and the panel was told of no loading");
  }
});

test("brief 026, the engine: a model that does not load, an answer that is no plan, a text too long — each is an answer that says so, never a throw, and the next request starts clean", async () => {
  // The model did not load: WebLLM's own words go to the panel, cut to 300 characters.
  const offline = fakeWebLlm({ loadError: (attempt) => (attempt === 1 ? new TypeError("Failed to fetch") : undefined) });
  const down = hostWith(offline);
  assert.deepEqual(await down.ask(TEXT), { ok: false, code: "load-failed", error: "Failed to fetch" });
  assert.deepEqual(down.notes.map((note) => note.phase), ["load", "load", "load"], "never ready");
  // Asked again, it loads again — the failure left nothing half-loaded behind.
  assert.deepEqual(await down.ask(TEXT), { ok: true, plan: PARSED });
  assert.equal(offline.calls.created.length, 2);

  const long = fakeWebLlm({ loadError: new Error(`The WebGPU device was lost while loading the model. ${"x".repeat(400)}`) });
  const lost = await hostWith(long).ask(TEXT);
  assert.equal(lost.code, "load-failed");
  assert.equal(lost.error.length, 301);
  assert.ok(lost.error.endsWith("…"));
  // The bundle itself cannot be read.
  const broken = createStoryboardHost({ gpu: () => GPU, loadFactory: async () => Promise.reject(new Error("Failed to fetch dynamically imported module")), send: async () => {} });
  assert.deepEqual(await broken.run({ target: STORYBOARD_HOST, type: STORYBOARD_REQUEST, id: "r", text: TEXT }), { ok: false, code: "load-failed", error: "Failed to fetch dynamically imported module" });
  // WebLLM's own "this browser cannot": the same code as the check before the download.
  for (const name of ["WebGPUNotAvailableError", "WebGPUNotFoundError", "ShaderF16SupportError", "FeatureSupportError"]) {
    assert.deepEqual(await hostWith(fakeWebLlm({ loadError: named(name, "not here") })).ask(TEXT), { ok: false, code: "webgpu-unsupported", error: "not here" }, name);
  }

  // Loaded, and the generation fails.
  assert.deepEqual(await hostWith(fakeWebLlm({ reply: () => new Error("GPU device lost") })).ask(TEXT), { ok: false, code: "generation-failed", error: "GPU device lost" });
  // Loaded, and what it wrote is no plan — or stopped at the length limit before it was one.
  // A prose answer now gets one repair turn; when that also fails, the诊断 error quotes a short excerpt.
  const prose = await hostWith(fakeWebLlm({ reply: () => "I cannot help with that." })).ask(TEXT);
  assert.equal(prose.code, "no-plan");
  assert.match(prose.error, /模型的回覆裡沒有可用的分鏡；模型回覆片段：I cannot help with that\./);
  // The repair turn turns a prose answer into a usable plan without a second model download.
  const repaired = fakeWebLlm({
    reply: (request) => (request.messages?.[0]?.content?.includes(WEBGPU_REPAIR_SYSTEM) ? JSON.stringify(PLAN) : "Here is the story: a woman visits a doctor."),
  });
  const host = hostWith(repaired);
  assert.deepEqual(await host.ask(TEXT), { ok: true, plan: PARSED });
  assert.equal(repaired.calls.requests.length, 2);
  assert.equal(repaired.calls.loaded, 1);
  // A plan that parsed but ignored the schema (Chinese summary, no bible) gets one rewrite turn.
  const thin = { style: "", characters: [], scenes: [{ title: "等待", prompt: "診間的燈光很柔和。" }] };
  const shaped = fakeWebLlm({
    reply: (request) => (request.messages?.[0]?.content?.includes(WEBGPU_ENRICH_SYSTEM) ? JSON.stringify(PLAN) : JSON.stringify(thin)),
  });
  assert.deepEqual(await hostWith(shaped).ask(TEXT), { ok: true, plan: PARSED });
  assert.equal(shaped.calls.requests.length, 2);
  assert.equal(shaped.calls.loaded, 1);
  assert.deepEqual(await hostWith(fakeWebLlm({ reply: () => JSON.stringify(PLAN).slice(0, 200), finish: "length" })).ask(TEXT), { ok: false, code: "no-plan", error: "模型的回覆寫到長度上限就停了，分鏡不完整" });
  // A complete plan that happens to end at the limit is still a plan.
  assert.deepEqual(await hostWith(fakeWebLlm({ finish: "length" })).ask(TEXT), { ok: true, plan: PARSED });

  // Too long for the largest window: said before anything is loaded.
  const never = fakeWebLlm();
  const tooLong = await hostWith(never).ask("字".repeat(40000));
  assert.equal(tooLong.code, "too-long");
  assert.match(tooLong.error, /^文字太長：這段文字大約要 \d+ tokens，瀏覽器裡的模型一次最多讀 32768 tokens$/);
  assert.equal(never.calls.loaded, 0);

  // Not a request for a storyboard: answered as such, and nothing is loaded.
  for (const message of [{ target: STORYBOARD_HOST, type: STORYBOARD_REQUEST, id: "r", text: "   " }, { target: STORYBOARD_HOST, type: STORYBOARD_REQUEST, id: "r" }, { target: STORYBOARD_HOST, type: "other", id: "r", text: TEXT }, undefined]) {
    assert.deepEqual(await hostWith(never).host.run(message), { ok: false, code: "bad-request", error: "分鏡引擎收到的不是一份文字" });
  }
  assert.equal(never.calls.loaded, 0);
});

test("brief 026, the engine: a longer text loads the model again with a larger window, a shorter one keeps what is loaded — and a count that fell short is corrected by the engine's own refusal", async () => {
  const engine = fakeWebLlm();
  const { notes, ask } = hostWith(engine);
  await ask(TEXT, "a");
  await ask("字".repeat(5000), "b");
  await ask(TEXT, "c");
  await ask("字".repeat(3000), "d");
  // 4096 for the passage; 8192 for the chapter — the first engine is unloaded for it; then nothing more: both later texts fit.
  assert.deepEqual(engine.calls.created.map(({ chatOpts }) => chatOpts.context_window_size), [4096, 8192]);
  assert.equal(engine.calls.unloaded, 1);
  assert.deepEqual(notes.filter((note) => note.phase === "ready").map((note) => note.id), ["a", "b"]);
  assert.equal(engine.calls.requests.length, 4);

  // The count was too low (a text of rare characters): WebLLM refuses the prompt, and the next window is loaded.
  const refusing = fakeWebLlm({
    reply: (_request, chatOpts) => (chatOpts.context_window_size < 16384 ? named("ContextWindowSizeExceededError", "Prompt tokens exceed context window size") : JSON.stringify(PLAN)),
  });
  assert.deepEqual(await hostWith(refusing).ask(TEXT), { ok: true, plan: PARSED });
  assert.deepEqual(refusing.calls.created.map(({ chatOpts }) => chatOpts.context_window_size), [4096, 8192, 16384]);
  assert.equal(refusing.calls.unloaded, 2);
  // Refused at the largest too: the text is too long, and that is what is said.
  const always = fakeWebLlm({ reply: () => named("ContextWindowSizeExceededError", "Prompt tokens exceed context window size") });
  const answer = await hostWith(always).ask(TEXT);
  assert.equal(answer.code, "too-long");
  assert.deepEqual(always.calls.created.map(({ chatOpts }) => chatOpts.context_window_size), [4096, 8192, 16384, 32768]);
});

test("brief 026, the engine: one storyboard at a time, only its own messages are answered, and a panel that went away does not stop the work", async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const engine = fakeWebLlm({ gate });
  const { host, ask } = hostWith(engine);
  const first = ask(TEXT, "one");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(await ask(TEXT, "two"), { ok: false, code: "busy", error: "上一份分鏡還在產生中" });
  release();
  assert.equal((await first).ok, true);
  assert.equal((await ask(TEXT, "three")).ok, true, "free again once the first is done");
  assert.equal(engine.calls.created.length, 1);

  // As the listener of chrome.runtime.onMessage: a message for someone else is not touched — no answer, the channel not kept.
  const answers = [];
  for (const other of [{ type: STORYBOARD_REQUEST, text: TEXT }, { target: STORYBOARD_PANEL, type: STORYBOARD_PROGRESS, id: "x", phase: "read" }, { target: "offscreen", type: STORYBOARD_REQUEST, text: TEXT }, undefined, null, "storyboard"]) {
    assert.equal(host.onMessage(other, {}, (answer) => answers.push(answer)), false, JSON.stringify(other));
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(answers, []);
  // Its own: the channel is kept open (`true`) and the answer comes later, once.
  const kept = host.onMessage({ target: STORYBOARD_HOST, type: STORYBOARD_REQUEST, id: "four", text: TEXT }, {}, (answer) => answers.push(answer));
  assert.equal(kept, true);
  assert.deepEqual(answers, [], "not answered inside the call");
  for (let i = 0; i < 20 && answers.length === 0; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.deepEqual(answers, [{ ok: true, plan: PARSED }]);

  // Nobody is listening for the notes any more (the panel was closed): each one fails to send, and the plan is still made.
  for (const send of [async () => Promise.reject(new Error("Could not establish connection. Receiving end does not exist.")), () => { throw new Error("Extension context invalidated."); }]) {
    const deaf = createStoryboardHost({ gpu: () => GPU, loadFactory: fakeWebLlm().loadFactory, send });
    assert.deepEqual(await deaf.run({ target: STORYBOARD_HOST, type: STORYBOARD_REQUEST, id: "r", text: TEXT }), { ok: true, plan: PARSED });
  }
});

// ---- The panel's side ------------------------------------------------------------------------------

test("brief 026, webgpuStoryboard: the engine's document is opened first, then asked — one message with the text — and whatever comes back is a plan or an error that says which kind", async () => {
  const order = [];
  const sent = [];
  const plan = await webgpuStoryboard(TEXT, {
    ensureHost: async () => void order.push("host"),
    send: async (message) => {
      order.push("send");
      sent.push(message);
      return { ok: true, plan: PARSED };
    },
    id: "r9",
  });
  assert.deepEqual(plan, PARSED);
  assert.deepEqual(order, ["host", "send"]);
  assert.deepEqual(sent, [{ target: STORYBOARD_HOST, type: STORYBOARD_REQUEST, id: "r9", text: TEXT }]);
  assert.notEqual(STORYBOARD_HOST, STORYBOARD_PANEL, "the two ends do not answer each other's messages");

  const failing = async (ensureHost, send) => {
    try {
      await webgpuStoryboard(TEXT, { ensureHost, send, id: "r" });
    } catch (err) {
      return err;
    }
    return assert.fail("it resolved");
  };
  const ok = async () => {};
  // The document could not be opened, or is not there to answer: the engine never started.
  for (const [err, code, message] of [
    [await failing(async () => Promise.reject(new Error("Offscreen document creation failed")), ok), "host", "分鏡引擎沒有啟動（Offscreen document creation failed）"],
    [await failing(async () => Promise.reject(webgpuHostProblem("這個 Chrome 沒有分鏡引擎需要的 offscreen API（需要 Chrome 116 以上）")), ok), "host", "這個 Chrome 沒有分鏡引擎需要的 offscreen API（需要 Chrome 116 以上）"],
    [await failing(ok, async () => Promise.reject(new Error("Could not establish connection. Receiving end does not exist."))), "host", "分鏡引擎沒有啟動（Could not establish connection. Receiving end does not exist.）"],
    [await failing(ok, async () => undefined), "host", "分鏡引擎沒有回應"],
    [await failing(ok, async () => ({ ok: true })), "host", "分鏡引擎沒有回應"],
    [await failing(ok, async () => ({ ok: true, plan: { scenes: "none" } })), "host", "分鏡引擎沒有回應"],
    // What the engine answered, as it answered it.
    [await failing(ok, async () => ({ ok: false, code: "webgpu-unsupported", error: "這個瀏覽器沒有 WebGPU（navigator.gpu 不存在）" })), "webgpu-unsupported", "這個瀏覽器沒有 WebGPU（navigator.gpu 不存在）"],
    [await failing(ok, async () => ({ ok: false, code: "load-failed", error: "Failed to fetch" })), "load-failed", "Failed to fetch"],
    [await failing(ok, async () => ({ ok: false, error: "odd" })), "generation-failed", "odd"],
  ]) {
    assert.ok(err instanceof Error);
    assert.equal(err.webgpu, true);
    assert.equal(err.code, code, message);
    assert.equal(err.message, message);
  }
  // Without a host, nothing is sent.
  const unsent = [];
  await failing(async () => Promise.reject(new Error("no")), async (message) => void unsent.push(message));
  assert.deepEqual(unsent, []);
});

test("brief 026, the words of a failure: the reason, what to do, where the other engine is — and that nothing was cut mechanically in its place", () => {
  const failed = (code, message) => Object.assign(new Error(message), { webgpu: true, code });
  const other = "到「設定」裡的「分鏡引擎」改選「本機 LLM（進階）」";
  assert.equal(SPLIT_ENGINE_SETTINGS, "「設定」裡的「分鏡引擎」");
  assert.equal(
    webgpuProblem(failed("webgpu-unsupported", "這個瀏覽器沒有 WebGPU（navigator.gpu 不存在）")),
    `沒有產生分鏡：這個瀏覽器沒有 WebGPU（navigator.gpu 不存在）\n這台電腦的瀏覽器不能用 WebGPU 產生分鏡：請${other}。ViVid 不會改用機械切段。`,
  );
  for (const code of ["load-failed", "host"]) {
    assert.equal(
      webgpuProblem(failed(code, "Failed to fetch")),
      `沒有產生分鏡：Failed to fetch\n瀏覽器裡的模型沒有載入成功：第一次使用要下載約 1 GB，請確認網路和磁碟空間後再按一次「製作影片」；也可以${other}。ViVid 不會改用機械切段。`,
    );
  }
  assert.equal(
    webgpuProblem(failed("too-long", "文字太長：這段文字大約要 41000 tokens，瀏覽器裡的模型一次最多讀 32768 tokens")),
    `沒有產生分鏡：文字太長：這段文字大約要 41000 tokens，瀏覽器裡的模型一次最多讀 32768 tokens\n請縮短文字後再按一次「製作影片」；較長的文字可以${other}。ViVid 不會改用機械切段。`,
  );
  for (const code of ["no-plan", "generation-failed", "busy", "bad-request", undefined]) {
    assert.equal(webgpuProblem(failed(code, "模型的回覆裡沒有可用的分鏡")), `沒有產生分鏡：模型的回覆裡沒有可用的分鏡\n可以再按一次「製作影片」重試；也可以${other}。ViVid 不會改用機械切段。`, String(code));
  }
  assert.equal(webgpuProblem("odd"), `沒有產生分鏡：odd\n可以再按一次「製作影片」重試；也可以${other}。ViVid 不會改用機械切段。`);
  // Every one of them: the pointer to the advanced engine, and no fallback.
  for (const code of ["webgpu-unsupported", "load-failed", "host", "too-long", "no-plan", "generation-failed", "busy", undefined]) {
    const said = webgpuProblem(failed(code, "x"));
    assert.ok(said.includes(SPLIT_ENGINE_SETTINGS) && said.includes("「本機 LLM（進階）」"), String(code));
    assert.ok(said.endsWith("ViVid 不會改用機械切段。"), String(code));
    assert.equal(/split-lazy|懶人|\$0|估計|預估/.test(said), false, String(code));
  }
});

test("brief 026, the progress line: what #chapterStatus says for each note of the engine — and nothing for a note that is not about the request being waited for", () => {
  const note = (fields) => ({ target: STORYBOARD_PANEL, type: STORYBOARD_PROGRESS, id: "r1", ...fields });
  assert.equal(describeStoryboardProgress(note({ phase: "load", progress: 0, text: "" }), "r1"), "載入瀏覽器裡的模型中… 0%（第一次使用要下載約 1 GB；模型還沒準備好）");
  assert.equal(
    describeStoryboardProgress(note({ phase: "load", progress: 0.256, text: " Fetching param cache[10/40]: 250MB fetched. " }), "r1"),
    "載入瀏覽器裡的模型中… 26%（第一次使用要下載約 1 GB；模型還沒準備好）\nFetching param cache[10/40]: 250MB fetched.",
  );
  // Whatever WebLLM reports, the figure stays between 0 and 100, and its line is cut to 300 characters.
  assert.match(describeStoryboardProgress(note({ phase: "load", progress: 7 }), "r1"), /… 100%（/);
  assert.match(describeStoryboardProgress(note({ phase: "load", progress: -1 }), "r1"), /… 0%（/);
  assert.match(describeStoryboardProgress(note({ phase: "load", progress: "half" }), "r1"), /… 0%（/);
  assert.equal(describeStoryboardProgress(note({ phase: "load", progress: 0.5, text: "y".repeat(900) }), "r1").split("\n")[1].length, 300);
  assert.equal(describeStoryboardProgress(note({ phase: "ready" }), "r1"), "模型已載入，正在讀全文、整理角色設定…");
  assert.equal(describeStoryboardProgress(note({ phase: "read" }), "r1"), "模型正在讀全文、整理角色設定…（文字越長越久）");
  assert.equal(describeStoryboardProgress(note({ phase: "write", chars: 240 }), "r1"), "模型正在寫分鏡…（已寫出 240 個字元）");
  assert.equal(describeStoryboardProgress(note({ phase: "write" }), "r1"), "模型正在寫分鏡…（已寫出 0 個字元）");
  // Not a note about this request: another request's, another target's, another kind of message, a phase there is not.
  for (const [message, id] of [
    [note({ phase: "read" }), "r2"],
    [note({ phase: "read", id: "r0" }), "r1"],
    [{ ...note({ phase: "read" }), target: STORYBOARD_HOST }, "r1"],
    [{ ...note({ phase: "read" }), type: STORYBOARD_REQUEST }, "r1"],
    [note({ phase: "done" }), "r1"],
    [note({}), "r1"],
    [undefined, "r1"],
    [null, "r1"],
    ["storyboard-progress", "r1"],
  ]) {
    assert.equal(describeStoryboardProgress(message, id), "", JSON.stringify(message));
  }
});

// ---- The files the extension ships for it ----------------------------------------------------------

/** offscreen.js, as Chrome would start it in its document: against `chromeStub`, and a `navigator` with (or without) a GPU. */
async function openOffscreen(t, name, chromeStub, navigatorStub) {
  const before = { chrome: Object.getOwnPropertyDescriptor(globalThis, "chrome"), navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator") };
  Object.defineProperty(globalThis, "chrome", { value: chromeStub, configurable: true, writable: true });
  Object.defineProperty(globalThis, "navigator", { value: navigatorStub, configurable: true, writable: true });
  t.after(() => {
    for (const [key, descriptor] of Object.entries(before)) {
      if (descriptor) {
        Object.defineProperty(globalThis, key, descriptor);
      } else {
        delete globalThis[key];
      }
    }
  });
  await import(`../offscreen.js?document=${name}`);
}

test("brief 026, offscreen.js: the engine's document listens for the panel's request and answers it — here, on a machine without WebGPU, before the bundle is read; it uses chrome.runtime and nothing else", async (t) => {
  const listeners = [];
  const sent = [];
  const chromeStub = {
    runtime: {
      onMessage: { addListener: (listener) => listeners.push(listener) },
      sendMessage: async (message) => void sent.push(message),
    },
  };
  // A `navigator` with no `gpu`: the request is answered before anything of the 6.8 MB bundle is imported.
  await openOffscreen(t, "no-gpu", chromeStub, {});
  assert.equal(listeners.length, 1);
  const answers = [];
  assert.equal(listeners[0]({ target: STORYBOARD_PANEL, type: STORYBOARD_PROGRESS, id: "r", phase: "read" }, {}, (answer) => answers.push(answer)), false, "a note meant for the panel is not its to answer");
  assert.equal(listeners[0]({ target: STORYBOARD_HOST, type: STORYBOARD_REQUEST, id: "r", text: TEXT }, {}, (answer) => answers.push(answer)), true);
  for (let i = 0; i < 20 && answers.length === 0; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.deepEqual(answers, [{ ok: false, code: "webgpu-unsupported", error: "這個瀏覽器沒有 WebGPU（navigator.gpu 不存在）" }]);
  assert.deepEqual(sent, []);

  // The source: one static import (the rules), one dynamic one (the vendored bundle, by a path inside the extension).
  const code = OFFSCREEN_JS.replace(/\/\/.*$/gm, "");
  assert.deepEqual([...code.matchAll(/^import .* from "([^"]+)";$/gm)].map(([, from]) => from), ["./api.js"]);
  assert.deepEqual([...code.matchAll(/import\(([^)]*)\)/g)].map(([, from]) => from), ['"./vendor/web-llm/index.js"']);
  assert.match(code, /loadFactory: async \(\) => \(await import\("\.\/vendor\/web-llm\/index\.js"\)\)\.CreateMLCEngine,/);
  assert.match(code, /gpu: \(\) => globalThis\.navigator\?\.gpu,/);
  assert.equal(/https?:\/\//.test(code), false, "no address outside the extension");
  assert.equal(/\bfetch\b|XMLHttpRequest|importScripts|eval\(|new Function|innerHTML/.test(code), false);
  // Of chrome.*, an offscreen document has `runtime` only — and that is all this one names.
  assert.deepEqual([...new Set([...code.matchAll(/chrome\.(\w+)/g)].map(([, api]) => api))], ["runtime"]);

  // offscreen.html: a static page of the extension that loads that one script, and nothing from anywhere else.
  assert.equal(OFFSCREEN_PAGE, "offscreen.html");
  assert.deepEqual([...OFFSCREEN_HTML.matchAll(/<script([^>]*)>/g)].map(([, attributes]) => attributes.trim()), ['type="module" src="offscreen.js"']);
  assert.equal(/<script[^>]*>[^<]+<\/script>/.test(OFFSCREEN_HTML), false, "no inline script: the policy would refuse it");
  assert.equal(/https?:\/\//.test(OFFSCREEN_HTML), false);
});

test("brief 026, the vendored WebLLM: the bundle and its license are in the extension, unmodified, self-contained, and know the model by the id the engine asks for", () => {
  const bundleUrl = new URL("../vendor/web-llm/index.js", import.meta.url);
  assert.ok(existsSync(bundleUrl), "vendor/web-llm/index.js");
  const bundle = readFileSync(bundleUrl);
  // The file npm published as @mlc-ai/web-llm 0.2.89, lib/index.js — byte for byte. (vendor/web-llm/README.md says where it came from.)
  assert.equal(createHash("sha256").update(bundle).digest("hex"), "2655840c7eb90cd8b310a3e3394a91fae30d20012fd8274e9291d688e88325b5");
  const source = bundle.toString("utf8");
  // One module, with nothing to fetch as script: no import of another module, no eval, no worker script, no script tag.
  assert.deepEqual(source.match(/^\s*import\s[^\n]*$/gm) ?? [], [], "no static import");
  assert.equal(/\bimport\s*\(/.test(source.replace(/^\s*\*.*$/gm, "")), false, "no dynamic import");
  assert.equal(/\beval\s*\(|new Function\s*\(|importScripts\s*\(|createElement\(\s*["']script["']\s*\)/.test(source), false);
  // It exports what offscreen.js imports, and its own list of models has the one the engine asks for.
  assert.match(source, /^export \{[^}]*\bCreateMLCEngine\b[^}]*\};$/m);
  assert.ok(source.includes(`model_id: "${WEBGPU_MODEL}",`), WEBGPU_MODEL);
  assert.ok(source.includes(`model: "https://huggingface.co/mlc-ai/${WEBGPU_MODEL}",`));
  // The API the engine uses is the one this version has.
  for (const name of ["initProgressCallback", "context_window_size", "response_format", "json_object", "ContextWindowSizeExceededError", "WebGPUNotAvailableError", "ShaderF16SupportError"]) {
    assert.ok(source.includes(name), name);
  }

  // Its license travels with it, and the note beside it says what it is and where it came from.
  const license = read("vendor/web-llm/LICENSE");
  assert.match(license, /^\s+Apache License\s+Version 2\.0, January 2004/);
  assert.equal(createHash("sha256").update(readFileSync(new URL("../vendor/web-llm/LICENSE", import.meta.url))).digest("hex"), "87935f332472db09253871326ef23d5d6a45f4fd2e6c96772f72052866dfab0d");
  const note = read("vendor/web-llm/README.md");
  for (const part of ["@mlc-ai/web-llm", "0.2.89", "copied unmodified", "Apache-2.0", "2655840c7eb90cd8b310a3e3394a91fae30d20012fd8274e9291d688e88325b5", "sha512-DfWwDED9Lrdh3IspBvDiJypGqQ4KVrjz1FYNQc9fqNOyetpk8QvWj75mld8aEaGGWfU1/83yNZw5vFI6599Fxg==", WEBGPU_MODEL]) {
    assert.ok(note.includes(part), part);
  }

  // Referenced locally, and only so: every script of every page of the extension is a file of the extension.
  for (const page of ["app.html", "popup.html", "offscreen.html"]) {
    const scripts = [...read(page).matchAll(/<script([^>]*)>/g)].map(([, attributes]) => /src="([^"]*)"/.exec(attributes)?.[1]);
    assert.ok(scripts.length > 0, page);
    for (const src of scripts) {
      assert.match(src ?? "", /^[\w./-]+\.js$/, `${page}: ${src}`);
      assert.ok(existsSync(new URL(`../${src}`, import.meta.url)), `${page}: ${src}`);
    }
  }
  for (const file of ["popup.js", "api.js", "offscreen.js", "background.js", "grab.js"]) {
    const code = read(file);
    assert.equal(/import\(\s*["'`]https?:|from\s+["']https?:|cdn\.|jsdelivr|unpkg|esm\.run|esm\.sh/.test(code), false, file);
  }
  // No Node dependency came with it: the package still has none, and no lockfile entry to go with one.
  const root = JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8"));
  assert.equal(Object.hasOwn(root, "dependencies") || Object.hasOwn(root, "devDependencies"), false);
});

test("brief 026, the manifest: WebAssembly is allowed on the extension's own pages — 'wasm-unsafe-eval', Chrome's minimum policy and nothing looser — and the offscreen document is asked for by a reason Chrome has", () => {
  const policy = MANIFEST.content_security_policy;
  assert.deepEqual(Object.keys(policy), ["extension_pages"]);
  assert.ok(policy.extension_pages.includes("'wasm-unsafe-eval'"));
  // Exactly the minimum Chrome enforces for extension pages: scripts from the extension only, plus WebAssembly.
  assert.equal(policy.extension_pages, "script-src 'self' 'wasm-unsafe-eval'; object-src 'self';");
  assert.equal(/'unsafe-eval'|'unsafe-inline'|https?:|\*/.test(policy.extension_pages), false, "no eval of strings, no inline script, no remote script");
  // The API the panel opens the engine's document with. No host is granted for the model's download.
  assert.ok(MANIFEST.permissions.includes("offscreen"));
  assert.deepEqual(MANIFEST.host_permissions, ["http://127.0.0.1/*", "http://localhost/*"]);
  assert.equal(/huggingface|githubusercontent|mlc/i.test(JSON.stringify(MANIFEST)), false);
  assert.equal(Object.hasOwn(MANIFEST, "web_accessible_resources"), false, "no page of the web can load the bundle");
  assert.equal(Object.hasOwn(MANIFEST, "sandbox"), false);
  // The reasons of chrome.offscreen, as developer.chrome.com lists them (read 2026-12-30). None is "WebGPU".
  const reasons = ["TESTING", "AUDIO_PLAYBACK", "IFRAME_SCRIPTING", "DOM_SCRAPING", "BLOBS", "DOM_PARSER", "USER_MEDIA", "DISPLAY_MEDIA", "WEB_RTC", "CLIPBOARD", "LOCAL_STORAGE", "WORKERS", "BATTERY_STATUS", "MATCH_MEDIA", "GEOLOCATION"];
  assert.ok(reasons.includes(OFFSCREEN_REASON), OFFSCREEN_REASON);
  assert.equal(OFFSCREEN_REASON, "WORKERS");
  assert.notEqual(OFFSCREEN_REASON, "AUDIO_PLAYBACK", "the one reason that closes the document after 30 s");
  assert.notEqual(OFFSCREEN_REASON, "TESTING");
  assert.match(OFFSCREEN_JUSTIFICATION, /storyboard model/);
  assert.ok(existsSync(new URL(`../${OFFSCREEN_PAGE}`, import.meta.url)));
});

test("these tests never used the real fetch", () => {
  // Runs last: no model was downloaded, no page fetched — every engine above was a stand-in.
  assert.deepEqual(USED_THE_REAL_FETCH, []);
});
