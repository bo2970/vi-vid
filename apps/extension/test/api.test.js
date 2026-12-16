import assert from "node:assert/strict";
import test from "node:test";

import { readFileSync } from "node:fs";

import {
  DEFAULT_PROVIDER,
  DRAFT_FIELDS,
  LEGACY_FIELDS,
  LOCAL_BENCHMARK,
  LOCAL_PROVIDERS,
  MODELS,
  PERSISTED,
  RETIRED_KEYS,
  SETTINGS_FIELDS,
  batchVideoUrl,
  buildGenerateBody,
  clipText,
  composePrompt,
  createBatch,
  deleteScene,
  describeTime,
  estimateCost,
  estimateTime,
  formatDuration,
  generate,
  getBatch,
  getJob,
  health,
  hostPattern,
  isLocal,
  maskKey,
  pollUntilDone,
  regenerateScene,
  remoteHost,
  splitText,
  stitchBatch,
  videoUrl,
  waitBudgetMs,
} from "../api.js";
// The adapter's own numbers, to keep the popup's copy of them honest.
import {
  COMFY_BENCHMARK,
  COMFY_LIMITS,
  COMFY_MODEL,
  comfyFrames,
  estimateComfySeconds,
  estimateComfyTime,
} from "../../../packages/providers/src/comfy.ts";

const BASE = "http://127.0.0.1:8787";
const KEY = "sk-test-not-a-real-key";
const FIELDS = { model: "pika/pika-h3-flex/text-to-video", prompt: "a cat walks in", duration: "3", resolution: "480p" };

test("composePrompt: 本文 stays primary, 補充說明 is appended, either may be empty", () => {
  assert.equal(composePrompt("本文文字", "風格：水墨"), "本文文字\n\n【補充說明】風格：水墨");
  assert.equal(composePrompt("本文文字", "  "), "本文文字");
  assert.equal(composePrompt("", "風格：水墨"), "【補充說明】風格：水墨");
  assert.equal(composePrompt("", ""), "");
  assert.equal(composePrompt(undefined, undefined), "");
});

/** A canned server answer, shaped like the part of `Response` the client reads. */
function reply(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      if (body === undefined) {
        throw new SyntaxError("no JSON body");
      }
      return body;
    },
  };
}

/**
 * A fake `fetch` that plays `steps` in order and repeats the last one. A step is a canned
 * reply or an `Error` to throw (a transport failure). Every call is recorded in `.calls`.
 */
function fakeFetch(steps) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const step = steps[Math.min(calls.length, steps.length - 1)];
    calls.push({ url, init });
    if (step instanceof Error) {
      throw step;
    }
    return step;
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

const job = (status, extra = {}) => reply(200, { id: "job-1", provider: "pika", status, ...extra });

test("buildGenerateBody maps the form fields onto the /generate body", () => {
  const body = buildGenerateBody("pika", `  ${KEY}  `, { ...FIELDS, model: ` ${FIELDS.model} ` });
  assert.deepEqual(body, {
    provider: "pika",
    apiKey: KEY,
    request: { model: FIELDS.model, prompt: "a cat walks in", durationSec: 3, resolution: "480p" },
  });
  // A numeric duration (not just the input's string) maps the same way.
  assert.equal(buildGenerateBody("fal", KEY, { ...FIELDS, duration: 5 }).request.durationSec, 5);
});

test("buildGenerateBody omits an empty duration and resolution", () => {
  const body = buildGenerateBody("fal", KEY, { model: MODELS.fal[0], prompt: "rain", duration: "", resolution: "  " });
  assert.deepEqual(body.request, { model: MODELS.fal[0], prompt: "rain" });
  assert.deepEqual(buildGenerateBody("fal", KEY, { model: MODELS.fal[0], prompt: "rain" }).request, {
    model: MODELS.fal[0],
    prompt: "rain",
  });
});

test("buildGenerateBody rejects an unknown provider", () => {
  assert.throws(() => buildGenerateBody("sora", KEY, FIELDS), /unknown provider/);
  assert.throws(() => buildGenerateBody("toString", KEY, FIELDS), /unknown provider/);
  assert.throws(() => buildGenerateBody(undefined, KEY, FIELDS), /unknown provider/);
});

test("buildGenerateBody rejects a missing key, model or prompt", () => {
  assert.throws(() => buildGenerateBody("pika", "   ", FIELDS), /API key is required/);
  assert.throws(() => buildGenerateBody("pika", undefined, FIELDS), /API key is required/);
  assert.throws(() => buildGenerateBody("pika", KEY, { ...FIELDS, model: " " }), /model is required/);
  assert.throws(() => buildGenerateBody("pika", KEY, { ...FIELDS, prompt: "\n\t" }), /請輸入本文或補充說明/);
  assert.throws(() => buildGenerateBody("pika", KEY, undefined), /model is required/);
});

test("buildGenerateBody rejects a duration that is not a positive number", () => {
  for (const duration of ["abc", "0", "-2"]) {
    assert.throws(() => buildGenerateBody("pika", KEY, { ...FIELDS, duration }), /duration must be a positive number/);
  }
});

test("generate posts JSON to /generate and returns the job", async () => {
  const fetchImpl = fakeFetch([reply(201, { id: "job-1", provider: "pika", status: "queued" })]);
  const body = buildGenerateBody("pika", KEY, FIELDS);

  const created = await generate(`${BASE}/`, body, fetchImpl);

  assert.deepEqual(created, { id: "job-1", provider: "pika", status: "queued" });
  assert.equal(fetchImpl.calls.length, 1);
  const { url, init } = fetchImpl.calls[0];
  assert.equal(url, `${BASE}/generate`);
  assert.equal(init.method, "POST");
  assert.equal(init.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(init.body), body);
});

test("generate surfaces the server's error message, and rejects an answer without an id", async () => {
  const body = buildGenerateBody("pika", KEY, FIELDS);
  await assert.rejects(generate(BASE, body, fakeFetch([reply(400, { error: "apiKey must be a non-empty string" })])), {
    message: "apiKey must be a non-empty string",
  });
  await assert.rejects(generate(BASE, body, fakeFetch([reply(502, undefined)])), { message: "HTTP 502" });
  await assert.rejects(generate(BASE, body, fakeFetch([reply(201, { status: "queued" })])), /job id/);
  await assert.rejects(generate("ftp://example.test", body, fakeFetch([job("queued")])), /server URL/);
});

test("pollUntilDone polls until the job succeeds and reports every update", async () => {
  const fetchImpl = fakeFetch([job("queued"), job("running"), job("succeeded", { costUsd: 0.12 })]);
  const seen = [];

  const done = await pollUntilDone(BASE, "job-1", fetchImpl, { intervalMs: 1, onUpdate: (j) => seen.push(j.status) });

  assert.equal(done.status, "succeeded");
  assert.equal(done.costUsd, 0.12);
  assert.deepEqual(seen, ["queued", "running", "succeeded"]);
  assert.equal(fetchImpl.calls.length, 3);
  assert.equal(fetchImpl.calls[0].url, `${BASE}/jobs/job-1`);
});

test("pollUntilDone keeps polling a succeeded job for a late-settled cost", async () => {
  const fetchImpl = fakeFetch([job("succeeded"), job("succeeded"), job("succeeded", { costUsd: 0 })]);

  const done = await pollUntilDone(BASE, "job-1", fetchImpl, { intervalMs: 1 });

  assert.equal(done.costUsd, 0);
  assert.equal(fetchImpl.calls.length, 3);
});

test("pollUntilDone gives up on the cost after 10 extra polls and keeps the success", async () => {
  const fetchImpl = fakeFetch([job("running"), job("succeeded"), new Error("connection reset"), job("succeeded")]);

  const done = await pollUntilDone(BASE, "job-1", fetchImpl, { intervalMs: 1 });

  assert.equal(done.status, "succeeded");
  assert.equal(done.costUsd, undefined);
  // 1 running + the poll that saw the success + 10 extra (a failed one counts, and is not fatal).
  assert.equal(fetchImpl.calls.length, 12);
});

test("pollUntilDone resolves to the failed job instead of throwing", async () => {
  const fetchImpl = fakeFetch([job("running"), job("failed", { error: "content policy" })]);

  const done = await pollUntilDone(BASE, "job-1", fetchImpl, { intervalMs: 1 });

  assert.equal(done.status, "failed");
  assert.equal(done.error, "content policy");
  assert.equal(fetchImpl.calls.length, 2);
});

test("pollUntilDone times out when the job never finishes", async () => {
  const fetchImpl = fakeFetch([job("running")]);

  await assert.rejects(pollUntilDone(BASE, "job-1", fetchImpl, { intervalMs: 1, timeoutMs: 8 }), /timed out/);
  assert.ok(fetchImpl.calls.length >= 1);
});

test("pollUntilDone tolerates 5 consecutive poll errors", async () => {
  const down = new Error("fetch failed");
  const fetchImpl = fakeFetch([
    job("running"),
    down,
    reply(502, { error: "provider hiccup" }),
    down,
    down,
    down,
    job("succeeded", { costUsd: 0.05 }),
  ]);

  const done = await pollUntilDone(BASE, "job-1", fetchImpl, { intervalMs: 1 });

  assert.equal(done.status, "succeeded");
  assert.equal(fetchImpl.calls.length, 7);
});

test("pollUntilDone rejects on the 6th consecutive poll error", async () => {
  const fetchImpl = fakeFetch([job("running"), reply(502, { error: "provider is down" })]);

  await assert.rejects(pollUntilDone(BASE, "job-1", fetchImpl, { intervalMs: 1 }), { message: "provider is down" });
  assert.equal(fetchImpl.calls.length, 7);
});

test("videoUrl composes the clip URL", () => {
  assert.equal(videoUrl(BASE, "job-1"), `${BASE}/jobs/job-1/video`);
  assert.equal(videoUrl(`${BASE}//`, "a/b c"), `${BASE}/jobs/a%2Fb%20c/video`);
  assert.throws(() => videoUrl("javascript:alert(1)", "job-1"), /server URL/);
});

test("health asks /health", async () => {
  const fetchImpl = fakeFetch([reply(200, { ok: true, providers: ["fal", "pika"] })]);

  assert.deepEqual(await health(BASE, fetchImpl), { ok: true, providers: ["fal", "pika"] });
  assert.equal(fetchImpl.calls[0].url, `${BASE}/health`);
});

// ---- 整章模式: split, batches, stitch -------------------------------------------------------

const LLM_KEY = "sk-llm-test-not-a-real-key";
const SPLIT_BODY = {
  text: "第一章 夜色很深。他推開門，走進了雨裡。",
  llm: { apiKey: LLM_KEY, baseUrl: "https://openrouter.ai/api/v1", model: "deepseek/deepseek-chat" },
  mature: "adapt",
};
const PLAN = {
  style: "Muted watercolor look.",
  scenes: [
    { title: "Into the rain", prompt: "A man walks into heavy rain at dusk." },
    { title: "Under the bridge", prompt: "A woman waits under a stone bridge with a lantern." },
  ],
};
const BATCH_BODY = {
  provider: "pika",
  apiKey: KEY,
  model: "pika/pika-h3-flex/text-to-video",
  scenes: PLAN.scenes.map(({ prompt }) => ({ prompt, durationSec: 3, resolution: "480p" })),
};

/** Every way a call to the server goes wrong, for a function that takes `(base, fetchImpl)`. */
async function assertErrorsPropagate(run) {
  await assert.rejects(run(BASE, fakeFetch([reply(400, { error: "the server said no" })])), { message: "the server said no" });
  await assert.rejects(run(BASE, fakeFetch([reply(502, { error: "" })])), { message: "HTTP 502" });
  await assert.rejects(run(BASE, fakeFetch([reply(501, undefined)])), { message: "HTTP 501" });
  await assert.rejects(run(BASE, fakeFetch([reply(200, undefined)])), /not a JSON object/);
  await assert.rejects(run(BASE, fakeFetch([reply(200, ["an", "array"])])), /not a JSON object/);
  await assert.rejects(run(BASE, fakeFetch([new Error("fetch failed")])), { message: "fetch failed" });
  const unused = fakeFetch([reply(200, {})]);
  await assert.rejects(run("ftp://example.test", unused), /server URL/);
  await assert.rejects(run("", unused), /server URL/);
  assert.equal(unused.calls.length, 0);
}

test("splitText posts the text and the LLM config to /split and returns the plan", async () => {
  const fetchImpl = fakeFetch([reply(200, PLAN)]);

  assert.deepEqual(await splitText(`${BASE}/`, SPLIT_BODY, fetchImpl), PLAN);

  assert.equal(fetchImpl.calls.length, 1);
  const { url, init } = fetchImpl.calls[0];
  assert.equal(url, `${BASE}/split`);
  assert.equal(init.method, "POST");
  assert.equal(init.headers["Content-Type"], "application/json");
  assert.equal(init.headers.Accept, "application/json");
  assert.deepEqual(JSON.parse(init.body), SPLIT_BODY);
  // The LLM key travels in the body to the user's own server, never in the URL or a header.
  assert.equal(url.includes(LLM_KEY), false);
  assert.equal(JSON.stringify(init.headers).includes(LLM_KEY), false);

  // `mature: "off"` goes through as given.
  const off = fakeFetch([reply(200, PLAN)]);
  await splitText(BASE, { ...SPLIT_BODY, mature: "off" }, off);
  assert.equal(JSON.parse(off.calls[0].init.body).mature, "off");
});

test("splitText surfaces the server's error, and rejects an answer without scenes", async () => {
  await assertErrorsPropagate((base, fetchImpl) => splitText(base, SPLIT_BODY, fetchImpl));
  await assert.rejects(splitText(BASE, SPLIT_BODY, fakeFetch([reply(502, { error: "LLM request failed: HTTP 401" })])), {
    message: "LLM request failed: HTTP 401",
  });
  await assert.rejects(splitText(BASE, SPLIT_BODY, fakeFetch([reply(200, { style: "" })])), /scene plan/);
  await assert.rejects(splitText(BASE, SPLIT_BODY, fakeFetch([reply(200, { scenes: "two" })])), /scene plan/);
});

test("createBatch posts the scenes to /batches and returns the batch", async () => {
  const created = { id: "batch-1", scenes: [{ id: "s1", status: "queued" }, { id: "s2", status: "failed", error: "rejected" }] };
  const fetchImpl = fakeFetch([reply(201, created)]);

  assert.deepEqual(await createBatch(`${BASE}//`, BATCH_BODY, fetchImpl), created);

  assert.equal(fetchImpl.calls.length, 1);
  const { url, init } = fetchImpl.calls[0];
  assert.equal(url, `${BASE}/batches`);
  assert.equal(init.method, "POST");
  assert.equal(init.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(init.body), BATCH_BODY);
  assert.equal(url.includes(KEY), false);
  assert.equal(JSON.stringify(init.headers).includes(KEY), false);
});

test("createBatch surfaces the server's error, and rejects an answer that is not a batch", async () => {
  await assertErrorsPropagate((base, fetchImpl) => createBatch(base, BATCH_BODY, fetchImpl));
  await assert.rejects(createBatch(BASE, BATCH_BODY, fakeFetch([reply(201, { scenes: [] })])), /batch/);
  await assert.rejects(createBatch(BASE, BATCH_BODY, fakeFetch([reply(201, { id: "", scenes: [] })])), /batch/);
  await assert.rejects(createBatch(BASE, BATCH_BODY, fakeFetch([reply(201, { id: "batch-1" })])), /batch/);
});

test("getBatch asks /batches/{id}", async () => {
  const status = {
    id: "batch-1",
    status: "running",
    scenes: [{ id: "s1", status: "succeeded", costUsd: 0.03 }, { id: "s2", status: "running" }],
    stitched: false,
  };
  const fetchImpl = fakeFetch([reply(200, status)]);

  assert.deepEqual(await getBatch(`${BASE}/`, "batch-1", fetchImpl), status);

  assert.equal(fetchImpl.calls.length, 1);
  assert.equal(fetchImpl.calls[0].url, `${BASE}/batches/batch-1`);
  // A plain GET: no method override, no body.
  assert.equal(fetchImpl.calls[0].init?.method, undefined);
  assert.equal(fetchImpl.calls[0].init?.body, undefined);

  await getBatch(BASE, "a/b c", fetchImpl);
  assert.equal(fetchImpl.calls[1].url, `${BASE}/batches/a%2Fb%20c`);
  await assertErrorsPropagate((base, impl) => getBatch(base, "batch-1", impl));
  await assert.rejects(getBatch(BASE, "gone", fakeFetch([reply(404, { error: "unknown batch" })])), { message: "unknown batch" });
});

test("stitchBatch posts to /batches/{id}/stitch without a body", async () => {
  const fetchImpl = fakeFetch([reply(200, { ok: true, scenes: 2, bytes: 4096 })]);

  assert.deepEqual(await stitchBatch(`${BASE}/`, "batch-1", fetchImpl), { ok: true, scenes: 2, bytes: 4096 });

  assert.equal(fetchImpl.calls.length, 1);
  const { url, init } = fetchImpl.calls[0];
  assert.equal(url, `${BASE}/batches/batch-1/stitch`);
  assert.equal(init.method, "POST");
  assert.equal(init.body, undefined);
  assert.equal(init.headers["Content-Type"], undefined);

  await stitchBatch(BASE, "a/b", fetchImpl);
  assert.equal(fetchImpl.calls[1].url, `${BASE}/batches/a%2Fb/stitch`);
});

test("stitchBatch surfaces why the server could not stitch", async () => {
  await assertErrorsPropagate((base, fetchImpl) => stitchBatch(base, "batch-1", fetchImpl));
  const ffmpeg = "ffmpeg not found on PATH";
  await assert.rejects(stitchBatch(BASE, "batch-1", fakeFetch([reply(501, { error: ffmpeg })])), { message: ffmpeg });
  await assert.rejects(stitchBatch(BASE, "batch-1", fakeFetch([reply(409, { error: "not ready: scenes are still generating" })])), {
    message: "not ready: scenes are still generating",
  });
});

test("regenerateScene posts the new prompt to /batches/{id}/scenes/{sceneId}", async () => {
  const fetchImpl = fakeFetch([reply(200, { id: "s2", status: "queued" })]);

  const scene = await regenerateScene(`${BASE}/`, "batch-1", "s2", { prompt: "A lantern in the rain." }, fetchImpl);

  assert.deepEqual(scene, { id: "s2", status: "queued" });
  assert.equal(fetchImpl.calls.length, 1);
  const { url, init } = fetchImpl.calls[0];
  assert.equal(url, `${BASE}/batches/batch-1/scenes/s2`);
  assert.equal(init.method, "POST");
  assert.equal(init.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(init.body), { prompt: "A lantern in the rain." });

  // Ids are path segments; no body means "same prompt again".
  await regenerateScene(BASE, "a/b", "c d", undefined, fetchImpl);
  assert.equal(fetchImpl.calls[1].url, `${BASE}/batches/a%2Fb/scenes/c%20d`);
  assert.deepEqual(JSON.parse(fetchImpl.calls[1].init.body), {});
});

test("regenerateScene surfaces the server's error", async () => {
  await assertErrorsPropagate((base, fetchImpl) => regenerateScene(base, "batch-1", "s2", { prompt: "x" }, fetchImpl));
  await assert.rejects(regenerateScene(BASE, "batch-1", "nope", { prompt: "x" }, fakeFetch([reply(404, { error: "unknown scene" })])), {
    message: "unknown scene",
  });
});

test("batchVideoUrl composes the stitched video URL, with ?download=1 on request", () => {
  assert.equal(batchVideoUrl(BASE, "batch-1"), `${BASE}/batches/batch-1/video`);
  assert.equal(batchVideoUrl(BASE, "batch-1", false), `${BASE}/batches/batch-1/video`);
  assert.equal(batchVideoUrl(BASE, "batch-1", true), `${BASE}/batches/batch-1/video?download=1`);
  assert.equal(batchVideoUrl(`${BASE}//`, "a/b c", true), `${BASE}/batches/a%2Fb%20c/video?download=1`);
  assert.throws(() => batchVideoUrl("javascript:alert(1)", "batch-1"), /server URL/);
});

test("estimateCost: pika is $0.01 per second at 480p and $0.02 otherwise; fal is unknown", () => {
  const scenes = (n) => Array.from({ length: n }, (_, i) => ({ title: `Scene ${i + 1}`, prompt: "x" }));
  const table = [
    // [scene count, provider, durationSec, resolution, expected]
    [7, "pika", 3, "480p", 0.21],
    [7, "pika", 4, "480p", 0.28],
    [1, "pika", 3, "480p", 0.03],
    [12, "pika", 5, "480p", 0.6],
    [7, "pika", 3, "720p", 0.42],
    [7, "pika", 3, "1080p", 0.42],
    [3, "pika", 10, "1080p", 0.6],
    [7, "pika", 3, "", 0.42], // not 480p → the higher rate
    [7, "pika", 3, undefined, 0.42],
    [7, "pika", "3", "480p", 0.21], // the duration as typed
    [7, "pika", " 4 ", " 480p ", 0.28],
    [3, "pika", 2.5, "480p", 0.075],
    [0, "pika", 3, "480p", 0],
    [7, "pika", "", "480p", undefined], // the provider picks the length: nothing to multiply
    [7, "pika", "abc", "480p", undefined],
    [7, "pika", 0, "480p", undefined],
    [7, "pika", -3, "480p", undefined],
    [7, "pika", undefined, "480p", undefined],
    [7, "fal", 3, "480p", undefined],
    [7, "fal", 3, "1080p", undefined],
    [7, "sora", 3, "480p", undefined],
    [7, undefined, 3, "480p", undefined],
  ];
  for (const [count, provider, durationSec, resolution, expected] of table) {
    assert.equal(
      estimateCost(scenes(count), provider, durationSec, resolution),
      expected,
      JSON.stringify([count, provider, durationSec, resolution]),
    );
  }
  // Deleting a scene lowers the estimate by one scene's worth.
  const plan = scenes(7);
  plan.splice(2, 1);
  assert.equal(estimateCost(plan, "pika", 3, "480p"), 0.18);
  // Not a scene list → no estimate.
  assert.equal(estimateCost(undefined, "pika", 3, "480p"), undefined);
  assert.equal(estimateCost(7, "pika", 3, "480p"), undefined);
});

test("getJob asks /jobs/{id} once; an unknown job rejects with the status", async () => {
  const fetchImpl = fakeFetch([reply(200, { id: "job 1", provider: "pika", status: "succeeded", costUsd: 0.03 })]);
  assert.deepEqual(await getJob(BASE, "job 1", fetchImpl), { id: "job 1", provider: "pika", status: "succeeded", costUsd: 0.03 });
  assert.equal(fetchImpl.calls.length, 1);
  assert.equal(fetchImpl.calls[0].url, `${BASE}/jobs/job%201`);
  await assert.rejects(getJob(BASE, "gone", fakeFetch([reply(404, { error: "unknown job" })])), { message: "unknown job", status: 404 });
  await assertErrorsPropagate((base, fetchImpl) => getJob(base, "job-1", fetchImpl));
});

// ---- Persistence ----------------------------------------------------------------------------

const POPUP_HTML = readFileSync(new URL("../popup.html", import.meta.url), "utf8");
const POPUP_JS = readFileSync(new URL("../popup.js", import.meta.url), "utf8");

test("the six storage keys of earlier versions are still persisted, under the same names", () => {
  assert.deepEqual(LEGACY_FIELDS, ["serverUrl", "apiKey", "llmBaseUrl", "llmModel", "llmApiKey", "llmMature"]);
  for (const key of LEGACY_FIELDS) {
    assert.ok(PERSISTED.includes(key), key);
    assert.ok(SETTINGS_FIELDS.includes(key), key);
  }
  // Everything that moved out of sight into the settings view is persisted as well.
  for (const key of ["provider", "model", "duration", "resolution"]) {
    assert.ok(SETTINGS_FIELDS.includes(key), key);
    assert.ok(PERSISTED.includes(key), key);
  }
  assert.deepEqual(DRAFT_FIELDS, ["mainText", "notes", "quickSingle"]);
  assert.deepEqual(PERSISTED, [...SETTINGS_FIELDS, ...DRAFT_FIELDS]);
  assert.equal(new Set(PERSISTED).size, PERSISTED.length);
  // The model is restored after the provider that would otherwise reset it to its default.
  assert.ok(PERSISTED.indexOf("provider") < PERSISTED.indexOf("model"));
});

test("every persisted key is the id of exactly one popup element, and popup.js persists that list", () => {
  for (const key of PERSISTED) {
    assert.equal(POPUP_HTML.split(`id="${key}"`).length - 1, 1, key);
  }
  // The keys stay in a password field; the popup takes its list from api.js rather than keeping its own.
  for (const key of ["apiKey", "llmApiKey"]) {
    assert.match(POPUP_HTML, new RegExp(`<input id="${key}" type="password"`));
  }
  assert.match(POPUP_JS, /\bPERSISTED\b/);
  assert.match(POPUP_JS, /chrome\.storage\.local/);
  assert.equal(/chrome\.storage\.(sync|session)/.test(POPUP_JS), false);
});

test("the popup never builds markup from text: no innerHTML, outerHTML, insertAdjacentHTML or document.write", () => {
  for (const source of [POPUP_JS, POPUP_HTML]) {
    assert.equal(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(source), false);
  }
});

// ---- Two cards, no translation (brief 010) -----------------------------------------------------

test("the persisted fields are the six legacy keys, the settings and the draft — nothing of the translation", () => {
  assert.deepEqual(PERSISTED, [
    "serverUrl",
    "apiKey",
    "llmBaseUrl",
    "llmModel",
    "llmApiKey",
    "llmMature",
    "provider",
    "model",
    "duration",
    "resolution",
    "mainText",
    "notes",
    "quickSingle",
  ]);
  for (const key of PERSISTED) {
    assert.equal(/translat|lang/i.test(key), false, key);
    // Each one is the id of exactly one element of the popup.
    assert.equal(POPUP_HTML.split(`id="${key}"`).length - 1, 1, key);
  }
  // What the translation card kept in storage is retired: never persisted again, no element left, deleted on opening.
  assert.deepEqual(RETIRED_KEYS, ["translationDraft", "defaultTargetLang"]);
  for (const key of RETIRED_KEYS) {
    assert.equal(PERSISTED.includes(key), false, key);
    assert.equal(POPUP_HTML.includes(`id="${key}"`), false, key);
  }
  assert.match(POPUP_JS, /chrome\.storage\.local\.remove\(RETIRED_KEYS\)/);
});

test("the popup has exactly two cards, 抓出文本 and 製作影片, and nothing of the translation", () => {
  const titles = [...POPUP_HTML.matchAll(/<section class="card">\s*<h2><span class="step">(\d)<\/span>([^<]*)/g)];
  assert.deepEqual(titles.map(([, step, title]) => [step, title]), [["1", "抓出文本"], ["2", "製作影片"]]);
  assert.equal(POPUP_HTML.split("<section").length - 1, 2);
  for (const source of [POPUP_HTML, POPUP_JS]) {
    assert.equal(/翻譯|譯文|translat|targetLang/i.test(source), false);
  }
  for (const id of ["targetLang", "translate", "translation", "translationBox", "translateStatus", "translateParts", "copyTranslation", "retryFailed", "copyStatus", "defaultTargetLang"]) {
    assert.equal(POPUP_HTML.includes(`id="${id}"`), false, id);
  }
  // The settings view keeps both keys, the server URL, 18+ handling and the advanced fold.
  for (const id of ["serverUrl", "apiKey", "llmApiKey", "llmMature", "settingsAdvanced"]) {
    assert.equal(POPUP_HTML.split(`id="${id}"`).length - 1, 1, id);
  }
});

test("the client has no translation left: /translate is never requested", () => {
  const API_JS = readFileSync(new URL("../api.js", import.meta.url), "utf8");
  assert.equal(API_JS.includes("/translate"), false);
  assert.equal(/segmentText|translateText|translateSegments|TARGET_LANGS/.test(API_JS + POPUP_JS), false);
});

// ---- Settings view ---------------------------------------------------------------------------

test("maskKey shows the last four characters of a stored key, and nothing of a short one", () => {
  assert.equal(maskKey("sk-test-not-a-real-key"), "••••-key");
  assert.equal(maskKey("  sk-test-not-a-real-key  "), "••••-key");
  assert.equal(maskKey("123456789012"), "••••9012");
  assert.equal(maskKey("12345678901"), "••••");
  assert.equal(maskKey("abcd"), "••••");
  assert.equal(maskKey(""), "");
  assert.equal(maskKey("   "), "");
  assert.equal(maskKey(undefined), "");
  // Never more than four characters of the key.
  assert.equal(maskKey(KEY).replace(/•/g, "").length, 4);
});

test("remoteHost names a server that is not this machine", () => {
  for (const local of ["http://127.0.0.1:8787", "http://localhost:8787/", "http://LOCALHOST", "http://[::1]:8787", "", "  ", undefined]) {
    assert.equal(remoteHost(local), "", String(local));
  }
  assert.equal(remoteHost("https://vivid.example.com"), "vivid.example.com");
  assert.equal(remoteHost("  https://vivid.example.com:8443/api/ "), "vivid.example.com:8443");
  assert.equal(remoteHost("http://192.168.1.20:8787"), "192.168.1.20:8787");
  // Look-alikes are not local.
  assert.equal(remoteHost("http://127.0.0.1.evil.example"), "127.0.0.1.evil.example");
  assert.equal(remoteHost("http://localhost.evil.example:8787"), "localhost.evil.example:8787");
  assert.equal(remoteHost("http://127.0.0.1@evil.example"), "evil.example");
  // Not a URL at all: shown as typed rather than passed off as local.
  assert.equal(remoteHost("not a url"), "not a url");
  assert.equal(remoteHost("localhost:8787"), "localhost:8787");
});

test("clipText cuts at the limit without splitting a surrogate pair", () => {
  assert.equal(clipText("abcdef", 4), "abcd");
  assert.equal(clipText("abc", 4), "abc");
  assert.equal(clipText("abc😀", 4), "abc");
  assert.equal(clipText("ab😀c", 4), "ab😀");
  assert.equal(clipText(undefined, 4), "");
  assert.equal(clipText("字".repeat(2001), 2000).length, 2000);
});

// ---- Local generation: the comfy provider (brief 013) -------------------------------------------

const MANIFEST = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
const scenesOf = (n) => Array.from({ length: n }, (_, i) => ({ title: `Scene ${i + 1}`, prompt: "x" }));

test("comfy is a local provider with one model; the cloud path stays the default", () => {
  assert.deepEqual(LOCAL_PROVIDERS, ["comfy"]);
  assert.equal(isLocal("comfy"), true);
  for (const provider of ["pika", "fal", "", "toString", undefined, 7]) {
    assert.equal(isLocal(provider), false, String(provider));
  }
  assert.deepEqual(MODELS.comfy, [COMFY_MODEL]);
  assert.deepEqual(Object.keys(MODELS), ["fal", "pika", "comfy"]);
  assert.equal(DEFAULT_PROVIDER, "pika");
});

test("buildGenerateBody for comfy needs no key, sends none, and leaves the resolution out", () => {
  const fields = { model: "wan2.2-ti2v-5b", prompt: "a cat walks in", duration: "5", resolution: "480p" };
  const expected = { provider: "comfy", request: { model: "wan2.2-ti2v-5b", prompt: "a cat walks in", durationSec: 5 } };
  assert.deepEqual(buildGenerateBody("comfy", "", fields), expected);
  assert.deepEqual(buildGenerateBody("comfy", undefined, fields), expected);
  // A key stored for a cloud provider is not sent along to the local machine.
  const withKey = buildGenerateBody("comfy", KEY, fields);
  assert.deepEqual(withKey, expected);
  assert.equal(JSON.stringify(withKey).includes(KEY), false);
  // The rest is validated like any other provider.
  assert.throws(() => buildGenerateBody("comfy", "", { ...fields, model: " " }), /model is required/);
  assert.throws(() => buildGenerateBody("comfy", "", { ...fields, prompt: "" }), /請輸入本文或補充說明/);
  assert.throws(() => buildGenerateBody("comfy", "", { ...fields, duration: "0" }), /duration must be a positive number/);
  // The cloud providers are unchanged: key required, resolution sent.
  assert.throws(() => buildGenerateBody("pika", "", FIELDS), /API key is required/);
  assert.equal(buildGenerateBody("pika", KEY, FIELDS).request.resolution, "480p");
});

test("a local batch goes to /batches without an apiKey", async () => {
  const fetchImpl = fakeFetch([reply(201, { id: "batch-1", scenes: [{ id: "s1", status: "queued" }] })]);
  const built = buildGenerateBody("comfy", KEY, { model: "wan2.2-ti2v-5b", prompt: "scene one", duration: "5", resolution: "720p" });
  await createBatch(BASE, {
    provider: "comfy",
    apiKey: built.apiKey,
    model: built.request.model,
    scenes: [{ prompt: built.request.prompt, durationSec: built.request.durationSec, resolution: built.request.resolution }],
  }, fetchImpl);
  assert.deepEqual(JSON.parse(fetchImpl.calls[0].init.body), {
    provider: "comfy",
    model: "wan2.2-ti2v-5b",
    scenes: [{ prompt: "scene one", durationSec: 5 }],
  });
});

test("estimateTime: a local clip is estimated from the two frozen benchmark points, labelled 估計", () => {
  // 5 s (121 frames) ≈ 848 s ≈ 14 min; 2 s (49 frames) ≈ 330 s — the figures of brief 013.
  assert.deepEqual(estimateTime(scenesOf(1), "comfy", 5), {
    label: "估計",
    clips: 1,
    frames: 121,
    clipSec: 5,
    perClipSec: 848,
    totalSec: 848,
  });
  const table = [
    // [scene count, durationSec, frames, seconds per clip, total seconds]
    [6, 5, 121, 848, 5088],
    [6, "5", 121, 848, 5088], // the duration as typed
    [7, 3, 73, 503, 3521],
    [3, 2, 49, 330, 990],
    [1, 1, 25, 168, 168],
    [2, 4, 97, 675, 1350],
    [12, 5, 121, 848, 10176],
    [4, 10, 121, 848, 3392], // longer than the model makes: capped at 5 s
    [4, "", 121, 848, 3392], // no duration: the workflow's full length
    [4, undefined, 121, 848, 3392],
    [0, 5, 121, 848, 0],
  ];
  for (const [count, durationSec, frames, perClipSec, totalSec] of table) {
    const estimate = estimateTime(scenesOf(count), "comfy", durationSec);
    assert.equal(estimate.label, "估計");
    assert.deepEqual(
      [estimate.clips, estimate.frames, estimate.perClipSec, estimate.totalSec],
      [count, frames, perClipSec, totalSec],
      JSON.stringify([count, durationSec]),
    );
  }
  // Nothing to go by: a malformed duration, no scene list, or a provider that is not local.
  for (const duration of ["abc", 0, -3]) {
    assert.equal(estimateTime(scenesOf(3), "comfy", duration), undefined, String(duration));
  }
  assert.equal(estimateTime(undefined, "comfy", 5), undefined);
  assert.equal(estimateTime(3, "comfy", 5), undefined);
  for (const provider of ["pika", "fal", undefined]) {
    assert.equal(estimateTime(scenesOf(3), provider, 5), undefined, String(provider));
  }
  // Local generation has no price: the cost estimate stays out of it.
  assert.equal(estimateCost(scenesOf(3), "comfy", 5, "720p"), undefined);
});

test("the popup's benchmark numbers are the adapter's: same points, same frames, same seconds", () => {
  assert.deepEqual(LOCAL_BENCHMARK.points, COMFY_BENCHMARK.points.map((point) => ({ ...point })));
  assert.equal(LOCAL_BENCHMARK.fps, COMFY_BENCHMARK.fps);
  assert.equal(LOCAL_BENCHMARK.maxFrames, COMFY_LIMITS.maxFrames);
  for (const durationSec of [0.1, 0.5, 1, 1.5, 2, 2.5, 3, 4, 5, 6, 10, 60]) {
    const estimate = estimateTime(scenesOf(1), "comfy", durationSec);
    assert.equal(estimate.frames, comfyFrames(durationSec), `${durationSec} s → frames`);
    assert.equal(estimate.perClipSec, estimateComfySeconds(estimate.frames), `${durationSec} s → seconds`);
    assert.equal(estimate.label, estimateComfyTime(durationSec).label);
  }
  assert.equal(estimateTime(scenesOf(1), "comfy", "").perClipSec, estimateComfyTime().seconds);
});

test("formatDuration and describeTime: N 段 × 約 M 分鐘 ≈ total, as 本機・$0 and an estimate", () => {
  assert.equal(formatDuration(848), "14 分鐘");
  assert.equal(formatDuration(503), "8 分鐘");
  assert.equal(formatDuration(5088), "1 小時 25 分鐘");
  assert.equal(formatDuration(3600), "1 小時");
  assert.equal(formatDuration(10176), "2 小時 50 分鐘");
  assert.equal(formatDuration(20), "1 分鐘"); // never "0 minutes" for something that takes time
  for (const nothing of [0, -5, Number.NaN, undefined, "848"]) {
    assert.equal(formatDuration(nothing), "0 分鐘", String(nothing));
  }

  assert.equal(
    describeTime(estimateTime(scenesOf(6), "comfy", 5)),
    "本機・$0・預估時間（估計）：6 段 × 約 14 分鐘 ≈ 1 小時 25 分鐘",
  );
  assert.equal(describeTime(estimateTime(scenesOf(1), "comfy", 5)), "本機・$0・預估時間（估計）：1 段 × 約 14 分鐘 ≈ 14 分鐘");
  assert.equal(describeTime(estimateTime(scenesOf(7), "comfy", 3)), "本機・$0・預估時間（估計）：7 段 × 約 8 分鐘 ≈ 59 分鐘");
  // Deleting a scene shortens the estimate by one clip.
  const plan = scenesOf(7);
  plan.splice(2, 1);
  assert.match(describeTime(estimateTime(plan, "comfy", 5)), /6 段 × 約 14 分鐘/);
  assert.equal(describeTime(undefined), "");
  assert.equal(describeTime(estimateTime(scenesOf(3), "pika", 5)), "");
});

test("waitBudgetMs: a cloud job keeps its timeout; a local one waits three times its estimate plus half an hour", () => {
  const MIN = 60 * 1000;
  assert.equal(waitBudgetMs(undefined, 30 * MIN), 30 * MIN);
  assert.equal(waitBudgetMs(estimateTime(scenesOf(3), "pika", 5), 30 * MIN), 30 * MIN);
  // One 5 s clip: 848 s × 3 + 30 min.
  assert.equal(waitBudgetMs(estimateTime(scenesOf(1), "comfy", 5), 10 * MIN), 848 * 3 * 1000 + 30 * MIN);
  // Six scenes ≈ 85 min estimated → the popup waits 4 h 44 min, not the cloud path's 30 min.
  assert.equal(waitBudgetMs(estimateTime(scenesOf(6), "comfy", 5), 30 * MIN), 5088 * 3 * 1000 + 30 * MIN);
  // Never less than the default.
  assert.equal(waitBudgetMs(estimateTime(scenesOf(0), "comfy", 5), 45 * MIN), 45 * MIN);
});

test("the settings offer the local provider without a key field; the main view is still two cards", () => {
  // One provider select: fal, pika (still the default) and the local one.
  const options = [...POPUP_HTML.matchAll(/<option value="(fal|pika|comfy)"( selected)?>/g)].map(([, value, selected]) => [value, Boolean(selected)]);
  assert.deepEqual(options, [["fal", false], ["pika", true], ["comfy", false]]);
  assert.match(POPUP_HTML, /<option value="comfy">本機（ComfyUI）<\/option>/);

  // The video key sits in one block that the popup hides for a local provider, with a note in its place.
  const block = POPUP_HTML.match(/<div id="videoKeyField">([\s\S]*?)\n  <\/div>/);
  assert.ok(block, "the video key field is one block");
  for (const id of ["apiKey", "apiKeySaved", "apiKeyClear", "providerName"]) {
    assert.ok(block[1].includes(`id="${id}"`), id);
  }
  assert.equal(block[1].includes('id="llmApiKey"'), false, "the LLM key is still asked for: /split needs it");
  assert.match(POPUP_HTML, /<div id="localNote" class="bar warn" hidden>[^<]*不需要影片 API key[^<]*估計[^<]*<\/div>/);
  assert.match(POPUP_JS, /\$\("videoKeyField"\)\.hidden = local;/);
  assert.match(POPUP_JS, /\$\("localNote"\)\.hidden = !local;/);
  // No key is demanded for a local provider, in either path.
  assert.equal(POPUP_JS.split('!isLocal(provider) && !requireKey("apiKey", NEED_VIDEO_KEY)').length - 1, 2);
  assert.equal(POPUP_JS.split('requireKey("apiKey"').length - 1, 2, "and nowhere else is the video key required");

  // The confirm step: the estimate next to 開始生成, with the note that says it is one.
  const confirm = POPUP_HTML.match(/<div id="confirm" hidden>([\s\S]*?)<\/div>\s*<details id="planDetails"/);
  assert.ok(confirm);
  for (const id of ["planHeader", "planNote", "startBatch"]) {
    assert.ok(confirm[1].includes(`id="${id}"`), id);
  }
  assert.match(POPUP_JS, /describeTime\(time\)/);
  assert.match(POPUP_JS, /LOCAL_PLAN_NOTE =\s*"估計值/);
  // Generation still starts from that button and nowhere else.
  assert.equal(POPUP_JS.split("batchOp(startBatch)").length - 1, 1);

  assert.equal(POPUP_HTML.split("<section").length - 1, 2);
  assert.equal(POPUP_HTML.split('class="card"').length - 1, 2);
});

test("the manifest grants only this machine up front; any other http host is optional, asked for one host at a time", () => {
  assert.deepEqual(MANIFEST.host_permissions, ["http://127.0.0.1/*", "http://localhost/*"]);
  assert.deepEqual(MANIFEST.optional_host_permissions, ["http://*/*"]);
  assert.deepEqual(MANIFEST.permissions, ["storage", "activeTab", "scripting"]);
  assert.equal(MANIFEST.manifest_version, 3);
  assert.equal(JSON.stringify(MANIFEST).includes("<all_urls>"), false);
  assert.equal(Object.hasOwn(MANIFEST, "content_scripts"), false);
  assert.equal(Object.hasOwn(MANIFEST, "background"), false);
});

test("hostPattern names the one host Chrome must grant — none for this machine, none for what cannot be asked", () => {
  assert.equal(hostPattern("http://192.168.1.50:8787"), "http://192.168.1.50/*");
  assert.equal(hostPattern(" http://192.168.1.50:8787/ "), "http://192.168.1.50/*");
  assert.equal(hostPattern("http://spark.local:8787"), "http://spark.local/*");
  assert.equal(hostPattern("http://10.0.0.7"), "http://10.0.0.7/*");
  assert.equal(hostPattern("http://[::1]:8787"), "http://[::1]/*"); // not in the manifest's two entries
  // Already granted by the manifest.
  for (const local of ["http://127.0.0.1:8787", "http://localhost:8787", "http://LOCALHOST:9000/"]) {
    assert.equal(hostPattern(local), "", local);
  }
  // Nothing the optional `http://*/*` could cover, or not a URL at all.
  for (const other of ["https://spark.example:8787", "ftp://192.168.1.50", "192.168.1.50:8787", "javascript:alert(1)", "", undefined]) {
    assert.equal(hostPattern(other), "", String(other));
  }
  // Never wider than one host: no wildcard comes out of it, whatever goes in.
  for (const typed of ["http://*/", "http://*.example.com:8787", "http://192.168.1.50:8787/*"]) {
    assert.equal(hostPattern(typed).includes("*/*"), false, typed);
    assert.equal(hostPattern(typed).startsWith("http://*"), false, typed);
  }
  // The popup asks from the 檢查連線 click, for that pattern only.
  assert.match(POPUP_JS, /chrome\.permissions\.request\(\{ origins: \[pattern\] \}\)/);
  assert.equal(POPUP_JS.split("chrome.permissions.request(").length - 1, 1);
  assert.match(POPUP_JS, /\$\("checkHealth"\)\.addEventListener\("click", async \(\) => \{\s*await allowServerHost\(\);/);
});

test("deleteScene sends DELETE to /batches/{id}/scenes/{sceneId}", async () => {
  const fetchImpl = fakeFetch([reply(200, { ok: true })]);
  assert.deepEqual(await deleteScene(BASE, "batch 1", "scene/2", fetchImpl), { ok: true });
  assert.equal(fetchImpl.calls[0].url, `${BASE}/batches/batch%201/scenes/scene%2F2`);
  assert.equal(fetchImpl.calls[0].init.method, "DELETE");
  assert.equal(fetchImpl.calls[0].init.body, undefined);
  await assert.rejects(deleteScene(BASE, "b", "s", fakeFetch([reply(404, { error: "unknown scene" })])), /unknown scene/);
});
