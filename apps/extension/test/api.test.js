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
    "higgsfieldKey", // brief 015: the Higgsfield credential, a setting of its own
    "splitMode", // brief 016: 分鏡方式 — 懶人 (no LLM) or 智慧 (the user's LLM)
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
  assert.deepEqual(Object.keys(MODELS), ["fal", "pika", "comfy", "higgsfield"]); // + higgsfield (brief 015)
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

// ---- Zero keys: the local text LLM and models by Hugging Face link (brief 014) ---------------------

import {
  CLOUD_LLM_BASE_URL,
  CLOUD_LLM_MODEL,
  LOCAL_LLM_BASE_URL,
  LOCAL_LLM_MODEL,
  buildLlm,
  cancelModelDownload,
  describeDownload,
  describeModels,
  downloadModel,
  formatBytes,
  isLoopbackUrl,
  listModels,
  llmDefaults,
} from "../api.js";
// The server's own rule and whitelist, to keep the popup's copies honest.
import { isLoopbackUrl as serverIsLoopbackUrl } from "../../server/src/llm.ts";
import { MODEL_FAMILIES } from "../../server/src/model-loader.ts";

test("the local text LLM is the default: Ollama's OpenAI-compatible endpoint on this machine, model configurable", () => {
  assert.equal(LOCAL_LLM_BASE_URL, "http://127.0.0.1:11434/v1");
  assert.equal(isLoopbackUrl(LOCAL_LLM_BASE_URL), true);
  assert.ok(LOCAL_LLM_MODEL.length > 0);
  // The cloud option is what it was.
  assert.equal(CLOUD_LLM_BASE_URL, "https://openrouter.ai/api/v1");
  assert.equal(CLOUD_LLM_MODEL, "deepseek/deepseek-chat");
  assert.equal(isLoopbackUrl(CLOUD_LLM_BASE_URL), false);

  // The settings show both fields, pre-filled with the local default — and outside the 進階 fold.
  assert.match(POPUP_HTML, new RegExp(`<input id="llmBaseUrl" type="url"[^>]* value="${LOCAL_LLM_BASE_URL.replaceAll(".", "\\.")}">`));
  assert.ok(POPUP_HTML.includes(`<input id="llmModel" type="text" autocomplete="off" spellcheck="false" value="${LOCAL_LLM_MODEL}">`));
  const fold = POPUP_HTML.match(/<details id="settingsAdvanced">([\s\S]*?)<\/details>/);
  assert.ok(fold);
  for (const id of ["llmBaseUrl", "llmModel"]) {
    assert.equal(fold[1].includes(`id="${id}"`), false, `${id} is visible without opening 進階`);
  }
  for (const id of ["provider", "model", "duration", "resolution"]) {
    assert.ok(fold[1].includes(`id="${id}"`), id);
  }
  // No uncensored model is named anywhere in the extension: the model id is the user's to fill in.
  for (const source of [POPUP_HTML, POPUP_JS, readFileSync(new URL("../api.js", import.meta.url), "utf8")]) {
    assert.equal(/uncensored|abliterat|nsfw/i.test(source), false);
  }
  assert.equal(/uncensored|abliterat/i.test(LOCAL_LLM_MODEL), false);
});

test("isLoopbackUrl: the popup and the server agree on what \"this machine\" is", () => {
  const urls = [
    "http://127.0.0.1:11434/v1",
    "http://127.0.0.1:11434/v1/",
    " http://127.0.0.1:11434/v1 ",
    "http://localhost:11434/v1",
    "http://LOCALHOST:8080/v1",
    "http://[::1]:11434/v1",
    "http://127.9.9.9/v1",
    "https://localhost/v1",
    "https://openrouter.ai/api/v1",
    "http://192.168.1.50:11434/v1",
    "http://0.0.0.0:11434/v1",
    "http://spark.local:11434/v1",
    "http://localhost.example.com/v1",
    "http://127.0.0.1.example.com/v1",
    "http://example.com/127.0.0.1",
    "ftp://127.0.0.1/v1",
    "127.0.0.1:11434/v1",
    "localhost",
    "",
  ];
  for (const url of urls) {
    assert.equal(isLoopbackUrl(url), serverIsLoopbackUrl(url.trim()), url);
  }
  assert.deepEqual(urls.filter((url) => isLoopbackUrl(url)).length, 8);
  for (const odd of [undefined, null, 7, {}]) {
    assert.equal(isLoopbackUrl(odd), false);
  }
});

test("buildLlm: a loopback base URL needs no key and sends none; any other still requires one", () => {
  // Local: no key in the body — not an empty one, and not a key that happens to be stored for the cloud.
  assert.deepEqual(buildLlm("", LOCAL_LLM_BASE_URL, "my-model"), { baseUrl: LOCAL_LLM_BASE_URL, model: "my-model" });
  assert.deepEqual(buildLlm(undefined, "http://localhost:8080/v1", " any/model:tag "), { baseUrl: "http://localhost:8080/v1", model: "any/model:tag" });
  const withStoredKey = buildLlm(LLM_KEY, LOCAL_LLM_BASE_URL, "my-model");
  assert.equal(Object.hasOwn(withStoredKey, "apiKey"), false);
  assert.equal(JSON.stringify(withStoredKey).includes(LLM_KEY), false);
  // Empty fields fall back to the local default, and the model to the one that goes with the URL.
  assert.deepEqual(buildLlm("", "", ""), { baseUrl: LOCAL_LLM_BASE_URL, model: LOCAL_LLM_MODEL });
  assert.deepEqual(buildLlm("", "  ", undefined), { baseUrl: LOCAL_LLM_BASE_URL, model: LOCAL_LLM_MODEL });
  assert.deepEqual(buildLlm(LLM_KEY, CLOUD_LLM_BASE_URL, ""), { apiKey: LLM_KEY, baseUrl: CLOUD_LLM_BASE_URL, model: CLOUD_LLM_MODEL });

  // Cloud: the key is required, exactly as before.
  assert.deepEqual(buildLlm(` ${LLM_KEY} `, CLOUD_LLM_BASE_URL, "deepseek/deepseek-chat"), SPLIT_BODY.llm);
  for (const base of [CLOUD_LLM_BASE_URL, "http://192.168.1.50:11434/v1", "http://spark.local:11434/v1", "not a url"]) {
    for (const key of ["", "   ", undefined]) {
      assert.throws(
        () => buildLlm(key, base, "m"),
        (err) => err instanceof Error && err.needsKey === true && /needs an API key/.test(err.message),
        `${base} ${JSON.stringify(key)}`,
      );
    }
  }
});

test("a keyless local plan goes to /split without any apiKey field", async () => {
  const fetchImpl = fakeFetch([reply(200, PLAN)]);
  const llm = buildLlm("", LOCAL_LLM_BASE_URL, LOCAL_LLM_MODEL);
  await splitText(BASE, { text: SPLIT_BODY.text, llm, mature: "off" }, fetchImpl);
  const sent = JSON.parse(fetchImpl.calls[0].init.body);
  assert.deepEqual(sent, { text: SPLIT_BODY.text, llm: { baseUrl: LOCAL_LLM_BASE_URL, model: LOCAL_LLM_MODEL }, mature: "off" });
  assert.equal(/apiKey|key/i.test(fetchImpl.calls[0].init.body.replace(SPLIT_BODY.text, "")), false);
});

test("llmDefaults: a fresh install is local; an install that already holds an LLM key stays on its cloud service", () => {
  const local = { baseUrl: LOCAL_LLM_BASE_URL, model: LOCAL_LLM_MODEL };
  const cloud = { baseUrl: CLOUD_LLM_BASE_URL, model: CLOUD_LLM_MODEL };
  assert.deepEqual(llmDefaults({}), local);
  assert.deepEqual(llmDefaults(undefined), local);
  assert.deepEqual(llmDefaults({ apiKey: KEY }), local); // a video key says nothing about the LLM
  assert.deepEqual(llmDefaults({ llmApiKey: "  " }), local);
  // Before brief 014 the fields defaulted to OpenRouter and were stored only when edited.
  assert.deepEqual(llmDefaults({ llmApiKey: LLM_KEY }), cloud);
  // What is stored always wins, and an unset model follows the base URL.
  assert.deepEqual(llmDefaults({ llmApiKey: LLM_KEY, llmModel: "openai/gpt-4o-mini" }), { baseUrl: CLOUD_LLM_BASE_URL, model: "openai/gpt-4o-mini" });
  assert.deepEqual(llmDefaults({ llmApiKey: LLM_KEY, llmBaseUrl: "http://localhost:8080/v1" }), { baseUrl: "http://localhost:8080/v1", model: LOCAL_LLM_MODEL });
  assert.deepEqual(llmDefaults({ llmBaseUrl: "https://api.openai.com/v1" }), { baseUrl: "https://api.openai.com/v1", model: CLOUD_LLM_MODEL });
});

const DOWNLOAD = {
  id: "download-1",
  model: "wan2.2-ti2v-5b",
  repo: "Wan-AI/Wan2.2-TI2V-5B",
  status: "downloading",
  files: [],
  receivedBytes: 3_200_000_000,
  totalBytes: 18_144_966_705,
  bytesPerSec: 38_000_000,
  etaSec: 394,
};

test("listModels, downloadModel and cancelModelDownload talk to /models", async () => {
  const info = { configured: true, modelsDir: "/home/me/ComfyUI/models", families: [], download: null };
  const list = fakeFetch([reply(200, info)]);
  assert.deepEqual(await listModels(`${BASE}/`, list), info);
  assert.equal(list.calls[0].url, `${BASE}/models`);
  assert.equal(list.calls[0].init, undefined);
  await assert.rejects(listModels(BASE, fakeFetch([reply(200, { configured: true })])), /model list/);
  await assertErrorsPropagate((base, fetchImpl) => listModels(base, fetchImpl));

  const start = fakeFetch([reply(202, { download: DOWNLOAD })]);
  assert.deepEqual(await downloadModel(BASE, "  https://huggingface.co/Wan-AI/Wan2.2-TI2V-5B  ", start), DOWNLOAD);
  assert.equal(start.calls[0].url, `${BASE}/models/download`);
  assert.equal(start.calls[0].init.method, "POST");
  assert.equal(start.calls[0].init.headers["Content-Type"], "application/json");
  // The link is sent as typed (trimmed): the server is the one that reads and checks it.
  assert.deepEqual(JSON.parse(start.calls[0].init.body), { url: "https://huggingface.co/Wan-AI/Wan2.2-TI2V-5B" });
  await assert.rejects(downloadModel(BASE, "x", fakeFetch([reply(422, { error: "x is not a supported model. Supported: …" })])), {
    message: "x is not a supported model. Supported: …",
  });
  await assert.rejects(downloadModel(BASE, "x", fakeFetch([reply(200, { download: null })])), /did not return a download/);
  await assert.rejects(downloadModel(BASE, "x", fakeFetch([reply(200, {})])), /did not return a download/);
  await assertErrorsPropagate((base, fetchImpl) => downloadModel(base, "Wan-AI/Wan2.2-TI2V-5B", fetchImpl));

  const stop = fakeFetch([reply(200, { ok: true, cancelled: true, download: { ...DOWNLOAD, status: "cancelled" } })]);
  assert.equal((await cancelModelDownload(BASE, stop)).cancelled, true);
  assert.equal(stop.calls[0].url, `${BASE}/models/download`);
  assert.equal(stop.calls[0].init.method, "DELETE");
  assert.equal(stop.calls[0].init.body, undefined);
  await assertErrorsPropagate((base, fetchImpl) => cancelModelDownload(base, fetchImpl));
});

test("describeDownload: progress with size, percent, speed and an estimated time left; then how it ended", () => {
  assert.equal(formatBytes(18_144_966_705), "18.1 GB");
  assert.equal(formatBytes(620_000_000), "620 MB");
  assert.equal(formatBytes(1), "1 MB");
  assert.equal(formatBytes(0), "0 MB");
  assert.equal(formatBytes(undefined), "0 MB");

  assert.equal(describeDownload(DOWNLOAD), "下載中：3.2 GB / 18.1 GB（17%）・38 MB/s・剩餘約 7 分鐘（估計）");
  // Before the first bytes there is no speed and no time yet — and no invented one.
  assert.equal(describeDownload({ ...DOWNLOAD, receivedBytes: 0, bytesPerSec: undefined, etaSec: undefined }), "下載中：0 MB / 18.1 GB（0%）");
  assert.equal(describeDownload({ ...DOWNLOAD, receivedBytes: 18_144_966_705, etaSec: 0 }), "下載中：18.1 GB / 18.1 GB（100%）・38 MB/s・剩餘約 0 分鐘（估計）");

  assert.equal(describeDownload({ ...DOWNLOAD, status: "done", receivedBytes: 18_144_966_705 }), "下載完成：18.1 GB");
  // Everything was already there: say that nothing was fetched again.
  assert.equal(describeDownload({ ...DOWNLOAD, status: "done", receivedBytes: 0, totalBytes: 0 }), "模型已經在這台機器上，沒有重新下載");
  assert.match(describeDownload({ ...DOWNLOAD, status: "cancelled" }), /^已取消：已下載的 3\.2 GB 留在磁碟上.*接續$/);
  assert.match(describeDownload({ ...DOWNLOAD, status: "failed", error: "vae/x: HTTP 404" }), /^下載失敗：vae\/x: HTTP 404/);
  for (const nothing of [null, undefined, "downloading", { status: "?" }]) {
    assert.equal(describeDownload(nothing), "");
  }
});

test("describeModels: installed means usable; otherwise what is missing — and the popup offers what the server supports", () => {
  const family = {
    id: "wan2.2-ti2v-5b",
    label: "Wan2.2 TI2V-5B",
    totalBytes: 18_144_966_705,
    installed: false,
    files: [{ present: true }, { present: false }, { present: false }],
  };
  assert.equal(describeModels({ configured: true, families: [family] }), "wan2.2-ti2v-5b：尚未安裝（缺 2 / 3 個檔案，整組約 18.1 GB）");
  assert.equal(describeModels({ configured: true, families: [{ ...family, installed: true }] }), "wan2.2-ti2v-5b：已安裝，可以使用");
  const off = describeModels({ configured: false, families: [{ id: family.id, totalBytes: family.totalBytes }] });
  assert.match(off, /COMFY_MODELS_DIR/);
  assert.match(off, /wan2\.2-ti2v-5b：支援（約 18\.1 GB）/);
  assert.equal(describeModels({ configured: true, families: [] }), "");
  assert.match(describeModels(undefined), /COMFY_MODELS_DIR/);

  // Every model the popup lists as local is one the server's whitelist can load by link, and the other way round.
  assert.deepEqual(MODEL_FAMILIES.map((entry) => entry.id), MODELS.comfy);
  // The size the settings quote is the whitelist's: the three files, not the repository.
  const total = MODEL_FAMILIES[0].files.reduce((sum, file) => sum + file.bytes, 0);
  assert.equal(formatBytes(total), "18.1 GB");
  assert.ok(POPUP_HTML.includes("三個檔案約 18 GB"));
});

test("the settings: no key field for a local LLM, none for local video, a link box for the model — still two cards", () => {
  // The LLM key sits in one block that the popup hides when the base URL is on this machine.
  const block = POPUP_HTML.match(/<div id="llmKeyField">([\s\S]*?)\n  <\/div>/);
  assert.ok(block, "the LLM key field is one block");
  for (const id of ["llmApiKey", "llmApiKeySaved", "llmApiKeyClear"]) {
    assert.ok(block[1].includes(`id="${id}"`), id);
  }
  assert.match(POPUP_JS, /\$\("llmKeyField"\)\.hidden = localLlm;/);
  assert.match(POPUP_JS, /\$\("llmLocalNote"\)\.hidden = !localLlm;/);
  assert.match(POPUP_HTML, /<div id="llmLocalNote" class="note" hidden>[^<]*不需要 API key[^<]*<\/div>/);
  // The key is demanded through buildLlm's rule and nowhere else: no unconditional requireKey("llmApiKey").
  assert.equal(POPUP_JS.includes('requireKey("llmApiKey"'), false);
  assert.match(POPUP_JS, /return buildLlm\(\$\("llmApiKey"\)\.value, \$\("llmBaseUrl"\)\.value, \$\("llmModel"\)\.value\);/);

  // Models by Hugging Face link: one block, shown for the local provider only, with progress and a cancel button.
  const models = POPUP_HTML.match(/<div id="localModels" hidden>([\s\S]*?)\n  <\/div>/);
  assert.ok(models, "the model loader is one block, hidden until the local provider is chosen");
  for (const id of ["hfLink", "hfDownload", "hfCancel", "modelStatus", "hfProgress"]) {
    assert.ok(models[1].includes(`id="${id}"`), id);
  }
  assert.match(POPUP_JS, /\$\("localModels"\)\.hidden = !local;/);
  // The link box is not a key and is not kept.
  assert.equal(PERSISTED.includes("hfLink"), false);
  assert.equal(models[1].includes('type="password"'), false);

  // One click to the zero-key setup; the 18+ note carries the caveat for unfiltered local models.
  assert.match(POPUP_HTML, /<button id="useLocal" type="button">[^<]*不需要任何 API key<\/button>/);
  assert.match(POPUP_HTML, /不內建、不推薦、也不會下載任何無審查模型/);
  assert.match(POPUP_HTML, /法律與道德責任由使用者自負/);

  // Exactly three password fields in the whole popup — the two cloud keys and, since brief 015,
  // the Higgsfield credential — and still two cards.
  assert.equal(POPUP_HTML.split('type="password"').length - 1, 3);
  for (const id of ["apiKey", "llmApiKey", "higgsfieldKey"]) {
    assert.match(POPUP_HTML, new RegExp(`<input id="${id}" type="password"`));
  }
  assert.equal(POPUP_HTML.split("<section").length - 1, 2);
  assert.equal(POPUP_HTML.split('class="card"').length - 1, 2);
  // Nothing new is asked of Chrome: the popup talks to the server, and the server to Hugging Face.
  assert.deepEqual(MANIFEST.host_permissions, ["http://127.0.0.1/*", "http://localhost/*"]);
  assert.equal(JSON.stringify(MANIFEST).includes("huggingface"), false);
  assert.equal(/huggingface\.co\/(?!Wan-AI\/Wan2\.2-TI2V-5B")/.test(POPUP_JS), false, "popup.js never calls Hugging Face itself");
});

// ---- The real popup.js, driven on a stub DOM ---------------------------------------------------------

/**
 * Load `popup.js` against a minimal stand-in for the DOM, `chrome.*` and `fetch`: the elements
 * are the ones `popup.html` declares (id, tag, type, initial value, `hidden`, the options of a
 * select). Evidence about the wiring, not about Chrome.
 */
async function openPopup(name, stored, respond, extraGlobals = {}) {
  const elements = new Map();
  const makeElement = (tagName, attrs = {}) => {
    const listeners = new Map();
    const children = [];
    const element = {
      tagName: tagName.toUpperCase(),
      type: attrs.type ?? "",
      value: attrs.value ?? "",
      checked: false,
      hidden: attrs.hidden === true,
      disabled: false,
      open: false,
      textContent: "",
      options: attrs.options,
      classList: { toggle() {}, add() {}, remove() {} },
      addEventListener(type, handler) {
        listeners.set(type, [...(listeners.get(type) ?? []), handler]);
      },
      async fire(type) {
        for (const handler of listeners.get(type) ?? []) {
          await handler({ type, target: element });
        }
      },
      append: (...nodes) => children.push(...nodes),
      appendChild: (node) => children.push(node),
      replaceChildren: (...nodes) => children.splice(0, children.length, ...nodes),
      get firstChild() {
        return children[0];
      },
      closest: () => null,
      focus() {},
      children,
    };
    return element;
  };
  for (const [tag, id, rest] of [...POPUP_HTML.matchAll(/<(\w+) id="([^"]+)"([^>]*)>/g)].map((match) => match.slice(1))) {
    const attrs = { type: /type="([^"]*)"/.exec(rest)?.[1], value: /value="([^"]*)"/.exec(rest)?.[1], hidden: /\shidden\b/.test(rest) };
    if (tag === "select") {
      const body = POPUP_HTML.slice(POPUP_HTML.indexOf(`<select id="${id}"`)).split("</select>")[0];
      attrs.options = [...body.matchAll(/<option value="([^"]*)"( selected)?>/g)].map(([, value, selected]) => ({ value, selected: Boolean(selected) }));
      attrs.value = attrs.options.find((option) => option.selected)?.value ?? attrs.options[0]?.value;
    }
    elements.set(id, makeElement(tag, attrs));
  }
  const storage = { ...stored };
  const requests = [];
  const tabs = [];
  const globals = {
    ...extraGlobals,
    document: {
      getElementById: (id) => elements.get(id) ?? assert.fail(`popup.js asked for #${id}, which popup.html does not have`),
      createElement: (tag) => makeElement(tag),
    },
    window: { addEventListener() {} },
    chrome: {
      storage: {
        local: {
          get: async (keys) => Object.fromEntries(keys.filter((key) => Object.hasOwn(storage, key)).map((key) => [key, storage[key]])),
          set: async (entries) => void Object.assign(storage, entries),
          remove: async (keys) => {
            for (const key of [keys].flat()) {
              delete storage[key];
            }
          },
        },
      },
      // Brief 017: the login page is opened in a tab of its own; what was asked for is all that is kept.
      tabs: {
        create: async (properties) => {
          tabs.push(properties);
          return { id: tabs.length };
        },
      },
    },
    fetch: async (url, init = {}) => {
      const request = { method: init.method ?? "GET", path: new URL(url).pathname, body: init.body === undefined ? undefined : JSON.parse(init.body) };
      requests.push(request);
      const [status, body] = respond(request);
      return reply(status, body);
    },
  };
  const before = Object.fromEntries(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const restoreGlobals = () => {
    for (const [key, descriptor] of Object.entries(before)) {
      if (descriptor) {
        Object.defineProperty(globalThis, key, descriptor);
      } else {
        delete globalThis[key];
      }
    }
  };
  try {
    // A fresh copy of the module per popup: its state is module-level, like a popup that was just opened.
    await import(`../popup.js?popup=${name}`);
  } catch (err) {
    restoreGlobals();
    throw err;
  }
  /** Let the popup's own promise chains (fetches, storage) run to their end. */
  const settle = async () => {
    for (let i = 0; i < 20; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  await settle();
  return { $: (id) => elements.get(id), storage, requests, tabs, settle, close: restoreGlobals };
}

/** A ViVid server that is up, makes a plan for any `/split`, and has the model list of a Spark with nothing downloaded yet. */
function localServer(models = {}) {
  const info = {
    configured: true,
    modelsDir: "/home/me/ComfyUI/models",
    families: [{ id: "wan2.2-ti2v-5b", label: "Wan2.2 TI2V-5B", totalBytes: 18_144_966_705, installed: false, files: [{ present: false }, { present: false }, { present: false }] }],
    download: null,
    ...models,
  };
  return ({ method, path }) => {
    if (path === "/health") {
      return [200, { ok: true, providers: ["fal", "pika", "comfy"] }];
    }
    if (path === "/split") {
      return [200, PLAN];
    }
    if (path === "/models") {
      return [200, info];
    }
    if (path === "/models/download" && method === "POST") {
      info.download = { ...DOWNLOAD, status: "done", receivedBytes: 0, totalBytes: 0 };
      info.families[0].installed = true;
      return [200, { download: info.download }];
    }
    return [404, { error: `unscripted ${method} ${path}` }];
  };
}

test("popup, fresh install: a scene plan is made with no key anywhere — nothing asks for one, nothing sends one", async (t) => {
  const popup = await openPopup("fresh", {}, localServer());
  t.after(popup.close);
  const { $ } = popup;

  // Since brief 016 a fresh install starts in 懶人 (no LLM at all — its own tests are further down);
  // this one is about the LLM path, so 智慧 is chosen first. Everything below is as it was.
  $("splitMode").value = "llm";
  await $("splitMode").fire("change");

  // The LLM fields show the local default; the key block is hidden, with the note in its place.
  assert.equal($("llmBaseUrl").value, LOCAL_LLM_BASE_URL);
  assert.equal($("llmModel").value, LOCAL_LLM_MODEL);
  assert.equal($("llmApiKey").value, "");
  assert.equal($("llmKeyField").hidden, true);
  assert.equal($("llmLocalNote").hidden, false);

  $("mainText").value = SPLIT_BODY.text;
  $("llmMature").value = "off";
  await $("makeVideo").fire("click");
  await popup.settle();

  // It went straight to the server — the settings did not open to demand a key.
  assert.equal($("settingsView").hidden, true);
  assert.equal($("settingsNotice").textContent, "");
  const split = popup.requests.filter((request) => request.path === "/split");
  assert.equal(split.length, 1);
  assert.deepEqual(split[0].body, { text: SPLIT_BODY.text, llm: { baseUrl: LOCAL_LLM_BASE_URL, model: LOCAL_LLM_MODEL }, mature: "off" });
  assert.match($("chapterStatus").textContent, /^分鏡好了/);
  assert.equal($("confirm").hidden, false);
  // Nothing was generated: a plan is only a plan until 開始生成.
  assert.equal(popup.requests.some((request) => request.path === "/batches" || request.path === "/generate"), false);
  // And no key was written to storage along the way.
  assert.equal(Object.keys(popup.storage).some((key) => /key/i.test(key)), false);
});

test("popup, 全本機模式: one click selects local video and the local LLM; the model is then loaded by pasting a link", async (t) => {
  const popup = await openPopup("local", { llmBaseUrl: CLOUD_LLM_BASE_URL, llmModel: CLOUD_LLM_MODEL, llmApiKey: LLM_KEY, apiKey: KEY }, localServer());
  t.after(popup.close);
  const { $ } = popup;

  // This install was on the cloud: both key fields show, the model block does not.
  assert.equal($("provider").value, "pika");
  assert.equal($("llmBaseUrl").value, CLOUD_LLM_BASE_URL);
  assert.equal($("llmKeyField").hidden, false);
  assert.equal($("videoKeyField").hidden, false);
  assert.equal($("localModels").hidden, true);

  await $("openSettings").fire("click");
  await $("useLocal").fire("click");
  await popup.settle();

  assert.equal($("provider").value, "comfy");
  assert.equal($("model").value, "wan2.2-ti2v-5b");
  assert.equal($("duration").value, "5");
  assert.equal($("llmBaseUrl").value, LOCAL_LLM_BASE_URL);
  assert.equal($("llmModel").value, LOCAL_LLM_MODEL);
  // No key field is left on screen: not for the video, not for the LLM.
  assert.equal($("videoKeyField").hidden, true);
  assert.equal($("llmKeyField").hidden, true);
  assert.equal($("localModels").hidden, false);
  assert.match($("localStackStatus").textContent, /不需要任何 API key/);
  // The choice is kept; the stored cloud keys are not touched (and not sent — see below).
  assert.equal(popup.storage.provider, "comfy");
  assert.equal(popup.storage.llmBaseUrl, LOCAL_LLM_BASE_URL);
  assert.equal(popup.storage.llmModel, LOCAL_LLM_MODEL);
  assert.equal(popup.storage.duration, "5");
  assert.equal(popup.storage.llmApiKey, LLM_KEY);

  // The model list came from the server: not installed yet.
  assert.equal($("modelStatus").textContent, "wan2.2-ti2v-5b：尚未安裝（缺 3 / 3 個檔案，整組約 18.1 GB）");
  assert.equal($("hfCancel").hidden, true);

  // Paste a link, press 下載: the link goes to the server as typed, and the status follows the server's answer.
  $("hfLink").value = "https://huggingface.co/Wan-AI/Wan2.2-TI2V-5B";
  await $("hfDownload").fire("click");
  await popup.settle();
  const download = popup.requests.filter((request) => request.path === "/models/download");
  assert.deepEqual(download, [{ method: "POST", path: "/models/download", body: { url: "https://huggingface.co/Wan-AI/Wan2.2-TI2V-5B" } }]);
  assert.equal($("hfProgress").textContent, "模型已經在這台機器上，沒有重新下載");
  assert.equal($("modelStatus").textContent, "wan2.2-ti2v-5b：已安裝，可以使用");
  assert.equal($("hfDownload").disabled, false);

  // Back in the main view, the plan is made keyless: the stored OpenRouter key stays home.
  await $("closeSettings").fire("click");
  $("mainText").value = SPLIT_BODY.text;
  await $("makeVideo").fire("click");
  await popup.settle();
  const split = popup.requests.filter((request) => request.path === "/split");
  assert.equal(split.length, 1);
  assert.deepEqual(split[0].body.llm, { baseUrl: LOCAL_LLM_BASE_URL, model: LOCAL_LLM_MODEL });
  for (const request of popup.requests) {
    assert.equal(JSON.stringify(request).includes(LLM_KEY), false);
    assert.equal(JSON.stringify(request).includes(KEY), false);
  }
});

test("popup, an install from before the local default: a stored LLM key keeps it on OpenRouter, and a cloud LLM still demands its key", async (t) => {
  // Before brief 014 the base URL and model were stored only when edited: this install has just its key.
  const legacy = await openPopup("legacy", { llmApiKey: LLM_KEY }, localServer());
  t.after(legacy.close);
  assert.equal(legacy.$("llmBaseUrl").value, CLOUD_LLM_BASE_URL);
  assert.equal(legacy.$("llmModel").value, CLOUD_LLM_MODEL);
  assert.equal(legacy.$("llmKeyField").hidden, false);
  // …and that is now written down, so clearing the key later does not move it to another LLM.
  assert.equal(legacy.storage.llmBaseUrl, CLOUD_LLM_BASE_URL);
  assert.equal(legacy.storage.llmModel, CLOUD_LLM_MODEL);
  legacy.$("mainText").value = SPLIT_BODY.text;
  await legacy.$("makeVideo").fire("click");
  await legacy.settle();
  assert.deepEqual(legacy.requests.find((request) => request.path === "/split")?.body.llm, SPLIT_BODY.llm);
  legacy.close();

  // A cloud base URL without a key: the settings open on the key field, and nothing is sent.
  const keyless = await openPopup("keyless", { llmBaseUrl: CLOUD_LLM_BASE_URL }, localServer());
  t.after(keyless.close);
  keyless.$("mainText").value = SPLIT_BODY.text;
  await keyless.$("makeVideo").fire("click");
  await keyless.settle();
  assert.equal(keyless.requests.some((request) => request.path === "/split"), false);
  assert.equal(keyless.$("settingsView").hidden, false);
  assert.match(keyless.$("settingsNotice").textContent, /需要 API key/);
  assert.equal(keyless.$("llmKeyField").hidden, false);

  // Typing a local base URL instead makes the key field go away, and the plan goes through.
  keyless.$("llmBaseUrl").value = "http://localhost:11434/v1";
  await keyless.$("llmBaseUrl").fire("input");
  assert.equal(keyless.$("llmKeyField").hidden, true);
  await keyless.$("closeSettings").fire("click");
  await keyless.$("makeVideo").fire("click");
  await keyless.settle();
  assert.deepEqual(keyless.requests.find((request) => request.path === "/split")?.body.llm, {
    baseUrl: "http://localhost:11434/v1",
    model: CLOUD_LLM_MODEL, // the model field still holds what was shown; only the URL was changed
  });
});

// ---- Found in review before the first commit -------------------------------------------------------

test("an emptied Base URL means the same thing now and on the next open — never \"local\" on screen and the cloud on the wire", async (t) => {
  // With an LLM key stored, an install without a base URL is a cloud install (llmDefaults). The
  // request and the settings follow that same rule while the field is empty.
  assert.deepEqual(buildLlm(LLM_KEY, "", ""), { apiKey: LLM_KEY, baseUrl: CLOUD_LLM_BASE_URL, model: CLOUD_LLM_MODEL });
  assert.deepEqual(buildLlm(LLM_KEY, "   ", "my/model"), { apiKey: LLM_KEY, baseUrl: CLOUD_LLM_BASE_URL, model: "my/model" });
  for (const [key, base, model] of [[LLM_KEY, "", ""], ["", "", ""], [LLM_KEY, "", "m"], ["", " ", "m"]]) {
    const defaults = llmDefaults({ llmApiKey: key, llmBaseUrl: base, llmModel: model });
    const { apiKey: _apiKey, ...sent } = buildLlm(key, base, model);
    assert.deepEqual(sent, defaults, JSON.stringify([key, base, model]));
  }

  const popup = await openPopup("emptied", { llmBaseUrl: CLOUD_LLM_BASE_URL, llmModel: CLOUD_LLM_MODEL, llmApiKey: LLM_KEY }, localServer());
  t.after(popup.close);
  const { $ } = popup;
  await $("openSettings").fire("click");
  $("llmBaseUrl").value = "";
  await $("llmBaseUrl").fire("input");
  await $("llmBaseUrl").fire("change");
  await popup.settle();
  // The popup does not claim the text stays on this machine: the key field is still there.
  assert.equal($("llmKeyField").hidden, false);
  assert.equal($("llmLocalNote").hidden, true);

  await $("closeSettings").fire("click");
  $("mainText").value = SPLIT_BODY.text;
  await $("makeVideo").fire("click");
  await popup.settle();
  const sentNow = popup.requests.find((request) => request.path === "/split")?.body.llm;
  assert.deepEqual(sentNow, { apiKey: LLM_KEY, baseUrl: CLOUD_LLM_BASE_URL, model: CLOUD_LLM_MODEL });
  popup.close();

  // The next open, from what that session left in storage: the same LLM, shown the same way.
  const reopened = await openPopup("emptied-reopened", popup.storage, localServer());
  t.after(reopened.close);
  assert.equal(reopened.$("llmBaseUrl").value, CLOUD_LLM_BASE_URL);
  assert.equal(reopened.$("llmKeyField").hidden, false);
  reopened.$("mainText").value = SPLIT_BODY.text;
  await reopened.$("makeVideo").fire("click");
  await reopened.settle();
  assert.deepEqual(reopened.requests.find((request) => request.path === "/split")?.body.llm, sentNow);
  reopened.close();

  // Without a stored key the empty field is the local default, on screen and on the wire.
  const keyless = await openPopup("emptied-keyless", { llmBaseUrl: "http://localhost:8080/v1", llmModel: "m" }, localServer());
  t.after(keyless.close);
  keyless.$("llmBaseUrl").value = "";
  await keyless.$("llmBaseUrl").fire("input");
  assert.equal(keyless.$("llmKeyField").hidden, true);
  assert.equal(keyless.$("llmLocalNote").hidden, false);
  keyless.$("mainText").value = SPLIT_BODY.text;
  await keyless.$("makeVideo").fire("click");
  await keyless.settle();
  assert.deepEqual(keyless.requests.find((request) => request.path === "/split")?.body.llm, { baseUrl: LOCAL_LLM_BASE_URL, model: "m" });
});

// ---- Higgsfield API provider: BYOK, Wan 3.0 text-to-video (brief 015) -------------------------------

import {
  HIGGSFIELD,
  HIGGSFIELD_COST_NOTE,
  HIGGSFIELD_LIMITS as POPUP_HIGGSFIELD_LIMITS,
  costNote,
  isHiggsfieldKey,
  keyFieldFor,
} from "../api.js";
// The adapter's own numbers and rule, to keep the popup's copies honest.
import {
  HIGGSFIELD_DEFAULTS,
  HIGGSFIELD_LIMITS,
  HIGGSFIELD_MODEL,
  parseHiggsfieldCredential,
} from "../../../packages/providers/src/higgsfield.ts";

// Not real: made up for these tests.
const HF_CREDENTIAL = "hf-test-key-id-0001:hf-test-SECRET-not-a-real-one-9f3c";
const HF_FIELDS = { model: "alibaba/wan-3.0/text-to-video", prompt: "a cat walks in", duration: "5", resolution: "480p" };
const API_JS_SOURCE = readFileSync(new URL("../api.js", import.meta.url), "utf8");

test("higgsfield is a cloud provider with one model and a credential field of its own; the default provider is still pika", () => {
  assert.equal(HIGGSFIELD, "higgsfield");
  assert.deepEqual(MODELS.higgsfield, [HIGGSFIELD_MODEL]);
  assert.deepEqual(MODELS.higgsfield, ["alibaba/wan-3.0/text-to-video"]);
  assert.equal(DEFAULT_PROVIDER, "pika");
  assert.equal(isLocal("higgsfield"), false);
  assert.deepEqual(LOCAL_PROVIDERS, ["comfy"]);

  // Its credential is a setting of its own; the six legacy keys keep their names and their order.
  assert.equal(keyFieldFor("higgsfield"), "higgsfieldKey");
  assert.equal(keyFieldFor("pika"), "apiKey");
  assert.equal(keyFieldFor("fal"), "apiKey");
  assert.equal(keyFieldFor("comfy"), "");
  assert.ok(SETTINGS_FIELDS.includes("higgsfieldKey"));
  assert.ok(PERSISTED.includes("higgsfieldKey"));
  assert.deepEqual(PERSISTED.slice(0, 6), LEGACY_FIELDS);

  // The limits are the adapter's; the popup starts a clip at the adapter's default length.
  assert.equal(POPUP_HIGGSFIELD_LIMITS.minDurationSec, HIGGSFIELD_LIMITS.minDurationSec);
  assert.equal(POPUP_HIGGSFIELD_LIMITS.maxDurationSec, HIGGSFIELD_LIMITS.maxDurationSec);
  assert.deepEqual(POPUP_HIGGSFIELD_LIMITS.resolutions, [...HIGGSFIELD_LIMITS.resolutions]);
  assert.equal(POPUP_HIGGSFIELD_LIMITS.defaultDurationSec, HIGGSFIELD_DEFAULTS.durationSec);
  assert.deepEqual([POPUP_HIGGSFIELD_LIMITS.minDurationSec, POPUP_HIGGSFIELD_LIMITS.maxDurationSec, POPUP_HIGGSFIELD_LIMITS.defaultDurationSec], [2, 30, 5]);

  // No price is estimated and none is made up: the popup says where the bill is.
  assert.equal(HIGGSFIELD_COST_NOTE, "費用以 Higgsfield 帳單為準");
  assert.equal(costNote("higgsfield"), "費用以 Higgsfield 帳單為準");
  for (const provider of ["pika", "fal", "comfy", "", undefined]) {
    assert.equal(costNote(provider), "", String(provider));
  }
  for (const resolution of ["480p", "720p", "1080p"]) {
    assert.equal(estimateCost(scenesOf(3), "higgsfield", 5, resolution), undefined);
  }
  assert.equal(estimateTime(scenesOf(3), "higgsfield", 5), undefined);
});

test("isHiggsfieldKey: the popup and the adapter agree on what a keyId:secret is", () => {
  const samples = [
    HF_CREDENTIAL,
    `  ${HF_CREDENTIAL}  `,
    "id:secret",
    "id:sec:ret",
    "a:b",
    "",
    "   ",
    "no-colon-at-all",
    ":secret-without-an-id",
    "id-without-a-secret:",
    ":",
    "id: secret",
    "i d:secret",
    "id:sec ret",
    "id:secret\r\nX-Injected: 1",
    "id:金鑰",
    "識別:secret",
    undefined,
    null,
  ];
  for (const sample of samples) {
    let adapterAccepts = true;
    try {
      parseHiggsfieldCredential(sample);
    } catch {
      adapterAccepts = false;
    }
    assert.equal(isHiggsfieldKey(sample), adapterAccepts, JSON.stringify(sample));
  }
  assert.equal(isHiggsfieldKey(HF_CREDENTIAL), true);
  assert.equal(isHiggsfieldKey("no-colon-at-all"), false);
});

test("buildGenerateBody for higgsfield: the credential goes out as apiKey; a malformed one, and anything outside Wan 3.0's limits, stops here", () => {
  assert.deepEqual(buildGenerateBody("higgsfield", `  ${HF_CREDENTIAL} `, HF_FIELDS), {
    provider: "higgsfield",
    apiKey: HF_CREDENTIAL,
    request: { model: "alibaba/wan-3.0/text-to-video", prompt: "a cat walks in", durationSec: 5, resolution: "480p" },
  });
  // Every resolution of the select, and both ends of the duration.
  for (const resolution of ["480p", "720p", "1080p"]) {
    assert.equal(buildGenerateBody("higgsfield", HF_CREDENTIAL, { ...HF_FIELDS, resolution }).request.resolution, resolution);
  }
  assert.equal(buildGenerateBody("higgsfield", HF_CREDENTIAL, { ...HF_FIELDS, duration: "2" }).request.durationSec, 2);
  assert.equal(buildGenerateBody("higgsfield", HF_CREDENTIAL, { ...HF_FIELDS, duration: 30 }).request.durationSec, 30);
  // An emptied duration or resolution is left out: the adapter's defaults apply (5 s, 480p).
  assert.deepEqual(buildGenerateBody("higgsfield", HF_CREDENTIAL, { ...HF_FIELDS, duration: "", resolution: "" }).request, {
    model: "alibaba/wan-3.0/text-to-video",
    prompt: "a cat walks in",
  });

  assert.throws(() => buildGenerateBody("higgsfield", "", HF_FIELDS), /API key is required/);
  for (const malformed of ["hf-test-SECRET-not-a-real-one-9f3c", ":hf-test-SECRET-not-a-real-one-9f3c", "hf-test-key-id-0001:", "hf-test-key-id-0001: hf-test-SECRET-x", KEY]) {
    assert.throws(
      () => buildGenerateBody("higgsfield", malformed, HF_FIELDS),
      (err) => {
        assert.match(err.message, /^Higgsfield 憑證格式不對：應為 keyId:secret/);
        // The message says what is wrong without repeating what was typed.
        assert.equal(err.message.includes("SECRET"), false);
        assert.equal(err.message.includes(malformed), false);
        return true;
      },
      malformed,
    );
  }
  for (const duration of ["1", "1.9", "30.5", "31", "600"]) {
    assert.throws(() => buildGenerateBody("higgsfield", HF_CREDENTIAL, { ...HF_FIELDS, duration }), /每段秒數必須在 2 到 30 秒之間/, duration);
  }
  assert.throws(() => buildGenerateBody("higgsfield", HF_CREDENTIAL, { ...HF_FIELDS, duration: "0" }), /duration must be a positive number/);
  assert.throws(() => buildGenerateBody("higgsfield", HF_CREDENTIAL, { ...HF_FIELDS, resolution: "4k" }), /解析度只有 480p、720p、1080p/);
  assert.throws(() => buildGenerateBody("higgsfield", HF_CREDENTIAL, { ...HF_FIELDS, model: "pika/pika-2.5/text-to-video" }), /Higgsfield 只支援 alibaba\/wan-3\.0\/text-to-video/);
  assert.throws(() => buildGenerateBody("higgsfield", HF_CREDENTIAL, { ...HF_FIELDS, prompt: " " }), /請輸入本文或補充說明/);

  // The other providers are not held to any of this: same key rule, same fields as before.
  assert.deepEqual(buildGenerateBody("pika", KEY, { ...FIELDS, duration: "45", resolution: "4k" }).request, {
    model: FIELDS.model,
    prompt: FIELDS.prompt,
    durationSec: 45,
    resolution: "4k",
  });
  // And a Higgsfield credential never rides along to the local machine.
  const local = buildGenerateBody("comfy", HF_CREDENTIAL, { model: "wan2.2-ti2v-5b", prompt: "a cat walks in", duration: "5", resolution: "480p" });
  assert.deepEqual(local, { provider: "comfy", request: { model: "wan2.2-ti2v-5b", prompt: "a cat walks in", durationSec: 5 } });
  assert.equal(JSON.stringify(local).includes("SECRET"), false);
});

test("pollUntilDone: a provider that reports no cost is not waited on for one (maxCostPolls: 0)", async () => {
  const fetchImpl = fakeFetch([job("running"), job("succeeded", { provider: "higgsfield" })]);
  const done = await pollUntilDone(BASE, "job-1", fetchImpl, { intervalMs: 0, maxCostPolls: 0 });
  assert.equal(done.status, "succeeded");
  assert.equal(done.costUsd, undefined);
  assert.equal(fetchImpl.calls.length, 2, "it stopped at the first success: no extra polls");
});

test("the settings offer Higgsfield（Wan 3.0）: one credential field, the limits and whose bill it is — and the browser never calls Higgsfield", () => {
  // One more option in the same select; pika is still the one selected.
  const options = [...POPUP_HTML.slice(POPUP_HTML.indexOf('<select id="provider">')).split("</select>")[0].matchAll(/<option value="([^"]*)"( selected)?>([^<]*)<\/option>/g)];
  assert.deepEqual(
    options.map(([, value, selected, label]) => [value, Boolean(selected), label]),
    [["fal", false, "fal"], ["pika", true, "pika"], ["comfy", false, "本機（ComfyUI）"], ["higgsfield", false, "Higgsfield（Wan 3.0）"]],
  );

  // The credential is one password field in one block, inside the video-key block (which a local provider hides whole).
  const videoKey = POPUP_HTML.match(/<div id="videoKeyField">([\s\S]*?)\n  <\/div>/);
  const block = POPUP_HTML.match(/<div id="higgsfieldKeyField" hidden>([\s\S]*?)\n    <\/div>/);
  assert.ok(videoKey && block, "the credential field is one block");
  assert.ok(videoKey[1].includes('<div id="higgsfieldKeyField" hidden>'));
  assert.ok(videoKey[1].includes('<div id="sharedKeyField">'));
  for (const id of ["higgsfieldKey", "higgsfieldKeySaved", "higgsfieldKeyClear", "higgsfieldNote"]) {
    assert.ok(block[1].includes(`id="${id}"`), id);
    assert.equal(POPUP_HTML.split(`id="${id}"`).length - 1, 1, id);
  }
  assert.equal(block[1].split("<input").length - 1, 1, "a single field: keyId:secret in one string");
  assert.match(block[1], /<label for="higgsfieldKey">[^<]*keyId:secret[^<]*<\/label>/);
  assert.match(block[1], /<input id="higgsfieldKey" type="password" autocomplete="off"/);
  // The note: the limits, where the credential goes, and whose bill it is.
  const note = block[1].match(/<div id="higgsfieldNote" class="note">([^<]*)<\/div>/)?.[1] ?? "";
  for (const part of ["Wan 3.0", "keyId:secret", "2–30 秒", "480p／720p／1080p", "費用以 Higgsfield 帳單為準", "瀏覽器不會直接呼叫 Higgsfield"]) {
    assert.ok(note.includes(part), part);
  }
  // Resolution stays a choice of the three.
  const resolutions = [...POPUP_HTML.slice(POPUP_HTML.indexOf('<select id="resolution">')).split("</select>")[0].matchAll(/<option value="([^"]*)"/g)];
  assert.deepEqual(resolutions.map(([, value]) => value), ["480p", "720p", "1080p"]);

  // The wiring: its own field instead of the shared one; the local notes hidden; the note in place of a price.
  assert.match(POPUP_JS, /\$\("sharedKeyField"\)\.hidden = higgsfield;/);
  assert.match(POPUP_JS, /\$\("higgsfieldKeyField"\)\.hidden = !higgsfield;/);
  assert.equal(POPUP_JS.split('requireKey("higgsfieldKey", NEED_HIGGSFIELD_KEY)').length - 1, 2, "asked for in both paths: single clip and batch");
  assert.match(POPUP_JS, /costNote\(provider\) \|\| "費用依模型而定"/);
  // The secret is only ever sent to the ViVid server: neither the popup nor the manifest knows Higgsfield's host.
  for (const source of [POPUP_JS, API_JS_SOURCE, POPUP_HTML, JSON.stringify(MANIFEST)]) {
    assert.equal(/higgsfield\.ai/i.test(source), false);
  }
  assert.deepEqual(MANIFEST.host_permissions, ["http://127.0.0.1/*", "http://localhost/*"]);
});

/** A ViVid server for the popup: `localServer()`, plus `/generate` and `/batches` answered by `extra`. */
function serverWith(extra) {
  const base = localServer();
  return (request) => extra(request) ?? base(request);
}

test("popup, choosing Higgsfield: the credential field appears, the local notes go, and the credential is what /generate and /batches get", async (t) => {
  const moderated = "rejected by Higgsfield's content moderation (nsfw) — not billed";
  const popup = await openPopup(
    "higgsfield",
    { apiKey: KEY }, // a pika key from before: it must stay home
    serverWith(({ method, path, body }) => {
      if (method === "POST" && path === "/generate") {
        return [201, { id: "job-h", provider: "higgsfield", status: "failed", error: moderated }];
      }
      if (method === "POST" && path === "/batches") {
        return [201, { id: "batch-h", scenes: body.scenes.map((_, i) => ({ id: `s${i + 1}`, status: "failed", error: moderated })) }];
      }
      return undefined;
    }),
  );
  t.after(popup.close);
  const { $ } = popup;

  // As installed: pika, the shared key field, nothing of Higgsfield on screen.
  assert.equal($("provider").value, "pika");
  assert.equal($("videoKeyField").hidden, false);
  assert.equal($("sharedKeyField").hidden, false);
  assert.equal($("higgsfieldKeyField").hidden, true);
  assert.equal($("llmLocalNote").hidden, false, "a fresh install has the local LLM, and says so");
  assert.equal($("duration").value, "3");

  await $("openSettings").fire("click");
  $("provider").value = "higgsfield";
  await $("provider").fire("input");
  await $("provider").fire("change");
  await popup.settle();

  // One credential field, in the place of the shared key.
  assert.equal($("videoKeyField").hidden, false);
  assert.equal($("sharedKeyField").hidden, true);
  assert.equal($("higgsfieldKeyField").hidden, false);
  // Everything about local models and the local LLM is out of sight.
  assert.equal($("localNote").hidden, true);
  assert.equal($("localModels").hidden, true);
  assert.equal($("llmLocalNote").hidden, true);
  assert.equal($("localStackStatus").hidden, true);
  assert.equal(popup.requests.some((request) => request.path === "/models"), false, "the local model list is not even asked for");
  // The one model, 5 s by default within 2–30 s, and the resolution still a choice.
  assert.equal($("model").value, "alibaba/wan-3.0/text-to-video");
  assert.equal($("duration").value, "5");
  assert.equal($("duration").min, "2");
  assert.equal($("duration").max, "30");
  assert.equal($("resolution").disabled, false);
  assert.deepEqual($("resolution").options.map((option) => option.value), ["480p", "720p", "1080p"]);
  assert.equal(popup.storage.provider, "higgsfield");
  assert.equal(popup.storage.model, "alibaba/wan-3.0/text-to-video");
  assert.equal(popup.storage.duration, "5");
  assert.equal($("higgsfieldKeySaved").textContent, "尚未設定");

  // 快速單支 without a credential: the settings open on that field, and nothing is sent.
  await $("closeSettings").fire("click");
  $("quickSingle").checked = true;
  await $("quickSingle").fire("change");
  assert.equal($("estimate").textContent, "費用以 Higgsfield 帳單為準");
  $("mainText").value = "a cat walks in";
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.equal($("settingsView").hidden, false);
  assert.match($("settingsNotice").textContent, /還沒有 Higgsfield 憑證：請把 keyId:secret 貼在這裡/);
  assert.equal(popup.requests.some((request) => request.path === "/generate"), false);

  // Paste it: kept under its own storage key, shown masked.
  $("higgsfieldKey").value = HF_CREDENTIAL;
  await $("higgsfieldKey").fire("input");
  assert.equal(popup.storage.higgsfieldKey, HF_CREDENTIAL);
  assert.equal($("higgsfieldKeySaved").textContent, "已儲存 ••••9f3c");
  assert.equal($("higgsfieldKeyClear").hidden, false);
  assert.equal(popup.storage.apiKey, KEY, "the shared video key is not touched");

  await $("closeSettings").fire("click");
  await $("makeVideo").fire("click");
  await popup.settle();
  const generated = popup.requests.filter((request) => request.path === "/generate");
  assert.deepEqual(generated, [{
    method: "POST",
    path: "/generate",
    body: {
      provider: "higgsfield",
      apiKey: HF_CREDENTIAL,
      request: { model: "alibaba/wan-3.0/text-to-video", prompt: "a cat walks in", durationSec: 5, resolution: "480p" },
    },
  }]);
  // A job the provider failed is shown as that, with its reason.
  assert.equal($("status").textContent, `failed：${moderated}`);

  // 整章: the confirm step shows the note in the place of a price, and the batch carries the credential.
  $("quickSingle").checked = false;
  await $("quickSingle").fire("change");
  $("resolution").value = "1080p";
  await $("resolution").fire("change");
  $("mainText").value = SPLIT_BODY.text;
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.equal($("planHeader").textContent, "2 段・費用以 Higgsfield 帳單為準");
  assert.match($("chapterStatus").textContent, /^分鏡好了：確認段數和費用說明後按「開始生成」/);
  assert.equal(popup.requests.some((request) => request.path === "/batches"), false, "a plan is only a plan until 開始生成");
  await $("startBatch").fire("click");
  await popup.settle();
  const batches = popup.requests.filter((request) => request.path === "/batches");
  assert.deepEqual(batches, [{
    method: "POST",
    path: "/batches",
    body: {
      provider: "higgsfield",
      apiKey: HF_CREDENTIAL,
      model: "alibaba/wan-3.0/text-to-video",
      scenes: PLAN.scenes.map(({ prompt }) => ({ prompt, durationSec: 5, resolution: "1080p" })),
    },
  }]);

  // The credential went to /generate and /batches only; the pika key went nowhere.
  for (const request of popup.requests) {
    const carries = JSON.stringify(request).includes("hf-test-SECRET");
    assert.equal(carries, request.path === "/generate" || request.path === "/batches", `${request.method} ${request.path}`);
    assert.equal(JSON.stringify(request).includes(KEY), false, `${request.method} ${request.path}`);
  }

  // A malformed credential is caught in the popup: an error on screen, nothing sent.
  $("higgsfieldKey").value = "hf-test-SECRET-with-no-key-id";
  await $("higgsfieldKey").fire("input");
  const before = popup.requests.length;
  await $("startBatch").fire("click");
  await popup.settle();
  assert.equal(popup.requests.length, before);
  assert.match($("chapterStatus").textContent, /^錯誤：Higgsfield 憑證格式不對：應為 keyId:secret/);
  assert.equal($("chapterStatus").textContent.includes("SECRET"), false);

  // 清除 removes it from the field and from storage.
  await $("higgsfieldKeyClear").fire("click");
  assert.equal($("higgsfieldKey").value, "");
  assert.equal(Object.hasOwn(popup.storage, "higgsfieldKey"), false);
});

test("popup, a Higgsfield install reopened: provider, credential and clip length come back, and a finished clip shows whose bill it is", async (t) => {
  const stored = {
    provider: "higgsfield",
    model: "alibaba/wan-3.0/text-to-video",
    duration: "12",
    resolution: "720p",
    higgsfieldKey: HF_CREDENTIAL,
    singleJob: { id: "job-h", base: BASE, started: 0 },
  };
  const popup = await openPopup(
    "higgsfield-reopened",
    stored,
    serverWith(({ method, path }) =>
      method === "GET" && path === "/jobs/job-h" ? [200, { id: "job-h", provider: "higgsfield", status: "succeeded", videoUrl: "https://cdn.example.test/clip.mp4" }] : undefined,
    ),
  );
  t.after(popup.close);
  const { $ } = popup;

  assert.equal($("provider").value, "higgsfield");
  assert.equal($("higgsfieldKey").value, HF_CREDENTIAL);
  assert.equal($("higgsfieldKeyField").hidden, false);
  assert.equal($("sharedKeyField").hidden, true);
  assert.equal($("llmLocalNote").hidden, true);
  assert.equal($("localModels").hidden, true);
  // The length the user chose is kept: 5 s is where a new choice of Higgsfield starts, not a rule.
  assert.equal($("duration").value, "12");
  assert.equal($("resolution").value, "720p");
  // The last clip is back, and where a price would be the popup names the bill — no figure, no "未回報".
  assert.equal($("status").textContent, "上次生成的短片");
  assert.equal($("cost").textContent, "費用以 Higgsfield 帳單為準");
  // Opening the popup asked the server about that clip and its health — and sent the credential nowhere.
  for (const request of popup.requests) {
    assert.equal(JSON.stringify(request).includes("hf-test"), false, `${request.method} ${request.path}`);
  }
});

test("popup, the local path with a Higgsfield credential stored: no key of any kind is sent, for a single clip or a batch", async (t) => {
  const stored = { provider: "comfy", model: "wan2.2-ti2v-5b", duration: "5", higgsfieldKey: HF_CREDENTIAL, apiKey: KEY, quickSingle: "1", mainText: "a cat walks in" };
  const popup = await openPopup(
    "higgsfield-then-local",
    stored,
    serverWith(({ method, path, body }) => {
      if (method === "POST" && path === "/generate") {
        return [201, { id: "job-l", provider: "comfy", status: "failed", error: "ComfyUI is not running" }];
      }
      if (method === "POST" && path === "/batches") {
        return [201, { id: "batch-l", scenes: body.scenes.map((_, i) => ({ id: `s${i + 1}`, status: "failed", error: "ComfyUI is not running" })) }];
      }
      return undefined;
    }),
  );
  t.after(popup.close);
  const { $ } = popup;

  // The local provider: no credential field of either kind, the local notes back.
  assert.equal($("provider").value, "comfy");
  assert.equal($("videoKeyField").hidden, true);
  assert.equal($("localNote").hidden, false);
  assert.equal($("localModels").hidden, false);
  assert.equal($("localStackStatus").hidden, false);
  assert.equal($("llmLocalNote").hidden, false);

  await $("makeVideo").fire("click");
  await popup.settle();
  assert.equal($("settingsView").hidden, true, "no key was asked for");
  assert.deepEqual(popup.requests.filter((request) => request.path === "/generate").map((request) => request.body), [
    { provider: "comfy", request: { model: "wan2.2-ti2v-5b", prompt: "a cat walks in", durationSec: 5 } },
  ]);

  $("quickSingle").checked = false;
  await $("quickSingle").fire("change");
  $("mainText").value = SPLIT_BODY.text;
  await $("makeVideo").fire("click");
  await popup.settle();
  await $("startBatch").fire("click");
  await popup.settle();
  assert.deepEqual(popup.requests.filter((request) => request.path === "/batches").map((request) => request.body), [
    { provider: "comfy", model: "wan2.2-ti2v-5b", scenes: PLAN.scenes.map(({ prompt }) => ({ prompt, durationSec: 5 })) },
  ]);

  for (const request of popup.requests) {
    const sent = JSON.stringify(request);
    assert.equal(sent.includes("hf-test"), false, `${request.method} ${request.path}`);
    assert.equal(sent.includes(KEY), false, `${request.method} ${request.path}`);
    assert.equal(/apiKey/.test(sent), false, `${request.method} ${request.path}`);
  }
});

// ---- 懶人 mode: a scene plan with no LLM and no key (brief 016) --------------------------------------

import {
  LAZY_CHARS_PER_SCENE,
  LAZY_PLAN_SCENES,
  SPLIT_LAZY,
  SPLIT_LLM,
  SPLIT_MODES,
  buildLazySplitBody,
  splitLazy,
  splitModeFor,
} from "../api.js";
// The server's own chunker: the popup tests below run against what `/split-lazy` really answers.
import { LAZY_CHARS_PER_SCENE as SERVER_LAZY_CHARS, LAZY_MAX_SCENES, LAZY_SHOT_SUFFIX, lazySplit } from "../../server/src/lazy-split.ts";

/** `count` paragraphs of 200 characters: no two fit one lazy scene, so the plan has one scene per paragraph. */
function chapterOf(count) {
  return Array.from({ length: count }, (_, i) => `第${i + 1}幕。` + "景".repeat(200 - `第${i + 1}幕。`.length - 1) + "。").join("\n\n");
}

/** A ViVid server whose `/split-lazy` is the real chunker and whose batches fail at once (so nothing waits). */
function lazyServer() {
  return serverWith(({ method, path, body }) => {
    if (method === "POST" && path === "/split-lazy") {
      return [200, lazySplit(body.text, { maxScenes: body.maxScenes, charsPerScene: body.charsPerScene })];
    }
    if (method === "POST" && path === "/batches") {
      return [201, { id: "batch-z", scenes: body.scenes.map((_, i) => ({ id: `s${i + 1}`, status: "failed", error: "stopped by the test" })) }];
    }
    return undefined;
  });
}

test("分鏡方式: 懶人 for a fresh install, 智慧 for an install that already stored anything — and what is stored always wins", () => {
  assert.equal(SPLIT_LAZY, "lazy");
  assert.equal(SPLIT_LLM, "llm");
  assert.deepEqual(SPLIT_MODES, ["lazy", "llm"]);
  assert.ok(SETTINGS_FIELDS.includes("splitMode"));
  assert.ok(PERSISTED.includes("splitMode"));

  // Nothing stored at all: a fresh install.
  for (const saved of [{}, undefined, null, { llmApiKey: "" }, { splitMode: "bogus" }, { splitMode: "" }]) {
    assert.equal(splitModeFor(saved), "lazy", JSON.stringify(saved));
  }
  // Anything stored: it was in use before lazy mode existed, and keeps the LLM it has.
  for (const saved of [
    { llmApiKey: LLM_KEY },
    { llmBaseUrl: LOCAL_LLM_BASE_URL },
    { apiKey: KEY },
    { higgsfieldKey: HF_CREDENTIAL },
    { serverUrl: "http://192.168.1.20:8787" },
    { mainText: "夜色很深。" },
    { chapterDraft: { scenes: [], batchId: "" } },
    { singleJob: { id: "job-1", base: BASE } },
    { splitMode: "bogus", provider: "comfy" },
  ]) {
    assert.equal(splitModeFor(saved), "llm", JSON.stringify(saved));
  }
  // The user's own choice, either way.
  assert.equal(splitModeFor({ splitMode: "lazy", llmApiKey: LLM_KEY, apiKey: KEY }), "lazy");
  assert.equal(splitModeFor({ splitMode: "llm" }), "llm");

  // The popup's numbers are the server's: a lazy plan fits one batch, and the probe for "more text" fits the server's cap.
  assert.equal(LAZY_PLAN_SCENES, 20);
  assert.ok(LAZY_PLAN_SCENES + 1 <= LAZY_MAX_SCENES);
  assert.equal(LAZY_CHARS_PER_SCENE, SERVER_LAZY_CHARS);
  assert.ok(POPUP_HTML.includes(`每段約 ${LAZY_CHARS_PER_SCENE} 字的分鏡（一次最多 ${LAZY_PLAN_SCENES} 段`));
});

test("buildLazySplitBody: the text and a scene count, nothing else — there is no place for an LLM key in it", () => {
  const body = buildLazySplitBody(SPLIT_BODY.text);
  assert.deepEqual(body, { text: SPLIT_BODY.text, maxScenes: 21 });
  // The text goes as typed: its paragraphs are what the server cuts along.
  assert.equal(buildLazySplitBody("  第一段。\n\n第二段。\n").text, "  第一段。\n\n第二段。\n");
  for (const empty of ["", "   \n\t", undefined, null]) {
    assert.throws(() => buildLazySplitBody(empty), { message: "請先抓取或貼上文字" });
  }
  // It takes one argument: whatever LLM settings exist cannot reach it.
  assert.equal(buildLazySplitBody.length, 1);
  assert.equal(/apiKey|llm|key/i.test(JSON.stringify(buildLazySplitBody(SPLIT_BODY.text)).replace(SPLIT_BODY.text, "")), false);
});

test("splitLazy posts to /split-lazy and returns the plan, held to 20 scenes — saying so when the text went on", async () => {
  const plan = lazySplit(chapterOf(3), { maxScenes: 21 });
  const fetchImpl = fakeFetch([reply(200, plan)]);
  const body = buildLazySplitBody(chapterOf(3));

  assert.deepEqual(await splitLazy(`${BASE}/`, body, fetchImpl), { style: "", scenes: plan.scenes, truncated: false });

  assert.equal(fetchImpl.calls.length, 1);
  const { url, init } = fetchImpl.calls[0];
  assert.equal(url, `${BASE}/split-lazy`);
  assert.equal(init.method, "POST");
  assert.equal(init.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(init.body), body);
  assert.equal(/authorization/i.test(JSON.stringify(init.headers)), false);

  // Exactly 20 scenes: the whole text is in the plan.
  const exact = lazySplit(chapterOf(20), { maxScenes: 21 });
  assert.equal(exact.scenes.length, 20);
  assert.deepEqual(await splitLazy(BASE, buildLazySplitBody(chapterOf(20)), fakeFetch([reply(200, exact)])), { style: "", scenes: exact.scenes, truncated: false });
  // A 21st scene came back: there was more text than 20 scenes hold. It is dropped, and reported.
  const more = lazySplit(chapterOf(30), { maxScenes: 21 });
  assert.equal(more.scenes.length, 21);
  assert.deepEqual(await splitLazy(BASE, buildLazySplitBody(chapterOf(30)), fakeFetch([reply(200, more)])), { style: "", scenes: more.scenes.slice(0, 20), truncated: true });

  await assert.rejects(splitLazy(BASE, body, fakeFetch([reply(200, { style: "" })])), /scene plan/);
  await assertErrorsPropagate((base, fetchFn) => splitLazy(base, body, fetchFn));
});

test("the settings have a 分鏡方式 selector — 懶人（免 key）first — and everything about an LLM sits in one block it hides", () => {
  assert.match(POPUP_HTML, /<label for="splitMode">分鏡方式<\/label>\s*<select id="splitMode">/);
  const select = POPUP_HTML.slice(POPUP_HTML.indexOf('<select id="splitMode">')).split("</select>")[0];
  const options = [...select.matchAll(/<option value="([^"]*)"( selected)?>([^<]*)<\/option>/g)].map(([, value, selected, label]) => [value, Boolean(selected), label]);
  assert.deepEqual(options, [["lazy", true, "懶人（免 key）"], ["llm", false, "智慧（LLM）"]]);

  // One block for the LLM: base URL, model, presets, key, 18+ handling. Hidden as shipped, like the default it goes with.
  const block = POPUP_HTML.match(/<div id="llmFields" hidden>([\s\S]*?)\n  <\/div>\n  <div class="note">金鑰以明文/);
  assert.ok(block, "the LLM settings are one block");
  for (const id of ["llmBaseUrl", "llmUseLocal", "llmUseCloud", "llmModel", "llmLocalNote", "llmKeyField", "llmApiKey", "llmApiKeySaved", "llmApiKeyClear", "llmMature"]) {
    assert.ok(block[1].includes(`id="${id}"`), id);
  }
  // The selector itself is outside it, and outside the 進階 fold: it is the first thing to decide.
  assert.equal(block[1].includes('id="splitMode"'), false);
  assert.equal(block[1].includes('id="lazyNote"'), false);
  const fold = POPUP_HTML.match(/<details id="settingsAdvanced">([\s\S]*?)<\/details>/);
  assert.equal(fold[1].includes('id="splitMode"'), false);
  // The video provider is not part of it: Higgsfield, pika, fal and the local one are chosen as before.
  assert.equal(block[1].includes('id="provider"'), false);
  assert.equal(block[1].includes('id="videoKeyField"'), false);

  // What lazy mode is, said plainly: no key, text as written, and what a provider's moderation may do with 18+ text.
  assert.match(POPUP_HTML, /<div id="lazyNote" class="note">[^<]*不需要 key[^<]*不改寫[^<]*18\+[^<]*內容審核可能拒絕[^<]*不計費[^<]*不會替你改寫[^<]*<\/div>/);

  assert.match(POPUP_JS, /\$\("llmFields"\)\.hidden = lazy;/);
  assert.match(POPUP_JS, /\$\("lazyNote"\)\.hidden = !lazy;/);
  // In makePlan the lazy branch comes first and reads no LLM field at all.
  const branch = POPUP_JS.match(/if \(isLazy\(\)\) \{([\s\S]*?)\n  \} else \{/);
  assert.ok(branch, "makePlan branches on 分鏡方式");
  assert.match(branch[1], /splitLazy\(serverUrl\(\), buildLazySplitBody\(text\)\)/);
  assert.equal(/\$\("llm|llmConfig|buildLlm|splitText/.test(branch[1]), false);
});

test("popup, fresh install: 懶人 is the default — 製作影片 makes a plan with no LLM key field on screen, no /split, and the plan goes to Higgsfield as it is", async (t) => {
  const popup = await openPopup("lazy-fresh", {}, lazyServer());
  t.after(popup.close);
  const { $ } = popup;

  assert.equal($("splitMode").value, "lazy");
  assert.equal(popup.storage.splitMode, "lazy", "written down, so storing something else later does not flip it");
  // Nothing about an LLM is on screen — in the main view or in the settings.
  assert.equal($("llmKeyField").hidden, true);
  assert.equal($("llmFields").hidden, true);
  assert.equal($("llmLocalNote").hidden, true);
  assert.equal($("lazyNote").hidden, false);
  await $("openSettings").fire("click");
  assert.equal($("llmKeyField").hidden, true);
  assert.equal($("llmFields").hidden, true);
  await $("closeSettings").fire("click");
  assert.match($("estimate").textContent, /^產生分鏡不會呼叫任何 LLM，也不花錢；/);

  const text = chapterOf(3);
  $("mainText").value = text;
  await $("makeVideo").fire("click");
  await popup.settle();

  // Straight to the server: the settings did not open to ask for anything.
  assert.equal($("settingsView").hidden, true);
  assert.equal($("settingsNotice").textContent, "");
  assert.deepEqual(popup.requests.filter((request) => request.path.startsWith("/split")), [
    { method: "POST", path: "/split-lazy", body: { text, maxScenes: 21 } },
  ]);
  const plan = lazySplit(text);
  assert.equal(plan.scenes.length, 3);
  assert.equal($("planHeader").textContent, "3 段・預估 ≈$0.09");
  assert.equal($("chapterStatus").textContent, "分鏡好了：確認段數和預估費用後按「開始生成」。要改內容可以展開「分鏡」。");
  assert.equal($("confirm").hidden, false);
  assert.equal(popup.requests.some((request) => request.path === "/batches" || request.path === "/generate"), false, "a plan is only a plan until 開始生成");
  assert.equal(Object.keys(popup.storage).some((key) => /key/i.test(key)), false, "no key was written along the way");
  // The plan is kept like any other: prompts as the server made them, in the source language.
  assert.deepEqual(popup.storage.chapterDraft.scenes.map((scene) => scene.prompt), plan.scenes.map((scene) => scene.prompt));
  assert.ok(plan.scenes[0].prompt.startsWith("第1幕。景景"));
  assert.ok(plan.scenes[0].prompt.endsWith(LAZY_SHOT_SUFFIX));

  // The provider is chosen as before; here Higgsfield, with its own credential.
  await $("openSettings").fire("click");
  $("provider").value = "higgsfield";
  await $("provider").fire("input");
  await $("provider").fire("change");
  $("higgsfieldKey").value = HF_CREDENTIAL;
  await $("higgsfieldKey").fire("input");
  assert.equal($("llmKeyField").hidden, true, "choosing a provider does not bring the LLM key back");
  await $("closeSettings").fire("click");
  assert.equal($("planHeader").textContent, "3 段・費用以 Higgsfield 帳單為準");
  await $("startBatch").fire("click");
  await popup.settle();
  assert.deepEqual(popup.requests.filter((request) => request.path === "/batches"), [{
    method: "POST",
    path: "/batches",
    body: {
      provider: "higgsfield",
      apiKey: HF_CREDENTIAL,
      model: "alibaba/wan-3.0/text-to-video",
      scenes: plan.scenes.map(({ prompt }) => ({ prompt, durationSec: 5, resolution: "480p" })),
    },
  }]);
  // No LLM was ever asked, and nothing that looks like an LLM setting went anywhere.
  assert.equal(popup.requests.some((request) => request.path === "/split"), false);
  for (const request of popup.requests) {
    assert.equal(/"llm"|llmApiKey|openrouter|11434/.test(JSON.stringify(request)), false, `${request.method} ${request.path}`);
  }
});

test("popup, an install with a cloud LLM key: it stays on 智慧 until switched; in 懶人 the key field is gone and the key never leaves — not to /split, not to /split-lazy", async (t) => {
  const stored = { llmBaseUrl: CLOUD_LLM_BASE_URL, llmModel: CLOUD_LLM_MODEL, llmApiKey: LLM_KEY, apiKey: KEY };
  const popup = await openPopup("lazy-switch", stored, lazyServer());
  t.after(popup.close);
  const { $ } = popup;

  // As it was: the LLM setup is kept, key field and all.
  assert.equal($("splitMode").value, "llm");
  assert.equal(popup.storage.splitMode, "llm");
  assert.equal($("llmFields").hidden, false);
  assert.equal($("llmKeyField").hidden, false);
  assert.equal($("lazyNote").hidden, true);
  assert.match($("estimate").textContent, /^產生分鏡只會呼叫文字 LLM；/);

  // The user switches.
  await $("openSettings").fire("click");
  $("splitMode").value = "lazy";
  await $("splitMode").fire("change");
  assert.equal(popup.storage.splitMode, "lazy");
  assert.equal($("llmKeyField").hidden, true);
  assert.equal($("llmFields").hidden, true);
  assert.equal($("lazyNote").hidden, false);
  // The stored LLM setup is not thrown away: switching back finds it.
  assert.equal(popup.storage.llmApiKey, LLM_KEY);
  assert.equal(popup.storage.llmBaseUrl, CLOUD_LLM_BASE_URL);
  await $("closeSettings").fire("click");
  assert.match($("estimate").textContent, /^產生分鏡不會呼叫任何 LLM/);

  const text = chapterOf(2);
  $("mainText").value = text;
  await $("makeVideo").fire("click");
  await popup.settle();
  await $("startBatch").fire("click");
  await popup.settle();

  assert.deepEqual(popup.requests.filter((request) => request.path.startsWith("/split")), [
    { method: "POST", path: "/split-lazy", body: { text, maxScenes: 21 } },
  ]);
  assert.equal(popup.requests.filter((request) => request.path === "/batches").length, 1);
  for (const request of popup.requests) {
    assert.equal(JSON.stringify(request).includes(LLM_KEY), false, `${request.method} ${request.path}`);
    // The video key goes where it always went — the batch — and nowhere else.
    assert.equal(JSON.stringify(request).includes(KEY), request.path === "/batches", `${request.method} ${request.path}`);
  }
  popup.close();

  // The next open, from what that session stored: still 懶人, still no key field, still no /split.
  const reopened = await openPopup("lazy-switch-reopened", popup.storage, lazyServer());
  t.after(reopened.close);
  assert.equal(reopened.$("splitMode").value, "lazy");
  assert.equal(reopened.$("llmKeyField").hidden, true);
  assert.equal(reopened.$("llmFields").hidden, true);
  reopened.$("mainText").value = text;
  await reopened.$("makeVideo").fire("click");
  await reopened.settle();
  assert.equal(reopened.requests.some((request) => request.path === "/split"), false);
  assert.equal(reopened.requests.filter((request) => request.path === "/split-lazy").length, 1);
  for (const request of reopened.requests) {
    assert.equal(JSON.stringify(request).includes(LLM_KEY), false, `${request.method} ${request.path}`);
  }

  // Back to 智慧: the LLM setup is where it was left, and only now does the key travel — to /split.
  reopened.$("splitMode").value = "llm";
  await reopened.$("splitMode").fire("change");
  assert.equal(reopened.storage.splitMode, "llm");
  assert.equal(reopened.$("llmKeyField").hidden, false);
  await reopened.$("makeVideo").fire("click");
  await reopened.settle();
  assert.deepEqual(reopened.requests.filter((request) => request.path === "/split").map((request) => request.body.llm), [SPLIT_BODY.llm]);
});

test("popup, 懶人 with a long text: the plan stops at 20 scenes — one batch — and says that the rest is in no scene", async (t) => {
  const popup = await openPopup("lazy-long", { splitMode: "lazy", apiKey: KEY }, lazyServer());
  t.after(popup.close);
  const { $ } = popup;
  assert.equal($("splitMode").value, "lazy");

  $("mainText").value = chapterOf(30);
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.equal($("planHeader").textContent, "20 段・預估 ≈$0.60");
  assert.equal(
    $("chapterStatus").textContent,
    "分鏡好了：確認段數和預估費用後按「開始生成」。要改內容可以展開「分鏡」。懶人模式一次最多 20 段：文字比較長，後面的部分沒有排進分鏡（可以分次貼上）。",
  );
  assert.equal(popup.storage.chapterDraft.scenes.length, 20);
  assert.ok(popup.storage.chapterDraft.scenes[19].prompt.startsWith("第20幕。"));

  await $("startBatch").fire("click");
  await popup.settle();
  const [batch] = popup.requests.filter((request) => request.path === "/batches");
  assert.equal(batch.body.scenes.length, 20);

  // A text that fits says nothing of the kind.
  $("mainText").value = chapterOf(20);
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.equal($("planHeader").textContent, "20 段・預估 ≈$0.60");
  assert.equal($("chapterStatus").textContent, "分鏡好了：確認段數和預估費用後按「開始生成」。要改內容可以展開「分鏡」。");
});

test("popup, 懶人 asks for no LLM key even when the stored LLM would need one; 全本機模式 switches to 智慧, as it says", async (t) => {
  // A cloud base URL and no key: on the LLM path this opens the settings on the key field (see above).
  const popup = await openPopup("lazy-keyless", { splitMode: "lazy", llmBaseUrl: CLOUD_LLM_BASE_URL }, lazyServer());
  t.after(popup.close);
  const { $ } = popup;
  $("mainText").value = chapterOf(2);
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.equal($("settingsView").hidden, true);
  assert.equal($("settingsNotice").textContent, "");
  assert.equal($("llmKeyField").hidden, true);
  assert.equal(popup.requests.filter((request) => request.path === "/split-lazy").length, 1);
  assert.equal(popup.requests.some((request) => request.path === "/split"), false);
  // An empty text is an error on screen, not a request.
  const before = popup.requests.length;
  $("mainText").value = "  \n ";
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.equal(popup.requests.length, before);
  assert.equal($("chapterStatus").textContent, "錯誤：請先抓取或貼上文字");

  // 全本機模式 promises scene plans from the local LLM: it takes the popup out of 懶人, and keeps that.
  await $("openSettings").fire("click");
  await $("useLocal").fire("click");
  await popup.settle();
  assert.equal($("splitMode").value, "llm");
  assert.equal(popup.storage.splitMode, "llm");
  assert.equal($("llmFields").hidden, false);
  assert.equal($("lazyNote").hidden, true);
  assert.equal($("llmKeyField").hidden, true, "the local LLM has no key either");
  await $("closeSettings").fire("click");
  $("mainText").value = SPLIT_BODY.text;
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.deepEqual(popup.requests.filter((request) => request.path === "/split").map((request) => request.body.llm), [{ baseUrl: LOCAL_LLM_BASE_URL, model: LOCAL_LLM_MODEL }]);
});

// ---- Higgsfield account login (brief 017): the server holds the tokens ---------------------------------

import { AUTH_POLL_MS, AUTH_WAIT_MS, authStatus, describeAccount, loginRedirectProblem, logout, startLogin } from "../api.js";
import { HIGGSFIELD_CLIENT_ID, HIGGSFIELD_REDIRECT_URI } from "../../server/src/oauth.ts";

/** An authorization URL as the server makes it — on a made-up host: the popup opens what it is given. */
const LOGIN_URL = `https://auth.example/oauth/authorize?response_type=code&client_id=${encodeURIComponent(HIGGSFIELD_CLIENT_ID)}&redirect_uri=${encodeURIComponent(HIGGSFIELD_REDIRECT_URI)}&state=state-1&code_challenge=abc&code_challenge_method=S256`;

test("startLogin, authStatus and logout talk to /auth/* — and nothing but https is ever taken as a login URL", async () => {
  const started = fakeFetch([reply(200, { url: LOGIN_URL, state: "state-1" })]);
  assert.deepEqual(await startLogin(`${BASE}/`, started), { url: LOGIN_URL, state: "state-1" });
  assert.equal(started.calls[0].url, `${BASE}/auth/start`);
  assert.equal(started.calls[0].init?.method ?? "GET", "GET");
  assert.equal(started.calls[0].init?.body, undefined);
  // What a tab would be opened on is held to https: no script, no file, no plain http, no half an answer.
  for (const answer of [
    { url: "javascript:alert(1)", state: "s" },
    { url: "http://auth.example/oauth/authorize", state: "s" },
    { url: "chrome://settings", state: "s" },
    { url: "file:///etc/passwd", state: "s" },
    { url: "not a url", state: "s" },
    { state: "s" },
    { url: LOGIN_URL },
    { url: LOGIN_URL, state: "" },
  ]) {
    await assert.rejects(startLogin(BASE, fakeFetch([reply(200, answer)])), /server did not return a login URL/, JSON.stringify(answer));
  }
  await assert.rejects(startLogin(BASE, fakeFetch([reply(502, { error: "could not reach Higgsfield's OAuth metadata (the request failed)" })])), /could not reach Higgsfield's OAuth metadata/);

  const status = fakeFetch([reply(200, { authenticated: false })]);
  assert.deepEqual(await authStatus(BASE, status), { authenticated: false });
  assert.equal(status.calls[0].url, `${BASE}/auth/status`);
  assert.deepEqual(await authStatus(BASE, fakeFetch([reply(200, { authenticated: true, expiresAt: "2026-12-29T11:00:00.000Z" })])), {
    authenticated: true,
    expiresAt: "2026-12-29T11:00:00.000Z",
  });
  // Only those two fields are passed on: whatever else a server might send stays out of the popup.
  assert.deepEqual(await authStatus(BASE, fakeFetch([reply(200, { authenticated: true, expiresAt: 5, accessToken: "at-SECRET", refresh_token: "rt-SECRET" })])), { authenticated: true });
  assert.deepEqual(await authStatus(BASE, fakeFetch([reply(200, { authenticated: "yes", expiresAt: "2026-12-29T11:00:00.000Z" })])), { authenticated: false });

  const out = fakeFetch([reply(200, { ok: true, revoked: true })]);
  assert.deepEqual(await logout(BASE, out), { ok: true, revoked: true });
  assert.equal(out.calls[0].url, `${BASE}/auth/logout`);
  assert.equal(out.calls[0].init.method, "POST");
  assert.equal(out.calls[0].init.body, undefined);
  assert.deepEqual(await logout(BASE, fakeFetch([reply(200, { ok: true, revoked: false })])), { ok: true, revoked: false });
  await assertErrorsPropagate(startLogin);
  await assertErrorsPropagate(authStatus);
  await assertErrorsPropagate(logout);
});

test("loginRedirectProblem: a login can only finish on the server its redirect comes back to — this machine, port 8787", () => {
  for (const server of ["http://127.0.0.1:8787", "http://127.0.0.1:8787/", " http://localhost:8787 "]) {
    assert.equal(loginRedirectProblem(server, LOGIN_URL), "", server);
  }
  for (const server of ["http://127.0.0.1:9000", "http://192.168.1.50:8787", "http://spark.local:8787", "https://127.0.0.1:8787"]) {
    const problem = loginRedirectProblem(server, LOGIN_URL);
    assert.match(problem, /^帳號登入完成後，瀏覽器會回到 http:\/\/127\.0\.0\.1:8787，但目前的 Server URL 是 /, server);
    assert.ok(problem.includes(new URL(server).origin), server);
  }
  // A redirect that is not on this machine is never "the same server", whatever the Server URL says.
  const elsewhere = LOGIN_URL.replace(encodeURIComponent(HIGGSFIELD_REDIRECT_URI), encodeURIComponent("http://192.168.1.50:8787/oauth/callback"));
  assert.notEqual(loginRedirectProblem("http://192.168.1.50:8787", elsewhere), "");
  // Nothing to compare: the server knows its own redirect.
  assert.equal(loginRedirectProblem("http://127.0.0.1:9000", "https://auth.example/oauth/authorize"), "");
  assert.equal(loginRedirectProblem("", LOGIN_URL), "");
});

test("describeAccount: 已登入 with how long the current token lasts, or 尚未登入 — and never anything of the token", () => {
  const now = Date.parse("2026-12-29T10:00:00Z");
  assert.equal(describeAccount({ authenticated: false }, now), "尚未登入");
  assert.equal(describeAccount(undefined, now), "尚未登入");
  assert.equal(describeAccount({ authenticated: true, expiresAt: "2026-12-29T10:58:00Z" }, now), "已登入（目前的 token 約 58 分鐘後到期）");
  assert.equal(describeAccount({ authenticated: true }, now), "已登入");
  assert.equal(describeAccount({ authenticated: true, expiresAt: "2026-12-29T09:00:00Z" }, now), "已登入");
  assert.equal(describeAccount({ authenticated: true, expiresAt: "soon" }, now), "已登入");
  assert.equal(AUTH_POLL_MS, 2000);
  assert.equal(AUTH_WAIT_MS, 10 * 60 * 1000, "as long as the server keeps a login's state");
});

test("the settings have a Higgsfield 帳號 block — 狀態, 用 Higgsfield 登入, 登出 — next to the API credential, which stays", () => {
  const block = POPUP_HTML.match(/<div id="higgsfieldAccount">([\s\S]*?)\n  <\/div>/);
  assert.ok(block, "the account is one block of the settings view");
  assert.ok(POPUP_HTML.indexOf('<div id="settingsView" hidden>') < POPUP_HTML.indexOf('<div id="higgsfieldAccount">'));
  for (const id of ["accountStatus", "accountLogin", "accountLogout", "accountNote"]) {
    assert.ok(block[1].includes(`id="${id}"`), id);
    assert.equal(POPUP_HTML.split(`id="${id}"`).length - 1, 1, id);
  }
  assert.match(block[1], /<div class="label">Higgsfield 帳號<\/div>/);
  assert.match(block[1], /<button id="accountLogin" type="button">用 Higgsfield 登入<\/button>/);
  assert.match(block[1], /<button id="accountLogout" type="button" hidden>登出<\/button>/);
  // Nothing is typed here: no field, least of all one for a secret.
  assert.equal(/<input|<textarea|<select|type="password"/.test(block[1]), false);
  // The note: where the login is kept, that a restart ends it, and that generation still uses a key.
  const note = block[1].match(/<div id="accountNote" class="note">([^<]*)<\/div>/)?.[1] ?? "";
  for (const part of ["新分頁", "記憶體", "不會進到瀏覽器", "不會寫進磁碟", "重新啟動後要重新登入", "http://127.0.0.1:8787", "還不會用來生成影片", "keyId:secret"]) {
    assert.ok(note.includes(part), part);
  }

  // The fallback is where it was: the API credential field, one password input, inside the video-key block.
  assert.equal(block[1].includes('id="higgsfieldKey"'), false);
  assert.match(POPUP_HTML, /<input id="higgsfieldKey" type="password" autocomplete="off"/);
  assert.equal(POPUP_HTML.split('type="password"').length - 1, 3);
  assert.equal(POPUP_HTML.split("<section").length - 1, 2);
  assert.equal(POPUP_HTML.split('class="card"').length - 1, 2);
  // Nothing of the login is a setting: no storage key for it, so nothing of it is ever written to chrome.storage.
  for (const key of PERSISTED) {
    assert.equal(/account|auth|token|login|state/i.test(key), false, key);
  }

  // The wiring: one place opens a tab, with the URL the server gave; the popup knows no authorization host of its own.
  assert.equal(POPUP_JS.split("chrome.tabs.create(").length - 1, 1);
  assert.match(POPUP_JS, /await chrome\.tabs\.create\(\{ url \}\);/);
  assert.match(POPUP_JS, /\$\("accountLogin"\)\.addEventListener\("click", loginAccount\);/);
  assert.match(POPUP_JS, /\$\("accountLogout"\)\.addEventListener\("click", logoutAccount\);/);
  for (const source of [POPUP_JS, API_JS_SOURCE, POPUP_HTML, JSON.stringify(MANIFEST)]) {
    assert.equal(/higgsfield\.ai|_clerk|oauth-authorization-server|github\.io/i.test(source), false);
    assert.equal(/access_token|refresh_token|code_verifier|client_secret/i.test(source), false);
  }
  // Opening a tab needs no new permission, and none was added.
  assert.deepEqual(MANIFEST.permissions, ["storage", "activeTab", "scripting"]);
  assert.deepEqual(MANIFEST.host_permissions, ["http://127.0.0.1/*", "http://localhost/*"]);
  // The default provider is what it was.
  assert.equal(DEFAULT_PROVIDER, "pika");
  assert.match(POPUP_HTML, /<option value="pika" selected>pika<\/option>/);
});

/** Timers the test fires by hand: the popup's 2 s look-again never has to be waited for. */
function handTimers() {
  const pending = new Map();
  let next = 1;
  return {
    pending,
    globals: {
      setTimeout: (run, ms) => {
        pending.set(next, { run, ms });
        return next++;
      },
      clearTimeout: (id) => void pending.delete(id),
    },
    /** Run the one timer that is waiting. */
    async fire() {
      assert.equal(pending.size, 1, "exactly one timer is waiting");
      const [[id, timer]] = pending;
      pending.delete(id);
      await timer.run();
    },
  };
}

/** A ViVid server with the account routes: `account` is what it holds, and a test changes it as a login would. */
function accountServer(account, extra = () => undefined) {
  const base = localServer();
  return (request) => {
    const { method, path } = request;
    if (method === "GET" && path === "/auth/status") {
      return [200, account.authenticated ? { authenticated: true, expiresAt: account.expiresAt } : { authenticated: false }];
    }
    if (method === "GET" && path === "/auth/start") {
      return account.startError ? [502, { error: account.startError }] : [200, { url: account.loginUrl ?? LOGIN_URL, state: "state-1" }];
    }
    if (method === "POST" && path === "/auth/logout") {
      account.authenticated = false;
      return [200, { ok: true, revoked: account.revoked !== false }];
    }
    return extra(request) ?? base(request);
  };
}

const paths = (popup, prefix) => popup.requests.filter((request) => request.path.startsWith(prefix)).map((request) => `${request.method} ${request.path}`);

test("popup, Higgsfield 帳號: 登入 opens the server's URL in a new tab, the status is polled until 已登入, 登出 clears it — and nothing of it is stored", async (t) => {
  const timers = handTimers();
  const account = { authenticated: false, expiresAt: new Date(Date.now() + 58 * 60 * 1000 + 5000).toISOString() };
  const popup = await openPopup("account", {}, accountServer(account), timers.globals);
  t.after(popup.close);
  const { $ } = popup;

  // Nothing is asked about the account until the settings are opened.
  assert.deepEqual(paths(popup, "/auth"), []);
  await $("openSettings").fire("click");
  await popup.settle();
  assert.deepEqual(paths(popup, "/auth"), ["GET /auth/status"]);
  assert.equal($("accountStatus").textContent, "尚未登入");
  assert.equal($("accountLogin").hidden, false);
  assert.equal($("accountLogout").hidden, true);
  assert.equal(timers.pending.size, 0, "not logged in and no login under way: nothing to wait for");

  // 用 Higgsfield 登入: the URL comes from the server and is opened, as it is, in a new tab.
  await $("accountLogin").fire("click");
  await popup.settle();
  assert.deepEqual(paths(popup, "/auth"), ["GET /auth/status", "GET /auth/start"]);
  assert.deepEqual(popup.tabs, [{ url: LOGIN_URL }]);
  assert.match($("accountStatus").textContent, /^等待登入完成…/);
  assert.equal($("accountLogin").disabled, false);
  assert.deepEqual([...timers.pending.values()].map((timer) => timer.ms), [AUTH_POLL_MS]);

  // The poll: not yet — look again in 2 s; then the login lands in the server, and the next look sees it.
  await timers.fire();
  await popup.settle();
  assert.match($("accountStatus").textContent, /^等待登入完成…/);
  assert.equal($("accountLogout").hidden, true);
  assert.deepEqual([...timers.pending.values()].map((timer) => timer.ms), [AUTH_POLL_MS]);
  account.authenticated = true;
  await timers.fire();
  await popup.settle();
  assert.equal($("accountStatus").textContent, "已登入（目前的 token 約 58 分鐘後到期）");
  assert.equal($("accountLogin").hidden, true);
  assert.equal($("accountLogout").hidden, false);
  assert.equal(timers.pending.size, 0, "logged in: the polling is over");
  assert.deepEqual(paths(popup, "/auth"), ["GET /auth/status", "GET /auth/start", "GET /auth/status", "GET /auth/status"]);
  assert.equal(popup.tabs.length, 1, "one click, one tab");

  // Closed and opened again, the settings ask the server: the login lives there, not in the popup.
  await $("closeSettings").fire("click");
  await $("openSettings").fire("click");
  await popup.settle();
  assert.equal($("accountStatus").textContent, "已登入（目前的 token 約 58 分鐘後到期）");
  assert.equal($("accountLogout").hidden, false);

  // 登出.
  await $("accountLogout").fire("click");
  await popup.settle();
  assert.deepEqual(paths(popup, "/auth").slice(-2), ["POST /auth/logout", "GET /auth/status"]);
  assert.equal(popup.requests.find((request) => request.path === "/auth/logout").body, undefined);
  assert.equal($("accountStatus").textContent, "尚未登入");
  assert.equal($("accountLogin").hidden, false);
  assert.equal($("accountLogout").hidden, true);
  assert.equal($("accountLogout").disabled, false);
  assert.equal(timers.pending.size, 0);

  // Nothing of the login was written to storage, and no request carried anything but a path.
  assert.equal(Object.keys(popup.storage).some((key) => /account|auth|token|login|state/i.test(key)), false, Object.keys(popup.storage).join(","));
  assert.equal(JSON.stringify(popup.storage).includes("state-1"), false);
  for (const request of popup.requests.filter((candidate) => candidate.path.startsWith("/auth"))) {
    assert.equal(request.body, undefined);
  }
  // The default provider did not move.
  assert.equal($("provider").value, "pika");
});

test("popup, Higgsfield 帳號: a login that cannot finish opens no tab — wrong port, an old server, a refused start, a URL that is not https", async (t) => {
  // The server in use is on another port: the redirect would land on nothing.
  const timers = handTimers();
  const account = { authenticated: false };
  const other = await openPopup("account-port", { serverUrl: "http://127.0.0.1:9000" }, accountServer(account), timers.globals);
  await other.$("openSettings").fire("click");
  await other.$("accountLogin").fire("click");
  await other.settle();
  assert.deepEqual(other.tabs, []);
  assert.match(other.$("accountStatus").textContent, /^帳號登入完成後，瀏覽器會回到 http:\/\/127\.0\.0\.1:8787，但目前的 Server URL 是 http:\/\/127\.0\.0\.1:9000/);
  assert.equal(timers.pending.size, 0, "nothing to wait for");
  other.close();

  // The server could not start a login: its reason is shown.
  account.startError = "could not reach Higgsfield's OAuth metadata (the request failed)";
  const refused = await openPopup("account-refused", {}, accountServer(account), handTimers().globals);
  await refused.$("openSettings").fire("click");
  await refused.$("accountLogin").fire("click");
  await refused.settle();
  assert.deepEqual(refused.tabs, []);
  assert.equal(refused.$("accountStatus").textContent, "無法開始登入：could not reach Higgsfield's OAuth metadata (the request failed)");
  assert.equal(refused.$("accountLogin").disabled, false, "the button is free for another try");
  refused.close();

  // A URL that is not https is never opened, whatever server sent it.
  for (const loginUrl of ["javascript:alert(1)", "http://auth.example/oauth/authorize", "chrome://settings"]) {
    const odd = await openPopup(`account-odd-${loginUrl.length}`, {}, accountServer({ authenticated: false, loginUrl }), handTimers().globals);
    await odd.$("openSettings").fire("click");
    await odd.$("accountLogin").fire("click");
    await odd.settle();
    assert.deepEqual(odd.tabs, [], loginUrl);
    assert.equal(odd.$("accountStatus").textContent, "無法開始登入：server did not return a login URL");
    odd.close();
  }

  // A server from before brief 017 has no /auth routes: the settings say so, and everything else works as it did.
  const old = await openPopup("account-old", {}, localServer(), handTimers().globals);
  t.after(old.close);
  await old.$("openSettings").fire("click");
  await old.settle();
  assert.equal(old.$("accountStatus").textContent, "這個 server 還不支援帳號登入（請更新 server）");
  assert.equal(old.$("accountLogin").hidden, false);
  assert.equal(old.$("accountLogout").hidden, true);
  assert.equal(old.$("healthResult").textContent, "連線正常（providers: fal, pika, comfy）");
});

test("popup, Higgsfield 帳號: closing the settings stops the polling; Higgsfield not confirming a logout is said; a login changes nothing about generating", async (t) => {
  const timers = handTimers();
  const account = { authenticated: false, revoked: false, expiresAt: new Date(Date.now() + 30 * 60 * 1000 + 5000).toISOString() };
  const generated = [];
  const popup = await openPopup(
    "account-fallback",
    {},
    accountServer(account, (request) => {
      if (request.method === "POST" && request.path === "/generate") {
        generated.push(request.body);
        return [201, { id: "job-a", provider: "higgsfield", status: "failed", error: "stop here" }];
      }
      return undefined;
    }),
    timers.globals,
  );
  t.after(popup.close);
  const { $ } = popup;

  // A login is begun, and the settings are closed before it is finished: nobody keeps asking.
  await $("openSettings").fire("click");
  await $("accountLogin").fire("click");
  await popup.settle();
  assert.equal(timers.pending.size, 1);
  await $("closeSettings").fire("click");
  await popup.settle();
  assert.equal(timers.pending.size, 0);
  const asked = paths(popup, "/auth/status").length;
  // Meanwhile the login landed. Opening the settings again shows it.
  account.authenticated = true;
  await $("openSettings").fire("click");
  await popup.settle();
  assert.equal(paths(popup, "/auth/status").length, asked + 1);
  assert.equal($("accountStatus").textContent, "已登入（目前的 token 約 30 分鐘後到期）");

  // Logged in, Higgsfield chosen, no API credential: generating still asks for the credential — the login is not used for it yet.
  $("provider").value = "higgsfield";
  await $("provider").fire("change");
  assert.equal($("higgsfieldKeyField").hidden, false, "the API credential field is there, as before");
  await $("closeSettings").fire("click");
  $("quickSingle").checked = true;
  await $("quickSingle").fire("change");
  $("mainText").value = "a cat walks in";
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.equal($("settingsView").hidden, false, "the settings opened on the credential field");
  assert.match($("settingsNotice").textContent, /^還沒有 Higgsfield 憑證/);
  assert.deepEqual(generated, []);
  // With the credential typed in, it is what /generate gets — exactly as without a login.
  $("higgsfieldKey").value = "hf-key-id:hf-test-SECRET";
  await $("higgsfieldKey").fire("input");
  await $("closeSettings").fire("click");
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.equal(generated.length, 1);
  assert.equal(generated[0].provider, "higgsfield");
  assert.equal(generated[0].apiKey, "hf-key-id:hf-test-SECRET");
  for (const request of popup.requests.filter((candidate) => candidate.path.startsWith("/auth"))) {
    assert.equal(JSON.stringify(request).includes("hf-test-SECRET"), false, "the API credential is not sent to the account routes");
  }

  // 登出 when Higgsfield does not confirm the revocation: forgotten here, and the user is told what is left to do.
  await $("openSettings").fire("click");
  await popup.settle();
  await $("accountLogout").fire("click");
  await popup.settle();
  assert.match($("accountStatus").textContent, /^已登出：這台 server 已經清除登入資料，但 Higgsfield 沒有確認撤銷/);
  assert.equal($("accountLogin").hidden, false);
  assert.equal($("accountLogout").hidden, true);
});
