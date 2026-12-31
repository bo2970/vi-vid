import assert from "node:assert/strict";
import test from "node:test";

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

// Hermetic by construction: nothing in this file may reach a network. For the whole file `fetch`
// is one that refuses and keeps a note; the clients under test are handed a fake, and a popup
// under test gets its own stand-in for as long as it is open (`openPopup`). The last test of
// the file checks the notes.
const USED_THE_REAL_FETCH = [];
globalThis.fetch = (input) => {
  USED_THE_REAL_FETCH.push(String(input?.url ?? input));
  return Promise.reject(new Error("a test tried to use the real fetch"));
};

import {
  DEFAULT_PROVIDER,
  DRAFT_FIELDS,
  HIGGSFIELD_MODEL,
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
  usableSettings,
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
// A key of the kind pika and fal took: what an install from before brief 018 may still hold.
const KEY = "sk-test-not-a-real-key";
// Not real: made up for these tests.
const HF_CREDENTIAL = "hf-test-key-id-0001:hf-test-SECRET-not-a-real-one-9f3c";
/** The one model the popup asks for. */
const WAN = "alibaba/wan-3.0/text-to-video";
const FIELDS = { prompt: "a cat walks in", duration: "5", resolution: "480p" };
// Brief 023: the popup measures a clip's length from its prompt — one second per 48 characters, within 2–30 s
// (`durationForChars`, held to literal numbers by its own tests at the end of this file). "a cat walks in" is
// 14 characters: 2 s, the shortest clip there is.
import { createStoryboardHost, durationForChars } from "../api.js";
/** The seconds the popup gives the clip of `prompt`. */
const secondsOf = (prompt) => durationForChars(prompt.length);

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
 * A canned answer whose body is bytes (brief 030: the merged film): what of `Response` the client
 * reads of one — the status, the content type, and the body as a `Blob`, which arrives a moment
 * later, as a body read from a socket does.
 */
function bytesReply(status, bytes, type = "video/mp4") {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => (name.toLowerCase() === "content-type" ? type : null) },
    async json() {
      throw new SyntaxError("no JSON body");
    },
    async blob() {
      await new Promise((resolve) => setImmediate(resolve));
      return new Blob([bytes], { type });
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
  const body = buildGenerateBody(`  ${HF_CREDENTIAL}  `, { ...FIELDS, prompt: " a cat walks in " });
  assert.deepEqual(body, {
    provider: "higgsfield",
    apiKey: HF_CREDENTIAL,
    request: { model: WAN, prompt: "a cat walks in", durationSec: 5, resolution: "480p" },
  });
  // A numeric duration (not just the input's string) maps the same way.
  assert.equal(buildGenerateBody(HF_CREDENTIAL, { ...FIELDS, duration: 7 }).request.durationSec, 7);
});

test("buildGenerateBody omits an empty duration and resolution", () => {
  const body = buildGenerateBody(HF_CREDENTIAL, { prompt: "rain", duration: "", resolution: "  " });
  assert.deepEqual(body.request, { model: WAN, prompt: "rain" });
  assert.deepEqual(buildGenerateBody(HF_CREDENTIAL, { prompt: "rain" }).request, { model: WAN, prompt: "rain" });
});

test("buildGenerateBody always sends provider \"higgsfield\" and its one model: no argument and no field names another", () => {
  // Two arguments: the credential and the fields. There is no provider to pass.
  assert.equal(buildGenerateBody.length, 2);
  assert.equal(WAN, HIGGSFIELD_MODEL);
  // Whatever the fields carry — a provider or a model left over from an older popup — the request is Higgsfield's.
  const leftovers = [
    {},
    { provider: "comfy" },
    { provider: "comfy", model: "wan2.2-ti2v-5b" },
    { provider: "pika", model: "pika/pika-h3-flex/text-to-video" },
    { provider: "fal", model: "fal-ai/kling-video/v3/pro/text-to-video" },
    { model: "" },
    { model: " " },
    { provider: undefined, model: undefined },
  ];
  for (const extra of leftovers) {
    const body = buildGenerateBody(HF_CREDENTIAL, { ...FIELDS, ...extra });
    assert.deepEqual(Object.keys(body), ["provider", "apiKey", "request"], JSON.stringify(extra));
    assert.equal(body.provider, "higgsfield", JSON.stringify(extra));
    assert.equal(body.apiKey, HF_CREDENTIAL, JSON.stringify(extra));
    assert.deepEqual(body.request, { model: WAN, prompt: "a cat walks in", durationSec: 5, resolution: "480p" }, JSON.stringify(extra));
    assert.equal(/pika|fal|comfy|wan2\.2/.test(JSON.stringify(body)), false, JSON.stringify(extra));
  }
  // The call of before brief 018 — a provider first — builds nothing: the name lands where the
  // credential goes and is refused as one. No provider's name makes a body, known or not.
  for (const provider of ["comfy", "pika", "fal", "higgsfield", "sora", "toString"]) {
    assert.throws(() => buildGenerateBody(provider, HF_CREDENTIAL, FIELDS), /^Error: Higgsfield 憑證格式不對/, provider);
    assert.throws(() => buildGenerateBody(provider, FIELDS), /^Error: Higgsfield 憑證格式不對/, provider);
  }
  assert.throws(() => buildGenerateBody(undefined, HF_CREDENTIAL, FIELDS), /API key is required/);
});

test("buildGenerateBody rejects a missing key or prompt", () => {
  assert.throws(() => buildGenerateBody("   ", FIELDS), /API key is required/);
  assert.throws(() => buildGenerateBody(undefined, FIELDS), /API key is required/);
  assert.throws(() => buildGenerateBody(HF_CREDENTIAL, { ...FIELDS, prompt: "\n\t" }), /請輸入本文或補充說明/);
  assert.throws(() => buildGenerateBody(HF_CREDENTIAL, undefined), /請輸入本文或補充說明/);
  // The model is not a field any more: an empty one is not an error, it is not read (see the test above).
  assert.equal(buildGenerateBody(HF_CREDENTIAL, { ...FIELDS, model: " " }).request.model, WAN);
});

test("buildGenerateBody rejects a duration that is not a positive number", () => {
  for (const duration of ["abc", "0", "-2"]) {
    assert.throws(() => buildGenerateBody(HF_CREDENTIAL, { ...FIELDS, duration }), /duration must be a positive number/);
  }
});

test("generate posts JSON to /generate and returns the job", async () => {
  const fetchImpl = fakeFetch([reply(201, { id: "job-1", provider: "higgsfield", status: "queued" })]);
  const body = buildGenerateBody(HF_CREDENTIAL, FIELDS);

  const created = await generate(`${BASE}/`, body, fetchImpl);

  assert.deepEqual(created, { id: "job-1", provider: "higgsfield", status: "queued" });
  assert.equal(fetchImpl.calls.length, 1);
  const { url, init } = fetchImpl.calls[0];
  assert.equal(url, `${BASE}/generate`);
  assert.equal(init.method, "POST");
  assert.equal(init.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(init.body), body);
});

test("generate surfaces the server's error message, and rejects an answer without an id", async () => {
  const body = buildGenerateBody(HF_CREDENTIAL, FIELDS);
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

// Since brief 020 the two cards and the settings are a full page, app.html; popup.html is its
// launcher. Both load popup.js. What these tests held the popup's markup to, they hold app.html
// to; the launcher has tests of its own further down, and is held to the same bans there.
//
// Brief 027: app.html is now the Studio panel — one way to make a video, and none of the controls
// the tests below are about. Those controls are off the screen, not out of the code: popup.js
// keeps the wiring of the panel of before (`startApp`) for a document that names no page, and
// api.js keeps every rule it used. So the tests of that panel stay as they were, assertion for
// assertion, and run on the page they were written for: `LEGACY_HTML`, app.html as it was at
// v19.4 (commit e6b9a52), kept here byte for byte — `LEGACY_HTML_SHA256` is the hash of that file.
// Where a test below says "app.html", "the popup" or "the panel", it means that page. What ships —
// `PANEL_HTML`, the app.html of today — has tests of its own at the end of this file ("brief 027"),
// which hold it to having none of this.
const LEGACY_HTML_SHA256 = "df10b65824ec5d1cc8d950a478b1caf51e0cd8f698d47c3d4a629058b8ae2800";
const LEGACY_HTML = String.raw`<!doctype html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8">
<title>ViVid</title>
<style>
  body { font: 14px/1.5 system-ui, sans-serif; max-width: 760px; margin: 0 auto; padding: 16px; overflow-wrap: anywhere; }
  [hidden] { display: none !important; }
  header, .head { display: flex; align-items: center; justify-content: space-between; }
  h1 { font-size: 16px; margin: 0; }
  h2 { font-size: 14px; margin: 0 0 6px; display: flex; align-items: center; gap: 6px; }
  label, .label { display: block; margin-top: 10px; }
  input, select, textarea { display: block; width: 100%; box-sizing: border-box; font: inherit; padding: 4px; }
  textarea { min-height: 96px; resize: vertical; }
  button { font: inherit; padding: 4px 10px; }
  #openSettings { padding: 2px 8px; font-size: 16px; line-height: 1.2; }
  .card { margin-top: 10px; padding: 10px; border: 1px solid #ddd; border-radius: 8px; }
  .step { display: inline-flex; width: 20px; height: 20px; align-items: center; justify-content: center;
          border-radius: 50%; background: #222; color: #fff; font-size: 12px; }
  .row { display: flex; gap: 6px; align-items: center; margin-top: 6px; }
  .row input, .row select, .grow { flex: 1; min-width: 0; }
  .row button { white-space: nowrap; }
  .pair { display: flex; gap: 8px; }
  .pair > label, .pair > div { flex: 1; min-width: 0; }
  /* A display, not a field to type in (brief 023: the clip length follows each scene's text). */
  input[readonly] { background: #f4f4f4; color: #555; cursor: default; }
  .note { color: #666; font-size: 12px; margin-top: 4px; }
  .error { color: #b00020; }
  .bar { margin-top: 8px; padding: 6px 8px; border-radius: 6px; overflow-wrap: anywhere; }
  .bar.error { background: #fdecee; }
  .bar.warn { background: #fff4d6; color: #6b4e00; }
  .bar button { margin-left: 6px; }
  .primary { margin-top: 10px; width: 100%; padding: 6px; font-weight: 600; }
  .check { display: flex; align-items: center; gap: 6px; margin-top: 0; }
  .check input { width: auto; display: inline-block; }
  #textCount { text-align: right; margin-top: 0; }
  #notes { min-height: 48px; }
  #grabStatus, #status, #cost, #chapterStatus, #healthResult { margin-top: 6px; white-space: pre-wrap; overflow-wrap: anywhere; }
  video { display: block; margin-top: 10px; width: 100%; }
  #result a, #chapterResult a { display: inline-block; margin-top: 6px; }
  details { margin-top: 8px; }
  summary { cursor: pointer; }
  #confirm { margin-top: 10px; padding: 8px; border-radius: 6px; background: #f2f6ff; }
  #planHeader { font-weight: 600; }
  #confirm .primary { margin-top: 6px; }
  #regenerateAll { margin-top: 6px; width: 100%; padding: 6px; }
  .scene { margin-top: 10px; padding-top: 8px; border-top: 1px dashed #ddd; }
  .scene-head { display: flex; gap: 6px; align-items: baseline; justify-content: space-between; }
  .scene-title { font-weight: 600; overflow-wrap: anywhere; }
  .scene textarea { min-height: 64px; margin-top: 4px; }
  .scene-status { margin-top: 2px; white-space: pre-wrap; overflow-wrap: anywhere; }
  .scene-source { margin-top: 3px; font-size: 0.85em; opacity: 0.72; white-space: pre-wrap; overflow-wrap: anywhere; }
  .scene-status a { margin-left: 6px; }
  .saved { margin-top: 2px; min-height: 22px; }
  .saved .note { margin-top: 0; }
  .saved button { padding: 0 8px; font-size: 12px; }
  #accountStatus, #characterStatus { margin-top: 0; overflow-wrap: anywhere; }
  #creditsNote { margin-top: 2px; }
  /* The character bible of a storyboard (brief 024): read before anything is generated. */
  #styleBlock { margin-top: 10px; padding: 8px; border-radius: 6px; background: #f7f3ea; }
  #styleBlock .label { margin-top: 0; font-weight: 600; }
  #planStyle { margin-top: 2px; white-space: pre-wrap; overflow-wrap: anywhere; }
  #characterFile { width: auto; flex: 1; }
  /* The characters of a storyboard and their reference images (brief 025): made on request, shown small. */
  #castBlock { margin-top: 10px; padding: 8px; border-radius: 6px; background: #eef5ee; }
  #castBlock .label { margin-top: 0; font-weight: 600; }
  .cast { display: flex; gap: 8px; align-items: flex-start; margin-top: 6px; }
  .cast > div { flex: 1; min-width: 0; }
  .cast img { flex: none; height: 72px; max-width: 96px; border-radius: 4px; object-fit: cover; }
  .cast-name { font-weight: 600; }
  .cast .note { margin-top: 0; }
  #makeCast { margin-top: 8px; }
  #castStatus { white-space: pre-wrap; overflow-wrap: anywhere; }
  /* The side panel (brief 022): about 400 px wide, as tall as the window. One column, nothing
     wider than the panel, a text area with room to read in, and buttons that wrap, not run off. */
  @media (max-width: 480px) {
    body { max-width: none; padding: 10px; }
    .card { padding: 8px; }
    .row { flex-wrap: wrap; }
    .row input, .row select, .grow { flex: 1 1 120px; }
    .row button { flex: 0 0 auto; }
    .pair { flex-direction: column; gap: 0; }
    .scene-head { flex-wrap: wrap; }
    #mainText { min-height: 180px; }
    button { min-height: 28px; }
    input, select, textarea, video { max-width: 100%; }
  }
</style>
</head>
<body>
<header>
  <h1>ViVid</h1>
  <button id="openSettings" type="button" title="設定" aria-label="設定">⚙</button>
</header>

<div id="mainView">
  <div id="serverDown" class="bar error" hidden>
    <span id="serverDownText"></span>
    <button id="serverDownSettings" type="button">開啟設定</button>
  </div>
  <div id="serverHost" class="bar warn" hidden></div>

  <section class="card">
    <h2><span class="step">1</span>抓出文本</h2>
    <textarea id="mainText" spellcheck="false" placeholder="按「抓取全章」，或直接貼上文字"></textarea>
    <div class="row">
      <button id="grabFull" type="button">抓取全章</button>
      <button id="grab" type="button">抓取頁面文字</button>
      <span id="textCount" class="note grow">0 字</span>
    </div>
    <div class="note">抓取全章：最多 50000 字；抓取頁面文字：前 2000 字。頁面上有選取文字時，只抓選取的部分。抓的是這個面板旁邊、目前顯示的那個分頁：換了頁面或章節，直接再按一次抓取。第一次抓取某個網站時，Chrome 會問是否允許 ViVid 讀取那個網站。</div>
    <div id="grabStatus"></div>
  </section>

  <section class="card">
    <h2><span class="step">2</span>製作影片</h2>
    <label class="check"><input id="quickSingle" type="checkbox"> 快速單支</label>
    <div id="modeNote" class="note"></div>
    <details id="videoAdvanced">
      <summary>進階</summary>
      <label for="notes">補充說明</label>
      <textarea id="notes"></textarea>
      <div class="note">可選：風格、角色特徵、重點…。只用在「快速單支」；整章的分鏡不會用到。</div>
    </details>
    <div id="estimate" class="note"></div>
    <button id="makeVideo" type="button" class="primary">製作影片</button>

    <div id="singleArea" hidden>
      <div id="status"></div>
      <div id="cost"></div>
      <div id="result"></div>
    </div>
    <div id="chapterArea">
      <div id="styleBlock" hidden>
        <div class="label">角色設定（每鏡會重複這些描述）</div>
        <div id="planStyle"></div>
        <div class="note">LLM 從全文整理出來的整體畫風和每個角色的外觀。生成前請先看過；要改某一段的描述，展開下面的「分鏡」直接改那一段的 prompt。</div>
      </div>
      <div id="castBlock" hidden>
        <div class="label">角色圖（可選）</div>
        <div id="castList"></div>
        <button id="makeCast" type="button">產生角色圖</button>
        <div id="castStatus" class="note"></div>
        <div class="note">按下後，Higgsfield 會替每個角色產生一張參考圖：這會花登入帳號的 Higgsfield credits（張數就是按鈕上的數字；費用以 Higgsfield 帳單為準，ViVid 不會替你加購）。需要先在設定登入 Higgsfield。產生後，生成影片時角色出現的段落會帶上他的圖，讓各段的臉保持一致；沒有出現在任何一段的角色不會產生圖。不產生也可以直接按「開始生成」：各段仍然只靠 prompt 裡的文字描述角色。圖只由 server 記在記憶體裡，登出或 server 重新啟動後要重新產生；縮圖直接從 Higgsfield 給的圖片網址載入。</div>
      </div>
      <div id="confirm" hidden>
        <div id="planHeader"></div>
        <div id="creditsNote" class="note"></div>
        <button id="startBatch" type="button" class="primary">開始生成</button>
        <button id="regenerateAll" type="button" hidden>全部重生</button>
        <div id="regenerateAllNote" class="note" hidden>只重送失敗的段落，成功的片段不動。被 ip_detected（偵測到受保護的角色或作品）擋下的 prompt，原樣重送通常會再被擋：請先展開「分鏡」改寫那一段，再按「全部重生」。ViVid 不會替你改寫。</div>
      </div>
      <details id="planDetails" hidden>
        <summary>分鏡（可編輯）</summary>
        <div id="plan"></div>
      </details>
      <div id="chapterStatus"></div>
      <div id="chapterResult"></div>
    </div>
  </section>
</div>

<div id="settingsView" hidden>
  <div class="head">
    <h2>設定</h2>
    <button id="closeSettings" type="button">完成</button>
  </div>
  <div id="settingsNotice" class="bar error" hidden></div>

  <label for="serverUrl">Server URL</label>
  <div class="row">
    <input id="serverUrl" type="url" autocomplete="off" spellcheck="false" value="http://127.0.0.1:8787">
    <button id="checkHealth" type="button">檢查連線</button>
  </div>
  <div id="healthResult"></div>

  <div id="higgsfieldAccount">
    <div class="label">Higgsfield 帳號</div>
    <div class="row">
      <span id="accountStatus" class="note grow">尚未檢查</span>
      <button id="accountLogin" type="button">用 Higgsfield 登入</button>
      <button id="accountLogout" type="button" hidden>登出</button>
    </div>
    <div id="accountNote" class="note">登入會在新分頁開啟 Higgsfield 的授權頁；完成後回到這裡，狀態會變成「已登入」。已登入時，按「製作影片」就直接用這個帳號生成，不需要 API 憑證：沒有指定模型時，模型由 Higgsfield 自動選擇（解析度設定不適用），整章的分鏡會一次送出（每次最多 12 段），費用以 Higgsfield 帳單為準。登入資料（token）只放在 Server URL 那台 server 的記憶體裡：不會進到瀏覽器，也不會寫進磁碟，server 重新啟動後要重新登入。只支援和瀏覽器同一台機器上的 server（http://127.0.0.1:8787）。</div>
  </div>

  <div id="higgsfieldTools">
    <label for="higgsfieldModel">模型（用帳號生成時）</label>
    <select id="higgsfieldModel">
      <option value="auto" selected>auto（由 Higgsfield 自動選擇）</option>
    </select>
    <div id="higgsfieldModelNote" class="note">登入後，開啟設定時會載入這個帳號可以用的影片模型。</div>
    <div class="label">角色參考圖（可選，用帳號生成時）</div>
    <div class="row">
      <input id="characterFile" type="file" accept="image/*">
      <button id="characterRemove" type="button" hidden>移除</button>
    </div>
    <div id="characterStatus" class="note">尚未上傳</div>
    <label class="check"><input id="useCharacter" type="checkbox"> 生成時使用角色參考圖</label>
    <div class="note">只能上傳一張圖片（image/*，最多 10 MB）。圖片經由 Server URL 那台 server 交給 Higgsfield；server 只在記憶體裡記住 Higgsfield 回傳的媒體代號，不把圖片寫進磁碟，登出或 server 重新啟動後要重新上傳。模型和角色參考圖只在已登入時使用；用 API 憑證生成時不適用。</div>
  </div>

  <div id="higgsfieldKeyField">
    <label for="higgsfieldKey">Higgsfield API 憑證（keyId:secret，沒有登入時使用）</label>
    <input id="higgsfieldKey" type="password" autocomplete="off" spellcheck="false" placeholder="KEY_ID:KEY_SECRET">
    <div class="row saved">
      <span id="higgsfieldKeySaved" class="note grow"></span>
      <button id="higgsfieldKeyClear" type="button" hidden>清除</button>
    </div>
    <div id="higgsfieldNote" class="note">備用：已登入 Higgsfield 帳號時不需要填，填了也不會使用（要改用憑證，請先登出）。Higgsfield（Wan 3.0 文字轉影片）：把 key id 和 key secret 用冒號接成一個字串貼上（keyId:secret）。憑證只由 Server URL 那台 server 送給 Higgsfield，瀏覽器不會直接呼叫 Higgsfield。每段 2–30 秒，解析度 480p／720p／1080p。費用以 Higgsfield 帳單為準。</div>
  </div>

  <div id="engineBlock">
    <label for="splitEngine">分鏡引擎</label>
    <select id="splitEngine">
      <option value="webgpu" selected>瀏覽器 WebGPU（推薦、免安裝）</option>
      <option value="local">本機 LLM（進階）</option>
    </select>
    <div id="engineNote" class="note">瀏覽器 WebGPU：整章的分鏡由 ViVid 在瀏覽器裡執行的小模型（Qwen2.5 1.5B）來寫，不用安裝任何東西、不需要 key，也不經過 server 上的 LLM。第一次按「製作影片」時會從網路下載約 1 GB 的模型，存進瀏覽器的快取，之後不用再下載；下載和載入的進度會顯示在「製作影片」下面，載入完成之前模型還不能用。需要支援 WebGPU 的瀏覽器和顯示卡；文字越長，需要的顯示卡記憶體越多，太長的文字這個模型讀不完。這個模型很小，分鏡和角色設定的品質比不上 7B 的本機模型：生成前請看過角色設定和各段的 prompt，不合適就直接改。不能用 WebGPU、模型載入失敗或回覆不能用時，會直接顯示錯誤，不會改用別的方式切段；那時可以在這裡改選「本機 LLM（進階）」，用下面「分鏡：本機 LLM」的設定。</div>
  </div>

  <div id="llmBlock">
    <div class="label">分鏡：本機 LLM</div>
    <label for="llmBaseUrl">Base URL</label>
    <input id="llmBaseUrl" type="url" autocomplete="off" spellcheck="false" value="http://127.0.0.1:11434/v1">
    <label for="llmModel">Model</label>
    <input id="llmModel" type="text" autocomplete="off" spellcheck="false" value="qwen2.5:7b-instruct">
    <div id="llmNote" class="note">上面的分鏡引擎選「本機 LLM（進階）」時，整章的分鏡由這個 LLM 來寫：它先讀完全文、整理出角色設定（整體畫風和每個角色的外觀），再替每一段寫一個畫面 prompt，並在每一段重複同一個角色的描述，讓各段的人物保持一致。段數由 LLM 決定（3–12 段）。LLM 必須在這台機器上（和 ViVid server 同一台）：Base URL 只接受 http://127.0.0.1 或 http://localhost，不需要 key，也不會送出任何 key。Model 填這個 LLM server 認得的代號，而且模型要先下載好、正在執行（例如 Ollama：先 ollama pull 那個模型，並讓 Ollama 保持開著）；第一次載入可能要幾分鐘。連不上、逾時或回覆不能用時，會直接顯示錯誤，不會改用別的方式切段。</div>
    <div id="matureNote" class="note">18+ 內容：LLM 會把性、裸露和血腥暴力的段落改成含蓄的畫面或略過，不照原文描寫。即使如此，Higgsfield 的內容審核仍可能拒絕某一段（被拒絕的片段不計費）；那一段可以展開「分鏡」改寫後再重生。</div>
  </div>
  <div class="note">Higgsfield 憑證以明文存在這個瀏覽器（chrome.storage.local），而且沒有登入時每次生成都會送到上面的 Server URL。畫面上遮住只是不讓旁人看到，不是加密。</div>

  <details id="settingsAdvanced">
    <summary>進階（秒數與解析度）</summary>
    <div class="pair">
      <div>
        <label for="duration">每段秒數（自動）</label>
        <input id="duration" type="text" value="自動" readonly>
        <div id="durationNote" class="note">依每段字數決定，2–30 秒</div>
      </div>
      <label>解析度
        <select id="resolution">
          <option value="480p" selected>480p</option>
          <option value="720p">720p</option>
          <option value="1080p">1080p</option>
        </select>
      </label>
    </div>
  </details>
</div>
<script type="module" src="popup.js"></script>
</body>
</html>
`;
assert.equal(createHash("sha256").update(LEGACY_HTML).digest("hex"), LEGACY_HTML_SHA256, "the page of v19.4, unchanged");
/** app.html as it ships: the Studio panel (brief 027). */
const PANEL_HTML = readFileSync(new URL("../app.html", import.meta.url), "utf8");
const LAUNCHER_HTML = readFileSync(new URL("../popup.html", import.meta.url), "utf8");
const POPUP_JS = readFileSync(new URL("../popup.js", import.meta.url), "utf8");
// Brief 024: the one block of the settings that speaks of a text LLM on this machine — 「分鏡：本機 LLM」.
// What the tests below ban from the page (本機, a port of Ollama's, a model's name) they still ban from
// everything outside it (`LEGACY_HTML_BUT_LLM`); the block has tests of its own at the end of this file.
const LLM_BLOCK = /\n  <div id="llmBlock">\n[\s\S]*?\n  <\/div>\n/.exec(LEGACY_HTML)?.[0] ?? assert.fail("app.html has no #llmBlock");
// Brief 026: one more block of the settings says 本機 and names a model — 「分鏡引擎」, the choice between the browser's
// own model and that LLM, right above it. It is taken out with the other, and has tests of its own with brief 026's.
const ENGINE_BLOCK = /\n  <div id="engineBlock">\n[\s\S]*?\n  <\/div>\n/.exec(LEGACY_HTML)?.[0] ?? assert.fail("app.html has no #engineBlock");
const LEGACY_HTML_BUT_LLM = LEGACY_HTML.replace(LLM_BLOCK, "\n").replace(ENGINE_BLOCK, "\n");
assert.equal(LEGACY_HTML_BUT_LLM.length, LEGACY_HTML.length - LLM_BLOCK.length - ENGINE_BLOCK.length + 2, "two blocks, each taken out once");

test("the settings kept in storage are Higgsfield's four, since brief 020 the login's two (its model, its character-image switch) and, since brief 024, the storyboard LLM's two (its address, its model); of the six keys of earlier versions those two and serverUrl are settings, and no key is", () => {
  // (Brief 026 added one: `splitEngine`, which engine writes the storyboard. Not a key, and not one of the six of before.)
  assert.deepEqual(SETTINGS_FIELDS, ["serverUrl", "higgsfieldKey", "duration", "resolution", "higgsfieldModel", "useCharacter", "splitEngine", "llmBaseUrl", "llmModel"]);
  assert.deepEqual(DRAFT_FIELDS, ["mainText", "notes", "quickSingle"]);
  assert.deepEqual(PERSISTED, [...SETTINGS_FIELDS, ...DRAFT_FIELDS]);
  assert.equal(new Set(PERSISTED).size, PERSISTED.length);
  // The six keys of the first versions: the server URL keeps its name (an old install keeps its
  // server). Brief 018 retired the other five with the providers and the LLM they belonged to;
  // brief 024 brought two of them back under the names they had — where the storyboard's local
  // LLM is, and its model. The two keys and the 18+ switch stay retired: the storyboard takes no key.
  const legacy = ["serverUrl", "apiKey", "llmBaseUrl", "llmModel", "llmApiKey", "llmMature"];
  assert.deepEqual(legacy.filter((key) => PERSISTED.includes(key)), ["serverUrl", "llmBaseUrl", "llmModel"]);
  assert.deepEqual(legacy.filter((key) => RETIRED_KEYS.includes(key)), ["apiKey", "llmApiKey", "llmMature"]);
  assert.deepEqual(legacy.filter((key) => /key/i.test(key) && PERSISTED.includes(key)), [], "no key of before is a setting again");
  // Neither a provider, nor a model, nor a 分鏡方式 is a setting: there is nothing to restore one from.
  for (const key of ["provider", "model", "splitMode"]) {
    assert.equal(PERSISTED.includes(key), false, key);
    assert.ok(RETIRED_KEYS.includes(key), key);
  }
  // A key is kept or retired, never both.
  assert.deepEqual(PERSISTED.filter((key) => RETIRED_KEYS.includes(key)), []);
});

test("every persisted key is the id of exactly one popup element, and popup.js persists that list", () => {
  for (const key of PERSISTED) {
    assert.equal(LEGACY_HTML.split(`id="${key}"`).length - 1, 1, key);
  }
  // The credential stays in a password field; the popup takes its list from api.js rather than keeping its own.
  assert.match(LEGACY_HTML, /<input id="higgsfieldKey" type="password"/);
  assert.match(POPUP_JS, /\bPERSISTED\b/);
  assert.match(POPUP_JS, /chrome\.storage\.local/);
  assert.equal(/chrome\.storage\.(sync|session)/.test(POPUP_JS), false);
});

test("the popup never builds markup from text: no innerHTML, outerHTML, insertAdjacentHTML or document.write", () => {
  for (const source of [POPUP_JS, LEGACY_HTML]) {
    assert.equal(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(source), false);
  }
});

// ---- Two cards, no translation (brief 010) -----------------------------------------------------

test("the persisted fields are the settings and the draft — nothing of the translation, and nothing of a retired feature", () => {
  assert.deepEqual(PERSISTED, [
    "serverUrl",
    "higgsfieldKey", // brief 015: the Higgsfield credential; since brief 018 the only key there is
    "duration",
    "resolution",
    "higgsfieldModel", // brief 020: the model a generation by login asks for (`auto` is never stored as a choice of the server's)
    "useCharacter", // brief 020: whether the character reference image goes along
    "splitEngine", // brief 026: which engine writes the storyboard — the browser's own model, or the LLM on this machine
    "llmBaseUrl", // brief 024: where the storyboard's text LLM is — on this machine
    "llmModel", // brief 024: the model it is asked for
    "mainText",
    "notes",
    "quickSingle",
  ]);
  for (const key of PERSISTED) {
    assert.equal(/translat|lang/i.test(key), false, key);
    // Each one is the id of exactly one element of the popup.
    assert.equal(LEGACY_HTML.split(`id="${key}"`).length - 1, 1, key);
  }
  // What a removed feature kept in storage is retired: never persisted again, no element left, deleted on opening.
  // Brief 010: the translation card. Brief 018: the provider choice, 分鏡方式, the text LLM's key and 18+ switch and the key pika and fal shared.
  // (Brief 024: `llmBaseUrl` and `llmModel` left this list — they are settings again, above. Every key that was retired still is.)
  assert.deepEqual(RETIRED_KEYS, [
    "translationDraft",
    "defaultTargetLang",
    "provider",
    "model",
    "splitMode",
    "apiKey",
    "llmApiKey",
    "llmMature",
  ]);
  for (const key of RETIRED_KEYS) {
    assert.equal(PERSISTED.includes(key), false, key);
    assert.equal(LEGACY_HTML.includes(`id="${key}"`), false, key);
  }
  assert.match(POPUP_JS, /chrome\.storage\.local\.remove\(RETIRED_KEYS\)/);
});

test("the popup has exactly two cards, 抓出文本 and 製作影片, and nothing of the translation", () => {
  const titles = [...LEGACY_HTML.matchAll(/<section class="card">\s*<h2><span class="step">(\d)<\/span>([^<]*)/g)];
  assert.deepEqual(titles.map(([, step, title]) => [step, title]), [["1", "抓出文本"], ["2", "製作影片"]]);
  assert.equal(LEGACY_HTML.split("<section").length - 1, 2);
  for (const source of [LEGACY_HTML, POPUP_JS]) {
    assert.equal(/翻譯|譯文|translat|targetLang/i.test(source), false);
  }
  for (const id of ["targetLang", "translate", "translation", "translationBox", "translateStatus", "translateParts", "copyTranslation", "retryFailed", "copyStatus", "defaultTargetLang"]) {
    assert.equal(LEGACY_HTML.includes(`id="${id}"`), false, id);
  }
  // The settings view keeps the server URL, the Higgsfield credential and the advanced fold;
  // the two keys of the other providers and the LLM's 18+ switch are gone (brief 018).
  for (const id of ["serverUrl", "higgsfieldKey", "settingsAdvanced"]) {
    assert.equal(LEGACY_HTML.split(`id="${id}"`).length - 1, 1, id);
  }
  for (const id of ["apiKey", "llmApiKey", "llmMature"]) {
    assert.equal(LEGACY_HTML.includes(`id="${id}"`), false, id);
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

test("comfy is still known to api.js as a local provider with one model; the popup's one provider is higgsfield", () => {
  assert.deepEqual(LOCAL_PROVIDERS, ["comfy"]);
  assert.equal(isLocal("comfy"), true);
  for (const provider of ["pika", "fal", "", "toString", undefined, 7]) {
    assert.equal(isLocal(provider), false, String(provider));
  }
  assert.deepEqual(MODELS.comfy, [COMFY_MODEL]);
  assert.deepEqual(Object.keys(MODELS), ["fal", "pika", "comfy", "higgsfield"]); // + higgsfield (brief 015)
  assert.equal(DEFAULT_PROVIDER, "higgsfield"); // brief 018: not a default among several — the only one
});

test("the local path is gone from buildGenerateBody: no body without a key, none for comfy, and the credential is always in it", () => {
  const fields = { model: "wan2.2-ti2v-5b", prompt: "a cat walks in", duration: "5", resolution: "480p" };
  // Before brief 018 these calls made a keyless body for the local provider. Now nothing makes one.
  assert.throws(() => buildGenerateBody("comfy", "", fields), /Higgsfield 憑證格式不對/);
  assert.throws(() => buildGenerateBody("comfy", undefined, fields), /Higgsfield 憑證格式不對/);
  assert.throws(() => buildGenerateBody("", fields), /API key is required/);
  assert.throws(() => buildGenerateBody(undefined, fields), /API key is required/);
  // With the credential, the fields of a local clip make a Higgsfield request: the local
  // model's name is dropped, the resolution is sent, and the credential goes with it.
  const body = buildGenerateBody(HF_CREDENTIAL, fields);
  assert.deepEqual(body, {
    provider: "higgsfield",
    apiKey: HF_CREDENTIAL,
    request: { model: WAN, prompt: "a cat walks in", durationSec: 5, resolution: "480p" },
  });
  // A key of another provider is not a Higgsfield credential, and is not sent in its place.
  assert.throws(() => buildGenerateBody(KEY, fields), (err) => /Higgsfield 憑證格式不對/.test(err.message) && !err.message.includes(KEY));
  // The rest is validated as ever.
  assert.throws(() => buildGenerateBody(HF_CREDENTIAL, { ...fields, prompt: "" }), /請輸入本文或補充說明/);
  assert.throws(() => buildGenerateBody(HF_CREDENTIAL, { ...fields, duration: "0" }), /duration must be a positive number/);
});

test("a batch made from buildGenerateBody goes to /batches as Higgsfield, with the credential — whatever the fields said", async () => {
  const fetchImpl = fakeFetch([reply(201, { id: "batch-1", scenes: [{ id: "s1", status: "queued" }] })]);
  const built = buildGenerateBody(HF_CREDENTIAL, { provider: "comfy", model: "wan2.2-ti2v-5b", prompt: "scene one", duration: "5", resolution: "720p" });
  await createBatch(BASE, {
    provider: built.provider,
    apiKey: built.apiKey,
    model: built.request.model,
    scenes: [{ prompt: built.request.prompt, durationSec: built.request.durationSec, resolution: built.request.resolution }],
  }, fetchImpl);
  assert.deepEqual(JSON.parse(fetchImpl.calls[0].init.body), {
    provider: "higgsfield",
    apiKey: HF_CREDENTIAL,
    model: WAN,
    scenes: [{ prompt: "scene one", durationSec: 5, resolution: "720p" }],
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

test("the popup has no provider choice and nothing of pika, fal or local generation; the confirm step never shows $0 or a time estimate", () => {
  // No #provider, no model field, no shared video key, no local note, no model loader, no 全本機模式.
  const gone = [
    "provider", "model", "models", "providerName", "videoKeyField", "sharedKeyField", "apiKey", "apiKeySaved", "apiKeyClear",
    "localNote", "localModels", "hfLink", "hfDownload", "hfCancel", "modelStatus", "hfProgress", "useLocal", "localStackStatus", "planNote",
  ];
  for (const id of gone) {
    assert.equal(LEGACY_HTML.includes(`id="${id}"`), false, id);
    assert.equal(POPUP_JS.includes(`$("${id}")`), false, id);
  }
  assert.equal(/#provider\b/.test(LEGACY_HTML + POPUP_JS), false);
  // Two selects: the resolution, and — brief 020 — the model of a generation by login. Neither is a choice
  // of provider, and the page itself offers one model: `auto`. The rest of that list is the account's own.
  // (Brief 026 adds a third, between them: `splitEngine` — which engine writes the storyboard. Not a provider of video either.)
  assert.deepEqual([...LEGACY_HTML.matchAll(/<select id="([^"]+)"/g)].map(([, id]) => id), ["higgsfieldModel", "splitEngine", "resolution"]);
  const modelSelect = LEGACY_HTML.slice(LEGACY_HTML.indexOf('<select id="higgsfieldModel">')).split("</select>")[0];
  assert.deepEqual([...modelSelect.matchAll(/<option value="([^"]*)"/g)].map(([, value]) => value), ["auto"]);
  // Not a word of the other providers or of local generation, in the markup or in the wiring. (Brief 024: the
  // settings have one block that says 本機 — 「分鏡：本機 LLM」, the text LLM of the storyboard — and it is held to its
  // own test. Everything outside that block, and all of popup.js, is held to what it was.)
  // (Brief 026: and in the block above it, 「分鏡引擎」, whose second option is that LLM.)
  assert.equal(LEGACY_HTML.split("本機").length - 1, LLM_BLOCK.split("本機").length - 1 + (ENGINE_BLOCK.split("本機").length - 1), "本機 is said in those two blocks and nowhere else");
  for (const source of [LEGACY_HTML_BUT_LLM, POPUP_JS]) {
    assert.equal(/pika|\bfal\b|fal-ai|comfy|hugging|wan2\.2|TI2V|DGX|Spark|本機|全本機/i.test(source), false);
  }
  for (const source of [LEGACY_HTML, POPUP_JS]) {
    assert.equal(/isLocal|LOCAL_|estimateTime|describeTime|waitBudgetMs|estimateCost|keyFieldFor|\bMODELS\b|DEFAULT_PROVIDER/.test(source), false);
  }

  // The confirm step: the header next to 開始生成, the login's credits under it (brief 020: what Higgsfield
  // quotes, in its credits), and nothing else — no note for a local estimate.
  const confirm = LEGACY_HTML.match(/<div id="confirm" hidden>([\s\S]*?)<\/div>\s*<details id="planDetails"/);
  assert.ok(confirm);
  // (Brief 021 puts 全部重生 and its one note next to 開始生成: still an exact list, two ids longer.)
  assert.deepEqual([...confirm[1].matchAll(/ id="([^"]+)"/g)].map(([, id]) => id), ["planHeader", "creditsNote", "startBatch", "regenerateAll", "regenerateAllNote"]);
  // What it says is whose bill it is — the one string, from api.js. No price is computed, so none can be zero.
  assert.match(POPUP_JS, /\$\("planHeader"\)\.textContent = chapter\.planned \? `\$\{chapter\.scenes\.length\} 段・\$\{HIGGSFIELD_COST_NOTE\}` : "";/);
  assert.equal(POPUP_JS.split('$("planHeader").textContent').length - 1, 1, "the header is written in one place");
  for (const source of [LEGACY_HTML, POPUP_JS]) {
    assert.equal(/\$0|預估時間|估計|預估 ≈|toFixed/.test(source), false);
  }
  // Generation still starts from that button and nowhere else.
  assert.equal(POPUP_JS.split("batchOp(startBatch)").length - 1, 1);

  assert.equal(LEGACY_HTML.split("<section").length - 1, 2);
  assert.equal(LEGACY_HTML.split('class="card"').length - 1, 2);
});

test("the manifest grants only this machine up front; any other host is optional, asked for one host at a time", () => {
  assert.deepEqual(MANIFEST.host_permissions, ["http://127.0.0.1/*", "http://localhost/*"]);
  // Brief 022: https as well as http — the page beside the side panel is asked for, by its own host, before it is read.
  assert.deepEqual(MANIFEST.optional_host_permissions, ["http://*/*", "https://*/*"]);
  // Brief 022: the side panel, and `tabs` — the address of the tab beside it, which is what the host is asked by.
  // Brief 026: and `offscreen` — the document the browser's storyboard model runs in. It grants no host.
  assert.deepEqual(MANIFEST.permissions, ["storage", "activeTab", "scripting", "sidePanel", "tabs", "windows", "offscreen"]);
  assert.equal(MANIFEST.manifest_version, 3);
  assert.equal(JSON.stringify(MANIFEST).includes("<all_urls>"), false);
  assert.equal(Object.hasOwn(MANIFEST, "content_scripts"), false);
  // Brief 022: one service worker, and all it does is make the icon open the panel (see the background.js test).
  assert.deepEqual(MANIFEST.background, { service_worker: "background.js" });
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
  STORYBOARD_LLM_MODEL,
  STORYBOARD_MATURE,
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

test("the text-LLM presets are kept in api.js — Ollama on this machine, OpenRouter in the cloud; of all that the panel has two fields (brief 024): the local LLM's address and model — no key, no cloud preset, no 18+ switch", () => {
  assert.equal(LOCAL_LLM_BASE_URL, "http://127.0.0.1:11434/v1");
  assert.equal(isLoopbackUrl(LOCAL_LLM_BASE_URL), true);
  assert.ok(LOCAL_LLM_MODEL.length > 0);
  // The cloud option is what it was.
  assert.equal(CLOUD_LLM_BASE_URL, "https://openrouter.ai/api/v1");
  assert.equal(CLOUD_LLM_MODEL, "deepseek/deepseek-chat");
  assert.equal(isLoopbackUrl(CLOUD_LLM_BASE_URL), false);

  // Brief 018 took every LLM field out of the popup. Brief 024 put two back, in one block of the settings: the
  // base URL and the model of the LLM on this machine. Still no key field, no preset switch, no 18+ switch —
  for (const id of ["llmApiKey", "llmApiKeySaved", "llmApiKeyClear", "llmKeyField", "llmLocalNote", "llmUseLocal", "llmUseCloud", "llmMature", "llmFields"]) {
    assert.equal(LEGACY_HTML.includes(`id="${id}"`), false, id);
  }
  for (const id of ["llmBaseUrl", "llmModel"]) {
    assert.equal(LEGACY_HTML.split(`id="${id}"`).length - 1, 1, id);
    assert.equal(LLM_BLOCK.split(`id="${id}"`).length - 1, 1, `${id} is in the block`);
  }
  // — and outside that block neither default is written anywhere: not in the rest of the page, not in popup.js.
  for (const source of [LEGACY_HTML_BUT_LLM, POPUP_JS]) {
    assert.equal(/11434|ollama|openrouter|deepseek|qwen|gguf|Base URL/i.test(source), false);
  }
  // The cloud presets are named nowhere in the page, the block included.
  assert.equal(/openrouter|deepseek|gguf/i.test(LEGACY_HTML), false);
  // popup.js reads the two fields in one place — where the plan is asked for — and never through the rules
  // that can put a key into the request (`buildLlm`) or point it at a cloud service (`llmDefaults`).
  assert.equal(/llmDefaults|buildLlm|LLM_BASE_URL|LLM_MODEL/.test(LEGACY_HTML + POPUP_JS), false);
  assert.deepEqual([...POPUP_JS.matchAll(/\$\("llm[^"]*"\)(\.\w+)?/g)].map(([read]) => read), ['$("llmBaseUrl").value', '$("llmModel").value']);
  assert.equal(/\$\("llm/.test(LEGACY_HTML), false);
  // The 進階 fold holds what is left to tune: the resolution — and, since brief 023, the clip length as a read-only display with its note.
  const fold = LEGACY_HTML.match(/<details id="settingsAdvanced">([\s\S]*?)<\/details>/);
  assert.ok(fold);
  assert.deepEqual([...fold[1].matchAll(/ id="([^"]+)"/g)].map(([, id]) => id), ["duration", "durationNote", "resolution"]);
  // No uncensored model is named anywhere in the extension: the model id is the user's to fill in.
  for (const source of [LEGACY_HTML, POPUP_JS, readFileSync(new URL("../api.js", import.meta.url), "utf8")]) {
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

test("describeModels: installed means usable; otherwise what is missing — and api.js lists what the server's whitelist can load", () => {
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
  // Brief 018: the popup no longer offers the download, so it no longer quotes the size.
  assert.equal(/18 GB|三個檔案/.test(LEGACY_HTML), false);
});

test("the settings: one secret field — the Higgsfield credential — no model loader, no LLM key (the two LLM fields of brief 024 are an address and a model id); still two cards, nothing new asked of Chrome", () => {
  // Exactly one password field in the whole popup, and exactly one input that is a key.
  assert.equal(LEGACY_HTML.split('type="password"').length - 1, 1);
  assert.match(LEGACY_HTML, /<input id="higgsfieldKey" type="password"/);
  // (Brief 020 adds two inputs, neither of them a key: the character image's file field and its switch.
  // Brief 024 adds two more, neither of them a key either: the local LLM's base URL and its model id, in plain sight.)
  assert.deepEqual([...LEGACY_HTML.matchAll(/<input id="([^"]+)"/g)].map(([, id]) => id), ["quickSingle", "serverUrl", "characterFile", "useCharacter", "higgsfieldKey", "llmBaseUrl", "llmModel", "duration"]);
  assert.match(LEGACY_HTML, /<input id="llmBaseUrl" type="url" autocomplete="off" spellcheck="false" value="http:\/\/127\.0\.0\.1:11434\/v1">/);
  assert.match(LEGACY_HTML, /<input id="llmModel" type="text" autocomplete="off" spellcheck="false" value="[^"]+">/);
  assert.match(LEGACY_HTML, /<input id="characterFile" type="file" accept="image\/\*">/);
  assert.match(LEGACY_HTML, /<input id="useCharacter" type="checkbox">/);
  // It is the only key there is. Since brief 019 it is read for a generation in exactly one place —
  // where the server's login and the credential are weighed — and both places a request is built ask there first.
  assert.match(POPUP_JS, /const KEY_ID = "higgsfieldKey";/);
  assert.equal(POPUP_JS.split("generationAuth(account, $(KEY_ID).value)").length - 1, 1);
  assert.equal(POPUP_JS.split("generationAuth(").length - 1, 1);
  assert.equal(POPUP_JS.split("const auth = await credentialNow();").length - 1, 2);
  assert.equal(POPUP_JS.split("credentialNow(").length - 1, 3, "the definition and those two calls");
  assert.equal(POPUP_JS.split("$(KEY_ID).value").length - 1, 3, "shown masked, weighed for a generation, emptied by 清除 — and read nowhere else");
  // A request is built from what that answered, in those two places: never from the field directly.
  assert.equal(POPUP_JS.split("buildBodyFor(auth, {").length - 1, 2);
  assert.equal(POPUP_JS.split("buildBodyFor(").length - 1, 2);
  assert.equal(/buildGenerateBody|buildLoginGenerateBody/.test(POPUP_JS), false, "the popup does not pick the builder itself");
  // The demand of before — a credential, logged in or not — is gone, with its words.
  assert.equal(/requireKey|NEED_HIGGSFIELD_KEY|還沒有 Higgsfield 憑證/.test(POPUP_JS + LEGACY_HTML + API_JS_SOURCE), false);

  // No model loader: nothing to paste a link into, nothing to download, no route for it.
  assert.equal(/listModels|downloadModel|cancelModelDownload|describeModels|describeDownload|\/models/.test(POPUP_JS), false);
  assert.equal(/huggingface/i.test(POPUP_JS + LEGACY_HTML), false);

  assert.equal(LEGACY_HTML.split("<section").length - 1, 2);
  assert.equal(LEGACY_HTML.split('class="card"').length - 1, 2);
  // Nothing new is asked of Chrome: the popup talks to the server, and only the server to anyone else.
  assert.deepEqual(MANIFEST.host_permissions, ["http://127.0.0.1/*", "http://localhost/*"]);
  assert.equal(JSON.stringify(MANIFEST).includes("huggingface"), false);
});

// ---- The real popup.js, driven on a stub DOM ---------------------------------------------------------

/**
 * Load `popup.js` against a minimal stand-in for the DOM, `chrome.*` and `fetch`: the elements
 * are the ones `popup.html` declares (id, tag, type, initial value, `hidden`, the options of a
 * select). Evidence about the wiring, not about Chrome.
 */
async function openPopup(name, stored, respond, extraGlobals = {}, { html = LEGACY_HTML, hash = "", activeTab = { id: 7 }, scripting, permissions, browser = browserOf() } = {}) {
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
  for (const [tag, id, rest] of [...html.matchAll(/<(\w+) id="([^"]+)"([^>]*)>/g)].map((match) => match.slice(1))) {
    const attrs = { type: /type="([^"]*)"/.exec(rest)?.[1], value: /value="([^"]*)"/.exec(rest)?.[1], hidden: /\shidden\b/.test(rest) };
    if (tag === "select") {
      const body = html.slice(html.indexOf(`<select id="${id}"`)).split("</select>")[0];
      attrs.options = [...body.matchAll(/<option value="([^"]*)"( selected)?>/g)].map(([, value, selected]) => ({ value, selected: Boolean(selected) }));
      attrs.value = attrs.options.find((option) => option.selected)?.value ?? attrs.options[0]?.value;
    }
    elements.set(id, makeElement(tag, attrs));
  }
  const storage = { ...stored };
  const requests = [];
  /** What the server answered, `[status, body]`, in step with `requests`. */
  const answers = [];
  const tabs = [];
  /**
   * Brief 022: the tab Chrome says is the active one (a test may put another there), what it was
   * asked each time, and what the panel listens for about tabs — a test calls those as Chrome would.
   */
  const page = { activeTab, queries: [], onActivated: [], onUpdated: [] };
  const globals = {
    ...extraGlobals,
    document: {
      getElementById: (id) => elements.get(id) ?? assert.fail(`popup.js asked for #${id}, which this document does not have`),
      createElement: (tag) => makeElement(tag),
      // What the document says it is: `<body data-page="launcher">` for popup.html, nothing for app.html.
      body: { dataset: { page: /<body data-page="([^"]*)"/.exec(html)?.[1] } },
    },
    window: { addEventListener() {} },
    location: { hash },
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
        // Brief 020: the launcher notes which tab it was opened on.
        query: async (queryInfo) => {
          page.queries.push(queryInfo);
          return page.activeTab ? [page.activeTab] : [];
        },
        onActivated: { addListener: (listener) => page.onActivated.push(listener) },
        onUpdated: { addListener: (listener) => page.onUpdated.push(listener) },
      },
      runtime: { getURL: (file) => `chrome-extension://vivid-test-id/${file}`, ...browser.runtime },
      // Brief 026: the API the panel opens the engine's document with (a test may take it away: an old Chrome).
      ...(browser.offscreen ? { offscreen: browser.offscreen } : {}),
      ...(scripting ? { scripting } : {}),
      // Brief 022: Chrome's answer to a request for a host. A popup opened without one has no such API to ask.
      ...(permissions ? { permissions } : {}),
    },
    fetch: async (url, init = {}) => {
      // A JSON body is read as JSON; an upload's body (a file) is kept as it was handed over.
      const request = { method: init.method ?? "GET", path: new URL(url).pathname, body: typeof init.body === "string" ? JSON.parse(init.body) : init.body };
      // Brief 027: a route that is asked with a query (`/studio/status?project=`). Not enumerable: what the tests of before compare a request to is as it was.
      Object.defineProperty(request, "search", { value: new URL(url).search });
      requests.push(request);
      const [status, body] = respond(request);
      answers.push([status, body]);
      // Brief 030: an answer of bytes is the merged film — a body to read, not JSON.
      return body instanceof Uint8Array ? bytesReply(status, body) : reply(status, body);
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
  return { $: (id) => elements.get(id), storage, requests, answers, tabs, page, browser, settle, close: restoreGlobals };
}

/**
 * Brief 026 — what of Chrome the browser engine needs, outside the panel: `chrome.offscreen`, the
 * document it opens, and the messages between the two. The document is the real
 * `createStoryboardHost` of api.js (what offscreen.js runs); only WebLLM and the GPU are stand-ins:
 * `create` is the test's `CreateMLCEngine` (`fakeWebLlm`), `gpu` its `navigator.gpu` — by default
 * there is none, so a test that did not bring an engine and asks for one is told there is no WebGPU.
 * It outlives a panel, as the offscreen document does: hand the same one to the next `openPopup`.
 * Every message crosses as JSON, as Chrome sends it. `offscreenApi: false` is a Chrome without the API.
 */
function browserOf({ gpu, create, offscreenApi = true } = {}) {
  const wire = (message) => JSON.parse(JSON.stringify(message));
  const state = {
    /** What `createDocument` was called with — at most one is ever open. */
    documents: [],
    /** What `getContexts` was asked. */
    contexts: [],
    /** Every message the panel sent, and every note the document sent back. */
    asked: [],
    notes: [],
    /** The listeners of whichever panels are open, and of the document. */
    panels: [],
    hosts: [],
  };
  state.runtime = {
    onMessage: { addListener: (listener) => state.panels.push(listener) },
    getContexts: async (filter) => {
      state.contexts.push(filter);
      return state.documents
        .map((document) => ({ contextType: "OFFSCREEN_DOCUMENT", documentUrl: `chrome-extension://vivid-test-id/${document.url}` }))
        .filter((context) => filter.contextTypes.includes(context.contextType) && filter.documentUrls.includes(context.documentUrl));
    },
    sendMessage: (message) =>
      new Promise((resolve, reject) => {
        state.asked.push(wire(message));
        const kept = state.hosts.map((listener) => listener(wire(message), {}, (answer) => resolve(answer === undefined ? undefined : wire(answer))));
        if (!kept.includes(true)) {
          reject(new Error("Could not establish connection. Receiving end does not exist."));
        }
      }),
  };
  state.offscreen = offscreenApi
    ? {
        createDocument: async (parameters) => {
          if (state.documents.length > 0) {
            throw new Error("Only a single offscreen document may be created.");
          }
          state.documents.push(parameters);
          const host = createStoryboardHost({
            gpu: () => gpu,
            loadFactory: async () => create ?? assert.fail("this test brought no engine, and the panel went on to load one"),
            send: async (note) => {
              state.notes.push(wire(note));
              for (const listener of state.panels) {
                listener(wire(note), {}, () => assert.fail("the panel answered a progress note"));
              }
            },
          });
          state.hosts.push(host.onMessage);
        },
      }
    : undefined;
  return state;
}

/** A `navigator.gpu` that has an adapter with shader-f16: what the model needs. */
const GPU = { requestAdapter: async () => ({ features: new Set(["shader-f16"]) }) };

/**
 * A stand-in for WebLLM's `CreateMLCEngine` — not a model. `create(modelId, engineConfig, chatOpts)`
 * reports `progress` through `initProgressCallback`, waits for `gate` when there is one, and resolves
 * to an engine whose one streamed chat completion is `reply(request)`, a few characters a chunk.
 * `calls` keeps what it was asked.
 */
function fakeWebLlm({ reply, progress = [{ progress: 0.25, timeElapsed: 1, text: "Fetching param cache[10/40]: 250MB fetched." }, { progress: 1, timeElapsed: 9, text: "Finish loading on WebGPU" }], gate, loadError } = {}) {
  const calls = { created: [], requests: [], unloaded: 0 };
  const create = async (modelId, engineConfig, chatOpts) => {
    calls.created.push({ modelId, chatOpts });
    for (const report of progress) {
      engineConfig.initProgressCallback(report);
    }
    await gate;
    if (loadError) {
      throw loadError;
    }
    return {
      unload: async () => {
        calls.unloaded += 1;
      },
      chat: {
        completions: {
          create: async (request) => {
            calls.requests.push(request);
            const content = reply(request);
            return (async function* stream() {
              for (let at = 0; at < content.length; at += 60) {
                yield { choices: [{ delta: { content: content.slice(at, at + 60) }, finish_reason: null }] };
              }
              yield { choices: [{ delta: {}, finish_reason: "stop" }] };
            })();
          },
        },
      },
    };
  };
  return { create, calls };
}

/**
 * Every popup test written before brief 026 is about a panel whose storyboard comes from the LLM on
 * this machine (`POST /split`). Since brief 026 that is the advanced choice of `#splitEngine`, so
 * those tests open the panel with it chosen: the same document, with `selected` on the other
 * option — what the panel shows once 本機 LLM（進階） was picked. Nothing is put in storage for
 * it, so what those tests say about storage stands as written; that the choice is stored, and
 * comes back, is tested with brief 026's own tests, which use `openPopup` — the page as it ships.
 */
const LOCAL_ENGINE_HTML = LEGACY_HTML.replace('<option value="webgpu" selected>', '<option value="webgpu">').replace('<option value="local">', '<option value="local" selected>');
assert.notEqual(LOCAL_ENGINE_HTML, LEGACY_HTML);
function openLocalPopup(name, stored, respond, extraGlobals = {}, options = {}) {
  return openPopup(name, stored, respond, extraGlobals, { html: LOCAL_ENGINE_HTML, ...options });
}

/**
 * The character bible the stubbed LLM answers with (`storyboard`): the look, and each recurring
 * character's descriptors, once — and `CAST`, those descriptors as every scene prompt repeats them.
 */
const BIBLE = "Ink-wash look, muted greys, soft rain light. LIN: a lean man in his thirties, grey wool coat, short black hair. MEI: a young woman, red scarf, long braid.";
const CAST = "LIN, a lean man in his thirties in a grey wool coat with short black hair, and MEI, a young woman with a red scarf and a long braid:";

/**
 * A stand-in for the text LLM behind `POST /split` — not a model, a fixed rule, so a test knows
 * the plan it will get: `{ style, scenes }` as the server answers. One scene per paragraph of the
 * text (paragraphs are merged evenly once there are more than 12: the server asks for 3 to 12
 * scenes), each prompt the cast's descriptors followed by what the paragraph says. So a longer
 * paragraph is a longer prompt, and every prompt repeats `CAST`.
 */
function storyboard(text) {
  const beats = text.split(/\n{2,}/).map((beat) => beat.trim()).filter((beat) => beat !== "");
  const per = Math.max(1, Math.ceil(beats.length / 12));
  const scenes = [];
  for (let at = 0; at < beats.length; at += per) {
    scenes.push({ title: `Beat ${scenes.length + 1}`, prompt: `${CAST} ${beats.slice(at, at + per).join(" ")}` });
  }
  return { style: BIBLE, scenes };
}

/** The `llm` of every `/split` a panel with untouched settings sends: this machine, the default model, an empty key. */
const DEFAULT_LLM = { baseUrl: "http://127.0.0.1:11434/v1", model: "qwen2.5:7b-instruct", apiKey: "" };
/** The whole body of that `/split` for `text`. */
const splitBodyOf = (text, llm = DEFAULT_LLM) => ({ text, llm, mature: "adapt" });

/**
 * A ViVid server that is up, as the panel needs it: `/health`, and `/split` answered by `llm`
 * (the stand-in above, unless a test brings its own answer). Everything else is a 404 — in
 * particular `/split-lazy` (the mechanical cut the owner rejected: brief 024) and `/models`
 * (local weights), which the panel has no business asking.
 */
function vividServer(llm = storyboard) {
  return ({ method, path, body }) => {
    if (path === "/health") {
      return [200, { ok: true, providers: ["fal", "pika", "comfy", "higgsfield"] }];
    }
    if (method === "POST" && path === "/split") {
      return [200, llm(body.text)];
    }
    return [404, { error: `unscripted ${method} ${path}` }];
  };
}

/** A ViVid server for the popup: `vividServer()`, with `extra` asked first (`/generate`, `/batches`, …). */
function serverWith(extra) {
  const base = vividServer();
  return (request) => extra(request) ?? base(request);
}

/** A ViVid server whose jobs and batches fail at once (so nothing waits), for `reason`. */
function failingServer(reason = "stopped by the test") {
  return serverWith(({ method, path, body }) => {
    if (method === "POST" && path === "/generate") {
      return [201, { id: "job-x", provider: body.provider, status: "failed", error: reason }];
    }
    if (method === "POST" && path === "/batches") {
      return [201, { id: "batch-x", scenes: body.scenes.map((_, i) => ({ id: `s${i + 1}`, status: "failed", error: reason })) }];
    }
    return undefined;
  });
}

/**
 * What a popup asked for that the panel must never ask: the route of the mechanical cut
 * (`/split-lazy` — brief 024: there is no fallback to it) and of the local models; a `/split`
 * that is not the storyboard's (an LLM that is not on this machine, a key that is not the empty
 * string, any 18+ mode but "adapt"); a request that names another provider; anything about an
 * LLM in a request that is not `/split`; and a `/generate` or `/batches` that goes out with the
 * wrong thing — without a credential when the server had not just said it holds a login (the
 * keyless local path of before brief 018), or with a credential when it had (brief 019: a saved
 * key does not go out in the login's place).
 */
function strayRequests(popup) {
  /** Whether the last `/auth/status` the popup asked before request `index` answered 已登入. */
  const loggedInAt = (index) => {
    for (let at = index - 1; at >= 0; at -= 1) {
      if (popup.requests[at].path === "/auth/status") {
        const [status, body] = popup.answers[at];
        return status === 200 && body?.authenticated === true;
      }
    }
    return false;
  };
  return popup.requests
    .filter(({ path, body }, index) => {
      const generating = path === "/generate" || path === "/batches";
      const keyed = typeof body?.apiKey === "string" && body.apiKey !== "";
      const planning = path === "/split";
      return (
        /^\/(split-lazy|models)(\/|$)/.test(path) ||
        /^\/split./.test(path) ||
        (planning && !(isLoopbackUrl(body?.llm?.baseUrl) && body.llm.apiKey === "" && body.mature === "adapt" && Object.keys(body).sort().join() === "llm,mature,text" && Object.keys(body.llm).sort().join() === "apiKey,baseUrl,model")) ||
        (body !== undefined && Object.hasOwn(body, "provider") && body.provider !== "higgsfield") ||
        (generating && body?.provider !== "higgsfield") ||
        (generating && !keyed && !loggedInAt(index)) ||
        (generating && !keyed && Object.hasOwn(body, "apiKey")) ||
        (generating && keyed && loggedInAt(index)) ||
        /pika|comfy|wan2\.2|openrouter/i.test(JSON.stringify(body ?? {})) ||
        (!planning && /11434|"llm"|"mature"/i.test(JSON.stringify(body ?? {})))
      );
    })
    .map(({ method, path }) => `${method} ${path}`);
}

/** The scenes of the plan the stubbed LLM writes for `text` (`storyboard`): what the panel keeps, and sends on as it is. */
const plannedScenes = (text) => storyboard(text).scenes;
/** What the panel says once a storyboard with a character bible is on screen. */
const PLAN_READY = "分鏡好了：確認段數和費用說明後按「開始生成」。要改內容可以展開「分鏡」。請先看過上面的「角色設定」：每一段的 prompt 都會重複這些描述。";
/** What stands under 製作影片 (整章) while there is no plan. */
const PLAN_NOTE = "產生分鏡會請這台機器上的 LLM 讀全文（不需要 key，也不花錢）；影片要等你按下「開始生成」才開始計費。";

test("popup, nothing stored and 本機 LLM chosen (since brief 026 the advanced engine; the fresh install's own path is brief 026's test): one path — nothing of a provider, a video model or a key is on screen, in storage or on the wire; the storyboard's LLM is this machine's, keyless (brief 024)", async (t) => {
  const popup = await openLocalPopup("fresh", {}, failingServer());
  t.after(popup.close);
  const { $ } = popup;

  // What popup.html does not declare, popup.js cannot show: none of these elements exists.
  for (const id of ["provider", "model", "apiKey", "useLocal", "localModels", "hfLink", "splitMode", "llmApiKey", "llmMature", "planNote", "lazyNote"]) {
    assert.equal($(id), undefined, id);
  }
  // Brief 024: the two fields of the storyboard's LLM are there, on their defaults — this machine, a small model — and nothing is stored for them.
  assert.equal($("llmBaseUrl").value, "http://127.0.0.1:11434/v1");
  assert.equal($("llmModel").value, "qwen2.5:7b-instruct");
  // What does: the server, the account, the credential, the resolution — and the clip length, which is automatic (brief 023).
  assert.equal($("serverUrl").value, BASE);
  assert.equal($("higgsfieldKey").value, "");
  assert.equal($("higgsfieldKeySaved").textContent, "尚未設定");
  assert.equal($("higgsfieldKeyField").hidden, false, "the credential field is not behind a provider choice");
  assert.equal($("duration").value, "自動");
  assert.equal($("resolution").value, "480p");
  assert.equal($("accountLogin").hidden, false);

  // Opening asked the server one thing, and wrote nothing down.
  assert.deepEqual(popup.requests.map((request) => `${request.method} ${request.path}`), ["GET /health"]);
  assert.equal($("healthResult").textContent, "連線正常", "the server's other providers are not listed");
  assert.equal($("serverDown").hidden, true);
  assert.deepEqual(popup.storage, {});
  assert.equal($("estimate").textContent, PLAN_NOTE);

  // A plan needs no key: it goes straight to the server — the settings do not open to demand anything.
  const text = chapterOf(2);
  $("mainText").value = text;
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.equal($("settingsView").hidden, true);
  assert.equal($("settingsNotice").textContent, "");
  // Brief 020: with the plan on screen the server is asked, once, whether it holds a login — a plan generated
  // by login is quoted in credits. This one holds none (it has no such route): nothing more is asked, nothing shown.
  // Brief 024: the plan is one `/split` — the text, the LLM on this machine with an empty key, 18+ adapted — and
  // nothing is asked before it (brief 022 asked for the account's models first, to size a mechanical scene by).
  assert.deepEqual(popup.requests.slice(1), [
    { method: "POST", path: "/split", body: { text, llm: { baseUrl: "http://127.0.0.1:11434/v1", model: "qwen2.5:7b-instruct", apiKey: "" }, mature: "adapt" } },
    { method: "GET", path: "/auth/status", body: undefined },
  ]);
  assert.equal($("creditsNote").textContent, "");
  assert.match($("chapterStatus").textContent, /^分鏡好了/);
  assert.equal($("confirm").hidden, false);
  // Nothing was generated: a plan is only a plan until 開始生成.
  assert.equal(popup.requests.some((request) => request.path === "/batches" || request.path === "/generate"), false);
  // And no key was written to storage along the way.
  assert.equal(Object.keys(popup.storage).some((key) => /key/i.test(key)), false);
  assert.deepEqual(Object.keys(popup.storage), ["chapterDraft"]);
  assert.deepEqual(strayRequests(popup), []);
});

test("popup, an install left on 全本機模式 (comfy, the local LLM, 智慧): it opens on Higgsfield — the saved local video settings are ignored and deleted and no local video route is asked; the local LLM's address and model are settings again (brief 024) and write the storyboard", async (t) => {
  // What 全本機模式 wrote before brief 018, plus the text that was being worked on.
  const stored = {
    provider: "comfy",
    model: "wan2.2-ti2v-5b",
    duration: "5",
    splitMode: "llm",
    llmBaseUrl: LOCAL_LLM_BASE_URL,
    llmModel: LOCAL_LLM_MODEL,
    llmMature: "off",
    mainText: chapterOf(2),
  };
  const popup = await openLocalPopup("was-local", stored, failingServer());
  t.after(popup.close);
  const { $ } = popup;

  // The local video settings, the mode and the 18+ switch are gone from storage; what is a setting stays —
  // since brief 024 that includes where the local LLM is and which model it runs, as this install had them.
  assert.deepEqual(popup.storage, { duration: "5", mainText: stored.mainText, llmBaseUrl: LOCAL_LLM_BASE_URL, llmModel: LOCAL_LLM_MODEL });
  assert.equal($("llmBaseUrl").value, LOCAL_LLM_BASE_URL);
  assert.equal($("llmModel").value, LOCAL_LLM_MODEL);
  // The main view speaks of Higgsfield's bill, never of 本機 or $0.
  assert.equal($("estimate").textContent, PLAN_NOTE);
  assert.equal(/本機|\$0/.test($("estimate").textContent), false);
  assert.equal($("higgsfieldKeyField").hidden, false);

  // The settings, opened: the account is asked about, the local model list is not.
  await $("openSettings").fire("click");
  await popup.settle();
  assert.deepEqual(popup.requests.map((request) => `${request.method} ${request.path}`), ["GET /health", "GET /auth/status"]);
  await $("closeSettings").fire("click");

  // 製作影片 (brief 024): the storyboard is asked of that local LLM — its own model, no key — and of nothing else:
  // not the mechanical cut. (The local batch that followed it before brief 018, and tried to unload the LLM
  // first — the error in the owner's screenshot — is still not there: the clips are Higgsfield's.)
  await $("makeVideo").fire("click");
  await popup.settle();
  const scenes = plannedScenes(stored.mainText);
  assert.equal(scenes.length, 2);
  assert.equal($("planHeader").textContent, "2 段・費用以 Higgsfield 帳單為準");
  assert.equal(/本機|\$0|估計|分鐘/.test($("planHeader").textContent), false);
  assert.deepEqual(popup.requests.filter((request) => request.path.startsWith("/split")), [
    { method: "POST", path: "/split", body: { text: stored.mainText, llm: { baseUrl: LOCAL_LLM_BASE_URL, model: LOCAL_LLM_MODEL, apiKey: "" }, mature: "adapt" } },
  ]);

  // 開始生成 with neither a login nor a credential: nothing goes out keyless — the settings open, saying what is needed.
  await $("startBatch").fire("click");
  await popup.settle();
  assert.equal($("settingsView").hidden, false);
  assert.equal($("settingsNotice").textContent, "請先登入 Higgsfield，或輸入 API key（keyId:secret）");
  assert.equal(popup.requests.some((request) => request.path === "/batches"), false);

  $("higgsfieldKey").value = HF_CREDENTIAL;
  await $("higgsfieldKey").fire("input");
  await $("closeSettings").fire("click");
  await $("startBatch").fire("click");
  await popup.settle();
  assert.deepEqual(popup.requests.filter((request) => request.path === "/batches").map((request) => request.body), [
    { provider: "higgsfield", apiKey: HF_CREDENTIAL, model: WAN, scenes: scenes.map(({ prompt }) => ({ prompt, durationSec: secondsOf(prompt), resolution: "480p" })) },
  ]);
  assert.deepEqual(strayRequests(popup), []);
  // Nothing the session stored brings the local video path back on the next open.
  assert.deepEqual(Object.keys(popup.storage).sort(), ["chapterDraft", "duration", "higgsfieldKey", "llmBaseUrl", "llmModel", "mainText"]);
});

test("popup, an install with a pika key and an OpenRouter key: neither is read, shown or sent — both are deleted on opening, and neither stands in for the Higgsfield credential; the cloud LLM's address that is left is not asked for a storyboard (brief 024)", async (t) => {
  const stored = { apiKey: KEY, llmApiKey: LLM_KEY, llmBaseUrl: CLOUD_LLM_BASE_URL, llmModel: CLOUD_LLM_MODEL, provider: "pika", model: "pika/pika-h3-flex/text-to-video", duration: "3", serverUrl: BASE };
  const popup = await openLocalPopup("was-cloud", stored, failingServer());
  t.after(popup.close);
  const { $ } = popup;

  // Both keys are gone from storage: no field is left that could show or clear them. (Brief 024: the LLM's
  // address and model are fields again, and stay as they were typed — an address is not a key.)
  assert.deepEqual(popup.storage, { duration: "3", serverUrl: BASE, llmBaseUrl: CLOUD_LLM_BASE_URL, llmModel: CLOUD_LLM_MODEL });
  assert.equal(JSON.stringify(popup.storage).includes(KEY), false);
  assert.equal(JSON.stringify(popup.storage).includes(LLM_KEY), false);
  // Brief 023: the clip length the user once chose is still in storage (above), but it is no longer a setting — the field says 自動.
  assert.equal($("duration").value, "自動");
  assert.equal($("higgsfieldKey").value, "", "the pika key was not moved into the Higgsfield field");
  assert.equal($("higgsfieldKeySaved").textContent, "尚未設定");

  // A single clip: a login or the Higgsfield credential is asked for — a pika key in storage was not a way around it.
  $("quickSingle").checked = true;
  await $("quickSingle").fire("change");
  $("mainText").value = "a cat walks in";
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.equal($("settingsView").hidden, false);
  assert.equal($("settingsNotice").textContent, "請先登入 Higgsfield，或輸入 API key（keyId:secret）");
  assert.equal(popup.requests.some((request) => request.path === "/generate"), false);

  // With one, the clip is Higgsfield's, at the length its text measures (14 characters: 2 s) — not the 3 s that was stored.
  $("higgsfieldKey").value = HF_CREDENTIAL;
  await $("higgsfieldKey").fire("input");
  await $("closeSettings").fire("click");
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.deepEqual(popup.requests.filter((request) => request.path === "/generate").map((request) => request.body), [
    { provider: "higgsfield", apiKey: HF_CREDENTIAL, request: { model: WAN, prompt: "a cat walks in", durationSec: 2, resolution: "480p" } },
  ]);

  // Brief 024: a chapter. The address left in the field is a cloud service's: a storyboard is not asked of it —
  // an error on screen that names the host, no request of any kind, and no plan made some other way.
  $("quickSingle").checked = false;
  await $("quickSingle").fire("change");
  $("mainText").value = chapterOf(2);
  const before = popup.requests.length;
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.deepEqual(popup.requests.slice(before), []);
  assert.match($("chapterStatus").textContent, /^錯誤：沒有產生分鏡：分鏡的 LLM 必須在這台機器上：Base URL 只接受 http:\/\/127\.0\.0\.1 或 http:\/\/localhost（目前填的是 openrouter\.ai）\n/);
  assert.equal($("confirm").hidden, true);
  assert.equal(Object.hasOwn(popup.storage, "chapterDraft"), false);

  for (const request of popup.requests) {
    assert.equal(JSON.stringify(request).includes(KEY), false, `${request.method} ${request.path}`);
    assert.equal(JSON.stringify(request).includes(LLM_KEY), false, `${request.method} ${request.path}`);
  }
  assert.deepEqual(strayRequests(popup), []);
});

// ---- Found in review before the first commit -------------------------------------------------------

test("an emptied Base URL is read by one rule — buildLlm sends what llmDefaults says (kept in api.js; the panel's own Base URL field goes through storyboardLlm, never through this)", () => {
  // With an LLM key stored, an install without a base URL is a cloud install (llmDefaults). The
  // request follows that same rule while the field is empty.
  assert.deepEqual(buildLlm(LLM_KEY, "", ""), { apiKey: LLM_KEY, baseUrl: CLOUD_LLM_BASE_URL, model: CLOUD_LLM_MODEL });
  assert.deepEqual(buildLlm(LLM_KEY, "   ", "my/model"), { apiKey: LLM_KEY, baseUrl: CLOUD_LLM_BASE_URL, model: "my/model" });
  for (const [key, base, model] of [[LLM_KEY, "", ""], ["", "", ""], [LLM_KEY, "", "m"], ["", " ", "m"]]) {
    const defaults = llmDefaults({ llmApiKey: key, llmBaseUrl: base, llmModel: model });
    const { apiKey: _apiKey, ...sent } = buildLlm(key, base, model);
    assert.deepEqual(sent, defaults, JSON.stringify([key, base, model]));
  }
  // Without a stored key the empty field is the local default.
  assert.deepEqual(buildLlm("", "", "m"), { baseUrl: LOCAL_LLM_BASE_URL, model: "m" });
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
  HIGGSFIELD_MODEL as ADAPTER_HIGGSFIELD_MODEL,
  parseHiggsfieldCredential,
} from "../../../packages/providers/src/higgsfield.ts";

const API_JS_SOURCE = readFileSync(new URL("../api.js", import.meta.url), "utf8");

test("higgsfield is a cloud provider with one model and a credential field of its own; it is the popup's one provider", () => {
  assert.equal(HIGGSFIELD, "higgsfield");
  assert.deepEqual(MODELS.higgsfield, [ADAPTER_HIGGSFIELD_MODEL]);
  assert.deepEqual(MODELS.higgsfield, ["alibaba/wan-3.0/text-to-video"]);
  assert.equal(HIGGSFIELD_MODEL, ADAPTER_HIGGSFIELD_MODEL, "the model the popup asks for is the adapter's");
  assert.equal(DEFAULT_PROVIDER, HIGGSFIELD);
  assert.equal(isLocal("higgsfield"), false);
  assert.deepEqual(LOCAL_PROVIDERS, ["comfy"]);

  // Its credential is a setting of its own — since brief 018 the only key that is one.
  assert.equal(keyFieldFor("higgsfield"), "higgsfieldKey");
  assert.equal(keyFieldFor("pika"), "apiKey");
  assert.equal(keyFieldFor("fal"), "apiKey");
  assert.equal(keyFieldFor("comfy"), "");
  assert.ok(SETTINGS_FIELDS.includes("higgsfieldKey"));
  assert.ok(PERSISTED.includes("higgsfieldKey"));
  assert.deepEqual(PERSISTED.filter((key) => /key/i.test(key)), ["higgsfieldKey"]);

  // The limits are the adapter's; the popup starts a clip at the adapter's default length.
  assert.equal(POPUP_HIGGSFIELD_LIMITS.minDurationSec, HIGGSFIELD_LIMITS.minDurationSec);
  assert.equal(POPUP_HIGGSFIELD_LIMITS.maxDurationSec, HIGGSFIELD_LIMITS.maxDurationSec);
  assert.deepEqual(POPUP_HIGGSFIELD_LIMITS.resolutions, [...HIGGSFIELD_LIMITS.resolutions]);
  assert.equal(POPUP_HIGGSFIELD_LIMITS.defaultDurationSec, HIGGSFIELD_DEFAULTS.durationSec);
  assert.deepEqual([POPUP_HIGGSFIELD_LIMITS.minDurationSec, POPUP_HIGGSFIELD_LIMITS.maxDurationSec, POPUP_HIGGSFIELD_LIMITS.defaultDurationSec], [2, 30, 5]);

  // No price is estimated and none is made up: the popup says where the bill is.
  assert.equal(HIGGSFIELD_COST_NOTE, "費用以 Higgsfield 帳單為準");
  assert.equal(costNote("higgsfield"), "費用以 Higgsfield 帳單為準");
  // A clip generated with the account login (the server calls it higgsfield-mcp) is on the same bill.
  assert.equal(costNote("higgsfield-mcp"), "費用以 Higgsfield 帳單為準");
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
  assert.deepEqual(buildGenerateBody(`  ${HF_CREDENTIAL} `, FIELDS), {
    provider: "higgsfield",
    apiKey: HF_CREDENTIAL,
    request: { model: "alibaba/wan-3.0/text-to-video", prompt: "a cat walks in", durationSec: 5, resolution: "480p" },
  });
  // Every resolution of the select, and both ends of the duration.
  for (const resolution of ["480p", "720p", "1080p"]) {
    assert.equal(buildGenerateBody(HF_CREDENTIAL, { ...FIELDS, resolution }).request.resolution, resolution);
  }
  assert.equal(buildGenerateBody(HF_CREDENTIAL, { ...FIELDS, duration: "2" }).request.durationSec, 2);
  assert.equal(buildGenerateBody(HF_CREDENTIAL, { ...FIELDS, duration: 30 }).request.durationSec, 30);
  // An emptied duration or resolution is left out: the adapter's defaults apply (5 s, 480p).
  assert.deepEqual(buildGenerateBody(HF_CREDENTIAL, { ...FIELDS, duration: "", resolution: "" }).request, {
    model: "alibaba/wan-3.0/text-to-video",
    prompt: "a cat walks in",
  });

  assert.throws(() => buildGenerateBody("", FIELDS), /API key is required/);
  for (const malformed of ["hf-test-SECRET-not-a-real-one-9f3c", ":hf-test-SECRET-not-a-real-one-9f3c", "hf-test-key-id-0001:", "hf-test-key-id-0001: hf-test-SECRET-x", KEY]) {
    assert.throws(
      () => buildGenerateBody(malformed, FIELDS),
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
    assert.throws(() => buildGenerateBody(HF_CREDENTIAL, { ...FIELDS, duration }), /每段秒數必須在 2 到 30 秒之間/, duration);
  }
  assert.throws(() => buildGenerateBody(HF_CREDENTIAL, { ...FIELDS, duration: "0" }), /duration must be a positive number/);
  assert.throws(() => buildGenerateBody(HF_CREDENTIAL, { ...FIELDS, resolution: "4k" }), /解析度只有 480p、720p、1080p/);
  assert.throws(() => buildGenerateBody(HF_CREDENTIAL, { ...FIELDS, prompt: " " }), /請輸入本文或補充說明/);
  // Another provider's model is not an error any more, because it is not read: the request names Wan 3.0.
  assert.equal(buildGenerateBody(HF_CREDENTIAL, { ...FIELDS, model: "pika/pika-2.5/text-to-video" }).request.model, "alibaba/wan-3.0/text-to-video");

  // Brief 018: no provider is exempt from these limits, because no other provider's body can be
  // built — a field that used to name one changes nothing.
  assert.throws(() => buildGenerateBody(HF_CREDENTIAL, { ...FIELDS, provider: "pika", duration: "45" }), /每段秒數必須在 2 到 30 秒之間/);
  assert.throws(() => buildGenerateBody(HF_CREDENTIAL, { ...FIELDS, provider: "pika", resolution: "4k" }), /解析度只有 480p、720p、1080p/);
  // And there is no local body for the credential to stay out of: it is always sent, always to Higgsfield.
  const once = buildGenerateBody(HF_CREDENTIAL, { provider: "comfy", model: "wan2.2-ti2v-5b", prompt: "a cat walks in", duration: "5", resolution: "480p" });
  assert.deepEqual(once, { provider: "higgsfield", apiKey: HF_CREDENTIAL, request: { model: "alibaba/wan-3.0/text-to-video", prompt: "a cat walks in", durationSec: 5, resolution: "480p" } });
});

test("pollUntilDone: a provider that reports no cost is not waited on for one (maxCostPolls: 0)", async () => {
  const fetchImpl = fakeFetch([job("running"), job("succeeded", { provider: "higgsfield" })]);
  const done = await pollUntilDone(BASE, "job-1", fetchImpl, { intervalMs: 0, maxCostPolls: 0 });
  assert.equal(done.status, "succeeded");
  assert.equal(done.costUsd, undefined);
  assert.equal(fetchImpl.calls.length, 2, "it stopped at the first success: no extra polls");
});

test("the settings are Higgsfield's: one credential field, the limits and whose bill it is — and the browser never calls Higgsfield", () => {
  // No provider select to pick it from: it is the only one.
  assert.equal(LEGACY_HTML.includes('<select id="provider"'), false);
  assert.equal(/<option value="(fal|pika|comfy|higgsfield)"/.test(LEGACY_HTML), false);

  // The credential is one password field in one block of the settings view, on screen from the start (not `hidden`).
  const block = LEGACY_HTML.match(/<div id="higgsfieldKeyField">([\s\S]*?)\n  <\/div>/);
  assert.ok(block, "the credential field is one block, and is not hidden");
  assert.ok(LEGACY_HTML.indexOf('<div id="settingsView" hidden>') < LEGACY_HTML.indexOf('<div id="higgsfieldKeyField">'));
  for (const id of ["higgsfieldKey", "higgsfieldKeySaved", "higgsfieldKeyClear", "higgsfieldNote"]) {
    assert.ok(block[1].includes(`id="${id}"`), id);
    assert.equal(LEGACY_HTML.split(`id="${id}"`).length - 1, 1, id);
  }
  assert.equal(block[1].split("<input").length - 1, 1, "a single field: keyId:secret in one string");
  assert.match(block[1], /<label for="higgsfieldKey">[^<]*keyId:secret[^<]*<\/label>/);
  assert.match(block[1], /<input id="higgsfieldKey" type="password" autocomplete="off"/);
  // The note: the limits, where the credential goes, and whose bill it is.
  const note = block[1].match(/<div id="higgsfieldNote" class="note">([^<]*)<\/div>/)?.[1] ?? "";
  for (const part of ["Wan 3.0", "keyId:secret", "2–30 秒", "480p／720p／1080p", "費用以 Higgsfield 帳單為準", "瀏覽器不會直接呼叫 Higgsfield"]) {
    assert.ok(note.includes(part), part);
  }
  // Brief 019: and that it is the fallback — not needed, and not used, while the account is logged in.
  for (const part of ["備用", "已登入 Higgsfield 帳號時不需要填", "填了也不會使用", "請先登出"]) {
    assert.ok(note.includes(part), part);
  }
  // Resolution stays a choice of the three; the clip length is not typed (brief 023): a read-only display, whose note names the adapter's limits.
  const resolutions = [...LEGACY_HTML.slice(LEGACY_HTML.indexOf('<select id="resolution">')).split("</select>")[0].matchAll(/<option value="([^"]*)"/g)];
  assert.deepEqual(resolutions.map(([, value]) => value), [...HIGGSFIELD_LIMITS.resolutions]);
  assert.deepEqual(resolutions.map(([, value]) => value), ["480p", "720p", "1080p"]);
  assert.ok(LEGACY_HTML.includes('<input id="duration" type="text" value="自動" readonly>'));
  assert.ok(
    LEGACY_HTML.includes(
      `<div id="durationNote" class="note">依每段字數決定，${HIGGSFIELD_LIMITS.minDurationSec}–${HIGGSFIELD_LIMITS.maxDurationSec} 秒</div>`,
    ),
  );
  assert.ok(LEGACY_HTML.includes('<div id="durationNote" class="note">依每段字數決定，2–30 秒</div>'));
  assert.equal(LEGACY_HTML.includes('type="number"'), false, "no number is typed anywhere in the page");

  // The wiring: the login or the credential is asked for in both paths, and the note stands where a price would.
  assert.equal(POPUP_JS.split("const auth = await credentialNow();").length - 1, 2, "asked for in both paths: single clip and batch");
  assert.match(POPUP_JS, /\$\("estimate"\)\.textContent = HIGGSFIELD_COST_NOTE;/);
  // The secret is only ever sent to the ViVid server: neither the popup nor the manifest knows Higgsfield's host.
  for (const source of [POPUP_JS, API_JS_SOURCE, LEGACY_HTML, JSON.stringify(MANIFEST)]) {
    assert.equal(/higgsfield\.ai/i.test(source), false);
  }
  assert.deepEqual(MANIFEST.host_permissions, ["http://127.0.0.1/*", "http://localhost/*"]);
});

test("popup, Higgsfield from the first open: the credential field is there, and the credential is what /generate and /batches get", async (t) => {
  const moderated = "rejected by Higgsfield's content moderation (nsfw) — not billed";
  const popup = await openLocalPopup(
    "higgsfield",
    { apiKey: KEY }, // a pika key from before: it must go nowhere
    failingServer(moderated),
  );
  t.after(popup.close);
  const { $ } = popup;

  // As installed: nothing to choose. The credential field, the clip length automatic (brief 023), the resolution a choice of three.
  assert.equal($("provider"), undefined);
  assert.equal($("higgsfieldKeyField").hidden, false);
  assert.equal($("duration").value, "自動");
  assert.deepEqual($("resolution").options.map((option) => option.value), ["480p", "720p", "1080p"]);
  assert.equal($("higgsfieldKeySaved").textContent, "尚未設定");
  assert.equal(Object.hasOwn(popup.storage, "apiKey"), false, "the shared video key of before is deleted, not kept out of sight");
  await $("openSettings").fire("click");
  await popup.settle();
  assert.equal(popup.requests.some((request) => request.path === "/models"), false, "the local model list is not even asked for");

  // 快速單支 with neither a login nor a credential: the settings open saying what is needed, and nothing is sent.
  await $("closeSettings").fire("click");
  $("quickSingle").checked = true;
  await $("quickSingle").fire("change");
  assert.equal($("estimate").textContent, "費用以 Higgsfield 帳單為準");
  $("mainText").value = "a cat walks in";
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.equal($("settingsView").hidden, false);
  assert.equal($("settingsNotice").textContent, "請先登入 Higgsfield，或輸入 API key（keyId:secret）");
  assert.equal(popup.requests.some((request) => request.path === "/generate"), false);

  // Paste it: kept under its own storage key, shown masked.
  $("higgsfieldKey").value = HF_CREDENTIAL;
  await $("higgsfieldKey").fire("input");
  assert.equal(popup.storage.higgsfieldKey, HF_CREDENTIAL);
  assert.equal($("higgsfieldKeySaved").textContent, "已儲存 ••••9f3c");
  assert.equal($("higgsfieldKeyClear").hidden, false);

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
      request: { model: "alibaba/wan-3.0/text-to-video", prompt: "a cat walks in", durationSec: 2, resolution: "480p" },
    },
  }]);
  // A job the provider failed is shown as that, with its reason.
  assert.equal($("status").textContent, `failed：${moderated}`);

  // 整章: the confirm step shows the note in the place of a price, and the batch carries the credential.
  $("quickSingle").checked = false;
  await $("quickSingle").fire("change");
  $("resolution").value = "1080p";
  await $("resolution").fire("change");
  const text = chapterOf(2);
  $("mainText").value = text;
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
      scenes: plannedScenes(text).map(({ prompt }) => ({ prompt, durationSec: secondsOf(prompt), resolution: "1080p" })),
    },
  }]);
  assert.equal(batches[0].body.scenes.length, 2);

  // The credential went to /generate and /batches only; the pika key went nowhere.
  for (const request of popup.requests) {
    const carries = JSON.stringify(request).includes("hf-test-SECRET");
    assert.equal(carries, request.path === "/generate" || request.path === "/batches", `${request.method} ${request.path}`);
    assert.equal(JSON.stringify(request).includes(KEY), false, `${request.method} ${request.path}`);
  }
  assert.deepEqual(strayRequests(popup), []);

  // A malformed credential is caught in the popup: an error on screen, nothing sent.
  $("higgsfieldKey").value = "hf-test-SECRET-with-no-key-id";
  await $("higgsfieldKey").fire("input");
  const before = popup.requests.length;
  await $("startBatch").fire("click");
  await popup.settle();
  // The server was asked whether it holds a login (this one has no such route) — and nothing else.
  assert.deepEqual(popup.requests.slice(before).map((request) => `${request.method} ${request.path}`), ["GET /auth/status"]);
  assert.match($("chapterStatus").textContent, /^錯誤：Higgsfield 憑證格式不對：應為 keyId:secret/);
  assert.equal($("chapterStatus").textContent.includes("SECRET"), false);

  // 清除 removes it from the field and from storage.
  await $("higgsfieldKeyClear").fire("click");
  assert.equal($("higgsfieldKey").value, "");
  assert.equal(Object.hasOwn(popup.storage, "higgsfieldKey"), false);
});

test("popup, a Higgsfield install reopened: credential and resolution come back (the stored clip length is kept but, since brief 023, not shown), and a finished clip shows whose bill it is", async (t) => {
  // As the popup of before brief 018 stored a Higgsfield setup: with the provider and the model it had chosen.
  const stored = {
    provider: "higgsfield",
    model: "alibaba/wan-3.0/text-to-video",
    duration: "12",
    resolution: "720p",
    higgsfieldKey: HF_CREDENTIAL,
    singleJob: { id: "job-h", base: BASE, started: 0 },
  };
  const popup = await openLocalPopup(
    "higgsfield-reopened",
    stored,
    serverWith(({ method, path }) =>
      method === "GET" && path === "/jobs/job-h" ? [200, { id: "job-h", provider: "higgsfield", status: "succeeded", videoUrl: "https://cdn.example.test/clip.mp4" }] : undefined,
    ),
  );
  t.after(popup.close);
  const { $ } = popup;

  assert.equal($("higgsfieldKey").value, HF_CREDENTIAL);
  assert.equal($("higgsfieldKeySaved").textContent, "已儲存 ••••9f3c");
  // Brief 023: the length the user once chose is still in storage (below), but the field says 自動 — a clip's length follows its text.
  assert.equal($("duration").value, "自動");
  assert.equal($("resolution").value, "720p");
  // The provider and the model are no longer settings: their entries are deleted, everything else is as it was.
  assert.deepEqual(popup.storage, { duration: "12", resolution: "720p", higgsfieldKey: HF_CREDENTIAL, singleJob: stored.singleJob });
  // The last clip is back, and where a price would be the popup names the bill — no figure, no "未回報".
  assert.equal($("status").textContent, "上次生成的短片");
  assert.equal($("cost").textContent, "費用以 Higgsfield 帳單為準");
  // Opening the popup asked the server about that clip and its health — and sent the credential nowhere.
  assert.deepEqual(popup.requests.map((request) => `${request.method} ${request.path}`).sort(), ["GET /health", "GET /jobs/job-h"]);
  for (const request of popup.requests) {
    assert.equal(JSON.stringify(request).includes("hf-test"), false, `${request.method} ${request.path}`);
  }
});

test("popup, a saved comfy provider is ignored: with a Higgsfield credential stored, a single clip and a batch both go to Higgsfield — the local path is not there to send anything keyless", async (t) => {
  // Before brief 018 this storage made a keyless /generate and /batches for the local provider.
  const stored = { provider: "comfy", model: "wan2.2-ti2v-5b", duration: "5", higgsfieldKey: HF_CREDENTIAL, apiKey: KEY, quickSingle: "1", mainText: "a cat walks in" };
  const popup = await openLocalPopup("comfy-saved", stored, failingServer("stopped by the test"));
  t.after(popup.close);
  const { $ } = popup;

  // Nothing of the local provider is on screen, and its settings are out of storage.
  for (const id of ["provider", "localNote", "localModels", "localStackStatus", "videoKeyField", "llmLocalNote"]) {
    assert.equal($(id), undefined, id);
  }
  assert.deepEqual(popup.storage, { duration: "5", higgsfieldKey: HF_CREDENTIAL, quickSingle: "1", mainText: "a cat walks in" });
  assert.equal($("quickSingle").checked, true);
  assert.equal($("estimate").textContent, "費用以 Higgsfield 帳單為準", "not 本機・$0");

  await $("makeVideo").fire("click");
  await popup.settle();
  assert.equal($("settingsView").hidden, true, "the credential is there: nothing to ask for");
  assert.deepEqual(popup.requests.filter((request) => request.path === "/generate").map((request) => request.body), [
    { provider: "higgsfield", apiKey: HF_CREDENTIAL, request: { model: WAN, prompt: "a cat walks in", durationSec: 2, resolution: "480p" } },
  ]);
  assert.equal($("status").textContent, "failed：stopped by the test");

  $("quickSingle").checked = false;
  await $("quickSingle").fire("change");
  const text = chapterOf(2);
  $("mainText").value = text;
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.equal($("planHeader").textContent, "2 段・費用以 Higgsfield 帳單為準");
  await $("startBatch").fire("click");
  await popup.settle();
  assert.deepEqual(popup.requests.filter((request) => request.path === "/batches").map((request) => request.body), [
    { provider: "higgsfield", apiKey: HF_CREDENTIAL, model: WAN, scenes: plannedScenes(text).map(({ prompt }) => ({ prompt, durationSec: secondsOf(prompt), resolution: "480p" })) },
  ]);

  // Every request that generates names Higgsfield and carries its credential; the pika key went nowhere;
  // nothing was asked of the local models, and the one thing asked of an LLM was the storyboard (brief 024).
  assert.deepEqual(strayRequests(popup), []);
  for (const request of popup.requests) {
    const sent = JSON.stringify(request);
    assert.equal(sent.includes(KEY), false, `${request.method} ${request.path}`);
    assert.equal(/comfy|wan2\.2/.test(sent), false, `${request.method} ${request.path}`);
  }
  // Before each generation the server is asked, once, whether it holds a login (brief 019). Since brief 020 a
  // plan asks the same once it is on screen — to quote it in credits when it will be generated by login — and,
  // with no login held, asks for no quote and no balance.
  assert.deepEqual(
    popup.requests.map((request) => `${request.method} ${request.path}`),
    // (Brief 024: a plan is one `/split`. Brief 022 asked for the account's models before it, to size a mechanical scene by; no longer.)
    ["GET /health", "GET /auth/status", "POST /generate", "POST /split", "GET /auth/status", "GET /auth/status", "POST /batches"],
  );
  assert.equal($("creditsNote").textContent, "");
});

// ---- 懶人 mode: a scene plan with no LLM and no key (brief 016) --------------------------------------
// (Brief 024: the owner rejected the mechanical cut. Its rules and its client stay in api.js and are tested
// here as before; the popup tests of this section now hold the panel to the storyboard instead.)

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
// The server's own chunker: what `/split-lazy` really answers, for the tests of the client that is kept for it.
// (Since brief 024 no popup test runs against it: the panel never asks that route — `vividServer` answers it 404.)
import { LAZY_CHARS_PER_SCENE as SERVER_LAZY_CHARS, LAZY_MAX_SCENES, LAZY_SHOT_SUFFIX, lazySplit } from "../../server/src/lazy-split.ts";

/** `count` paragraphs of 200 characters: the stubbed LLM writes one scene per paragraph, up to twelve (`storyboard`). */
function chapterOf(count) {
  return Array.from({ length: count }, (_, i) => `第${i + 1}幕。` + "景".repeat(200 - `第${i + 1}幕。`.length - 1) + "。").join("\n\n");
}

test("分鏡方式 (the rule is kept in api.js; the popup has no such setting): 懶人 for a fresh install, 智慧 for one that already stored anything — and what is stored always wins", () => {
  assert.equal(SPLIT_LAZY, "lazy");
  assert.equal(SPLIT_LLM, "llm");
  assert.deepEqual(SPLIT_MODES, ["lazy", "llm"]);
  // Brief 018: it is not a setting any more. (Brief 024: nor is the mechanical cut the panel's way to plan — the rule below is api.js's alone.)
  assert.equal(SETTINGS_FIELDS.includes("splitMode"), false);
  assert.equal(PERSISTED.includes("splitMode"), false);
  assert.ok(RETIRED_KEYS.includes("splitMode"));
  assert.equal(/splitModeFor|\bSPLIT_(LAZY|LLM|MODES)\b/.test(POPUP_JS), false);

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
  // Brief 024: the page no longer says any of it — the mechanical cut is not offered, so its numbers are not the owner's to read.
  assert.equal(LEGACY_HTML.includes(`每段約 ${LAZY_CHARS_PER_SCENE} 字`), false);
  assert.equal(LEGACY_HTML.includes(`一次最多 ${LAZY_PLAN_SCENES} 段`), false);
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

test("the settings have no 分鏡方式 selector (brief 026: the engine is chosen in the block above this one, which has its own test): one block, 「分鏡：本機 LLM」, with the LLM's address and model and no key — its notes say who writes the scenes, that it must be on this machine, and what happens to 18+ text (brief 024)", () => {
  for (const id of ["splitMode", "llmFields", "llmMature", "lazyNote"]) {
    assert.equal(LEGACY_HTML.includes(`id="${id}"`), false, id);
  }
  // The mechanical cut is not offered, by any of its names — and there is no other mode to name.
  assert.equal(/智慧|懶人|機械|免 key|split-lazy/.test(LEGACY_HTML), false, "there is no other mode to name");

  // The block: a title, two labelled fields on the defaults of api.js, two notes. Nothing in it is a secret, and nothing in it is a choice.
  assert.deepEqual([...LLM_BLOCK.matchAll(/ id="([^"]+)"/g)].map(([, id]) => id), ["llmBlock", "llmBaseUrl", "llmModel", "llmNote", "matureNote"]);
  assert.match(LLM_BLOCK, /<div class="label">分鏡：本機 LLM<\/div>/);
  assert.match(LLM_BLOCK, /<label for="llmBaseUrl">Base URL<\/label>\s*<input id="llmBaseUrl" type="url" autocomplete="off" spellcheck="false" value="[^"]+">/);
  assert.match(LLM_BLOCK, /<label for="llmModel">Model<\/label>\s*<input id="llmModel" type="text" autocomplete="off" spellcheck="false" value="[^"]+">/);
  assert.equal(LLM_BLOCK.match(/<input id="llmBaseUrl"[^>]* value="([^"]+)">/)[1], LOCAL_LLM_BASE_URL);
  assert.equal(LLM_BLOCK.match(/<input id="llmModel"[^>]* value="([^"]+)">/)[1], STORYBOARD_LLM_MODEL);
  assert.equal(LLM_BLOCK.split("<input").length - 1, 2);
  assert.equal(/type="password"|<select|<textarea|<button|type="checkbox"/.test(LLM_BLOCK), false);
  // What the plan is, said plainly: who writes it and why, where that LLM has to be, that no key is involved,
  // that the model has to be running already — and that a failure is an error, not another way of cutting.
  const note = LLM_BLOCK.match(/<div id="llmNote" class="note">([^<]*)<\/div>/)?.[1] ?? "";
  for (const part of ["角色設定", "在每一段重複同一個角色的描述", "3–12 段", "必須在這台機器上", "http://127.0.0.1", "http://localhost", "不需要 key", "不會送出任何 key", "正在執行", "直接顯示錯誤", "不會改用別的方式切段"]) {
    assert.ok(note.includes(part), part);
  }
  // And what happens to 18+ text: the LLM softens it, Higgsfield's moderation may still refuse a clip, and that clip is not billed.
  assert.match(LLM_BLOCK, /<div id="matureNote" class="note">[^<]*18\+[^<]*含蓄[^<]*內容審核仍可能拒絕[^<]*不計費[^<]*<\/div>/);
  // It is in the settings view, in plain sight: not hidden, not inside the 進階 fold.
  assert.ok(LEGACY_HTML.indexOf('<div id="settingsView" hidden>') < LEGACY_HTML.indexOf('<div id="llmBlock">'));
  assert.equal(/<div id="llmBlock"[^>]*hidden/.test(LEGACY_HTML), false);
  const fold = LEGACY_HTML.match(/<details id="settingsAdvanced">([\s\S]*?)<\/details>/);
  assert.equal(/llm/i.test(fold[1]), false);
  assert.equal(/\$\("(llmBlock|llmNote|matureNote)"\)/.test(POPUP_JS), false, "nothing hides it, nothing rewrites it");

  // (Brief 026: of the two engines, this is the one that goes to the server.)
  // makePlan has one way to make a plan there: the two fields, through the one rule that can only name this machine
  // and can only send an empty key, to the one route — with the 18+ mode api.js fixes.
  assert.match(POPUP_JS, /const llm = storyboardLlm\(\$\("llmBaseUrl"\)\.value, \$\("llmModel"\)\.value\);\n    plan = await splitText\(serverUrl\(\), \{ text, llm, mature: STORYBOARD_MATURE \}\);/);
  assert.equal(POPUP_JS.split("splitText(").length - 1, 1);
  assert.equal(POPUP_JS.split("storyboardLlm(").length - 1, 1);
  assert.equal(STORYBOARD_MATURE, "adapt");
  // No other way is left in the wiring: the mechanical cut is not imported, not called and not named, and a
  // failure is thrown on as what it is — never caught into a plan of another kind.
  assert.equal(/isLazy|splitLazy|buildLazySplitBody|split-lazy|LAZY_|sceneCharsFor|planPromptMax|charsPerScene/.test(POPUP_JS), false);
  assert.match(POPUP_JS, /\} catch \(err\) \{\n    throw new Error\(storyboardProblem\(err\)\);\n  \}/);
  assert.equal(/llmConfig|buildLlm|apiKey: ""|llmApiKey/.test(POPUP_JS), false, "the empty key is api.js's to write; popup.js has no key of an LLM to read");
});

test("popup, nothing stored and 本機 LLM chosen (since brief 026 the advanced engine): 製作影片 asks the LLM on this machine for the storyboard — no key — shows its character bible for review, and the plan goes to Higgsfield as it is (brief 024)", async (t) => {
  const popup = await openLocalPopup("storyboard-fresh", {}, failingServer());
  t.after(popup.close);
  const { $ } = popup;

  // No 分鏡方式, no key field for an LLM, and nothing left of the mechanical cut — in the main view or in the settings.
  for (const id of ["splitMode", "llmKeyField", "llmFields", "llmLocalNote", "lazyNote"]) {
    assert.equal($(id), undefined, id);
  }
  assert.equal($("llmBlock").hidden, false);
  assert.equal(Object.hasOwn(popup.storage, "splitMode"), false, "there is no mode to write down");
  assert.equal($("estimate").textContent, PLAN_NOTE);
  assert.equal($("styleBlock").hidden, true, "no plan, no character bible");

  const text = chapterOf(3);
  $("mainText").value = text;
  await $("makeVideo").fire("click");
  await popup.settle();

  // Straight to the server: the settings did not open to ask for anything.
  assert.equal($("settingsView").hidden, true);
  assert.equal($("settingsNotice").textContent, "");
  assert.deepEqual(popup.requests.filter((request) => request.path.startsWith("/split")), [
    { method: "POST", path: "/split", body: { text, llm: { baseUrl: "http://127.0.0.1:11434/v1", model: "qwen2.5:7b-instruct", apiKey: "" }, mature: "adapt" } },
  ]);
  const plan = storyboard(text);
  assert.equal(plan.scenes.length, 3);
  assert.equal($("planHeader").textContent, "3 段・費用以 Higgsfield 帳單為準");
  assert.equal($("chapterStatus").textContent, PLAN_READY);
  // The character bible is on screen as the LLM wrote it, to be read before anything is generated.
  assert.equal($("styleBlock").hidden, false);
  assert.equal($("planStyle").textContent, BIBLE);
  assert.equal($("confirm").hidden, false);
  assert.equal($("estimate").textContent, "", "with a plan on screen the header is what says whose bill it is");
  assert.equal(popup.requests.some((request) => request.path === "/batches" || request.path === "/generate"), false, "a plan is only a plan until 開始生成");
  assert.equal(Object.keys(popup.storage).some((key) => /key/i.test(key)), false, "no key was written along the way");
  // The plan is kept like any other: prompts as the LLM wrote them — each repeating the cast's descriptors — and its bible with it.
  assert.deepEqual(popup.storage.chapterDraft.scenes.map((scene) => scene.prompt), plan.scenes.map((scene) => scene.prompt));
  assert.ok(plan.scenes.every((scene) => scene.prompt.startsWith(CAST)));
  assert.ok(plan.scenes[0].prompt.startsWith(`${CAST} 第1幕。景景`));
  assert.equal(popup.storage.chapterDraft.style, BIBLE);
  // Nothing about where or how long it would run locally is kept with it.
  assert.deepEqual(Object.keys(popup.storage.chapterDraft).sort(), ["base", "batchId", "scenes", "style"]);

  // 開始生成 needs the one credential there is; with it the plan goes out as it is.
  await $("openSettings").fire("click");
  $("higgsfieldKey").value = HF_CREDENTIAL;
  await $("higgsfieldKey").fire("input");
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
      scenes: plan.scenes.map(({ prompt }) => ({ prompt, durationSec: secondsOf(prompt), resolution: "480p" })),
    },
  }]);
  // The mechanical cut was never asked, and nothing of the LLM went anywhere but into that one `/split`:
  // the bible is for reading — it is in no request — and the Higgsfield credential did not go to the LLM's route.
  assert.equal(popup.requests.some((request) => request.path === "/split-lazy"), false);
  for (const request of popup.requests) {
    const sent = JSON.stringify(request);
    assert.equal(/llmApiKey|openrouter/.test(sent), false, `${request.method} ${request.path}`);
    assert.equal(sent.includes(BIBLE), false, `${request.method} ${request.path}`);
    if (request.path !== "/split") {
      assert.equal(/"llm"|11434/.test(sent), false, `${request.method} ${request.path}`);
    } else {
      assert.equal(sent.includes("hf-test"), false, "the Higgsfield credential is not the LLM's");
    }
  }
  assert.deepEqual(strayRequests(popup), []);
});

test("popup, an install that was on 智慧 with a cloud LLM key: the key and the mode are deleted and never leave; the cloud address that is left is refused — an error, no request, no mechanical cut — until the field names this machine; the next open is the same (brief 024)", async (t) => {
  const stored = { splitMode: "llm", llmBaseUrl: CLOUD_LLM_BASE_URL, llmModel: CLOUD_LLM_MODEL, llmApiKey: LLM_KEY, llmMature: "off", higgsfieldKey: HF_CREDENTIAL };
  const popup = await openLocalPopup("was-llm", stored, failingServer());
  t.after(popup.close);
  const { $ } = popup;

  // The key, the mode and the 18+ switch: no field for them, no entry in storage. The address and the model are
  // the two fields of brief 024, as they were typed — nothing is swapped for a default behind the owner's back.
  assert.equal($("splitMode"), undefined);
  assert.equal($("llmApiKey"), undefined);
  assert.deepEqual(popup.storage, { higgsfieldKey: HF_CREDENTIAL, llmBaseUrl: CLOUD_LLM_BASE_URL, llmModel: CLOUD_LLM_MODEL });
  assert.equal($("llmBaseUrl").value, CLOUD_LLM_BASE_URL);
  assert.equal($("llmModel").value, CLOUD_LLM_MODEL);
  assert.equal($("estimate").textContent, PLAN_NOTE);

  // 製作影片 with that address: a cloud service is not this machine. Nothing is asked — not of it, not of the
  // server, not of the mechanical cut — and the error says what is wrong and where to fix it.
  const text = chapterOf(2);
  $("mainText").value = text;
  const before = popup.requests.length;
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.deepEqual(popup.requests.slice(before), []);
  assert.equal(
    $("chapterStatus").textContent,
    "錯誤：沒有產生分鏡：分鏡的 LLM 必須在這台機器上：Base URL 只接受 http://127.0.0.1 或 http://localhost（目前填的是 openrouter.ai）\n請到「設定」裡的「分鏡：本機 LLM」確認 Base URL（必須在這台機器上）和 Model，並確認那個模型已經在執行。ViVid 不會改用機械切段。",
  );
  assert.equal($("confirm").hidden, true);
  assert.equal($("styleBlock").hidden, true);
  assert.equal(Object.hasOwn(popup.storage, "chapterDraft"), false, "no plan was made some other way");

  // The owner points the field at this machine (the model id stays theirs): now the storyboard is asked for — without a key.
  await $("openSettings").fire("click");
  $("llmBaseUrl").value = LOCAL_LLM_BASE_URL;
  await $("llmBaseUrl").fire("input");
  assert.equal(popup.storage.llmBaseUrl, LOCAL_LLM_BASE_URL);
  await $("closeSettings").fire("click");
  await $("makeVideo").fire("click");
  await popup.settle();
  await $("startBatch").fire("click");
  await popup.settle();

  assert.deepEqual(popup.requests.filter((request) => request.path.startsWith("/split")), [
    { method: "POST", path: "/split", body: { text, llm: { baseUrl: LOCAL_LLM_BASE_URL, model: CLOUD_LLM_MODEL, apiKey: "" }, mature: "adapt" } },
  ]);
  assert.equal(popup.requests.filter((request) => request.path === "/batches").length, 1);
  for (const request of popup.requests) {
    assert.equal(JSON.stringify(request).includes(LLM_KEY), false, `${request.method} ${request.path}`);
    // The Higgsfield credential goes where a video key always went — the batch — and nowhere else.
    assert.equal(JSON.stringify(request).includes(HF_CREDENTIAL), request.path === "/batches", `${request.method} ${request.path}`);
  }
  assert.deepEqual(strayRequests(popup), []);
  popup.close();

  // The next open, from what that session stored: still no mode and no LLM key — the two fields, and the plan.
  const reopened = await openLocalPopup("was-llm-reopened", popup.storage, failingServer());
  t.after(reopened.close);
  assert.deepEqual(Object.keys(reopened.storage).sort(), ["chapterDraft", "higgsfieldKey", "llmBaseUrl", "llmModel"]);
  assert.equal(Object.keys(reopened.storage).some((key) => /llmApiKey|llmMature|splitMode|provider|^model$/i.test(key)), false, Object.keys(reopened.storage).join(","));
  assert.equal(reopened.$("llmBaseUrl").value, LOCAL_LLM_BASE_URL);
  assert.equal(reopened.$("llmModel").value, CLOUD_LLM_MODEL);
  reopened.$("mainText").value = text;
  await reopened.$("makeVideo").fire("click");
  await reopened.settle();
  assert.equal(reopened.requests.some((request) => request.path === "/split-lazy"), false);
  assert.equal(reopened.requests.filter((request) => request.path === "/split").length, 1);
  for (const request of reopened.requests) {
    assert.equal(JSON.stringify(request).includes(LLM_KEY), false, `${request.method} ${request.path}`);
  }
  assert.deepEqual(strayRequests(reopened), []);
});

test("popup, a long text: the scene count is the LLM's — 3 to 12, here 10 — not 20; the whole plan is one batch, and nothing is said to have been left out (brief 024)", async (t) => {
  const popup = await openLocalPopup("storyboard-long", { higgsfieldKey: HF_CREDENTIAL }, failingServer());
  t.after(popup.close);
  const { $ } = popup;

  $("mainText").value = chapterOf(30);
  await $("makeVideo").fire("click");
  await popup.settle();
  // Thirty paragraphs, and the plan is ten scenes: the LLM merges beats. (The mechanical cut made 20 and dropped the rest.)
  assert.equal($("planHeader").textContent, "10 段・費用以 Higgsfield 帳單為準");
  assert.equal($("chapterStatus").textContent, PLAN_READY);
  assert.equal(/最多 \d+ 段|沒有排進分鏡|分次貼上|排滿/.test($("chapterStatus").textContent), false);
  assert.equal(popup.storage.chapterDraft.scenes.length, 10);
  const drafted = popup.storage.chapterDraft.scenes.map((scene) => scene.prompt);
  assert.deepEqual(drafted, plannedScenes(chapterOf(30)).map((scene) => scene.prompt));
  // The whole text is in the plan, in order — the last paragraph too.
  assert.ok(drafted[0].startsWith(`${CAST} 第1幕。`));
  for (let n = 1; n <= 30; n += 1) {
    assert.ok(drafted[Math.floor((n - 1) / 3)].includes(`第${n}幕。`), `第${n}幕`);
  }

  await $("startBatch").fire("click");
  await popup.settle();
  const [batch] = popup.requests.filter((request) => request.path === "/batches");
  assert.equal(batch.body.scenes.length, 10);
  assert.equal(batch.body.provider, "higgsfield");

  // Twelve beats are twelve scenes, three are three: the panel asks for no count and keeps what it is given.
  for (const count of [12, 3]) {
    $("mainText").value = chapterOf(count);
    await $("makeVideo").fire("click");
    await popup.settle();
    assert.equal($("planHeader").textContent, `${count} 段・費用以 Higgsfield 帳單為準`);
    assert.equal($("chapterStatus").textContent, PLAN_READY);
  }
  // No request for a plan named a scene count or a size (`strayRequests` holds a `/split` to exactly text, llm, mature).
  assert.equal(popup.requests.filter((request) => request.path === "/split").length, 3);
  assert.equal(/maxScenes|targetScenes|charsPerScene/.test(JSON.stringify(popup.requests)), false);
  assert.deepEqual(strayRequests(popup), []);
});

test("popup, a saved LLM setup that would have demanded a key (智慧, a cloud base URL, no key): no key is asked for — the address is refused as not this machine, and once the field is emptied the default on this machine writes the plan; an empty text is an error, not a request", async (t) => {
  // Before brief 018 this storage opened the settings on the LLM key field at 製作影片.
  const popup = await openLocalPopup("was-llm-keyless", { splitMode: "llm", llmBaseUrl: CLOUD_LLM_BASE_URL }, failingServer());
  t.after(popup.close);
  const { $ } = popup;
  assert.deepEqual(popup.storage, { llmBaseUrl: CLOUD_LLM_BASE_URL });
  $("mainText").value = chapterOf(2);
  await $("makeVideo").fire("click");
  await popup.settle();
  // The settings do not open to demand a key: there is none to give. What is wrong is said where the plan would be.
  assert.equal($("settingsView").hidden, true);
  assert.equal($("settingsNotice").textContent, "");
  assert.deepEqual(popup.requests.filter((request) => request.path.startsWith("/split")), []);
  assert.match($("chapterStatus").textContent, /^錯誤：沒有產生分鏡：分鏡的 LLM 必須在這台機器上/);
  assert.equal(/key|金鑰/i.test($("chapterStatus").textContent), false);
  assert.equal($("confirm").hidden, true);

  // Emptied, the field is the default — the LLM on this machine — and its entry is gone from storage.
  await $("openSettings").fire("click");
  $("llmBaseUrl").value = "  ";
  await $("llmBaseUrl").fire("input");
  assert.deepEqual(popup.storage, {});
  await $("closeSettings").fire("click");
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.deepEqual(popup.requests.filter((request) => request.path.startsWith("/split")), [
    { method: "POST", path: "/split", body: { text: chapterOf(2), llm: { baseUrl: LOCAL_LLM_BASE_URL, model: STORYBOARD_LLM_MODEL, apiKey: "" }, mature: "adapt" } },
  ]);
  assert.equal($("planHeader").textContent, "2 段・費用以 Higgsfield 帳單為準");
  // An empty text is an error on screen, not a request.
  const before = popup.requests.length;
  $("mainText").value = "  \n ";
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.equal(popup.requests.length, before);
  assert.equal($("chapterStatus").textContent, "錯誤：請先抓取或貼上文字");
  assert.deepEqual(strayRequests(popup), []);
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

test("the settings have a Higgsfield 帳號 block — 狀態, 用 Higgsfield 登入, 登出 — first, and the API credential right after it as the fallback", () => {
  const block = LEGACY_HTML.match(/<div id="higgsfieldAccount">([\s\S]*?)\n  <\/div>/);
  assert.ok(block, "the account is one block of the settings view");
  assert.ok(LEGACY_HTML.indexOf('<div id="settingsView" hidden>') < LEGACY_HTML.indexOf('<div id="higgsfieldAccount">'));
  for (const id of ["accountStatus", "accountLogin", "accountLogout", "accountNote"]) {
    assert.ok(block[1].includes(`id="${id}"`), id);
    assert.equal(LEGACY_HTML.split(`id="${id}"`).length - 1, 1, id);
  }
  assert.match(block[1], /<div class="label">Higgsfield 帳號<\/div>/);
  assert.match(block[1], /<button id="accountLogin" type="button">用 Higgsfield 登入<\/button>/);
  assert.match(block[1], /<button id="accountLogout" type="button" hidden>登出<\/button>/);
  // Nothing is typed here: no field, least of all one for a secret.
  assert.equal(/<input|<textarea|<select|type="password"/.test(block[1]), false);
  // The note: where the login is kept, that a restart ends it — and, since brief 019, that the login is what
  // generates: no credential needed, the model Higgsfield's to choose, the bill Higgsfield's.
  const note = block[1].match(/<div id="accountNote" class="note">([^<]*)<\/div>/)?.[1] ?? "";
  for (const part of ["新分頁", "記憶體", "不會進到瀏覽器", "不會寫進磁碟", "重新啟動後要重新登入", "http://127.0.0.1:8787", "已登入時，按「製作影片」就直接用這個帳號生成", "不需要 API 憑證", "模型由 Higgsfield 自動選擇", "解析度設定不適用", "費用以 Higgsfield 帳單為準"]) {
    assert.ok(note.includes(part), part);
  }
  assert.equal(/影片 API key/.test(note), false, "there is no other key to point at");
  // What brief 017 had to say here is no longer true, and no longer said — anywhere in the popup.
  assert.equal(/還不會用來生成影片|生成仍然使用/.test(LEGACY_HTML + POPUP_JS), false);

  // The fallback: the API credential field, one password input, in a block of its own — after
  // the account (the login comes first), before the notes and the 進階 fold, and never hidden.
  assert.equal(block[1].includes('id="higgsfieldKey"'), false);
  assert.match(LEGACY_HTML, /<input id="higgsfieldKey" type="password" autocomplete="off"/);
  // (Brief 020: what the login can be told — its model, its character image — sits between the two, with the account it belongs to.
  // Brief 024: where the note about the mechanical cut stood, the block of the storyboard's LLM stands.)
  const order = ['<div id="settingsView" hidden>', 'id="serverUrl"', '<div id="higgsfieldAccount">', '<div id="higgsfieldTools">', '<div id="higgsfieldKeyField">', '<div id="llmBlock">', '<details id="settingsAdvanced">'].map((mark) => LEGACY_HTML.indexOf(mark));
  assert.ok(order.every((at) => at !== -1), order.join(","));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.equal(LEGACY_HTML.split('type="password"').length - 1, 1);
  assert.equal(LEGACY_HTML.split("<section").length - 1, 2);
  assert.equal(LEGACY_HTML.split('class="card"').length - 1, 2);
  // Nothing of the login is a setting: no storage key for it, so nothing of it is ever written to chrome.storage.
  for (const key of PERSISTED) {
    assert.equal(/account|auth|token|login|state/i.test(key), false, key);
  }

  // The wiring: one place opens a tab; the popup knows no authorization host of its own. What that place is
  // handed is the URL the server gave for a login — or, since brief 020, one of the extension's own two pages.
  // One tab opener for Studio/extension pages; login has its own popup-window opener (with a tab fallback).
  assert.equal(POPUP_JS.split("chrome.tabs.create(").length - 1, 2);
  assert.match(POPUP_JS, /await chrome\.tabs\.create\(\{ url \}\);/);
  assert.match(POPUP_JS, /async function openTab\(url\) \{\n  await chrome\.tabs\.create\(\{ url \}\);\n\}/);
  assert.match(POPUP_JS, /chrome\.windows\.create\(\{ url, type: "popup", width: 520, height: 760, focused: true \}\)/);
  assert.match(POPUP_JS, /await openLogin\(url\);/);
  assert.match(POPUP_JS, /await closeLoginWindow\(\);/);
  assert.deepEqual(
    [...POPUP_JS.matchAll(/openTab\(([^)]*\)?)\)/g)].map(([, argument]) => argument),
    ["url", "studio.studioUrl", 'chrome.runtime.getURL("app.html")', 'chrome.runtime.getURL("app.html#settings")'],
    "the definition, the login's URL, since brief 027 the project's address in Studio, and the two pages of the launcher",
  );
  // That third one is only handed over when it is a plain https address.
  assert.match(POPUP_JS, /if \(isStudioUrl\(studio\.studioUrl\)\) \{\n    await openTab\(studio\.studioUrl\);\n  \}/);
  assert.match(POPUP_JS, /\$\("accountLogin"\)\.addEventListener\("click", loginAccount\);/);
  assert.match(POPUP_JS, /\$\("accountLogout"\)\.addEventListener\("click", logoutAccount\);/);
  for (const source of [POPUP_JS, API_JS_SOURCE, LEGACY_HTML, JSON.stringify(MANIFEST)]) {
    assert.equal(/higgsfield\.ai|_clerk|oauth-authorization-server|github\.io/i.test(source), false);
    assert.equal(/access_token|refresh_token|code_verifier|client_secret/i.test(source), false);
  }
  // Opening a tab needs no permission of its own. (The two after `scripting` are the side panel's: brief 022. The last is brief 026's.)
  assert.deepEqual(MANIFEST.permissions, ["storage", "activeTab", "scripting", "sidePanel", "tabs", "windows", "offscreen"]);
  assert.deepEqual(MANIFEST.host_permissions, ["http://127.0.0.1/*", "http://localhost/*"]);
  // Brief 018: Higgsfield is not one option among several — no other is offered.
  assert.equal(DEFAULT_PROVIDER, "higgsfield");
  assert.equal(/<option value="(pika|fal|comfy)"/.test(LEGACY_HTML), false);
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
  const base = vividServer();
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
  const popup = await openLocalPopup("account", {}, accountServer(account), timers.globals);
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
  // The login asked nothing of the routes the popup no longer uses, and generated nothing.
  assert.deepEqual(strayRequests(popup), []);
  assert.equal(popup.requests.some((request) => request.path === "/generate" || request.path === "/batches"), false);
});

test("popup, Higgsfield 帳號: a login that cannot finish opens no tab — wrong port, an old server, a refused start, a URL that is not https", async (t) => {
  // The server in use is on another port: the redirect would land on nothing.
  const timers = handTimers();
  const account = { authenticated: false };
  const other = await openLocalPopup("account-port", { serverUrl: "http://127.0.0.1:9000" }, accountServer(account), timers.globals);
  await other.$("openSettings").fire("click");
  await other.$("accountLogin").fire("click");
  await other.settle();
  assert.deepEqual(other.tabs, []);
  assert.match(other.$("accountStatus").textContent, /^帳號登入完成後，瀏覽器會回到 http:\/\/127\.0\.0\.1:8787，但目前的 Server URL 是 http:\/\/127\.0\.0\.1:9000/);
  assert.equal(timers.pending.size, 0, "nothing to wait for");
  other.close();

  // The server could not start a login: its reason is shown.
  account.startError = "could not reach Higgsfield's OAuth metadata (the request failed)";
  const refused = await openLocalPopup("account-refused", {}, accountServer(account), handTimers().globals);
  await refused.$("openSettings").fire("click");
  await refused.$("accountLogin").fire("click");
  await refused.settle();
  assert.deepEqual(refused.tabs, []);
  assert.equal(refused.$("accountStatus").textContent, "無法開始登入：could not reach Higgsfield's OAuth metadata (the request failed)");
  assert.equal(refused.$("accountLogin").disabled, false, "the button is free for another try");
  refused.close();

  // A URL that is not https is never opened, whatever server sent it.
  for (const loginUrl of ["javascript:alert(1)", "http://auth.example/oauth/authorize", "chrome://settings"]) {
    const odd = await openLocalPopup(`account-odd-${loginUrl.length}`, {}, accountServer({ authenticated: false, loginUrl }), handTimers().globals);
    await odd.$("openSettings").fire("click");
    await odd.$("accountLogin").fire("click");
    await odd.settle();
    assert.deepEqual(odd.tabs, [], loginUrl);
    assert.equal(odd.$("accountStatus").textContent, "無法開始登入：server did not return a login URL");
    odd.close();
  }

  // A server from before brief 017 has no /auth routes: the settings say so, and everything else works as it did.
  const old = await openLocalPopup("account-old", {}, vividServer(), handTimers().globals);
  t.after(old.close);
  await old.$("openSettings").fire("click");
  await old.settle();
  assert.equal(old.$("accountStatus").textContent, "這個 server 還不支援帳號登入（請更新 server）");
  assert.equal(old.$("accountLogin").hidden, false);
  assert.equal(old.$("accountLogout").hidden, true);
  assert.equal(old.$("healthResult").textContent, "連線正常");
});

test("popup, Higgsfield 帳號: closing the settings stops the polling; Higgsfield not confirming a logout is said; a login is what generates — no credential asked for, none sent", async (t) => {
  const timers = handTimers();
  const account = { authenticated: false, revoked: false, expiresAt: new Date(Date.now() + 30 * 60 * 1000 + 5000).toISOString() };
  const generated = [];
  const popup = await openLocalPopup(
    "account-fallback",
    {},
    accountServer(account, (request) => {
      if (request.method === "POST" && request.path === "/generate") {
        generated.push(request.body);
        return [201, { id: "job-a", provider: Object.hasOwn(request.body, "apiKey") ? "higgsfield" : "higgsfield-mcp", status: "failed", error: "stop here" }];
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

  // Logged in, no API credential (brief 019): 製作影片 generates with the account. The settings do not open,
  // nothing red is shown, and the request has no apiKey field at all.
  assert.equal($("higgsfieldKeyField").hidden, false, "the API credential field is there, as the fallback");
  await $("closeSettings").fire("click");
  $("quickSingle").checked = true;
  await $("quickSingle").fire("change");
  $("mainText").value = "a cat walks in";
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.equal($("settingsView").hidden, true, "nothing is asked for");
  assert.equal($("settingsNotice").textContent, "");
  assert.deepEqual(generated, [{ provider: "higgsfield", request: { model: WAN, prompt: "a cat walks in", durationSec: 2, resolution: "480p" } }]);
  assert.equal($("status").textContent, "failed：stop here", "the job's own outcome is what is shown");
  // A credential typed in while logged in is kept — and stays home: the login is still what generates.
  await $("openSettings").fire("click");
  $("higgsfieldKey").value = "hf-key-id:hf-test-SECRET";
  await $("higgsfieldKey").fire("input");
  assert.equal(popup.storage.higgsfieldKey, "hf-key-id:hf-test-SECRET");
  await $("closeSettings").fire("click");
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.equal(generated.length, 2);
  assert.deepEqual(generated[1], generated[0]);
  for (const request of popup.requests) {
    assert.equal(JSON.stringify(request).includes("hf-test-SECRET"), false, `${request.method} ${request.path}: the credential went nowhere while logged in`);
  }
  assert.deepEqual(strayRequests(popup), []);

  // 登出 when Higgsfield does not confirm the revocation: forgotten here, and the user is told what is left to do.
  await $("openSettings").fire("click");
  await popup.settle();
  await $("accountLogout").fire("click");
  await popup.settle();
  assert.match($("accountStatus").textContent, /^已登出：這台 server 已經清除登入資料，但 Higgsfield 沒有確認撤銷/);
  assert.equal($("accountLogin").hidden, false);
  assert.equal($("accountLogout").hidden, true);

  // Logged out — the one way the saved credential takes over: now it is what /generate gets.
  await $("closeSettings").fire("click");
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.equal(generated.length, 3);
  assert.deepEqual(generated[2], { provider: "higgsfield", apiKey: "hf-key-id:hf-test-SECRET", request: generated[0].request });
  for (const request of popup.requests.filter((candidate) => candidate.path.startsWith("/auth"))) {
    assert.equal(JSON.stringify(request).includes("hf-test-SECRET"), false, "the API credential is not sent to the account routes");
  }
  assert.deepEqual(strayRequests(popup), []);
});

// ---- Higgsfield-only popup (brief 018): the other providers stay in the tree, not in the flow ----------

import * as API from "../api.js";

/**
 * Exports of api.js that belong to what the popup does not offer — pika and fal, local
 * generation, a cloud text LLM with its key, models by Hugging Face link and, since brief 024,
 * the mechanical cut (`/split-lazy`) with the scene sizing that went with it. They stay in the
 * file (like the adapters and the server routes they go with); `popup.js` imports none of them.
 * (`splitText` left this list with brief 024: the storyboard is the one `/split` the panel makes.)
 */
const HIDDEN_FROM_POPUP = [
  "MODELS",
  "DEFAULT_PROVIDER",
  "LOCAL_PROVIDERS",
  "isLocal",
  "keyFieldFor",
  "LOCAL_LLM_BASE_URL",
  "LOCAL_LLM_MODEL",
  "CLOUD_LLM_BASE_URL",
  "CLOUD_LLM_MODEL",
  "llmDefaults",
  "buildLlm",
  "SPLIT_LAZY",
  "SPLIT_LLM",
  "SPLIT_MODES",
  "splitModeFor",
  "LAZY_PLAN_SCENES",
  "LAZY_CHARS_PER_SCENE",
  "LAZY_CHARS_PER_SCENE_RANGE",
  "LAZY_PROMPT_OVERHEAD",
  "buildLazySplitBody",
  "splitLazy",
  "sceneCharsFor",
  "estimateCost",
  "LOCAL_BENCHMARK",
  "estimateTime",
  "describeTime",
  "waitBudgetMs",
  "listModels",
  "downloadModel",
  "cancelModelDownload",
  "formatBytes",
  "describeDownload",
  "describeModels",
  "deleteScene",
];

test("brief 018: popup.js imports nothing of the hidden providers — nor, since brief 024, of the mechanical cut — and api.js still has every one of those exports", () => {
  const imported = POPUP_JS.match(/import \{([\s\S]*?)\} from "\.\/api\.js";/)[1].split(",").map((name) => name.trim()).filter(Boolean);
  assert.ok(imported.length > 20, "the import list was read");
  assert.equal(POPUP_JS.split('from "./api.js"').length - 1, 1, "one import of api.js, and that list is all of it");
  assert.equal(/import\(/.test(POPUP_JS), false, "and no dynamic one");
  for (const name of HIDDEN_FROM_POPUP) {
    assert.equal(imported.includes(name), false, `popup.js imports ${name}`);
    assert.equal(new RegExp(`\\b${name}\\b`).test(POPUP_JS), false, `popup.js mentions ${name}`);
    // Retained, not deleted: the code of the other providers is still there for whoever brings the choice back.
    assert.ok(Object.hasOwn(API, name), `api.js no longer exports ${name}`);
  }
  // Everything it does import exists, and is used.
  for (const name of imported) {
    assert.ok(Object.hasOwn(API, name), `popup.js imports ${name}, which api.js does not export`);
    assert.ok(POPUP_JS.split(new RegExp(`\\b${name}\\b`)).length - 1 >= 2, `${name} is imported and never used`);
  }
  // What it needs for the one path: the plan (brief 024: the storyboard, from the LLM on this machine), the request — by login or by credential (brief 019) — and the account.
  for (const name of ["storyboardLlm", "splitText", "storyboardProblem", "generationAuth", "buildBodyFor", "generate", "createBatch", "getBatch", "stitchBatch", "regenerateScene", "usableSettings", "startLogin", "authStatus", "logout", "HIGGSFIELD_COST_NOTE"]) {
    assert.ok(imported.includes(name), name);
  }
  // It spells no route itself — the plan's is api.js's, behind `splitText` — and nothing of the mechanical cut or of /models, by any spelling.
  assert.equal(/["'`/]split\b|split-lazy|\/models/.test(POPUP_JS), false);
});

test("brief 018: usableSettings — a saved comfy provider, a local video model, an LLM's key, mode and 18+ switch and another provider's key are ignored; what Higgsfield takes is restored, and (brief 024) the storyboard LLM's address and model as they were typed", () => {
  // An install left on 全本機模式: of its video settings nothing comes back but the clip length, which Wan 3.0 also
  // takes. Brief 024: where its local LLM is and which model it runs are settings again, and come back too.
  assert.deepEqual(
    usableSettings({ provider: "comfy", model: "wan2.2-ti2v-5b", duration: "5", splitMode: "llm", llmBaseUrl: "http://127.0.0.1:11434/v1", llmModel: "hf.co/unsloth/Qwen4-35B-A3B-GGUF:UD-Q3_K_XL", llmMature: "off" }),
    { duration: "5", llmBaseUrl: "http://127.0.0.1:11434/v1", llmModel: "hf.co/unsloth/Qwen4-35B-A3B-GGUF:UD-Q3_K_XL" },
  );
  // As typed — an address that is not this machine is restored like any other, to be refused, in words, when a
  // plan is asked for (`storyboardLlm`): never swapped for the default behind the owner's back. The key is not restored.
  assert.deepEqual(usableSettings({ llmBaseUrl: "https://openrouter.ai/api/v1", llmModel: "deepseek/deepseek-chat", llmApiKey: "sk-llm" }), { llmBaseUrl: "https://openrouter.ai/api/v1", llmModel: "deepseek/deepseek-chat" });
  assert.deepEqual(usableSettings({ llmBaseUrl: "", llmModel: 7 }), {});
  // A pika install: its key, its model and its LLM key are not settings; the server and the credential are.
  assert.deepEqual(
    usableSettings({ provider: "pika", model: "pika/pika-h3-flex/text-to-video", apiKey: KEY, llmApiKey: "sk-llm", serverUrl: "http://192.168.1.20:8787", higgsfieldKey: HF_CREDENTIAL, resolution: "720p" }),
    { serverUrl: "http://192.168.1.20:8787", higgsfieldKey: HF_CREDENTIAL, resolution: "720p" },
  );
  // Whatever a retired key says, it is never in the answer — and never changes it.
  for (const key of RETIRED_KEYS) {
    for (const value of ["comfy", "higgsfield", "llm", "1", KEY]) {
      assert.deepEqual(usableSettings({ [key]: value }), {}, `${key}=${value}`);
      assert.deepEqual(usableSettings({ [key]: value, duration: "8", mainText: "夜色很深。" }), { duration: "8", mainText: "夜色很深。" }, `${key}=${value}`);
    }
  }
  // A clip length chosen for another provider is kept only inside Wan 3.0's 2–30 s; otherwise the default stands.
  for (const duration of ["2", "3", "5", "12", "30", "2.5"]) {
    assert.deepEqual(usableSettings({ duration }), { duration }, duration);
  }
  for (const duration of ["1", "1.9", "0", "-3", "31", "45", "600", "abc", " ", "Infinity", "NaN"]) {
    assert.deepEqual(usableSettings({ provider: "pika", duration }), {}, duration);
  }
  // The same for the resolution: one of the three, or the default.
  for (const resolution of ["480p", "720p", "1080p"]) {
    assert.deepEqual(usableSettings({ resolution }), { resolution });
  }
  for (const resolution of ["4k", "1280x704", "720", "720P"]) {
    assert.deepEqual(usableSettings({ resolution }), {}, resolution);
  }
  // The draft is restored as it was; things that are not stored strings are not restored at all.
  assert.deepEqual(usableSettings({ mainText: " 第一段。\n\n第二段。 ", notes: "水墨", quickSingle: "1" }), { mainText: " 第一段。\n\n第二段。 ", notes: "水墨", quickSingle: "1" });
  assert.deepEqual(usableSettings({ serverUrl: "", higgsfieldKey: 7, duration: 5, mainText: null, chapterDraft: { scenes: [] }, singleJob: { id: "j" } }), {});
  for (const nothing of [undefined, null, "comfy", 7, []]) {
    assert.deepEqual(usableSettings(nothing), {});
  }
  // The answer never holds a key the popup has no element for.
  const everything = Object.fromEntries([...PERSISTED, ...RETIRED_KEYS, "chapterDraft", "singleJob", "bogus"].map((key) => [key, key === "duration" ? "5" : key === "resolution" ? "480p" : key === "splitEngine" ? "local" : "x"]));
  assert.deepEqual(Object.keys(usableSettings(everything)), PERSISTED);
});

test("brief 018, popup: a clip length and a resolution left from another provider do not fail every request — the resolution falls back to Higgsfield's default, and the clip length is measured from the text (brief 023)", async (t) => {
  // pika allowed 1 s clips; a hand-edited or older install may hold a resolution Wan 3.0 does not have.
  const popup = await openLocalPopup("stale-limits", { provider: "pika", duration: "1", resolution: "4k", higgsfieldKey: HF_CREDENTIAL, quickSingle: "1", mainText: "a cat walks in" }, failingServer());
  t.after(popup.close);
  const { $ } = popup;
  assert.equal($("duration").value, "自動");
  assert.equal($("resolution").value, "480p");
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.deepEqual(popup.requests.filter((request) => request.path === "/generate").map((request) => request.body), [
    { provider: "higgsfield", apiKey: HF_CREDENTIAL, request: { model: WAN, prompt: "a cat walks in", durationSec: 2, resolution: "480p" } },
  ]);
  assert.equal($("status").textContent, "failed：stopped by the test", "the request went out: it was not stopped by a stale 1 s");
  assert.deepEqual(strayRequests(popup), []);
});

test("brief 018, popup: a plan and a batch saved by a local run are picked up as any other — the saved local flag and its hours-long wait are not kept", async (t) => {
  // What a comfy batch left in storage: its plan, its batch id, `local: true` and a wait of several hours.
  const scenes = [{ title: "Scene 1", prompt: "A man walks into heavy rain at dusk.", id: "s1" }, { title: "Scene 2", prompt: "A woman waits under a stone bridge.", id: "s2" }];
  const stored = { provider: "comfy", higgsfieldKey: HF_CREDENTIAL, chapterDraft: { scenes, batchId: "batch-old", base: BASE, local: true, waitMs: 5088 * 3 * 1000 + 30 * 60 * 1000 } };
  const popup = await openLocalPopup("stale-batch", stored, failingServer());
  t.after(popup.close);
  const { $ } = popup;

  // The server no longer has that batch (it was restarted): the plan is still good, and says so.
  // (Brief 020: the plan that is left waits to be started again, so the server is asked once whether it holds a login to quote it for.)
  assert.deepEqual(popup.requests.map((request) => `${request.method} ${request.path}`).sort(), ["GET /auth/status", "GET /batches/batch-old", "GET /health"]);
  assert.match($("chapterStatus").textContent, /^上次的生成已經不在 server 上/);
  assert.equal($("planHeader").textContent, "2 段・費用以 Higgsfield 帳單為準");
  // Written back without the local flag or its wait: nothing of the local path is carried forward.
  assert.deepEqual(popup.storage.chapterDraft, { scenes: scenes.map((scene) => ({ ...scene, id: "" })), batchId: "", base: "" });

  // 開始生成 from that plan is a Higgsfield batch — and no scene of the old one is deleted first (that was the local path's).
  await $("startBatch").fire("click");
  await popup.settle();
  assert.deepEqual(popup.requests.filter((request) => request.path === "/batches").map((request) => request.body), [
    { provider: "higgsfield", apiKey: HF_CREDENTIAL, model: WAN, scenes: scenes.map(({ prompt }) => ({ prompt, durationSec: secondsOf(prompt), resolution: "480p" })) },
  ]);
  assert.equal(popup.requests.some((request) => request.method === "DELETE"), false);
  assert.deepEqual(strayRequests(popup), []);
});

// ---- Generating with the Higgsfield login (brief 019): no credential when the server holds one ----------

import { HIGGSFIELD_LOGIN, NEED_LOGIN_OR_KEY, buildBodyFor, buildLoginGenerateBody, generationAuth } from "../api.js";
import { NEED_LOGIN_OR_KEY as SERVER_NEED_LOGIN_OR_KEY } from "../../server/src/server.ts";
import { HiggsfieldMcpProvider } from "../../../packages/providers/src/higgsfield-mcp.ts";

test("generationAuth: a login the server holds is what generates — a saved credential does not override it; without one the credential; with neither, the exact words", () => {
  const key = (apiKey) => ({ login: false, apiKey });
  // Logged in: the answer has no credential in it, whatever the field holds.
  for (const apiKey of ["", "   ", undefined, HF_CREDENTIAL, "not even well-formed"]) {
    assert.deepEqual(generationAuth({ authenticated: true }, apiKey), { login: true }, String(apiKey));
    assert.deepEqual(generationAuth({ authenticated: true, expiresAt: "2026-12-30T11:00:00.000Z" }, apiKey), { login: true });
  }
  // Not logged in — or a server that could not be asked: the credential, trimmed.
  for (const status of [{ authenticated: false }, undefined, null, {}, { authenticated: "true" }, { authenticated: 1 }]) {
    assert.deepEqual(generationAuth(status, ` ${HF_CREDENTIAL} `), key(HF_CREDENTIAL), JSON.stringify(status));
    // Neither: nothing to generate with, said in the words of the brief.
    for (const apiKey of ["", "  ", undefined, null]) {
      assert.throws(
        () => generationAuth(status, apiKey),
        (err) => err.message === "請先登入 Higgsfield，或輸入 API key（keyId:secret）" && err.needsCredential === true,
        JSON.stringify([status, apiKey]),
      );
    }
  }
  assert.equal(NEED_LOGIN_OR_KEY, "請先登入 Higgsfield，或輸入 API key（keyId:secret）");
  assert.equal(NEED_LOGIN_OR_KEY, SERVER_NEED_LOGIN_OR_KEY, "the popup and the server say it in the same words");
  // The job the server answers with is named after the adapter that made it; the popup knows that name, and never asks for it.
  assert.equal(HIGGSFIELD_LOGIN, "higgsfield-mcp");
  assert.equal(HIGGSFIELD_LOGIN, new HiggsfieldMcpProvider({ url: "http://127.0.0.1:1/mcp", accessToken: "not-a-token" }).id);
  assert.equal(API_JS_SOURCE.split("HIGGSFIELD_LOGIN").length - 1, 2, "declared, and read by costNote: no request is built with it");
});

test("buildLoginGenerateBody: the same provider and the same validated request as by credential — and no apiKey field at all", () => {
  const byLogin = buildLoginGenerateBody(FIELDS);
  assert.deepEqual(byLogin, { provider: "higgsfield", request: { model: WAN, prompt: "a cat walks in", durationSec: 5, resolution: "480p" } });
  assert.equal(Object.hasOwn(byLogin, "apiKey"), false);
  assert.equal(buildLoginGenerateBody.length, 1, "it takes the fields only: there is no argument a credential could come in by");
  const { apiKey, ...byKey } = buildGenerateBody(HF_CREDENTIAL, FIELDS);
  assert.equal(apiKey, HF_CREDENTIAL);
  assert.deepEqual(byLogin, byKey);
  // Whatever the fields say, the provider and the model are the popup's one; an apiKey among the fields is not one.
  assert.deepEqual(buildLoginGenerateBody({ ...FIELDS, provider: "comfy", model: "wan2.2-ti2v-5b", apiKey: HF_CREDENTIAL }), byLogin);
  assert.deepEqual(buildLoginGenerateBody({ prompt: "rain", duration: "", resolution: " " }), { provider: "higgsfield", request: { model: WAN, prompt: "rain" } });
  // The same checks stop the same things, before anything is sent.
  assert.throws(() => buildLoginGenerateBody({ ...FIELDS, prompt: " " }), /請輸入本文或補充說明/);
  assert.throws(() => buildLoginGenerateBody(undefined), /請輸入本文或補充說明/);
  assert.throws(() => buildLoginGenerateBody({ ...FIELDS, duration: "0" }), /duration must be a positive number/);
  assert.throws(() => buildLoginGenerateBody({ ...FIELDS, duration: "45" }), /每段秒數必須在 2 到 30 秒之間/);
  assert.throws(() => buildLoginGenerateBody({ ...FIELDS, resolution: "4k" }), /解析度只有 480p、720p、1080p/);

  // buildBodyFor picks by what generationAuth answered — and by nothing else.
  assert.deepEqual(buildBodyFor({ login: true }, FIELDS), byLogin);
  assert.deepEqual(buildBodyFor({ login: true, apiKey: HF_CREDENTIAL }, FIELDS), byLogin, "a login never carries a key along");
  assert.deepEqual(buildBodyFor({ login: false, apiKey: HF_CREDENTIAL }, FIELDS), { ...byLogin, apiKey: HF_CREDENTIAL, provider: "higgsfield" });
  // Without a login there is no keyless body: the credential's own checks apply.
  assert.throws(() => buildBodyFor({ login: false, apiKey: "" }, FIELDS), /API key is required/);
  assert.throws(() => buildBodyFor({ login: "yes" }, FIELDS), /API key is required/);
  assert.throws(() => buildBodyFor(undefined, FIELDS), /API key is required/);
  assert.throws(() => buildBodyFor({ login: false, apiKey: KEY }, FIELDS), (err) => /Higgsfield 憑證格式不對/.test(err.message) && !err.message.includes(KEY));
});

/** A ViVid server with an account, where a single clip finishes on its first poll and a batch's scenes end at once. */
function generatingServer(account, generated) {
  return accountServer(account, ({ method, path, body }) => {
    const provider = body !== undefined && Object.hasOwn(body, "apiKey") ? "higgsfield" : "higgsfield-mcp";
    if (method === "POST" && path === "/generate") {
      generated.push(body);
      return [201, { id: "job-l", provider, status: "queued" }];
    }
    if (method === "GET" && path === "/jobs/job-l") {
      return [200, { id: "job-l", provider: "higgsfield-mcp", status: "succeeded", videoUrl: "https://cdn.example.test/clip.mp4" }];
    }
    if (method === "POST" && path === "/batches") {
      generated.push(body);
      return [201, { id: "batch-l", scenes: body.scenes.map((_, i) => ({ id: `s${i + 1}`, status: "failed", error: "rejected by Higgsfield's content moderation (nsfw)" })) }];
    }
    return undefined;
  });
}

test("popup, logged in and no credential anywhere: 製作影片 generates a clip and a chapter with the account — no settings, no red notice, no apiKey", async (t) => {
  const timers = handTimers();
  const account = { authenticated: true, expiresAt: new Date(Date.now() + 40 * 60 * 1000).toISOString() };
  const generated = [];
  const popup = await openLocalPopup("login-generates", {}, generatingServer(account, generated), { ...timers.globals, setInterval: () => 0, clearInterval() {} });
  t.after(popup.close);
  const { $ } = popup;
  assert.deepEqual(popup.requests.map((request) => `${request.method} ${request.path}`), ["GET /health"], "opening the popup asks nothing about the account");
  assert.equal($("higgsfieldKey").value, "");

  // 快速單支. The click is not awaited: the popup now waits, on a timer, for its first poll.
  $("quickSingle").checked = true;
  await $("quickSingle").fire("change");
  $("mainText").value = "a cat walks in";
  const clicked = $("makeVideo").fire("click");
  await popup.settle();
  // The server was asked, just before, whether it holds a login — and the clip went out without a credential.
  assert.deepEqual(popup.requests.slice(1), [
    { method: "GET", path: "/auth/status", body: undefined },
    { method: "POST", path: "/generate", body: { provider: "higgsfield", request: { model: WAN, prompt: "a cat walks in", durationSec: 2, resolution: "480p" } } },
  ]);
  assert.equal(Object.hasOwn(generated[0], "apiKey"), false);
  assert.equal($("settingsView").hidden, true, "the settings did not open");
  assert.equal($("settingsNotice").textContent, "", "and nothing red was said");
  assert.equal($("settingsNotice").hidden, true);

  // The first poll: done. Whose bill it is stands where a price would — and no cost is waited for.
  await timers.fire();
  await clicked;
  await popup.settle();
  assert.match($("status").textContent, /^完成（\d+s）$/);
  assert.equal($("cost").textContent, "費用以 Higgsfield 帳單為準");
  assert.equal($("result").children.length, 2, "the player and the download link");
  assert.equal(timers.pending.size, 0, "a clip generated by login is not polled again for a cost it will never report");
  assert.equal(popup.requests.filter((request) => request.path === "/jobs/job-l").length, 1);

  // 整章: the plan as ever; 開始生成 asks about the login again, and the batch has no apiKey field.
  $("quickSingle").checked = false;
  await $("quickSingle").fire("change");
  const text = chapterOf(2);
  $("mainText").value = text;
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.equal($("planHeader").textContent, "2 段・費用以 Higgsfield 帳單為準");
  const before = popup.requests.length;
  await $("startBatch").fire("click");
  await popup.settle();
  assert.deepEqual(popup.requests.slice(before), [
    { method: "GET", path: "/auth/status", body: undefined },
    {
      method: "POST",
      path: "/batches",
      body: { provider: "higgsfield", model: WAN, scenes: plannedScenes(text).map(({ prompt }) => ({ prompt, durationSec: secondsOf(prompt), resolution: "480p" })) },
    },
  ]);
  assert.equal(Object.hasOwn(generated[1], "apiKey"), false);
  assert.equal($("settingsView").hidden, true);
  assert.equal($("settingsNotice").textContent, "");
  // What became of the scenes is Higgsfield's answer, shown as it is — not a demand for a key.
  assert.equal($("chapterStatus").textContent, "沒有任何一段成功，無法合併");
  assert.equal(/憑證|API key|登入/.test($("chapterStatus").textContent + $("status").textContent), false);

  // Nothing that generates carried a credential, nothing of one — or of the login — was stored.
  // (Brief 024: the storyboard's `/split` names the LLM's key as the empty string — the one `apiKey` any request
  // has, and it holds nothing. That one is held to being exactly "", and every body to carrying no other.)
  assert.deepEqual(strayRequests(popup), []);
  for (const request of popup.requests) {
    let body = request.body ?? {};
    if (request.path === "/split") {
      assert.equal(body.llm.apiKey, "");
      body = { ...body, llm: { baseUrl: body.llm.baseUrl, model: body.llm.model } };
    }
    assert.equal(/apiKey|keyId|secret/i.test(JSON.stringify(body)), false, `${request.method} ${request.path}`);
  }
  assert.equal(popup.requests.filter((request) => request.path === "/split").length, 1);
  assert.equal(Object.keys(popup.storage).some((key) => /key|account|auth|token|login/i.test(key)), false, Object.keys(popup.storage).join(","));
});

test("popup, a credential saved from before and a login: the login generates and the key stays home — until the login is gone; the server is asked every time", async (t) => {
  const account = { authenticated: true };
  const generated = [];
  const stored = { higgsfieldKey: HF_CREDENTIAL, quickSingle: "1", mainText: "a cat walks in" };
  // Every job fails at once here, so nothing waits on a timer.
  const server = accountServer(account, ({ method, path, body }) => {
    if (method === "POST" && path === "/generate") {
      generated.push(body);
      return [201, { id: "job-s", provider: Object.hasOwn(body, "apiKey") ? "higgsfield" : "higgsfield-mcp", status: "failed", error: "stop here" }];
    }
    return undefined;
  });
  const popup = await openLocalPopup("login-over-saved-key", stored, server, handTimers().globals);
  t.after(popup.close);
  const { $ } = popup;
  const request = { model: WAN, prompt: "a cat walks in", durationSec: 2, resolution: "480p" };
  const make = async () => {
    await $("makeVideo").fire("click");
    await popup.settle();
    return generated.at(-1);
  };

  // The saved credential is there to see, as the fallback it is.
  assert.equal($("higgsfieldKey").value, HF_CREDENTIAL);
  assert.equal($("higgsfieldKeySaved").textContent, "已儲存 ••••9f3c");

  // Logged in: the stale key does not override the login. It is not in the request, nor in any other.
  assert.deepEqual(await make(), { provider: "higgsfield", request });
  for (const sent of popup.requests) {
    assert.equal(JSON.stringify(sent).includes("hf-test"), false, `${sent.method} ${sent.path}`);
  }
  assert.equal($("settingsView").hidden, true);

  // The login ends on the server, and nobody tells the popup (a restart, an expiry): asked again, it is not there — the credential generates.
  account.authenticated = false;
  assert.deepEqual(await make(), { provider: "higgsfield", apiKey: HF_CREDENTIAL, request });
  // And back: the very next clip is the account's again.
  account.authenticated = true;
  assert.deepEqual(await make(), { provider: "higgsfield", request });
  // One look at the account per generation, each right before it — nothing is remembered between two clips.
  assert.deepEqual(
    popup.requests.slice(1).map((sent) => `${sent.method} ${sent.path}`),
    ["GET /auth/status", "POST /generate", "GET /auth/status", "POST /generate", "GET /auth/status", "POST /generate"],
  );
  assert.deepEqual(strayRequests(popup), []);

  // 登出 — the user clearing the login — is the one way the saved credential takes over for good.
  await $("openSettings").fire("click");
  await popup.settle();
  await $("accountLogout").fire("click");
  await popup.settle();
  await $("closeSettings").fire("click");
  assert.deepEqual(await make(), { provider: "higgsfield", apiKey: HF_CREDENTIAL, request });

  // Neither left: 清除 removes the credential, and the next click sends nothing — the settings open on the login, with the exact words.
  await $("openSettings").fire("click");
  await $("higgsfieldKeyClear").fire("click");
  await $("closeSettings").fire("click");
  const focused = [];
  $("accountLogin").focus = () => focused.push("accountLogin");
  $("higgsfieldKey").focus = () => focused.push("higgsfieldKey");
  const sent = generated.length;
  await make();
  assert.equal(generated.length, sent, "nothing was generated");
  assert.equal($("settingsView").hidden, false);
  assert.equal($("settingsNotice").textContent, "請先登入 Higgsfield，或輸入 API key（keyId:secret）");
  assert.equal($("settingsNotice").hidden, false);
  assert.deepEqual(focused, ["accountLogin"], "the server can take a login: that is the first thing offered");
  assert.equal($("status").textContent.startsWith("錯誤"), false, "said once, in the settings — not as a failed clip as well");
  assert.deepEqual(strayRequests(popup), []);
});

test("popup, a server that cannot be asked about a login (an older one, another machine): the credential decides, as before — and without one the credential field is where the settings open", async (t) => {
  const generated = [];
  // `/auth/status` is a 403 here, as the server answers a caller that is not on its own machine.
  const server = serverWith(({ method, path, body }) => {
    if (path === "/auth/status") {
      return [403, { error: "the Higgsfield account login is only served on this machine" }];
    }
    if (method === "POST" && path === "/generate") {
      generated.push(body);
      return [201, { id: "job-r", provider: "higgsfield", status: "failed", error: "stop here" }];
    }
    return undefined;
  });
  const popup = await openLocalPopup("login-unknown", { quickSingle: "1", mainText: "a cat walks in" }, server, handTimers().globals);
  t.after(popup.close);
  const { $ } = popup;
  const focused = [];
  $("accountLogin").focus = () => focused.push("accountLogin");
  $("higgsfieldKey").focus = () => focused.push("higgsfieldKey");

  await $("makeVideo").fire("click");
  await popup.settle();
  assert.deepEqual(generated, [], "not knowing is not a login: nothing goes out keyless");
  assert.equal($("settingsView").hidden, false);
  assert.equal($("settingsNotice").textContent, "請先登入 Higgsfield，或輸入 API key（keyId:secret）");
  assert.deepEqual(focused, ["higgsfieldKey"]);

  $("higgsfieldKey").value = HF_CREDENTIAL;
  await $("higgsfieldKey").fire("input");
  await $("closeSettings").fire("click");
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.deepEqual(generated, [{ provider: "higgsfield", apiKey: HF_CREDENTIAL, request: { model: WAN, prompt: "a cat walks in", durationSec: 2, resolution: "480p" } }]);
  assert.equal($("settingsView").hidden, true, "with the credential there, the settings stay closed: nothing more is asked for");
  assert.deepEqual(strayRequests(popup), []);
});

// ---- Brief 020: the full page (app.html), the launcher (popup.html), and the tools of the login ----------

import {
  ACCOUNT_MODEL_AUTO,
  MAX_CHARACTER_BYTES,
  accountChoice,
  accountModels,
  buildQuoteBody,
  characterProblem,
  characterStatus,
  creditBalance,
  describeCharacter,
  describeCredits,
  isModelId,
  modelOptions,
  quoteCredits,
  removeCharacter,
  uploadCharacter,
} from "../api.js";
import { HIGGSFIELD_MCP_MAX_IMAGE_BYTES, HIGGSFIELD_MCP_MODEL } from "../../../packages/providers/src/higgsfield-mcp.ts";

const EXTENSION = "chrome-extension://vivid-test-id/";
const MODELS_OF_THE_ACCOUNT = [
  { id: "kling-3.0", purpose: "cinematic motion" },
  { id: "wan-3.0", purpose: "" },
];

/**
 * A ViVid server with an account and its tools: `tools` is what it holds — `models`, `quote`
 * and `balance` (numbers, or a string to refuse with), `character` — and a test changes it.
 * A batch's scenes end at once, so nothing waits on a timer.
 */
function toolServer(account, tools, generated = []) {
  return accountServer(account, ({ method, path, body }) => {
    const loggedOut = [401, { error: "請先登入 Higgsfield" }];
    if (path === "/mcp/models" || path === "/quote" || path === "/credits" || path === "/character") {
      if (!account.authenticated) {
        return loggedOut;
      }
    }
    if (method === "GET" && path === "/mcp/models") {
      return [200, { default: "auto", models: tools.models ?? [] }];
    }
    if (method === "POST" && path === "/quote") {
      return typeof tools.quote === "number" ? [200, { credits: tools.quote, scenes: body.scenes.length }] : [502, { error: tools.quote }];
    }
    if (method === "GET" && path === "/credits") {
      return typeof tools.balance === "number" ? [200, { credits: tools.balance }] : [502, { error: tools.balance }];
    }
    if (path === "/character") {
      if (method === "POST") {
        tools.character = { present: true, type: body.type, bytes: body.size };
        return [201, tools.character];
      }
      if (method === "DELETE") {
        tools.character = { present: false };
        return [200, { ok: true, present: false }];
      }
      return [200, tools.character ?? { present: false }];
    }
    if (method === "POST" && path === "/generate") {
      generated.push(body);
      return [201, { id: "job-t", provider: Object.hasOwn(body, "apiKey") ? "higgsfield" : "higgsfield-mcp", status: "failed", error: "stop here" }];
    }
    if (method === "POST" && path === "/batches") {
      generated.push(body);
      return [201, { id: "batch-t", scenes: body.scenes.map((_, i) => ({ id: `s${i + 1}`, status: "failed", error: "stop here" })) }];
    }
    return undefined;
  });
}

const line = (request) => `${request.method} ${request.path}`;

test("brief 022, the manifest: the icon opens the side panel — app.html — and no popup; Chrome's options entry still opens app.html on its settings, in a tab", () => {
  // Brief 020 had `default_popup: "popup.html"` here. The action is still declared (the icon is what opens the panel) and opens no popup.
  assert.deepEqual(MANIFEST.action, { default_title: "ViVid" });
  assert.equal(Object.hasOwn(MANIFEST.action, "default_popup"), false);
  assert.equal(JSON.stringify(MANIFEST).includes("popup.html"), false, "nothing in the manifest points at the launcher");
  assert.deepEqual(MANIFEST.side_panel, { default_path: "app.html" });
  assert.deepEqual(MANIFEST.options_ui, { page: "app.html#settings", open_in_tab: true });
  assert.deepEqual(MANIFEST.permissions, ["storage", "activeTab", "scripting", "sidePanel", "tabs", "windows", "offscreen"], "the side panel, and the address of the tab beside it (and, brief 026, the engine's offscreen document)");
  assert.deepEqual(MANIFEST.host_permissions, ["http://127.0.0.1/*", "http://localhost/*"]);
  assert.deepEqual(MANIFEST.background, { service_worker: "background.js" });
  assert.equal(Object.hasOwn(MANIFEST, "options_page"), false);
  // The launcher stays a file of the extension, where it was — unreferenced, not deleted.
  assert.match(LAUNCHER_HTML, /<button id="openApp" type="button" class="primary">開啟完整介面<\/button>/);
  // Both documents are run by the one popup.js — no second copy of the logic, and no inline script (MV3 forbids one).
  for (const [name, html] of [["app.html", PANEL_HTML], ["app.html of v19.4", LEGACY_HTML], ["popup.html", LAUNCHER_HTML]]) {
    assert.deepEqual([...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)].map(([, attrs, body]) => [attrs.trim(), body]), [['type="module" src="popup.js"', ""]], name);
    assert.equal(/\son\w+=/.test(html), false, `${name}: no inline handler`);
  }
  // The document says which it is: popup.html is the launcher; the app.html of before brief 027 says nothing;
  // the app.html that ships says it is the Studio panel — and that is what decides which wiring runs.
  assert.match(LAUNCHER_HTML, /<body data-page="launcher">/);
  assert.equal(/data-page/.test(LEGACY_HTML), false);
  assert.match(PANEL_HTML, /<body data-page="studio">/);
  assert.equal(PANEL_HTML.split("data-page").length - 1, 1);
  assert.match(POPUP_JS, /const LAUNCHER = document\.body\?\.dataset\?\.page === "launcher";/);
  assert.match(POPUP_JS, /const STUDIO = document\.body\?\.dataset\?\.page === "studio";/);
  assert.match(POPUP_JS, /await \(LAUNCHER \? startLauncher\(\) : STUDIO \? startStudio\(\) : startApp\(\)\);/);
});

test("brief 020, popup.html is a launcher: the connection, the login, 開啟完整介面 and ⚙ — no card, no field, nothing of another provider", () => {
  assert.deepEqual([...LAUNCHER_HTML.matchAll(/ id="([^"]+)"/g)].map(([, id]) => id), ["openSettings", "launcherHealth", "launcherAccount", "openApp"]);
  assert.match(LAUNCHER_HTML, /<button id="openSettings" type="button" title="設定" aria-label="設定">⚙<\/button>/);
  assert.match(LAUNCHER_HTML, /<button id="openApp" type="button" class="primary">開啟完整介面<\/button>/);
  // Nothing is typed, chosen, grabbed or generated here.
  assert.equal(/<input|<select|<textarea|<section|<video|class="card"|type="password"/.test(LAUNCHER_HTML), false);
  for (const id of [...PERSISTED, "makeVideo", "startBatch", "grab", "grabFull", "mainView", "settingsView", "accountLogin", "provider", "model", "apiKey"]) {
    assert.equal(LAUNCHER_HTML.includes(`id="${id}"`), false, id);
  }
  // Held to what the full page is held to: Higgsfield only, no markup made from text, no translation, no host of Higgsfield's.
  assert.equal(/pika|\bfal\b|fal-ai|comfy|hugging|wan2\.2|TI2V|DGX|Spark|本機|全本機/i.test(LAUNCHER_HTML), false);
  assert.equal(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(LAUNCHER_HTML), false);
  assert.equal(/翻譯|譯文|translat|\$0|估計|預估/i.test(LAUNCHER_HTML), false);
  assert.equal(/higgsfield\.ai|access_token|refresh_token/i.test(LAUNCHER_HTML), false);
  // And the full page keeps everything the popup had: every id of before brief 020 that the wiring asks for.
  for (const id of ["mainView", "settingsView", "openSettings", "closeSettings", "mainText", "grab", "grabFull", "makeVideo", "startBatch", "confirm", "plan", "accountLogin", "accountLogout", "higgsfieldKey", "duration", "resolution"]) {
    assert.equal(LEGACY_HTML.split(` id="${id}"`).length - 1, 1, id);
  }
});

test("brief 020, the launcher at work: it asks the server two things, shows them, notes the tab it was opened on — and its two buttons open app.html and app.html#settings", async (t) => {
  const account = { authenticated: true, expiresAt: new Date(Date.now() + 40 * 60 * 1000 + 5000).toISOString() };
  const popup = await openPopup("launcher", { higgsfieldKey: HF_CREDENTIAL, mainText: "a draft that stays where it is" }, accountServer(account), {}, { html: LAUNCHER_HTML, activeTab: { id: 41 } });
  t.after(popup.close);
  const { $ } = popup;

  // Loading it asked for no element the launcher does not have (the stand-in DOM fails on one), and for these two answers.
  assert.deepEqual(popup.requests.map(line), ["GET /health", "GET /auth/status"]);
  assert.equal($("launcherHealth").textContent, "連線正常");
  assert.equal($("launcherAccount").textContent, "Higgsfield 帳號：已登入（目前的 token 約 40 分鐘後到期）");
  // The page being read is the tab the popup was opened on: its id is all that is noted. Nothing else is written, and nothing is deleted.
  assert.deepEqual(popup.storage, { higgsfieldKey: HF_CREDENTIAL, mainText: "a draft that stays where it is", sourceTab: 41 });
  assert.deepEqual(popup.tabs, [], "nothing opens by itself");

  await $("openApp").fire("click");
  assert.deepEqual(popup.tabs, [{ url: `${EXTENSION}app.html` }]);
  await $("openSettings").fire("click");
  assert.deepEqual(popup.tabs, [{ url: `${EXTENSION}app.html` }, { url: `${EXTENSION}app.html#settings` }]);

  // It generated nothing, planned nothing, and sent the credential nowhere.
  assert.deepEqual(popup.requests.map(line), ["GET /health", "GET /auth/status"]);
  for (const request of popup.requests) {
    assert.equal(JSON.stringify(request).includes("hf-test"), false, line(request));
  }
  assert.deepEqual(strayRequests(popup), []);
});

test("brief 020, the launcher when things are not there: no login, an older server, no server at all, a saved Server URL — each said in the words the settings use", async (t) => {
  const loggedOut = await openPopup("launcher-out", {}, accountServer({ authenticated: false }), {}, { html: LAUNCHER_HTML });
  assert.equal(loggedOut.$("launcherHealth").textContent, "連線正常");
  assert.equal(loggedOut.$("launcherAccount").textContent, "Higgsfield 帳號：尚未登入");
  loggedOut.close();

  const old = await openPopup("launcher-old", {}, vividServer(), {}, { html: LAUNCHER_HTML });
  assert.equal(old.$("launcherHealth").textContent, "連線正常");
  assert.equal(old.$("launcherAccount").textContent, "這個 server 還不支援帳號登入（請更新 server）");
  old.close();

  const down = await openPopup("launcher-down", { serverUrl: "http://127.0.0.1:9000" }, () => { throw new TypeError("Failed to fetch"); }, {}, { html: LAUNCHER_HTML, activeTab: null });
  t.after(down.close);
  assert.equal(down.$("launcherHealth").textContent, "連不上 server（http://127.0.0.1:9000）— 連線失敗：Failed to fetch");
  assert.equal(down.$("launcherAccount").textContent, "讀不到登入狀態：Failed to fetch");
  assert.equal(Object.hasOwn(down.storage, "sourceTab"), false, "no tab to note");
  // The buttons work whatever the server does: the settings are where a server is set.
  await down.$("openSettings").fire("click");
  assert.deepEqual(down.tabs, [{ url: `${EXTENSION}app.html#settings` }]);
});

test("brief 020, app.html#settings opens on the settings view; app.html opens on the two cards", async (t) => {
  const account = { authenticated: false };
  const settings = await openLocalPopup("app-settings", {}, accountServer(account), handTimers().globals, { hash: "#settings" });
  t.after(settings.close);
  assert.equal(settings.$("settingsView").hidden, false);
  assert.equal(settings.$("mainView").hidden, true);
  // Opened as the settings are opened by ⚙: the account is asked about at once.
  assert.deepEqual(settings.requests.map(line), ["GET /health", "GET /auth/status"]);
  assert.equal(settings.$("accountStatus").textContent, "尚未登入");
  // 完成 goes to the two cards, in the same tab: nothing was lost by starting on the settings.
  await settings.$("closeSettings").fire("click");
  assert.equal(settings.$("settingsView").hidden, true);
  assert.equal(settings.$("mainView").hidden, false);

  for (const hash of ["", "#", "#main", "#settings-not"]) {
    const main = await openLocalPopup(`app-main-${hash.length}`, {}, accountServer(account), handTimers().globals, { hash });
    assert.equal(main.$("settingsView").hidden, true, JSON.stringify(hash));
    assert.equal(main.$("mainView").hidden, false, JSON.stringify(hash));
    assert.deepEqual(main.requests.map(line), ["GET /health"]);
    main.close();
  }
  assert.match(POPUP_JS, /if \(globalThis\.location\?\.hash === "#settings"\) \{\n    showSettings\(\);\n  \}/);
});

test("brief 020 (a fallback since brief 022), app.html with no page beside it grabs from the tab the launcher was opened on — never from itself — and says what to do when there is none", async (t) => {
  const ran = [];
  const scripting = {
    executeScript: async (injection) => {
      ran.push(injection);
      if (injection.target.tabId === 99) {
        throw new Error("Cannot access contents of the page");
      }
      return [{ result: "第一章　夜色很深。" }];
    },
  };
  // The active tab has no address to go by — as when it is app.html itself, in a tab of its own (the next test has that one by name).
  const popup = await openLocalPopup("app-grab", { sourceTab: 41 }, vividServer(), {}, { scripting, activeTab: { id: 7 } });
  t.after(popup.close);
  const { $ } = popup;
  await $("grabFull").fire("click");
  assert.equal(ran.length, 1);
  assert.deepEqual(ran[0].target, { tabId: 41 }, "the noted tab — not the active one, which is this page");
  assert.deepEqual(ran[0].args, [50000]);
  assert.equal($("mainText").value, "第一章　夜色很深。");
  assert.equal($("grabStatus").textContent, "已抓取 9 字");

  // The tab moved on, or was closed: Chrome refuses, and the page says how to get it back.
  popup.storage.sourceTab = 99;
  await $("grab").fire("click");
  assert.equal($("grabStatus").textContent, "抓取失敗：找不到要抓取的頁面：請切到那個頁面，按一下工具列的 ViVid 圖示，再回到這裡抓取（Cannot access contents of the page）");
  // No tab was ever noted (the page was opened some other way): nothing is run anywhere.
  delete popup.storage.sourceTab;
  const before = ran.length;
  await $("grabFull").fire("click");
  assert.equal(ran.length, before);
  assert.equal($("grabStatus").textContent, "抓取失敗：找不到要抓取的頁面：請切到那個頁面，按一下工具列的 ViVid 圖示，再回到這裡抓取");
  assert.equal($("mainText").value, "第一章　夜色很深。", "what was there stays");
  // Chrome is asked which tab is active in one place (brief 022: the panel asks too, so it is a function of its
  // own); the launcher still notes that tab, and the noted tab is read only after the active one was ruled out.
  assert.equal(POPUP_JS.split("chrome.tabs.query(").length - 1, 1);
  assert.match(POPUP_JS, /async function findPageTab\(\) \{[\s\S]*?\[tab\] = await chrome\.tabs\.query\(\{ active: true, currentWindow: true \}\);/);
  assert.match(POPUP_JS, /async function startLauncher\(\) \{[\s\S]*const tab = await findPageTab\(\);\n  if \(typeof tab\?\.id === "number"\) \{\n    storeSet\(SOURCE_TAB_KEY, tab\.id\);/);
  const grabTabId = POPUP_JS.match(/async function grabTabId\(\) \{[\s\S]*?\n\}\n/)[0];
  assert.ok(grabTabId.indexOf("pageTarget(") !== -1 && grabTabId.indexOf("pageTarget(") < grabTabId.indexOf("SOURCE_TAB_KEY"), "the tab beside the panel first, the noted one after");
  assert.equal(POPUP_JS.split("chrome.storage.local.get([SOURCE_TAB_KEY])").length - 1, 1);
});

test("brief 020, the model: accountModels reads /mcp/models, modelOptions puts auto first and keeps what was chosen, and only a model that is not auto goes into a body — by login only", async () => {
  assert.equal(ACCOUNT_MODEL_AUTO, "auto");
  assert.equal(ACCOUNT_MODEL_AUTO, HIGGSFIELD_MCP_MODEL, "the popup's default is the adapter's");

  const fetchImpl = fakeFetch([reply(200, { default: "auto", models: [...MODELS_OF_THE_ACCOUNT, { id: "kling-3.0", purpose: "twice" }, { id: "has a space" }, { id: "" }, { purpose: "no id" }, "bare-string", null, { id: 7 }] })]);
  assert.deepEqual(await accountModels(`${BASE}/`, fetchImpl), MODELS_OF_THE_ACCOUNT, "ids that are ids, once each");
  assert.deepEqual(fetchImpl.calls, [{ url: `${BASE}/mcp/models`, init: undefined }]);
  await assert.rejects(accountModels(BASE, fakeFetch([reply(200, { models: "none" })])), /server did not return a model list/);
  await assert.rejects(accountModels(BASE, fakeFetch([reply(401, { error: "請先登入 Higgsfield" })])), (err) => err.message === "請先登入 Higgsfield" && err.status === 401);

  assert.deepEqual(modelOptions(MODELS_OF_THE_ACCOUNT, "auto"), [
    { value: "auto", label: "auto（由 Higgsfield 自動選擇）" },
    { value: "kling-3.0", label: "kling-3.0 — cinematic motion" },
    { value: "wan-3.0", label: "wan-3.0" },
  ]);
  // A list that names auto itself does not list it twice; what was chosen and is not listed stays, marked.
  assert.deepEqual(modelOptions([{ id: "auto", purpose: "x" }, ...MODELS_OF_THE_ACCOUNT], "wan-3.0").map((option) => option.value), ["auto", "kling-3.0", "wan-3.0"]);
  assert.deepEqual(modelOptions([], "kling-3.0"), [{ value: "auto", label: "auto（由 Higgsfield 自動選擇）" }, { value: "kling-3.0", label: "kling-3.0（不在目前的清單裡）" }]);
  assert.deepEqual(modelOptions(undefined, "not an id").map((option) => option.value), ["auto"]);

  for (const [value, expected] of [["kling-3.0", true], ["a/b:c_d-1.0", true], ["", false], ["two words", false], ["模型", false], ["x".repeat(101), false], [7, false], [undefined, false]]) {
    assert.equal(isModelId(value), expected, String(value));
  }

  // accountChoice: nothing to say is nothing in the body — the default request is what it was before brief 020.
  for (const fields of [undefined, {}, { accountModel: "" }, { accountModel: "auto" }, { accountModel: " auto " }, { characterImage: false }, { characterImage: "1" }, { accountModel: "auto", characterImage: undefined }]) {
    assert.equal(accountChoice(fields), undefined, JSON.stringify(fields));
  }
  assert.deepEqual(accountChoice({ accountModel: " kling-3.0 " }), { model: "kling-3.0" });
  assert.deepEqual(accountChoice({ characterImage: true }), { image: true });
  assert.deepEqual(accountChoice({ accountModel: "kling-3.0", characterImage: true }), { model: "kling-3.0", image: true });
  assert.throws(() => accountChoice({ accountModel: "two words" }), /模型代號格式不對/);

  const plain = { provider: "higgsfield", request: { model: WAN, prompt: "a cat walks in", durationSec: 5, resolution: "480p" } };
  assert.deepEqual(buildLoginGenerateBody({ ...FIELDS, accountModel: "auto", characterImage: false }), plain);
  assert.deepEqual(buildLoginGenerateBody({ ...FIELDS, accountModel: "kling-3.0", characterImage: true }), { ...plain, account: { model: "kling-3.0", image: true } });
  assert.deepEqual(buildBodyFor({ login: true }, { ...FIELDS, accountModel: "kling-3.0" }), { ...plain, account: { model: "kling-3.0" } });
  // `request.model` is still the popup's one model: the account's is told apart from it, and the server checks it against its list.
  assert.equal(buildLoginGenerateBody({ ...FIELDS, accountModel: "kling-3.0" }).request.model, WAN);
  // By credential there is no `account`: the model and the image are the login's, and the API-key path is as it was.
  assert.deepEqual(buildBodyFor({ login: false, apiKey: HF_CREDENTIAL }, { ...FIELDS, accountModel: "kling-3.0", characterImage: true }), { ...plain, apiKey: HF_CREDENTIAL });
  assert.deepEqual(buildGenerateBody(HF_CREDENTIAL, { ...FIELDS, accountModel: "two words", characterImage: true }), { ...plain, apiKey: HF_CREDENTIAL });
  assert.throws(() => buildLoginGenerateBody({ ...FIELDS, accountModel: "two words" }), /模型代號格式不對/);
  // A stored model is restored only when it is an id.
  assert.deepEqual(usableSettings({ higgsfieldModel: "kling-3.0", useCharacter: "1" }), { higgsfieldModel: "kling-3.0", useCharacter: "1" });
  assert.deepEqual(usableSettings({ higgsfieldModel: "two words" }), {});
});

test("brief 020, popup: logged in, the settings load the account's models into the dropdown; the one chosen is kept, and is what a clip and a chapter are generated with", async (t) => {
  const account = { authenticated: true };
  const tools = { models: MODELS_OF_THE_ACCOUNT, quote: 40, balance: 100 };
  const generated = [];
  const popup = await openLocalPopup("model", { quickSingle: "1", mainText: "a cat walks in" }, toolServer(account, tools, generated), handTimers().globals);
  t.after(popup.close);
  const { $ } = popup;

  // As opened: auto, and nothing asked of the account.
  assert.equal($("higgsfieldModel").value, "auto");
  assert.deepEqual(popup.requests.map(line), ["GET /health"]);

  await $("openSettings").fire("click");
  await popup.settle();
  assert.deepEqual(popup.requests.map(line), ["GET /health", "GET /auth/status", "GET /mcp/models", "GET /character"]);
  assert.deepEqual($("higgsfieldModel").children.map((option) => [option.value, option.textContent]), [
    ["auto", "auto（由 Higgsfield 自動選擇）"],
    ["kling-3.0", "kling-3.0 — cinematic motion"],
    ["wan-3.0", "wan-3.0"],
  ]);
  assert.equal($("higgsfieldModel").value, "auto", "loading the list chooses nothing");
  assert.equal($("higgsfieldModelNote").textContent, "已載入 2 個影片模型。");
  assert.deepEqual(popup.storage, { quickSingle: "1", mainText: "a cat walks in" });

  // auto: the request is what it was before there was a choice — no `account` in it.
  await $("closeSettings").fire("click");
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.deepEqual(generated, [{ provider: "higgsfield", request: { model: WAN, prompt: "a cat walks in", durationSec: 2, resolution: "480p" } }]);

  // Choose one: stored under its own key, and sent — as the account's model, beside the request.
  $("higgsfieldModel").value = "kling-3.0";
  await $("higgsfieldModel").fire("change");
  assert.equal(popup.storage.higgsfieldModel, "kling-3.0");
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.deepEqual(generated[1], { provider: "higgsfield", request: { model: WAN, prompt: "a cat walks in", durationSec: 2, resolution: "480p" }, account: { model: "kling-3.0" } });

  // A chapter: the same choice, once, on the batch.
  $("quickSingle").checked = false;
  await $("quickSingle").fire("change");
  const text = chapterOf(2);
  $("mainText").value = text;
  await $("makeVideo").fire("click");
  await popup.settle();
  await $("startBatch").fire("click");
  await popup.settle();
  assert.deepEqual(generated[2], {
    provider: "higgsfield",
    model: WAN,
    account: { model: "kling-3.0" },
    scenes: plannedScenes(text).map(({ prompt }) => ({ prompt, durationSec: secondsOf(prompt), resolution: "480p" })),
  });
  for (const body of generated) {
    assert.equal(Object.hasOwn(body, "apiKey"), false);
    assert.equal(/providerOptions/.test(JSON.stringify(body)), false, "the choice is a field of its own, never an escape hatch");
  }
  assert.deepEqual(strayRequests(popup), []);

  // Reopened: the choice is back before any list is — as an option of its own — and the list, once loaded, keeps it.
  const reopened = await openLocalPopup("model-reopened", popup.storage, toolServer(account, { models: [MODELS_OF_THE_ACCOUNT[1]] }), handTimers().globals);
  t.after(reopened.close);
  assert.equal(reopened.$("higgsfieldModel").value, "kling-3.0");
  assert.deepEqual(reopened.$("higgsfieldModel").children.map((option) => option.value), ["auto", "kling-3.0"]);
  await reopened.$("openSettings").fire("click");
  await reopened.settle();
  // The account no longer lists it: it stays chosen — not swapped for another — and the note says the server will refuse it.
  assert.equal(reopened.$("higgsfieldModel").value, "kling-3.0");
  assert.deepEqual(reopened.$("higgsfieldModel").children.map((option) => option.textContent), ["auto（由 Higgsfield 自動選擇）", "wan-3.0", "kling-3.0（不在目前的清單裡）"]);
  assert.equal(reopened.$("higgsfieldModelNote").textContent, "已載入 1 個影片模型；目前選的 kling-3.0 不在清單裡，生成時會被拒絕：請重新選擇。");
});

test("brief 020, popup: not logged in, the model and the character image are not asked for and not sent — a credential generates as before; an older server says what it lacks", async (t) => {
  const account = { authenticated: false };
  const generated = [];
  const popup = await openLocalPopup("model-by-key", { higgsfieldKey: HF_CREDENTIAL, higgsfieldModel: "kling-3.0", useCharacter: "1", quickSingle: "1", mainText: "a cat walks in" }, toolServer(account, { models: MODELS_OF_THE_ACCOUNT }, generated), handTimers().globals);
  t.after(popup.close);
  const { $ } = popup;
  await $("openSettings").fire("click");
  await popup.settle();
  // Not logged in: the account's tools are not asked for at all.
  assert.deepEqual(popup.requests.map(line), ["GET /health", "GET /auth/status"]);
  assert.equal($("higgsfieldModelNote").textContent, "登入後，開啟設定時會載入這個帳號可以用的影片模型。");
  assert.equal($("characterStatus").textContent, "尚未上傳");
  assert.equal($("characterFile").disabled, true);
  assert.equal($("useCharacter").checked, false, "no login holds an image: the switch is off");
  assert.equal(Object.hasOwn(popup.storage, "useCharacter"), false);
  await $("closeSettings").fire("click");
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.deepEqual(generated, [{ provider: "higgsfield", apiKey: HF_CREDENTIAL, request: { model: WAN, prompt: "a cat walks in", durationSec: 2, resolution: "480p" } }]);
  assert.deepEqual(strayRequests(popup), []);

  // Logged in on a server from before brief 020: no such routes — said, in the settings, and nothing else breaks.
  const old = await openLocalPopup("model-old-server", {}, accountServer({ authenticated: true }), handTimers().globals);
  t.after(old.close);
  await old.$("openSettings").fire("click");
  await old.settle();
  assert.equal(old.$("accountStatus").textContent, "已登入");
  assert.equal(old.$("higgsfieldModelNote").textContent, "這個 server 還不支援選擇模型（請更新 server）");
  assert.equal(old.$("characterStatus").textContent, "這個 server 還不支援角色參考圖（請更新 server）");
  assert.deepEqual(old.$("higgsfieldModel").children.map((option) => option.value), [], "the dropdown is left as the page has it: auto");
  assert.equal(old.$("higgsfieldModel").value, "auto");
});

test("brief 020, credits: buildQuoteBody is the plan as /batches would get it, without a credential; a quote and a balance are numbers of credits — never a price", async () => {
  const scenes = [{ title: "Scene 1", prompt: " rain at dusk " }, { title: "Scene 2", prompt: "a stone bridge" }];
  assert.deepEqual(buildQuoteBody(scenes, { duration: "8" }), { scenes: [{ prompt: "rain at dusk", durationSec: 8 }, { prompt: "a stone bridge", durationSec: 8 }] });
  assert.deepEqual(buildQuoteBody(scenes, { duration: "" }), { scenes: [{ prompt: "rain at dusk" }, { prompt: "a stone bridge" }] });
  assert.deepEqual(buildQuoteBody([scenes[0]], { duration: 5, accountModel: "kling-3.0", characterImage: true, apiKey: HF_CREDENTIAL, resolution: "1080p" }), {
    scenes: [{ prompt: "rain at dusk", durationSec: 5 }],
    account: { model: "kling-3.0", image: true },
  });
  // The same checks as a generation: nothing is asked for a plan that could not be started.
  assert.throws(() => buildQuoteBody([], { duration: "5" }), /沒有分鏡可以預估/);
  assert.throws(() => buildQuoteBody(undefined, { duration: "5" }), /沒有分鏡可以預估/);
  assert.throws(() => buildQuoteBody([{ prompt: " " }], { duration: "5" }), /請輸入本文或補充說明/);
  assert.throws(() => buildQuoteBody(scenes, { duration: "45" }), /每段秒數必須在 2 到 30 秒之間/);
  assert.throws(() => buildQuoteBody(scenes, { duration: "5", accountModel: "two words" }), /模型代號格式不對/);

  const body = buildQuoteBody(scenes, { duration: "5" });
  const quoting = fakeFetch([reply(200, { credits: 40, scenes: 2 })]);
  assert.deepEqual(await quoteCredits(BASE, body, quoting), { credits: 40, scenes: 2 });
  assert.equal(quoting.calls.length, 1);
  assert.equal(quoting.calls[0].url, `${BASE}/quote`);
  assert.equal(quoting.calls[0].init.method, "POST");
  assert.deepEqual(JSON.parse(quoting.calls[0].init.body), body);
  const asking = fakeFetch([reply(200, { credits: 123.5 })]);
  assert.equal(await creditBalance(BASE, asking), 123.5);
  assert.deepEqual(asking.calls, [{ url: `${BASE}/credits`, init: undefined }]);
  // An answer that is not a number of credits is not one: no figure is made of it.
  for (const answer of [{}, { credits: "40" }, { credits: -1 }, { credits: Number.NaN }, { costUsd: 4 }, { credits: null }]) {
    await assert.rejects(quoteCredits(BASE, body, fakeFetch([reply(200, answer)])), /server did not return a quote/, JSON.stringify(answer));
    await assert.rejects(creditBalance(BASE, fakeFetch([reply(200, answer)])), /server did not return a balance/, JSON.stringify(answer));
  }
  await assert.rejects(quoteCredits(BASE, body, fakeFetch([reply(401, { error: "請先登入 Higgsfield" })])), (err) => err.status === 401);

  assert.equal(describeCredits(40, 100), "預計 40 credits／剩餘 100");
  assert.equal(describeCredits(12.345, 100.5), "預計 12.35 credits／剩餘 100.5");
  assert.equal(describeCredits(40, 40), "預計 40 credits／剩餘 40", "just enough is enough");
  assert.equal(describeCredits(40, undefined), "預計 40 credits");
  assert.equal(describeCredits(undefined, 100), "剩餘 100");
  assert.equal(describeCredits(undefined, undefined), "");
  assert.equal(describeCredits("40", null), "");
  // Below the quote: said — and it is a warning, not a stop. Nothing is bought.
  assert.equal(describeCredits(40, 12), "預計 40 credits／剩餘 12（餘額低於預計用量：仍然可以開始生成，但 Higgsfield 可能拒絕超出的片段；ViVid 不會替你加購）");
  for (const text of [describeCredits(40, 12), describeCredits(40, 100)]) {
    assert.equal(/\$|USD|美元|NT|元/.test(text), false, "credits are not money here");
  }
});

test("brief 020, popup: logged in, the confirm step shows 預計 X credits／剩餘 Y beside whose bill it is — asking generates nothing; a balance below the quote warns and still starts", async (t) => {
  const account = { authenticated: true };
  const tools = { models: MODELS_OF_THE_ACCOUNT, quote: 40, balance: 100 };
  const generated = [];
  const popup = await openLocalPopup("credits", {}, toolServer(account, tools, generated), handTimers().globals);
  t.after(popup.close);
  const { $ } = popup;
  assert.deepEqual(popup.requests.map(line), ["GET /health"], "no plan: nothing to quote");
  assert.equal($("creditsNote").textContent, "");

  const text = chapterOf(2);
  const scenes = plannedScenes(text);
  $("mainText").value = text;
  await $("makeVideo").fire("click");
  await popup.settle();
  // The plan (brief 024: one `/split` to the LLM on this machine — the account's models are not asked for it:
  // no scene is sized by a model's prompt limit any more). Then: is a login held? It is — a quote for exactly this plan, and the balance.
  assert.deepEqual(popup.requests.slice(1), [
    { method: "POST", path: "/split", body: splitBodyOf(text) },
    { method: "GET", path: "/auth/status", body: undefined },
    { method: "POST", path: "/quote", body: { scenes: scenes.map(({ prompt }) => ({ prompt, durationSec: secondsOf(prompt) })) } },
    { method: "GET", path: "/credits", body: undefined },
  ]);
  assert.equal($("creditsNote").textContent, "預計 40 credits／剩餘 100");
  assert.equal($("planHeader").textContent, "2 段・費用以 Higgsfield 帳單為準", "the note of before stays where it was");
  assert.equal($("confirm").hidden, false);
  // A quote submitted no job.
  assert.deepEqual(generated, []);
  assert.equal(popup.requests.some((request) => request.path === "/batches" || request.path === "/generate"), false);

  // Another model: back from the settings the plan is quoted again, for what it now is. Brief 023: a clip length
  // typed into the display (a browser does not allow it; the stub does) changes nothing — not the quote, not storage.
  await $("openSettings").fire("click");
  await popup.settle();
  $("duration").value = "8";
  await $("duration").fire("change");
  assert.equal(Object.hasOwn(popup.storage, "duration"), false, "nothing typed there is saved");
  $("higgsfieldModel").value = "kling-3.0";
  await $("higgsfieldModel").fire("change");
  tools.quote = 96;
  tools.balance = 12.5;
  const before = popup.requests.length;
  await $("closeSettings").fire("click");
  await popup.settle();
  assert.deepEqual(popup.requests.slice(before), [
    { method: "GET", path: "/auth/status", body: undefined },
    { method: "POST", path: "/quote", body: { scenes: scenes.map(({ prompt }) => ({ prompt, durationSec: secondsOf(prompt) })), account: { model: "kling-3.0" } } },
    { method: "GET", path: "/credits", body: undefined },
  ]);
  // Not enough: a warning, in words — and 開始生成 is as free as it was.
  assert.equal($("creditsNote").textContent, "預計 96 credits／剩餘 12.5（餘額低於預計用量：仍然可以開始生成，但 Higgsfield 可能拒絕超出的片段；ViVid 不會替你加購）");
  assert.equal($("startBatch").disabled, false);
  await $("startBatch").fire("click");
  await popup.settle();
  assert.equal(generated.length, 1, "the owner went ahead, and the batch went out");
  assert.deepEqual(generated[0].account, { model: "kling-3.0" });
  assert.equal(generated[0].scenes.length, 2);
  // Once a batch exists there is nothing left to confirm: the line is cleared, not left to go stale.
  assert.equal($("creditsNote").textContent, "");
  assert.equal(popup.requests.filter((request) => request.path === "/batches").length, 1);
  assert.equal(popup.requests.some((request) => /purchase|buy|topup|checkout/i.test(request.path)), false, "nothing is ever bought");
  assert.deepEqual(strayRequests(popup), []);
  assert.equal(Object.keys(popup.storage).some((key) => /credit|quote|balance/i.test(key)), false, "a figure is never stored");
});

test("brief 020, popup: a quote that cannot be had is said and stops nothing; a balance that cannot is left out; removing a scene quotes what is left", async (t) => {
  const account = { authenticated: true };
  const tools = { quote: "higgsfield-mcp: estimate_video_cost was refused: not available", balance: 100 };
  const generated = [];
  const popup = await openLocalPopup("credits-failing", {}, toolServer(account, tools, generated), handTimers().globals);
  t.after(popup.close);
  const { $ } = popup;
  $("mainText").value = chapterOf(3);
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.equal($("creditsNote").textContent, "讀不到 credits 預計用量：higgsfield-mcp: estimate_video_cost was refused: not available");
  assert.equal($("planHeader").textContent, "3 段・費用以 Higgsfield 帳單為準");
  assert.equal($("startBatch").disabled, false, "not knowing the price is not a reason to hold the owner back");

  // The balance alone failing: the quote is still shown.
  tools.quote = 60;
  tools.balance = "higgsfield-mcp: balance was refused";
  const removal = $("plan").children[2].children[0].children[1];
  assert.equal(removal.textContent, "刪除");
  await removal.fire("click");
  await popup.settle();
  assert.equal($("planHeader").textContent, "2 段・費用以 Higgsfield 帳單為準");
  assert.equal(popup.requests.filter((request) => request.path === "/quote").at(-1).body.scenes.length, 2, "quoted again, for the two that are left");
  assert.equal($("creditsNote").textContent, "預計 60 credits");
  assert.deepEqual(generated, []);
  assert.equal(popup.requests.some((request) => request.path === "/batches" || request.path === "/generate"), false);
});

test("brief 020, the character image: only an image of at most 10 MB is ever sent — as the request body, to /character — and what comes back is that there is one, never an id or a URL", async () => {
  assert.equal(MAX_CHARACTER_BYTES, 10 * 1024 * 1024);
  assert.equal(MAX_CHARACTER_BYTES, HIGGSFIELD_MCP_MAX_IMAGE_BYTES, "the popup's limit is the adapter's");
  const image = { name: "hero.png", type: "image/png", size: 12_345 };
  assert.equal(characterProblem(image), "");
  assert.equal(characterProblem({ ...image, type: "image/webp", size: MAX_CHARACTER_BYTES }), "", "exactly 10 MB is allowed");
  for (const type of ["video/mp4", "application/pdf", "text/html", "", "image/", "image", "image/png; x=1", undefined]) {
    assert.equal(characterProblem({ ...image, type }), "角色參考圖必須是圖片檔（image/*）", String(type));
  }
  assert.equal(characterProblem({ ...image, size: MAX_CHARACTER_BYTES + 1 }), "圖片太大：上限 10 MB");
  assert.equal(characterProblem({ ...image, size: 0 }), "這個圖片檔是空的");
  for (const nothing of [undefined, null, "hero.png"]) {
    assert.equal(characterProblem(nothing), "請選擇一張圖片");
  }

  // Refused here: the server is not even asked.
  for (const bad of [{ ...image, type: "video/mp4" }, { ...image, size: MAX_CHARACTER_BYTES + 1 }, { ...image, size: 0 }, undefined]) {
    const never = fakeFetch([reply(201, { present: true })]);
    await assert.rejects(uploadCharacter(BASE, bad, never), /角色參考圖必須是圖片檔|圖片太大|這個圖片檔是空的|請選擇一張圖片/);
    assert.equal(never.calls.length, 0);
  }
  const posting = fakeFetch([reply(201, { present: true, type: "image/png", bytes: 12_345, mediaId: "media-1", url: "https://cdn.example.test/hero.png" })]);
  // What the popup keeps of the answer: that there is one, its type and size — not an id, not a URL, even if a server sent them.
  assert.deepEqual(await uploadCharacter(BASE, image, posting), { present: true, type: "image/png", bytes: 12_345 });
  assert.equal(posting.calls.length, 1);
  assert.equal(posting.calls[0].url, `${BASE}/character`);
  assert.equal(posting.calls[0].init.method, "POST");
  assert.equal(posting.calls[0].init.headers["Content-Type"], "image/png");
  assert.equal(posting.calls[0].init.body, image, "the file itself is the body");

  const asking = fakeFetch([reply(200, { present: false })]);
  assert.deepEqual(await characterStatus(BASE, asking), { present: false });
  assert.deepEqual(asking.calls, [{ url: `${BASE}/character`, init: undefined }]);
  const removing = fakeFetch([reply(200, { ok: true, present: false })]);
  assert.deepEqual(await removeCharacter(BASE, removing), { present: false });
  assert.equal(removing.calls[0].init.method, "DELETE");

  assert.equal(describeCharacter({ present: true, type: "image/png", bytes: 12_345 }), "已上傳（image/png，12 KB）");
  assert.equal(describeCharacter({ present: true, type: "image/jpeg", bytes: 2_400_000 }), "已上傳（image/jpeg，2 MB）");
  assert.equal(describeCharacter({ present: false }), "尚未上傳");
  assert.equal(describeCharacter(undefined), "尚未上傳");
});

test("brief 020, popup: a character image is uploaded from the settings, turns its switch on, rides along as account.image — and is gone, switch and all, at 登出", async (t) => {
  const account = { authenticated: true };
  const tools = { models: [] };
  const generated = [];
  const popup = await openLocalPopup("character", { quickSingle: "1", mainText: "a cat walks in" }, toolServer(account, tools, generated), handTimers().globals);
  t.after(popup.close);
  const { $ } = popup;
  const request = { model: WAN, prompt: "a cat walks in", durationSec: 2, resolution: "480p" };

  await $("openSettings").fire("click");
  await popup.settle();
  assert.equal($("characterStatus").textContent, "尚未上傳");
  assert.equal($("characterFile").disabled, false);
  assert.equal($("characterRemove").hidden, true);
  assert.equal($("useCharacter").disabled, true, "nothing to use yet");

  // Not an image, then too large: said on the spot, and nothing leaves the page.
  const sent = () => popup.requests.filter((candidate) => candidate.path === "/character" && candidate.method !== "GET");
  $("characterFile").files = [{ name: "clip.mp4", type: "video/mp4", size: 5000 }];
  await $("characterFile").fire("change");
  assert.equal($("characterStatus").textContent, "角色參考圖必須是圖片檔（image/*）");
  $("characterFile").files = [{ name: "huge.png", type: "image/png", size: MAX_CHARACTER_BYTES + 1 }];
  await $("characterFile").fire("change");
  assert.equal($("characterStatus").textContent, "圖片太大：上限 10 MB");
  assert.deepEqual(sent(), []);
  assert.equal($("useCharacter").checked, false);

  // An image: handed to the server as it is.
  const image = { name: "hero.png", type: "image/png", size: 12_345 };
  $("characterFile").files = [image];
  await $("characterFile").fire("change");
  await popup.settle();
  assert.deepEqual(sent(), [{ method: "POST", path: "/character", body: image }]);
  assert.equal($("characterStatus").textContent, "已上傳（image/png，12 KB）");
  assert.equal($("characterRemove").hidden, false);
  assert.equal($("characterFile").disabled, false);
  assert.equal($("characterFile").value, "", "the field is free for another file");
  assert.equal($("useCharacter").disabled, false);
  assert.equal($("useCharacter").checked, true, "uploaded to be used");
  assert.equal(popup.storage.useCharacter, "1");
  // Nothing of the image is stored in the browser: the switch, and that is all.
  assert.equal(/hero|png|media|12345/.test(JSON.stringify(popup.storage)), false);

  // Generated with it: the request says so — a flag. The media id is the server's to add; no URL is sent from here.
  await $("closeSettings").fire("click");
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.deepEqual(generated[0], { provider: "higgsfield", request, account: { image: true } });
  assert.equal(/https?:|media|imageUrl/.test(JSON.stringify(generated[0])), false);

  // Switched off: the image stays on the server, and the clip goes out without it.
  $("useCharacter").checked = false;
  await $("useCharacter").fire("change");
  assert.equal(Object.hasOwn(popup.storage, "useCharacter"), false);
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.deepEqual(generated[1], { provider: "higgsfield", request });

  // 移除 forgets it on the server; the switch cannot be turned back on.
  $("useCharacter").checked = true;
  await $("useCharacter").fire("change");
  await $("openSettings").fire("click");
  await popup.settle();
  assert.equal($("characterStatus").textContent, "已上傳（image/png，12 KB）", "the settings asked the server again: it still holds it");
  await $("characterRemove").fire("click");
  await popup.settle();
  assert.equal(sent().at(-1).method, "DELETE");
  assert.equal($("characterStatus").textContent, "尚未上傳");
  assert.equal($("useCharacter").checked, false);
  assert.equal($("useCharacter").disabled, true);
  assert.equal(Object.hasOwn(popup.storage, "useCharacter"), false);

  // Uploaded again, then 登出: the server drops it with the login, and the page follows — nothing is left switched on.
  $("characterFile").files = [image];
  await $("characterFile").fire("change");
  await popup.settle();
  assert.equal($("useCharacter").checked, true);
  await $("accountLogout").fire("click");
  await popup.settle();
  assert.equal($("accountStatus").textContent, "尚未登入");
  assert.equal($("characterStatus").textContent, "尚未上傳");
  assert.equal($("characterRemove").hidden, true);
  assert.equal($("characterFile").disabled, true);
  assert.equal($("useCharacter").checked, false);
  assert.equal(Object.hasOwn(popup.storage, "useCharacter"), false);
  assert.deepEqual(strayRequests(popup), []);
});

test("brief 020, the wiring: what the login is told goes through accountFields in both places a request is built, and the quote reads the same fields", () => {
  assert.equal(POPUP_JS.split("...accountFields(),").length - 1, 2, "single clip and batch");
  assert.match(POPUP_JS, /buildQuoteBody\(chapter\.scenes, accountFields\(\)\)/);
  assert.match(POPUP_JS, /return \{ accountModel: \$\(MODEL_ID\)\.value, characterImage: \$\("useCharacter"\)\.checked \};/);
  assert.match(POPUP_JS, /\.\.\.\(built\[0\]\.account \? \{ account: built\[0\]\.account \} : \{\}\),/);
  // The page never names a route of the account's tools itself, and never builds `account` by hand.
  assert.equal(/\/mcp\/|\/quote|\/credits|\/character/.test(POPUP_JS), false);
  assert.equal(/providerOptions|medias|media_id/.test(POPUP_JS + API_JS_SOURCE + LEGACY_HTML), false, "a media id never comes to the browser");
  // The credits line is written by refreshCredits alone, from what describeCredits says: no figure is computed in the page.
  assert.equal(POPUP_JS.split('$("creditsNote")').length - 1, 1);
  assert.equal(/costUsd \*|credits \*|\* credits/.test(POPUP_JS), false);
});

// ---- 全部重生 (brief 021): every failed scene again, in one click -----------------------------------------

const IP_REJECTED = "rejected by Higgsfield: protected intellectual property was detected (ip_detected)";
const NSFW_REJECTED = "rejected by Higgsfield's content moderation (nsfw)";

/** A plan as storage keeps it once its batch is on the server: `Scene n`, a prompt, the id `sn`, batch `batch-r`. */
const savedBatch = (count) => ({
  scenes: Array.from({ length: count }, (_, i) => ({ title: `Scene ${i + 1}`, prompt: `Prompt ${i + 1}, as first written.`, id: `s${i + 1}` })),
  batchId: "batch-r",
  base: BASE,
});
const done = (id) => ({ id, status: "succeeded", costUsd: 0.4 });
const failed = (id, error = IP_REJECTED) => ({ id, status: "failed", error });

/**
 * The routes of one batch, `batch-r`, on a stubbed ViVid server: `state.scenes` is what the server holds,
 * and a test changes it as Higgsfield would. A scene sent again becomes `queued` — unless `refuse`
 * names it, and then nothing is replaced (the server's 502). `seen` is called while such a request
 * is being answered: what the page shows in the middle of the loop.
 */
function retryRoutes(state, { refuse = {}, seen = () => {} } = {}) {
  return ({ method, path }) => {
    if (method === "GET" && path === "/batches/batch-r") {
      return [200, { id: "batch-r", scenes: state.scenes.map((scene) => ({ ...scene })), stitched: state.stitched === true }];
    }
    const again = /^\/batches\/batch-r\/scenes\/([^/]+)$/.exec(path);
    if (method === "POST" && again) {
      seen(again[1]);
      const scene = state.scenes.find((candidate) => candidate.id === again[1]);
      if (!scene) {
        return [404, { error: "unknown scene" }];
      }
      if (refuse[scene.id]) {
        return [502, { error: refuse[scene.id] }];
      }
      scene.status = "queued";
      delete scene.error;
      delete scene.costUsd;
      state.stitched = false;
      return [200, { id: scene.id, status: "queued" }];
    }
    if (method === "POST" && path === "/batches/batch-r/stitch") {
      state.stitched = true;
      return [200, { ok: true, scenes: state.scenes.filter((scene) => scene.status === "succeeded").length, bytes: 1 }];
    }
    return undefined;
  };
}

/** Scene `n` of the plan on screen: its textarea, its status line, its own 重生 button. */
function sceneRow(popup, n) {
  const row = popup.$("plan").children[n - 1];
  const [head] = row.children;
  const prompt = row.children.find((child) => child.tagName === "TEXTAREA");
  const status = row.children.find((child) => child.className === "scene-status");
  return { prompt, status, action: head.children[1] };
}

/** Everything the page says: the text of every declared element, and of every scene row with what its textarea holds. */
function pageText(popup) {
  const said = [...LEGACY_HTML.matchAll(/ id="([^"]+)"/g)].map(([, id]) => popup.$(id).textContent);
  const walk = (node) => {
    said.push(String(node.textContent ?? ""), String(node.value ?? ""), String(node.href ?? ""), String(node.src ?? ""));
    (node.children ?? []).forEach(walk);
  };
  for (const id of ["plan", "chapterResult"]) {
    popup.$(id).children.forEach(walk);
  }
  return said.join("\n");
}

/** A `console` that keeps what it is told, for a popup that must not log a secret. */
function keptConsole() {
  const logged = [];
  const keep = (...args) => void logged.push(args.map(String).join(" "));
  return { logged, globals: { console: { log: keep, info: keep, warn: keep, error: keep, debug: keep } } };
}

test("brief 021, the markup and the wiring: 全部重生 sits next to 開始生成 with its note about ip_detected, starts one batch operation, and watches once — after the loop", () => {
  // Hidden until there is something to retry; the note is written in the markup, in full.
  const placed = LEGACY_HTML.match(/<button id="startBatch" type="button" class="primary">開始生成<\/button>\s*<button id="regenerateAll" type="button" hidden>全部重生<\/button>\s*<div id="regenerateAllNote" class="note" hidden>([^<]+)<\/div>/);
  assert.ok(placed, "the button and its note follow 開始生成, inside the confirm step of card 2");
  const note = placed[1];
  assert.match(note, /ip_detected/);
  assert.match(note, /原樣重送通常會再被擋/);
  assert.match(note, /請先展開「分鏡」改寫那一段，再按「全部重生」/);
  assert.match(note, /成功的片段不動/);
  assert.match(note, /ViVid 不會替你改寫/, "no automatic rewriting of a refused prompt: the LLM of brief 024 writes the storyboard, and that is all it is asked");
  // popup.js shows and hides the note; it never writes it.
  assert.equal(POPUP_JS.split('$("regenerateAllNote")').length - 1, 1);
  assert.match(POPUP_JS, /\$\("regenerateAllNote"\)\.hidden = failed === 0;/);
  // The label carries the count, and the button is disabled while an operation runs.
  assert.match(POPUP_JS, /retry\.hidden = failed === 0;\n\s*retry\.disabled = chapter\.busy;\n\s*retry\.textContent = `全部重生（\$\{failed\}）`;/);
  // One operation at a time, through batchOp — like 開始生成, which still starts from its one place.
  assert.equal(POPUP_JS.split("batchOp(regenerateAll)").length - 1, 1);
  assert.equal(POPUP_JS.split("batchOp(startBatch)").length - 1, 1);
  // The existing client call, in two places — one scene's 重生, and the loop: no new route, no new call. (Brief 023: both send `retryBody` — the prompt and the length it measures.)
  assert.equal(POPUP_JS.split("await regenerateScene(base, id, scene.id, retryBody(").length - 1, 2);
  assert.equal(POPUP_JS.split("regenerateScene(").length - 1, 2);
  assert.equal(API_JS_SOURCE.includes("regenerateAll"), false, "api.js is as it was");

  const body = POPUP_JS.slice(POPUP_JS.indexOf("async function regenerateAll() {")).split("\n}\n")[0];
  assert.ok(body.startsWith("async function regenerateAll() {\n  syncPrompts();\n"), "what the textareas say now is taken first");
  const loopStart = body.indexOf("  for (const [index, scene] of failed.entries()) {");
  const loopEnd = body.indexOf("\n  }\n", loopStart);
  assert.ok(loopStart > 0 && loopEnd > loopStart);
  const loop = body.slice(loopStart, loopEnd);
  assert.equal(loop.includes("watchBatch"), false, "never once per scene");
  assert.equal(body.split("await watchBatch();").length - 1, 1);
  assert.ok(body.indexOf("await watchBatch();") > loopEnd, "once, after the loop");
  assert.equal(loop.split('$("chapterResult").replaceChildren();').length - 1, 1);
  assert.match(loop, /if \(sent === 0\) \{\n[^\n]*\n\s*\$\("chapterResult"\)\.replaceChildren\(\);/, "the old cut is cleared once: with the first clip the server replaced");
});

test("brief 021, popup: 全部重生 is hidden without a failed scene, counts the failed ones that have an id, and is disabled while the batch is busy", async (t) => {
  const timers = handTimers();
  const account = { authenticated: true };
  const state = { scenes: [], stitched: false };
  const routes = retryRoutes(state);
  const created = [];
  const server = accountServer(account, (request) => {
    if (request.method === "POST" && request.path === "/batches") {
      created.push(request.body);
      // Four scenes were sent; the server answers for three: one refused at once, one done, one still waiting.
      state.scenes = [failed("s1"), done("s2"), { id: "s3", status: "queued" }];
      return [201, { id: "batch-r", scenes: state.scenes.map((scene) => ({ ...scene })) }];
    }
    return routes(request);
  });
  const popup = await openLocalPopup("retry-visible", {}, server, timers.globals);
  t.after(popup.close);
  const { $ } = popup;
  const retry = () => ({ hidden: $("regenerateAll").hidden, disabled: $("regenerateAll").disabled, label: $("regenerateAll").textContent, note: $("regenerateAllNote").hidden });

  // Nothing planned, then a plan that waits to be started: no batch, so nothing to retry.
  assert.deepEqual([$("regenerateAll").hidden, $("regenerateAllNote").hidden], [true, true]);
  $("mainText").value = chapterOf(4);
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.equal($("planHeader").textContent, "4 段・費用以 Higgsfield 帳單為準");
  assert.equal($("confirm").hidden, false);
  assert.deepEqual([$("regenerateAll").hidden, $("regenerateAllNote").hidden], [true, true]);

  // 開始生成. One scene failed at once and has an id: it is counted. The scene the server did not
  // answer for is failed too, but has no id — there is nothing to send it again by. Still generating: disabled.
  const clicked = $("startBatch").fire("click");
  await popup.settle();
  assert.equal(created.length, 1);
  assert.equal(sceneRow(popup, 4).status.textContent, "failed：server did not return this scene");
  assert.deepEqual(retry(), { hidden: false, disabled: true, label: "全部重生（1）", note: false });
  assert.equal($("startBatch").disabled, true);
  assert.equal($("chapterStatus").textContent, "生成中… 3/4 段完成");

  // The waiting scene fails as well: the label follows, and with the batch at rest the button is free.
  Object.assign(state.scenes[2], failed("s3", NSFW_REJECTED));
  await timers.fire();
  await clicked;
  await popup.settle();
  assert.deepEqual(retry(), { hidden: false, disabled: false, label: "全部重生（2）", note: false });
  assert.equal($("chapterStatus").textContent, "完成：已合併 1/4 段");

  // 全部重生 sends those two — not the one that succeeded, not the one without an id.
  const before = popup.requests.length;
  const again = $("regenerateAll").fire("click");
  await popup.settle();
  assert.deepEqual(popup.requests.slice(before).map(line), ["POST /batches/batch-r/scenes/s1", "POST /batches/batch-r/scenes/s3"]);
  assert.deepEqual(retry(), { hidden: true, disabled: true, label: "全部重生（0）", note: true });

  // Both come out well: nothing is left to retry (the scene without an id is 重新生成全部's to redo).
  Object.assign(state.scenes[0], done("s1"), { error: undefined });
  Object.assign(state.scenes[2], done("s3"), { error: undefined });
  await timers.fire();
  await again;
  await popup.settle();
  assert.equal($("chapterStatus").textContent, "完成：已合併 3/4 段");
  assert.deepEqual(retry(), { hidden: true, disabled: false, label: "全部重生（0）", note: true });
  assert.equal(created.length, 1, "the batch is the one it was");
  assert.equal(timers.pending.size, 0);
});

test("brief 021, popup: one click sends every failed scene again with what its textarea says now, in order — successes untouched, the batch kept, watched once", async (t) => {
  const timers = handTimers();
  const kept = keptConsole();
  const state = { scenes: [done("s1"), failed("s2"), done("s3"), failed("s4", NSFW_REJECTED), failed("s5")], stitched: true };
  const during = [];
  let popup;
  const seen = (sceneId) =>
    during.push({
      scene: sceneId,
      label: popup.$("regenerateAll").textContent,
      disabled: [popup.$("regenerateAll").disabled, popup.$("startBatch").disabled, sceneRow(popup, 1).action.disabled],
      progress: popup.$("chapterStatus").textContent,
    });
  popup = await openLocalPopup("retry-all", { higgsfieldKey: HF_CREDENTIAL, chapterDraft: savedBatch(5) }, serverWith(retryRoutes(state, { seen })), { ...timers.globals, ...kept.globals });
  t.after(popup.close);
  const { $ } = popup;

  // The batch as the server has it: stitched, two clips good, three refused. Nothing is waited for.
  assert.equal($("chapterStatus").textContent, "完成：已合併 2/5 段");
  assert.equal($("chapterResult").children.length, 2, "the cut of before: the player and its link");
  assert.equal(timers.pending.size, 0);
  assert.deepEqual([$("regenerateAll").hidden, $("regenerateAll").disabled, $("regenerateAll").textContent], [false, false, "全部重生（3）"]);
  assert.equal($("regenerateAllNote").hidden, false);
  assert.equal(sceneRow(popup, 2).status.textContent, `failed：${IP_REJECTED}`);

  // The owner rewrites one rejected prompt — and, as it happens, the prompt of a clip that succeeded.
  const rewritten = "A lantern keeper of my own invention walks into heavy rain.";
  sceneRow(popup, 2).prompt.value = rewritten;
  sceneRow(popup, 1).prompt.value = "Edited, but this clip is already good.";

  const before = popup.requests.length;
  const clicked = $("regenerateAll").fire("click");
  await popup.settle();
  // One request per failed scene, in the order of the plan, each with the current text and the clip length that text measures (brief 023) — nothing else.
  assert.deepEqual(popup.requests.slice(before), [
    { method: "POST", path: "/batches/batch-r/scenes/s2", body: { prompt: rewritten, durationSec: 2 } },
    { method: "POST", path: "/batches/batch-r/scenes/s4", body: { prompt: "Prompt 4, as first written.", durationSec: 2 } },
    { method: "POST", path: "/batches/batch-r/scenes/s5", body: { prompt: "Prompt 5, as first written.", durationSec: 2 } },
  ]);
  // While they went out: progress k/N, every button of the batch held, and the label counting down.
  assert.deepEqual(during, [
    { scene: "s2", label: "全部重生（3）", disabled: [true, true, true], progress: "重生 1/3…" },
    { scene: "s4", label: "全部重生（2）", disabled: [true, true, true], progress: "重生 2/3…" },
    { scene: "s5", label: "全部重生（1）", disabled: [true, true, true], progress: "重生 3/3…" },
  ]);
  // Only then is the batch watched, and once: one timer waits, and the server has not been asked for the batch yet.
  assert.deepEqual([...timers.pending.values()].map((timer) => timer.ms), [3000]);
  assert.equal($("chapterStatus").textContent, "生成中… 2/5 段完成");
  assert.equal($("chapterResult").children.length, 0, "the old cut is gone: the server dropped it");
  assert.deepEqual([$("regenerateAll").hidden, $("regenerateAll").disabled], [true, true]);
  assert.deepEqual([1, 2, 3, 4, 5].map((n) => sceneRow(popup, n).status.textContent), ["succeeded $0.4", "queued", "succeeded $0.4", "queued", "queued"]);
  // A second click while it runs does nothing.
  await $("regenerateAll").fire("click");
  await popup.settle();
  assert.equal(popup.requests.length, before + 3);
  // The plan that is saved: the same batch, the same ids, the prompts as they are now.
  assert.deepEqual(popup.storage.chapterDraft, {
    ...savedBatch(5),
    scenes: savedBatch(5).scenes.map((scene, i) => ({ ...scene, prompt: ["Edited, but this clip is already good.", rewritten][i] ?? scene.prompt })),
  });

  // Higgsfield: two of them pass, one is refused again.
  Object.assign(state.scenes[1], done("s2"));
  Object.assign(state.scenes[3], failed("s4", NSFW_REJECTED));
  Object.assign(state.scenes[4], done("s5"));
  await timers.fire();
  await clicked;
  await popup.settle();
  assert.deepEqual(popup.requests.slice(before + 3).map(line), ["GET /batches/batch-r", "POST /batches/batch-r/stitch"]);
  assert.equal($("chapterStatus").textContent, "完成：已合併 4/5 段");
  assert.equal($("chapterResult").children.length, 2, "the new cut");
  assert.deepEqual([$("regenerateAll").hidden, $("regenerateAll").disabled, $("regenerateAll").textContent], [false, false, "全部重生（1）"]);
  assert.equal(sceneRow(popup, 4).status.textContent, `failed：${NSFW_REJECTED}`);
  assert.equal(timers.pending.size, 0);

  // Again: now it is that one scene only.
  const second = $("regenerateAll").fire("click");
  await popup.settle();
  assert.deepEqual(popup.requests.slice(before + 5), [{ method: "POST", path: "/batches/batch-r/scenes/s4", body: { prompt: "Prompt 4, as first written.", durationSec: 2 } }]);
  assert.equal(during.at(-1).progress, "重生 1/1…");
  Object.assign(state.scenes[3], done("s4"), { error: undefined });
  await timers.fire();
  await second;
  await popup.settle();
  assert.equal($("chapterStatus").textContent, "完成：已合併 5/5 段");
  assert.deepEqual([$("regenerateAll").hidden, $("regenerateAllNote").hidden], [true, true]);

  // From opening to here: no new batch, nothing deleted, each failed attempt sent once — s1 and s3 never.
  const sent = popup.requests.map(line);
  assert.deepEqual(sent.filter((entry) => entry.startsWith("POST /batches/batch-r/scenes/")).sort(), ["s2", "s4", "s4", "s5"].map((id) => `POST /batches/batch-r/scenes/${id}`));
  assert.equal(sent.some((entry) => entry === "POST /batches" || entry.startsWith("DELETE") || entry.startsWith("POST /generate")), false);
  assert.equal(popup.storage.chapterDraft.batchId, "batch-r");
  assert.deepEqual(strayRequests(popup), []);
  // The saved credential went nowhere: not into a request, not onto the page, not into a log.
  for (const request of popup.requests) {
    assert.equal(/apiKey|keyId|secret|token|authorization/i.test(JSON.stringify(request.body ?? {})), false, line(request));
    assert.equal(JSON.stringify(request).includes("SECRET"), false, line(request));
  }
  for (const text of [pageText(popup), kept.logged.join("\n")]) {
    assert.equal(text.includes(HF_CREDENTIAL) || text.includes("SECRET") || text.includes(HF_CREDENTIAL.split(":")[0]), false);
    assert.equal(/access_token|refresh_token|Bearer /i.test(text), false);
  }
});

test("brief 021, popup: a scene that cannot be sent again — refused by the server, or with an empty prompt — says so under its own prompt and does not stop the others", async (t) => {
  const timers = handTimers();
  const state = { scenes: [done("s1"), failed("s2"), done("s3"), failed("s4"), failed("s5", NSFW_REJECTED)], stitched: true };
  const refuse = { s2: "HTTP 429: the account's queue is full" };
  const popup = await openLocalPopup("retry-refused", { higgsfieldKey: HF_CREDENTIAL, chapterDraft: savedBatch(5) }, serverWith(retryRoutes(state, { refuse })), timers.globals);
  t.after(popup.close);
  const { $ } = popup;
  assert.equal($("regenerateAll").textContent, "全部重生（3）");
  assert.equal($("planDetails").open, false);
  sceneRow(popup, 5).prompt.value = "   ";

  const before = popup.requests.length;
  const clicked = $("regenerateAll").fire("click");
  await popup.settle();
  // The first is refused; the second still goes; the third has nothing to send, and is not sent.
  assert.deepEqual(popup.requests.slice(before), [
    { method: "POST", path: "/batches/batch-r/scenes/s2", body: { prompt: "Prompt 2, as first written.", durationSec: 2 } },
    { method: "POST", path: "/batches/batch-r/scenes/s4", body: { prompt: "Prompt 4, as first written.", durationSec: 2 } },
  ]);
  const unsent2 = `failed：${IP_REJECTED}\n重生沒有送出：HTTP 429: the account's queue is full`;
  const unsent5 = `failed：${NSFW_REJECTED}\n重生沒有送出：prompt 是空的`;
  assert.deepEqual([2, 4, 5].map((n) => sceneRow(popup, n).status.textContent), [unsent2, "queued", unsent5]);
  assert.equal($("planDetails").open, true, "the reasons are in the scene list: it is opened");
  assert.equal($("chapterResult").children.length, 0);
  assert.equal($("regenerateAll").textContent, "全部重生（2）");
  assert.deepEqual([...timers.pending.values()].map((timer) => timer.ms), [3000], "the batch is watched all the same, once");

  // The one that went comes out well. The two that did not go are as failed as before, and still say why.
  Object.assign(state.scenes[3], done("s4"));
  await timers.fire();
  await clicked;
  await popup.settle();
  assert.equal($("chapterStatus").textContent, "完成：已合併 3/5 段\n2 段重生沒有送出：原因寫在各段下面");
  assert.deepEqual([2, 4, 5].map((n) => sceneRow(popup, n).status.textContent), [unsent2, "succeeded $0.4", unsent5]);
  assert.deepEqual([$("regenerateAll").hidden, $("regenerateAll").disabled, $("regenerateAll").textContent], [false, false, "全部重生（2）"]);

  // One scene's own 重生 is what it was: that scene, its textarea, then the batch is watched. What the bulk
  // retry noted belongs to that retry: it is gone once another operation starts.
  delete refuse.s2;
  sceneRow(popup, 2).prompt.value = "A rewritten second scene.";
  const single = sceneRow(popup, 2).action.fire("click");
  await popup.settle();
  assert.deepEqual(popup.requests.slice(before + 4), [{ method: "POST", path: "/batches/batch-r/scenes/s2", body: { prompt: "A rewritten second scene.", durationSec: 2 } }]);
  assert.deepEqual([2, 5].map((n) => sceneRow(popup, n).status.textContent), ["queued", `failed：${NSFW_REJECTED}`]);
  Object.assign(state.scenes[1], done("s2"));
  await timers.fire();
  await single;
  await popup.settle();
  assert.equal($("chapterStatus").textContent, "完成：已合併 4/5 段");
  // The scene with the empty prompt is still failed, and still counted: fill it in and it goes.
  assert.equal($("regenerateAll").textContent, "全部重生（1）");
  sceneRow(popup, 5).prompt.value = "A fifth scene, written anew.";
  const last = $("regenerateAll").fire("click");
  await popup.settle();
  assert.deepEqual(popup.requests.at(-1), { method: "POST", path: "/batches/batch-r/scenes/s5", body: { prompt: "A fifth scene, written anew.", durationSec: 2 } });
  Object.assign(state.scenes[4], done("s5"), { error: undefined });
  await timers.fire();
  await last;
  await popup.settle();
  assert.equal($("chapterStatus").textContent, "完成：已合併 5/5 段", "nothing was left unsent this time: nothing more is said");
  assert.equal($("regenerateAll").hidden, true);
  assert.equal(JSON.stringify(popup.requests).includes("SECRET"), false);
});

// ---- Brief 022: the side panel, and scenes sized by the model's own prompt limit ---------------------

import { LAZY_CHARS_PER_SCENE_RANGE, LAZY_PROMPT_OVERHEAD, pageTarget, promptMaxFor, sceneCharsFor } from "../api.js";
import { LAZY_CHARS_PER_SCENE_RANGE as SERVER_LAZY_RANGE, LAZY_PROMPT_OVERHEAD as SERVER_LAZY_OVERHEAD } from "../../server/src/lazy-split.ts";

const BACKGROUND_JS = readFileSync(new URL("../background.js", import.meta.url), "utf8");

/**
 * Every id app.html declared as the full page of brief 020 (v15), in document order. The side panel is the same
 * document. Brief 023 added one: `durationNote`. Brief 024 added seven — the character bible above the confirm
 * step (`styleBlock`, `planStyle`) and the block of the storyboard's LLM in the settings (`llmBlock`, `llmBaseUrl`,
 * `llmModel`, `llmNote`, `matureNote`) — and removed one, `lazyNote`: the note of the mechanical cut the owner rejected.
 * Brief 025 added four, between the bible and the confirm step: the characters and their images (`castBlock`,
 * `castList`, `makeCast`, `castStatus`). Brief 026 added three, above the LLM's block in the settings: the choice of
 * the storyboard's engine (`engineBlock`, `splitEngine`, `engineNote`).
 */
const APP_IDS = [
  "openSettings", "mainView", "serverDown", "serverDownText", "serverDownSettings", "serverHost", "mainText", "grabFull", "grab", "textCount",
  "grabStatus", "quickSingle", "modeNote", "videoAdvanced", "notes", "estimate", "makeVideo", "singleArea", "status", "cost", "result",
  "chapterArea", "styleBlock", "planStyle", "castBlock", "castList", "makeCast", "castStatus", "confirm", "planHeader", "creditsNote", "startBatch", "regenerateAll", "regenerateAllNote", "planDetails", "plan",
  "chapterStatus", "chapterResult", "settingsView", "closeSettings", "settingsNotice", "serverUrl", "checkHealth", "healthResult",
  "higgsfieldAccount", "accountStatus", "accountLogin", "accountLogout", "accountNote", "higgsfieldTools", "higgsfieldModel",
  "higgsfieldModelNote", "characterFile", "characterRemove", "characterStatus", "useCharacter", "higgsfieldKeyField", "higgsfieldKey",
  "higgsfieldKeySaved", "higgsfieldKeyClear", "higgsfieldNote", "engineBlock", "splitEngine", "engineNote", "llmBlock", "llmBaseUrl", "llmModel", "llmNote", "matureNote", "settingsAdvanced",
  "duration", "durationNote", "resolution",
];

test("brief 022, app.html is the side panel's document: the ids and storage keys of the full page, unchanged but for the one note brief 023 added and the storyboard of brief 024 (its bible, its LLM block, and the lazy note gone), and CSS that fits a panel about 400 px wide", () => {
  assert.deepEqual([...LEGACY_HTML.matchAll(/ id="([^"]+)"/g)].map(([, id]) => id), APP_IDS, "no id renamed or moved; none removed but lazyNote; none added but durationNote, the seven of brief 024, the four of brief 025 and the three of brief 026");
  assert.equal(APP_IDS.length, 73, "59 of brief 020, + durationNote, + 7 of brief 024, − lazyNote, + 4 of brief 025, + 3 of brief 026");
  assert.equal(new Set(APP_IDS).size, APP_IDS.length);
  // What is kept in chrome.storage.local goes by the same names: the fields, the plan, the last clip, the noted tab.
  // (Brief 024: `llmBaseUrl` and `llmModel` are stored again, under the names they had before brief 018 retired them.)
  // (Brief 026: `splitEngine`, the one new key, is the id of the one new field.)
  assert.deepEqual(PERSISTED, ["serverUrl", "higgsfieldKey", "duration", "resolution", "higgsfieldModel", "useCharacter", "splitEngine", "llmBaseUrl", "llmModel", "mainText", "notes", "quickSingle"]);
  assert.match(POPUP_JS, /\nconst CHAPTER_KEY = "chapterDraft";\nconst SINGLE_KEY = "singleJob";\n/);
  assert.match(POPUP_JS, /\nconst SOURCE_TAB_KEY = "sourceTab";\n/);
  // No field was added for the scene size (never typed) and none for the clip length (brief 023: measured from the text — its
  // element is a read-only display). Brief 024 added two: the base URL and the model of the storyboard's LLM.
  assert.equal(LEGACY_HTML.split("<input").length - 1, 8);
  assert.equal(LEGACY_HTML.split("<textarea").length - 1, 2);
  assert.equal(LEGACY_HTML.split("<select").length - 1, 3, "brief 026 added one: the storyboard's engine");
  assert.match(LEGACY_HTML, /<input id="duration" type="text" value="自動" readonly>/);

  const [, style] = LEGACY_HTML.match(/<style>([\s\S]*?)<\/style>/);
  // One rule for the narrow panel — it applies at 400 px and well under it.
  const narrow = [...style.matchAll(/@media \(max-width: (\d+)px\) \{\n([\s\S]*?)\n  \}\n/g)];
  assert.equal(narrow.length, 1);
  const [[, breakpoint, rules]] = narrow;
  assert.ok(Number(breakpoint) >= 400, breakpoint);
  // In it: the page has no width of its own, the two side-by-side fields stack, and a row of buttons wraps instead of running off the edge.
  for (const rule of ["body { max-width: none;", ".pair { flex-direction: column;", ".row { flex-wrap: wrap; }", ".scene-head { flex-wrap: wrap; }", "input, select, textarea, video { max-width: 100%; }"]) {
    assert.ok(rules.includes(rule), rule);
  }
  // The text to read is not a slit: the main textarea is taller in the panel than its default.
  assert.match(rules, /#mainText \{ min-height: (\d+)px; \}/);
  assert.ok(Number(rules.match(/#mainText \{ min-height: (\d+)px; \}/)[1]) > Number(style.match(/\n  textarea \{ min-height: (\d+)px;/)[1]));
  // Nothing can push the panel sideways: a field is as wide as its box, a flex child may shrink, long words break —
  // and no rule anywhere gives anything a fixed width (or a least width) wider than a narrow panel.
  assert.match(style, /input, select, textarea \{ display: block; width: 100%; box-sizing: border-box;/);
  assert.match(style, /\.row input, \.row select, \.grow \{ flex: 1; min-width: 0; \}/);
  assert.match(style, /\n  body \{[^}]*overflow-wrap: anywhere;[^}]*\}/);
  const fixed = [...style.matchAll(/(?<![-\w])(min-width|width):\s*(\d+)px/g)].map(([, property, px]) => [property, Number(px)]);
  assert.deepEqual(fixed, [["width", 20]], "the step badge, and nothing else");
  assert.equal(/white-space:\s*nowrap/.test(style.replace(".row button { white-space: nowrap; }", "")), false, "only a button's own label is kept on one line");
  // The settings are this same document: the ⚙ swaps the view, `#settings` opens on it — no second page, no tab-group code.
  assert.ok(POPUP_JS.includes('$("openSettings").addEventListener("click", () => ($("settingsView").hidden ? showSettings() : showMain()));'));
  assert.match(POPUP_JS, /if \(globalThis\.location\?\.hash === "#settings"\) \{\n    showSettings\(\);\n  \}/);
  assert.equal(/tabGroups|chrome\.tabs\.group/.test(POPUP_JS + BACKGROUND_JS + JSON.stringify(MANIFEST)), false);
  // What the card says about where the text comes from is the panel's truth, not the launcher's.
  assert.ok(LEGACY_HTML.includes("抓的是這個面板旁邊、目前顯示的那個分頁"));
  assert.equal(LEGACY_HTML.includes("按下工具列 ViVid 圖示時所在的那個分頁"), false);
});

/** Run background.js as a service worker would be started, against `chromeStub`. The stub stays `chrome` until the test ends. */
async function startWorker(t, name, chromeStub) {
  const before = Object.getOwnPropertyDescriptor(globalThis, "chrome");
  Object.defineProperty(globalThis, "chrome", { value: chromeStub, configurable: true, writable: true });
  t.after(() => {
    if (before) {
      Object.defineProperty(globalThis, "chrome", before);
    } else {
      delete globalThis.chrome;
    }
  });
  await import(`../background.js?worker=${name}`);
  await new Promise((resolve) => setImmediate(resolve));
}

test("brief 022, background.js: the service worker tells Chrome that the icon opens the side panel — when it starts, on install and on browser start — and does nothing else", async (t) => {
  const asked = [];
  const listeners = { installed: [], startup: [] };
  const runtime = {
    onInstalled: { addListener: (listener) => listeners.installed.push(listener) },
    onStartup: { addListener: (listener) => listeners.startup.push(listener) },
  };
  await startWorker(t, "panel", {
    runtime,
    sidePanel: {
      setPanelBehavior: async (behavior) => {
        asked.push(behavior);
      },
    },
  });
  assert.deepEqual(asked, [{ openPanelOnActionClick: true }], "said as soon as the worker starts");
  assert.deepEqual([listeners.installed.length, listeners.startup.length], [1, 1]);
  listeners.installed[0]({ reason: "install" });
  listeners.startup[0]();
  assert.deepEqual(asked, [{ openPanelOnActionClick: true }, { openPanelOnActionClick: true }, { openPanelOnActionClick: true }]);

  // A Chrome that refuses, and one from before the side panel: the worker starts all the same, and stays quiet.
  const refused = [];
  await startWorker(t, "refusing", {
    runtime,
    sidePanel: {
      setPanelBehavior: (behavior) => {
        refused.push(behavior);
        return Promise.reject(new Error("No side panel here"));
      },
    },
  });
  assert.deepEqual(refused, [{ openPanelOnActionClick: true }]);
  await startWorker(t, "no-side-panel", { runtime });
  assert.deepEqual([listeners.installed.length, listeners.startup.length], [3, 3], "each worker registered its two listeners");
  listeners.installed[2]({ reason: "update" });

  // One job: no request, no storage, no message, no tab, no other file — and it is a plain script, as the manifest loads it.
  assert.equal(BACKGROUND_JS.split("setPanelBehavior(").length - 1, 1);
  assert.equal(/\bfetch\b|XMLHttpRequest|chrome\.storage|chrome\.tabs|chrome\.scripting|onMessage|importScripts|\bimport\b|\bexport\b/.test(BACKGROUND_JS.replace(/\/\/.*|\/\*[\s\S]*?\*\//g, "")), false);
  assert.equal(Object.hasOwn(MANIFEST.background, "type"), false);
});

test("brief 022, pageTarget: a web page is asked for by its own host and nothing wider; a tab no script can run in is blocked; no tab — or this extension's own page — is none", () => {
  assert.deepEqual(pageTarget({ id: 7, url: "https://novel.example/book/1/ch/3?p=2#top" }, EXTENSION), { kind: "page", tabId: 7, pattern: "https://novel.example/*" });
  assert.deepEqual(pageTarget({ id: 8, url: "http://192.168.1.9:3000/read" }, EXTENSION), { kind: "page", tabId: 8, pattern: "http://192.168.1.9/*" });
  assert.deepEqual(pageTarget({ id: 9, url: "http://localhost:5173/" }), { kind: "page", tabId: 9, pattern: "http://localhost/*" });
  assert.deepEqual(pageTarget({ id: 0, url: " https://user:pw@Novel.Example:8443/x " }, EXTENSION), { kind: "page", tabId: 0, pattern: "https://novel.example/*" });
  // Chrome's own pages, files, other extensions, anything that is not http(s) — and anything that would ask for more than one host.
  for (const url of ["chrome://extensions/", "chrome://newtab/", "chrome-extension://another-extension-id/page.html", "file:///Users/someone/book.html", "about:blank", "view-source:https://novel.example/", "javascript:alert(1)", "data:text/html,hi", "not a url", "https://*/", "https://*.example.com/ch/1"]) {
    assert.deepEqual(pageTarget({ id: 7, url }, EXTENSION), { kind: "blocked" }, url);
  }
  // Nothing to go by: only then is the tab the launcher noted worth a try.
  for (const tab of [undefined, null, {}, { id: 7 }, { id: 7, url: "" }, { id: 7, url: "   " }, { url: "https://novel.example/" }, { id: "7", url: "https://novel.example/" }]) {
    assert.deepEqual(pageTarget(tab, EXTENSION), { kind: "none" }, JSON.stringify(tab));
  }
  for (const own of ["app.html", "app.html#settings", "popup.html", ""]) {
    assert.deepEqual(pageTarget({ id: 7, url: `${EXTENSION}${own}` }, EXTENSION), { kind: "none" }, own);
  }
  // Without knowing its own address the panel cannot tell: another extension's page is blocked, not grabbed from.
  assert.deepEqual(pageTarget({ id: 7, url: `${EXTENSION}app.html` }), { kind: "blocked" });
});

test("brief 022, the side panel grabs from the tab beside it: Chrome is asked which tab is active, then for that page's host, and only then is the script run", async (t) => {
  const events = [];
  const scripting = {
    executeScript: async (injection) => {
      events.push(["script", injection.target.tabId, injection.args]);
      return [{ result: "第一章　夜色很深。" }];
    },
  };
  const chromeSays = { grant: true };
  const permissions = {
    request: async (what) => {
      events.push(["ask", what]);
      if (chromeSays.grant === "throws") {
        throw new Error("This function must be called during a user gesture");
      }
      return chromeSays.grant;
    },
  };
  const NO_PAGE = "抓取失敗：找不到要抓取的頁面：請切到那個頁面，按一下工具列的 ViVid 圖示，再回到這裡抓取";
  // A tab the launcher once noted is in storage: with a page beside the panel it is not what is read.
  const popup = await openLocalPopup("panel-grab", { sourceTab: 41 }, vividServer(), {}, { scripting, permissions, activeTab: { id: 7, url: "https://novel.example/book/1/ch/3?p=2#top" } });
  t.after(popup.close);
  const { $, page } = popup;
  const lookAgain = async (tab, notify) => {
    page.activeTab = tab;
    notify();
    await popup.settle();
  };

  // On load the panel asks Chrome for the active tab of its window, and listens for that to change. Nothing is asked for yet.
  assert.deepEqual(page.queries, [{ active: true, currentWindow: true }]);
  assert.deepEqual([page.onActivated.length, page.onUpdated.length], [1, 1]);
  assert.deepEqual(events, []);

  await $("grabFull").fire("click");
  assert.deepEqual(events, [["ask", { origins: ["https://novel.example/*"] }], ["script", 7, [50000]]], "the host first — that one host — then the script, in the active tab");
  assert.equal($("mainText").value, "第一章　夜色很深。");
  assert.equal($("grabStatus").textContent, "已抓取 9 字");
  assert.equal(popup.storage.sourceTab, 41, "the noted tab was neither used nor rewritten");

  // Chrome (the user) says no, or will not even ask: no script is run anywhere, and what was grabbed stays.
  for (const grant of [false, "throws"]) {
    chromeSays.grant = grant;
    events.length = 0;
    $("mainText").value = "what was there";
    await $("grab").fire("click");
    assert.deepEqual(events, [["ask", { origins: ["https://novel.example/*"] }]], String(grant));
    assert.equal($("grabStatus").textContent, "抓取失敗：Chrome 沒有允許 ViVid 讀取這個網站：請再按一次抓取，並在 Chrome 的詢問視窗按「允許」");
    assert.equal($("mainText").value, "what was there");
  }
  chromeSays.grant = true;

  // Another tab is switched to: the panel looks again, and the next grab is from that one, by its host.
  events.length = 0;
  await lookAgain({ id: 12, url: "http://192.168.1.9:3000/read" }, () => page.onActivated[0]({ tabId: 12, windowId: 1 }));
  assert.equal(page.queries.length, 2);
  await $("grab").fire("click");
  assert.deepEqual(events, [["ask", { origins: ["http://192.168.1.9/*"] }], ["script", 12, [2000]]]);

  // The tab goes to another address: looked at again. A change that is neither an address nor a finished load is not.
  page.onUpdated[0](12, { title: "讀到一半" }, page.activeTab);
  page.onUpdated[0](12, { status: "loading" }, page.activeTab);
  await popup.settle();
  assert.equal(page.queries.length, 2);
  // A page no script can run in — Chrome's own: the message of old, nothing asked, nothing run, and the noted tab is not read in its place.
  events.length = 0;
  await lookAgain({ id: 12, url: "chrome://extensions/" }, () => page.onUpdated[0](12, { url: "chrome://extensions/" }, page.activeTab));
  assert.equal(page.queries.length, 3);
  await $("grabFull").fire("click");
  assert.deepEqual(events, []);
  assert.equal($("grabStatus").textContent, NO_PAGE);
  // …and back on a page once it has loaded.
  await lookAgain({ id: 12, url: "https://novel.example/book/1/ch/4" }, () => page.onUpdated[0](12, { status: "complete" }, page.activeTab));
  assert.equal(page.queries.length, 4);
  await $("grabFull").fire("click");
  assert.deepEqual(events, [["ask", { origins: ["https://novel.example/*"] }], ["script", 12, [50000]]]);

  // The fallback of before the panel, and only a fallback: with no tab beside it — none at all, or app.html in a
  // tab of its own — the tab the launcher noted is read, and there is no host to ask for.
  for (const tab of [undefined, { id: 30, url: "chrome-extension://vivid-test-id/app.html#settings" }]) {
    events.length = 0;
    await lookAgain(tab, () => page.onActivated[0]({ tabId: 30, windowId: 1 }));
    await $("grabFull").fire("click");
    assert.deepEqual(events, [["script", 41, [50000]]], JSON.stringify(tab));
  }
  // Neither a page nor a noted tab: the message, and nothing is run.
  delete popup.storage.sourceTab;
  events.length = 0;
  await $("grabFull").fire("click");
  assert.deepEqual(events, []);
  assert.equal($("grabStatus").textContent, NO_PAGE);

  // The wiring: the one request for a host takes the pattern it is handed (the page's, or the server's from 檢查連線),
  // and the panel does not lean on `activeTab` — it is only ever named in a comment saying why not.
  assert.match(POPUP_JS, /if \(target\.kind === "page"\) \{\n    if \(!\(await allowHost\(target\.pattern\)\)\) \{\n      throw new Error\(PAGE_NOT_ALLOWED\);\n    \}\n    return target\.tabId;\n  \}/);
  assert.match(POPUP_JS, /function allowServerHost\(\) \{\n  return allowHost\(hostPattern\(serverUrl\(\)\)\);\n\}/);
  assert.equal(/activeTab/.test(POPUP_JS.replace(/\/\/.*|\/\*[\s\S]*?\*\//g, "")), false);
  assert.deepEqual(popup.requests.map(line), ["GET /health"], "grabbing asked the server nothing");
});

test("brief 022, sceneCharsFor and buildLazySplitBody: a scene holds the model's prompt limit less the shot description — and without a limit the body says nothing about size", () => {
  // The popup's copies are the server's numbers: what is appended to every scene, and what `charsPerScene` may be.
  assert.equal(LAZY_PROMPT_OVERHEAD, SERVER_LAZY_OVERHEAD);
  assert.equal(LAZY_PROMPT_OVERHEAD, "\n\n".length + LAZY_SHOT_SUFFIX.length, "the suffix and the blank line before it");
  assert.deepEqual(LAZY_CHARS_PER_SCENE_RANGE, SERVER_LAZY_RANGE);
  assert.deepEqual(LAZY_CHARS_PER_SCENE_RANGE, { min: 40, max: 52000 });

  for (const [promptMax, chars] of [[2000, 1815], [10_000, 9815], [25_000, 24_815], [800, 615], [2000.9, 1815], [225, 40]]) {
    assert.equal(sceneCharsFor(promptMax), chars, String(promptMax));
    assert.equal(sceneCharsFor(promptMax), Math.floor(promptMax) - LAZY_PROMPT_OVERHEAD);
  }
  // Never more than the server takes; and no room for a scene beside the shot description is no size at all.
  assert.equal(sceneCharsFor(1_000_000), 52000);
  assert.equal(sceneCharsFor(52000 + LAZY_PROMPT_OVERHEAD), 52000);
  for (const none of [undefined, null, "2000", "", Number.NaN, Number.POSITIVE_INFINITY, 0, -2000, LAZY_PROMPT_OVERHEAD, 224, {}, [2000]]) {
    assert.equal(sceneCharsFor(none), undefined, String(none));
  }

  const text = "夜色很深。\n\n他推開門，走進了雨裡。";
  assert.deepEqual(buildLazySplitBody(text, 2000), { text, maxScenes: 21, charsPerScene: 1815 });
  assert.deepEqual(buildLazySplitBody(text, 800), { text, maxScenes: 21, charsPerScene: 615 });
  // The fallback: no metadata, no field — not `undefined`, not 240, not a guess. The server keeps its own default.
  for (const none of [undefined, null, "2000", 0, 100, Number.NaN]) {
    const body = buildLazySplitBody(text, none);
    assert.deepEqual(body, { text, maxScenes: 21 }, String(none));
    assert.equal(Object.hasOwn(body, "charsPerScene"), false, String(none));
    assert.equal(JSON.stringify(body).includes("charsPerScene"), false, String(none));
  }
  assert.throws(() => buildLazySplitBody("  ", 2000), /請先抓取或貼上文字/);

  // What it is for: the finished prompt — text, blank line, shot description — is never over the model's limit, and close to it.
  const chapter = chapterOf(60);
  for (const promptMax of [800, 2000, 10_000]) {
    const { charsPerScene, maxScenes } = buildLazySplitBody(chapter, promptMax);
    const { scenes } = lazySplit(chapter, { charsPerScene, maxScenes });
    for (const scene of scenes) {
      assert.ok(scene.prompt.length <= promptMax, `${scene.prompt.length} > ${promptMax}`);
    }
    assert.ok(scenes[0].prompt.length > promptMax - 200, `${scenes[0].prompt.length} of ${promptMax}`);
  }
  // Sized by the shot description alone (without the blank line) a full prompt would be over: 2002 of 2000.
  assert.equal(lazySplit("字".repeat(5000), { charsPerScene: 2000 - LAZY_SHOT_SUFFIX.length }).scenes[0].prompt.length, 2002);
  // No size is written into the code: where `charsPerScene` is given a value, the value is computed.
  assert.equal(/charsPerScene\s*[:=]\s*\d/.test(API_JS_SOURCE + POPUP_JS), false);
  assert.match(API_JS_SOURCE, /const charsPerScene = sceneCharsFor\(promptMax\);/);
});

test("brief 022, accountModels and promptMaxFor: a model's own prompt limit is kept from /mcp/models; auto has no one model, so the smallest listed limit; nothing reported is nothing assumed", async () => {
  const listed = [
    { id: "kling-3.0", purpose: "cinematic motion", promptMax: 2000 },
    { id: "wan-3.0", purpose: "" },
    { id: "cinema-studio-4.0", purpose: "", promptMax: 10_000.9 },
    { id: "as-text", promptMax: "800" },
    { id: "zero", promptMax: 0 },
    { id: "negative", promptMax: -5 },
    { id: "not-finite", promptMax: null },
  ];
  const models = await accountModels(BASE, fakeFetch([reply(200, { default: "auto", models: listed })]));
  assert.deepEqual(models, [
    { id: "kling-3.0", purpose: "cinematic motion", promptMax: 2000 },
    { id: "wan-3.0", purpose: "" },
    { id: "cinema-studio-4.0", purpose: "", promptMax: 10_000 },
    { id: "as-text", purpose: "" },
    { id: "zero", purpose: "" },
    { id: "negative", purpose: "" },
    { id: "not-finite", purpose: "" },
  ]);

  // A model that was chosen: its own limit, or none — never another model's.
  assert.equal(promptMaxFor(models, "kling-3.0"), 2000);
  assert.equal(promptMaxFor(models, " cinema-studio-4.0 "), 10_000);
  assert.equal(promptMaxFor(models, "wan-3.0"), undefined);
  assert.equal(promptMaxFor(models, "not-in-the-list"), undefined);
  // auto, or nothing chosen: Higgsfield picks, so a prompt has to fit whichever model that is.
  for (const chosen of ["auto", " auto ", "", undefined, null]) {
    assert.equal(promptMaxFor(models, chosen), 2000, String(chosen));
  }
  assert.equal(promptMaxFor([...models, { id: "tiny", purpose: "", promptMax: 800 }], "auto"), 800);
  // A list that names the default itself says what the default takes.
  assert.equal(promptMaxFor([{ id: "auto", purpose: "", promptMax: 5000 }, ...models], "auto"), 5000);
  // Nothing reported, nothing listed, nothing read: no limit — and then no `charsPerScene` (the test above).
  for (const none of [[], [{ id: "wan-3.0", purpose: "" }], [{ id: "x", promptMax: "2000" }], [{ id: "two words", promptMax: 2000 }], undefined, null, "models"]) {
    assert.equal(promptMaxFor(none, "auto"), undefined, JSON.stringify(none));
    assert.equal(promptMaxFor(none, "x y"), undefined, JSON.stringify(none));
  }
  assert.deepEqual(buildLazySplitBody("夜色很深。", promptMaxFor(models, "wan-3.0")), { text: "夜色很深。", maxScenes: 21 });
  assert.deepEqual(buildLazySplitBody("夜色很深。", promptMaxFor(models, "kling-3.0")), { text: "夜色很深。", maxScenes: 21, charsPerScene: 1815 });
});

test("brief 022 → 024, popup: a storyboard is not sized by the chosen model's prompt limit — no model list is asked for a plan, no size or count is sent, and the plan is the LLM's whatever the model; the settings still say the chosen model's limit; the clip length follows each scene's text (brief 023)", async (t) => {
  const account = { authenticated: true };
  const tools = {
    models: [
      { id: "kling-3.0", purpose: "cinematic motion", promptMax: 2000 },
      { id: "wan-3.0", purpose: "" },
      { id: "cinema-studio-4.0", purpose: "", promptMax: 10_000 },
    ],
    quote: 40,
    balance: 100,
  };
  const generated = [];
  const popup = await openLocalPopup("sized-plan", { higgsfieldModel: "kling-3.0" }, toolServer(account, tools, generated), handTimers().globals);
  t.after(popup.close);
  const { $ } = popup;
  /** Plan `text` with `model` chosen; resolves to the requests it took and the prompts of the plan that came of it. */
  const planWith = async (model, text) => {
    $("higgsfieldModel").value = model;
    await $("higgsfieldModel").fire("change");
    $("mainText").value = text;
    const from = popup.requests.length;
    await $("makeVideo").fire("click");
    await popup.settle();
    return { asked: popup.requests.slice(from), prompts: popup.storage.chapterDraft.scenes.map((scene) => scene.prompt) };
  };
  const text = chapterOf(30); // 6058 characters, thirty paragraphs

  // The model of the settings takes 2000 characters. Brief 022 asked the server for the model list and cut scenes of
  // 2000 − 185. Brief 024: the plan is one `/split` — the text, the LLM, the 18+ mode — and the first thing asked.
  const kling = await planWith("kling-3.0", text);
  assert.deepEqual(kling.asked.slice(0, 2), [
    { method: "POST", path: "/split", body: splitBodyOf(text) },
    { method: "GET", path: "/auth/status", body: undefined },
  ]);
  assert.equal($("planHeader").textContent, "10 段・費用以 Higgsfield 帳單為準");
  assert.deepEqual(kling.prompts, plannedScenes(text).map((scene) => scene.prompt));
  assert.deepEqual(kling.prompts.map((prompt) => prompt.length), Array(10).fill(735), "the LLM's own prompts: the cast, then three paragraphs each");
  assert.equal($("chapterStatus").textContent, PLAN_READY, "nothing about a size, and nothing cut off: the whole text is in the plan");
  for (const n of [1, 15, 30]) {
    assert.ok(kling.prompts.join("\n").includes(`第${n}幕。`), `第${n}幕`);
  }
  // Brief 023: the clip length follows each prompt. 735 characters are 16 s — said under the field, which itself
  // only says 自動 — and that is what is quoted for the plan.
  assert.equal($("duration").value, "自動");
  assert.deepEqual(kling.prompts.map(secondsOf), Array(10).fill(16));
  assert.equal($("durationNote").textContent, "依每段字數決定，2–30 秒。目前的分鏡：每段 16 秒");
  assert.deepEqual(kling.asked.find((request) => request.path === "/quote").body, { scenes: kling.prompts.map((prompt) => ({ prompt, durationSec: secondsOf(prompt) })), account: { model: "kling-3.0" } });

  // A model that reports no limit, one with a wide limit, auto: the plan is asked for in the same words, and is the same plan.
  for (const model of ["wan-3.0", "cinema-studio-4.0", "auto"]) {
    const other = await planWith(model, text);
    assert.deepEqual(other.asked[0], { method: "POST", path: "/split", body: splitBodyOf(text) }, model);
    assert.deepEqual(other.prompts, kling.prompts, model);
    assert.equal($("planHeader").textContent, "10 段・費用以 Higgsfield 帳單為準", model);
  }

  // A model with a short limit changes nothing about it either; and a longer text is still the LLM's count — 12 here, not 20.
  tools.models = [...tools.models, { id: "short-prompt", purpose: "", promptMax: 800 }];
  const short = await planWith("short-prompt", text);
  assert.deepEqual(short.asked[0].body, splitBodyOf(text));
  assert.deepEqual(short.prompts, kling.prompts);
  const long = chapterOf(80);
  const longer = await planWith("short-prompt", long);
  assert.deepEqual(longer.asked[0].body, splitBodyOf(long));
  assert.equal($("planHeader").textContent, "12 段・費用以 Higgsfield 帳單為準");
  assert.equal(longer.prompts.length, 12);
  assert.equal($("chapterStatus").textContent, PLAN_READY);
  assert.deepEqual(longer.prompts, plannedScenes(long).map((scene) => scene.prompt));

  // The settings still say the chosen model's limit — as a fact about the model, no longer as a size the scenes
  // are filled to — and nothing about one for a model that reports none.
  await $("openSettings").fire("click");
  await popup.settle();
  assert.equal($("higgsfieldModelNote").textContent, "已載入 4 個影片模型。這個模型的 prompt 上限是 800 字。");
  $("higgsfieldModel").value = "wan-3.0";
  await $("higgsfieldModel").fire("change");
  assert.equal($("higgsfieldModelNote").textContent, "已載入 4 個影片模型。");
  $("higgsfieldModel").value = "kling-3.0";
  await $("higgsfieldModel").fire("change");
  assert.equal($("higgsfieldModelNote").textContent, "已載入 4 個影片模型。這個模型的 prompt 上限是 2000 字。");
  assert.equal(/排滿|鏡頭描述/.test(POPUP_JS + LEGACY_HTML), false, "the words of the mechanical cut are gone from the panel");
  await $("closeSettings").fire("click");
  await popup.settle();

  // Logged out: the plan is asked for exactly as it was — it never depended on the login — and is the same plan.
  account.authenticated = false;
  const loggedOut = await planWith("kling-3.0", text);
  assert.deepEqual(loggedOut.asked, [
    { method: "POST", path: "/split", body: splitBodyOf(text) },
    { method: "GET", path: "/auth/status", body: undefined },
  ]);
  assert.equal($("chapterStatus").textContent, PLAN_READY);
  assert.deepEqual(loggedOut.prompts, kling.prompts);

  // Seven plans, seven `/split`s; the model list was read once — by the settings, when they were opened — and never
  // for a plan. Planning generated nothing, and no request named a size or a count.
  assert.equal(popup.requests.filter((request) => request.path === "/split").length, 7);
  assert.equal(popup.requests.filter((request) => request.path === "/mcp/models").length, 1);
  assert.deepEqual(generated, []);
  assert.deepEqual(strayRequests(popup), []);
  assert.equal(/charsPerScene|maxScenes|targetScenes/.test(JSON.stringify(popup.requests)), false);
});

// ---- Brief 023: a clip is as long as its scene's text asks for ---------------------------------------

import { CHARS_PER_SECOND, DURATION_NOTE, LAZY_CHARS_PER_SCENE as POPUP_LAZY_CHARS, describeDurations } from "../api.js";

/** One paragraph of `count` characters, starting with `lead` and ending in a full stop. */
const paragraphOf = (count, lead) => lead + "景".repeat(count - lead.length - 1) + "。";

test("brief 023, durationForChars: one second per 48 characters, rounded up to whole seconds, never under 2 or over 30 — and no duration from what is not a count", () => {
  // The rate is the setting this replaces: 240 characters a scene, 5 s a clip.
  assert.equal(CHARS_PER_SECOND, 48);
  assert.equal(CHARS_PER_SECOND, POPUP_LAZY_CHARS / POPUP_HIGGSFIELD_LIMITS.defaultDurationSec);
  assert.equal(POPUP_LAZY_CHARS / POPUP_HIGGSFIELD_LIMITS.defaultDurationSec, 240 / 5);
  assert.equal(durationForChars(240), 5);
  // Rounded up, in whole seconds.
  for (const [chars, seconds] of [[97, 3], [144, 3], [145, 4], [192, 4], [193, 5], [239, 5], [241, 6], [480, 10], [481, 11], [1000, 21], [240.5, 6]]) {
    assert.equal(durationForChars(chars), seconds, String(chars));
  }
  // A short text is still a clip: 2 s, the shortest Higgsfield makes.
  for (const chars of [0, 1, 14, 47, 48, 49, 95, 96]) {
    assert.equal(durationForChars(chars), 2, String(chars));
  }
  // A long one stops at 30 s, the longest.
  for (const [chars, seconds] of [[1392, 29], [1393, 30], [1440, 30], [1441, 30], [2000, 30], [52_000, 30], [Number.MAX_SAFE_INTEGER, 30]]) {
    assert.equal(durationForChars(chars), seconds, String(chars));
  }
  // A lazy scene of the default size: 240 characters of text and the shot description — 425 in all, 9 s.
  assert.equal(durationForChars(POPUP_LAZY_CHARS + LAZY_PROMPT_OVERHEAD), 9);
  // Every length is a whole number of seconds Higgsfield takes, and a longer text never gets a shorter clip.
  let last = 0;
  for (let chars = 0; chars <= 3000; chars += 1) {
    const seconds = durationForChars(chars);
    assert.ok(Number.isInteger(seconds) && seconds >= HIGGSFIELD_LIMITS.minDurationSec && seconds <= HIGGSFIELD_LIMITS.maxDurationSec, `${chars} → ${seconds}`);
    assert.ok(seconds >= last, `${chars} → ${seconds} after ${last}`);
    last = seconds;
  }
  // What is not a count gives no duration — nothing is made up, not even the default.
  for (const bad of ["240", "", "abc", Number.NaN, Infinity, -Infinity, -1, -0.5, null, undefined, {}, [], [240], true, 240n]) {
    assert.equal(durationForChars(bad), undefined, String(bad));
  }
  assert.equal(durationForChars(), undefined);
  // A request built with a measured length carries it; one built with no length carries none (the adapter's default applies).
  assert.equal(buildLoginGenerateBody({ prompt: "rain", duration: durationForChars(240) }).request.durationSec, 5);
  assert.equal(Object.hasOwn(buildLoginGenerateBody({ prompt: "rain", duration: durationForChars("240") }).request, "durationSec"), false);
});

test("brief 023, the note under 每段秒數（自動）: the rule while there is no plan, and the shortest and longest clip of the plan once there is one", () => {
  assert.equal(DURATION_NOTE, "依每段字數決定，2–30 秒");
  assert.equal(DURATION_NOTE, `依每段字數決定，${HIGGSFIELD_LIMITS.minDurationSec}–${HIGGSFIELD_LIMITS.maxDurationSec} 秒`);
  // The same words as the markup starts with.
  assert.ok(LEGACY_HTML.includes(`<div id="durationNote" class="note">${DURATION_NOTE}</div>`));
  for (const none of [[], undefined, null, "scenes", [{ prompt: "no length" }], [{ duration: "5" }, { duration: Number.NaN }, null]]) {
    assert.equal(describeDurations(none), DURATION_NOTE, JSON.stringify(none));
  }
  assert.equal(describeDurations([{ duration: 9 }, { duration: 4 }, { duration: 30 }]), "依每段字數決定，2–30 秒。目前的分鏡：每段 4–30 秒");
  assert.equal(describeDurations([{ duration: 9 }, { duration: 9 }]), "依每段字數決定，2–30 秒。目前的分鏡：每段 9 秒", "one length is said once");
  assert.equal(describeDurations([{ duration: 2 }]), "依每段字數決定，2–30 秒。目前的分鏡：每段 2 秒");
  // A scene that was not measured is not counted, and does not hide the others.
  assert.equal(describeDurations([{ duration: 7 }, { prompt: "no length" }, { duration: 3 }]), "依每段字數決定，2–30 秒。目前的分鏡：每段 3–7 秒");
});

test("brief 023, buildQuoteBody: a scene is quoted at its own length; the one length of the fields is only for a scene that has none", () => {
  const scenes = [{ prompt: "rain at dusk", duration: 4 }, { prompt: "a stone bridge", duration: 30 }, { prompt: "no length of its own" }];
  assert.deepEqual(buildQuoteBody(scenes, { duration: "8" }), {
    scenes: [{ prompt: "rain at dusk", durationSec: 4 }, { prompt: "a stone bridge", durationSec: 30 }, { prompt: "no length of its own", durationSec: 8 }],
  });
  // As the popup calls it: no length in the fields at all.
  assert.deepEqual(buildQuoteBody(scenes, { accountModel: "kling-3.0" }), {
    scenes: [{ prompt: "rain at dusk", durationSec: 4 }, { prompt: "a stone bridge", durationSec: 30 }, { prompt: "no length of its own" }],
    account: { model: "kling-3.0" },
  });
  assert.deepEqual(buildQuoteBody(scenes.slice(0, 2), undefined).scenes.map((scene) => scene.durationSec), [4, 30]);
  // A scene's own length is validated like any other: nothing Higgsfield would refuse is quoted.
  assert.throws(() => buildQuoteBody([{ prompt: "rain", duration: 45 }], {}), /每段秒數必須在 2 到 30 秒之間/);
  assert.throws(() => buildQuoteBody([{ prompt: "rain", duration: 1 }], { duration: "5" }), /每段秒數必須在 2 到 30 秒之間/);
});

test("brief 023, the markup and the wiring: 每段秒數（自動） is a read-only display — popup.js never reads it, restores it or saves it; 解析度 is as it was", () => {
  const fold = LEGACY_HTML.match(/<details id="settingsAdvanced">([\s\S]*?)<\/details>/)[1];
  // The label says it is automatic; the field cannot be typed in; the note under it says the rule.
  assert.match(fold, /<label for="duration">每段秒數（自動）<\/label>\s*<input id="duration" type="text" value="自動" readonly>\s*<div id="durationNote" class="note">依每段字數決定，2–30 秒<\/div>/);
  assert.equal(/每段秒數(?!（自動）)/.test(fold), false, "the label is never without （自動）");
  // No field was added in its place: the fold holds that one input and the resolution's select, as before.
  assert.equal(fold.split("<input").length - 1, 1);
  assert.equal(fold.split("<select").length - 1, 1);
  assert.equal(fold.split("<textarea").length - 1, 0);
  assert.equal(LEGACY_HTML.split(" readonly").length - 1, 1);
  // 解析度: unchanged, and still the owner's to choose.
  assert.match(fold, /<label>解析度\s*<select id="resolution">\s*<option value="480p" selected>480p<\/option>\s*<option value="720p">720p<\/option>\s*<option value="1080p">1080p<\/option>\s*<\/select>\s*<\/label>/);
  assert.equal(/<select id="resolution"[^>]*(disabled|readonly)/.test(LEGACY_HTML), false);
  assert.equal(POPUP_JS.split('resolution: $("resolution").value,').length - 1, 2, "single clip and batch still send the chosen resolution");

  // popup.js: the element is only ever written to through its note. Its value is never read — not for a request, not for a quote.
  assert.equal(/\$\("duration"\)/.test(POPUP_JS), false);
  assert.equal(/\$\(DURATION_ID\)/.test(POPUP_JS), false);
  assert.equal(POPUP_JS.split("DURATION_ID").length - 1, 5, "its declaration, one comment, the two places it is skipped (restore, save), and its note");
  assert.equal(POPUP_JS.split("if (key === DURATION_ID) {\n").length - 1, 2);
  assert.match(POPUP_JS, /\nconst DURATION_ID = "duration";\n/);
  assert.match(POPUP_JS, /show\(\$\(`\$\{DURATION_ID\}Note`\), describeDurations\(chapter\.planned \? chapter\.scenes : \[\]\)\);/);
  // The three places a length goes out, each measured from a prompt: the single clip, a scene of a batch, a retry.
  assert.match(POPUP_JS, /duration: durationForChars\(prompt\.length\),/);
  assert.match(POPUP_JS, /duration: scene\.duration,/);
  assert.match(POPUP_JS, /return \{ prompt, durationSec: durationForChars\(prompt\.length\) \};/);
  assert.equal(POPUP_JS.split("scene.duration = ").length - 1, 1, "a scene's length is set in one place: measure()");
  assert.match(POPUP_JS, /scene\.duration = durationForChars\(scene\.prompt\.length\);/);
  // The key keeps its place in the list of stored fields (an id in it is never renamed), and is not retired either.
  assert.ok(PERSISTED.includes("duration"));
  assert.equal(RETIRED_KEYS.includes("duration"), false);
});

test("brief 023, popup: each scene of a plan carries its own length — in the quote, in the batch, and in the note under the field; an edited prompt is measured again; the field itself cannot change anything", async (t) => {
  const account = { authenticated: true };
  const tools = { models: [], quote: 40, balance: 100 };
  const generated = [];
  const popup = await openLocalPopup("auto-duration", { duration: "12" }, toolServer(account, tools, generated), handTimers().globals);
  t.after(popup.close);
  const { $ } = popup;

  // Before any plan: the field says 自動 — not the 12 s an earlier version stored — and the note says the rule.
  assert.equal($("duration").value, "自動");
  assert.equal($("durationNote").textContent, "依每段字數決定，2–30 秒");
  assert.deepEqual(popup.storage, { duration: "12" }, "what was stored is left alone");

  // Three scenes of three sizes: what the (stubbed) LLM writes for this text — the cast's 132 characters, a space, the paragraph.
  const text = [paragraphOf(230, "第一幕。"), paragraphOf(30, "第二幕。"), paragraphOf(230, "第三幕。")].join("\n\n");
  const scenes = plannedScenes(text);
  assert.deepEqual(scenes.map(({ prompt }) => prompt.length), [363, 163, 363]);
  $("mainText").value = text;
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.equal($("planHeader").textContent, "3 段・費用以 Higgsfield 帳單為準");
  // The quote: one length per scene, each from its own prompt — 363 characters are 8 s, 163 are 4 s.
  const quoted = popup.requests.filter((request) => request.path === "/quote");
  assert.deepEqual(quoted.map((request) => request.body), [
    { scenes: [{ prompt: scenes[0].prompt, durationSec: 8 }, { prompt: scenes[1].prompt, durationSec: 4 }, { prompt: scenes[2].prompt, durationSec: 8 }] },
  ]);
  // The note under the field now says what this plan's clips are.
  assert.equal($("durationNote").textContent, "依每段字數決定，2–30 秒。目前的分鏡：每段 4–8 秒");
  assert.equal($("duration").value, "自動");
  // The length is not stored with the plan (it is what the prompt measures), and the old setting is not written over.
  assert.deepEqual(popup.storage.chapterDraft.scenes.map((scene) => Object.keys(scene)), [["title", "prompt", "id"], ["title", "prompt", "id"], ["title", "prompt", "id"]]);
  assert.equal(popup.storage.duration, "12");

  // The owner tries the field anyway (a browser does not let them; the stub does): nothing is saved, nothing changes.
  // (17: a length no scene of this test measures, so that it would show if it went anywhere.)
  $("duration").value = "17";
  await $("duration").fire("input");
  await $("duration").fire("change");
  assert.equal(popup.storage.duration, "12", "not written over");
  assert.equal($("durationNote").textContent, "依每段字數決定，2–30 秒。目前的分鏡：每段 4–8 秒");

  // The owner rewrites the short scene into a long one, and trims the first: the note follows as they type.
  const long = "雨".repeat(1000);
  sceneRow(popup, 2).prompt.value = long;
  await sceneRow(popup, 2).prompt.fire("input");
  assert.equal($("durationNote").textContent, "依每段字數決定，2–30 秒。目前的分鏡：每段 8–21 秒");
  sceneRow(popup, 1).prompt.value = "A lantern keeper walks into heavy rain.";
  await sceneRow(popup, 1).prompt.fire("input");
  assert.equal($("durationNote").textContent, "依每段字數決定，2–30 秒。目前的分鏡：每段 2–21 秒");

  // 開始生成: the batch carries each scene's own length, measured from the prompt as it is now — and the chosen resolution.
  $("resolution").value = "720p";
  await $("resolution").fire("change");
  await $("startBatch").fire("click");
  await popup.settle();
  assert.deepEqual(generated, [{
    provider: "higgsfield",
    model: WAN,
    scenes: [
      { prompt: "A lantern keeper walks into heavy rain.", durationSec: 2, resolution: "720p" },
      { prompt: long, durationSec: 21, resolution: "720p" },
      { prompt: scenes[2].prompt, durationSec: 8, resolution: "720p" },
    ],
  }]);
  // Not one global value: nothing that went out carried the 17 that was typed, or the 12 that was stored.
  for (const { path, body } of popup.requests) {
    for (const scene of body?.scenes ?? []) {
      assert.equal(scene.durationSec, secondsOf(scene.prompt), `${path}: ${scene.prompt.length} characters`);
      assert.equal(scene.durationSec === 17 || scene.durationSec === 12, false, path);
    }
  }
  assert.equal(popup.storage.duration, "12");
  assert.deepEqual(strayRequests(popup), []);
});

test("brief 023, popup: a plan edited through its textareas without an input event (pasted by a script, restored by the browser) is still measured when it is sent", async (t) => {
  const generated = [];
  const popup = await openLocalPopup("auto-duration-sync", { higgsfieldKey: HF_CREDENTIAL }, toolServer({ authenticated: false }, {}, generated), handTimers().globals);
  t.after(popup.close);
  const { $ } = popup;
  $("mainText").value = chapterOf(2);
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.equal($("durationNote").textContent, "依每段字數決定，2–30 秒。目前的分鏡：每段 7 秒", "333 characters each (the cast's 132, a space, a paragraph of 200): 7 s");
  const long = "雪".repeat(1393);
  sceneRow(popup, 2).prompt.value = long; // no input event
  await $("startBatch").fire("click");
  await popup.settle();
  assert.deepEqual(generated[0].scenes.map((scene) => [scene.prompt.length, scene.durationSec]), [[333, 7], [1393, 30]]);
  assert.equal($("durationNote").textContent, "依每段字數決定，2–30 秒。目前的分鏡：每段 7–30 秒");
});

test("brief 023, popup: 重生 and 全部重生 measure the prompt again — an edited scene is sent with the length its new text asks for", async (t) => {
  const timers = handTimers();
  const state = { scenes: [failed("s1"), done("s2"), failed("s3", NSFW_REJECTED), failed("s4")], stitched: true };
  const popup = await openLocalPopup("retry-measured", { higgsfieldKey: HF_CREDENTIAL, chapterDraft: savedBatch(4) }, serverWith(retryRoutes(state)), timers.globals);
  t.after(popup.close);
  const { $ } = popup;
  const retries = () => popup.requests.filter((request) => request.method === "POST" && request.path.startsWith("/batches/batch-r/scenes/"));

  // A plan brought back from storage has no lengths in it: they are measured from its prompts (27 characters each: 2 s).
  assert.equal($("chapterStatus").textContent, "完成：已合併 1/4 段");
  assert.equal($("durationNote").textContent, "依每段字數決定，2–30 秒。目前的分鏡：每段 2 秒");

  // 重生, one scene, its prompt rewritten at length: 500 characters are 11 s — not the 2 s of the text it replaces.
  const longer = "A lantern keeper of my own invention. ".repeat(14).slice(0, 500);
  assert.equal(longer.length, 500);
  sceneRow(popup, 1).prompt.value = longer;
  const one = sceneRow(popup, 1).action.fire("click");
  await popup.settle();
  assert.deepEqual(retries(), [{ method: "POST", path: "/batches/batch-r/scenes/s1", body: { prompt: longer, durationSec: 11 } }]);
  assert.equal($("durationNote").textContent, "依每段字數決定，2–30 秒。目前的分鏡：每段 2–11 秒");
  Object.assign(state.scenes[0], done("s1"), { error: undefined });
  await timers.fire();
  await one;
  await popup.settle();
  assert.equal($("chapterStatus").textContent, "完成：已合併 2/4 段");

  // 全部重生: the two that are still failed, each with what its textarea says now — one rewritten past the 30 s a clip can be, one as it was.
  const longest = "雨".repeat(2000);
  sceneRow(popup, 3).prompt.value = longest;
  const all = $("regenerateAll").fire("click");
  await popup.settle();
  assert.deepEqual(retries().slice(1), [
    { method: "POST", path: "/batches/batch-r/scenes/s3", body: { prompt: longest, durationSec: 30 } },
    { method: "POST", path: "/batches/batch-r/scenes/s4", body: { prompt: "Prompt 4, as first written.", durationSec: 2 } },
  ]);
  assert.equal($("durationNote").textContent, "依每段字數決定，2–30 秒。目前的分鏡：每段 2–30 秒");
  Object.assign(state.scenes[2], done("s3"), { error: undefined });
  Object.assign(state.scenes[3], done("s4"), { error: undefined });
  await timers.fire();
  await all;
  await popup.settle();
  assert.equal($("chapterStatus").textContent, "完成：已合併 4/4 段");
  // Shortened again and sent once more: the length goes down with the text.
  sceneRow(popup, 3).prompt.value = "雨".repeat(100);
  const again = sceneRow(popup, 3).action.fire("click");
  await popup.settle();
  assert.deepEqual(retries().at(-1), { method: "POST", path: "/batches/batch-r/scenes/s3", body: { prompt: "雨".repeat(100), durationSec: 3 } });
  Object.assign(state.scenes[2], done("s3"));
  await timers.fire();
  await again;
  await popup.settle();
  // Every retry named a whole number of seconds Higgsfield takes, and no retry made a new batch.
  for (const { body } of retries()) {
    assert.ok(Number.isInteger(body.durationSec) && body.durationSec >= 2 && body.durationSec <= 30, String(body.durationSec));
  }
  assert.equal(popup.requests.some((request) => line(request) === "POST /batches"), false);
  assert.deepEqual(strayRequests(popup), []);
});

test("brief 023, popup: the single clip is measured too — the text that is sent (its first 2000 characters) and 補充說明 both count", async (t) => {
  const generated = [];
  const popup = await openLocalPopup("single-measured", { higgsfieldKey: HF_CREDENTIAL, quickSingle: "1", duration: "12" }, toolServer({ authenticated: false }, {}, generated), handTimers().globals);
  t.after(popup.close);
  const { $ } = popup;
  const make = async (text, notes = "") => {
    $("mainText").value = text;
    $("notes").value = notes;
    await $("makeVideo").fire("click");
    await popup.settle();
    return generated.at(-1).request;
  };
  // 240 characters: 5 s — the old default, now because of the text and not because of a setting (12 s is what storage holds).
  const scene = paragraphOf(240, "夜色很深。");
  assert.deepEqual(await make(scene), { model: WAN, prompt: scene, durationSec: 5, resolution: "480p" });
  // A line: the shortest clip.
  assert.equal((await make("a cat walks in")).durationSec, 2);
  // 補充說明 is part of the prompt, and of its length: 240 + a blank line + 【補充說明】雨夜 is 250 characters, 6 s.
  const withNotes = await make(scene, "雨夜");
  assert.equal(withNotes.prompt.length, 250);
  assert.equal(withNotes.durationSec, 6);
  // A chapter's worth of text: only its first 2000 characters are sent, and they are a 30 s clip.
  const clipped = await make("雪".repeat(5000));
  assert.equal(clipped.prompt.length, 2000);
  assert.equal(clipped.durationSec, 30);
  for (const body of generated) {
    assert.equal(body.request.durationSec, secondsOf(body.request.prompt));
  }
  assert.equal(generated.length, 4);
  assert.deepEqual(strayRequests(popup), []);
});

// ---- Brief 024: the storyboard comes from an LLM on this machine, with a character bible to review ------

import { STORYBOARD_NOTE, STORYBOARD_SETTINGS, STORYBOARD_WAITING, storyboardLlm, storyboardProblem, storyboardReview } from "../api.js";
import { splitSystemPrompt } from "../../server/src/llm.ts";

/** A key of a cloud LLM, as an install from before brief 018 may still hold one: it must go nowhere. */
const STALE_LLM_KEY = "sk-llm-STALE-not-a-real-key-7d1e";
/** Where a failed storyboard points when the trouble is not the LLM's: the server itself. */
const TO_THE_SERVER_URL = "ViVid server 沒有正常回應：請到「設定」確認 Server URL，並確認 server 正在執行。ViVid 不會改用機械切段。";
/** Where a failed storyboard points: the two fields. */
const TO_THE_LLM_FIELDS = "請到「設定」裡的「分鏡：本機 LLM」確認 Base URL（必須在這台機器上）和 Model，並確認那個模型已經在執行。ViVid 不會改用機械切段。";

/** A ViVid server whose `/split` answers `[status, body]` as `answer(text)` says — the LLM's trouble, as the real server reports it. */
function splitAnswering(answer, extra = () => undefined) {
  const base = vividServer();
  return (request) => (request.method === "POST" && request.path === "/split" ? answer(request.body.text) : extra(request) ?? base(request));
}

test("brief 024, storyboardLlm: the two fields become { baseUrl, model, apiKey: \"\" } — this machine only, the defaults for an empty field, and no way for a key to get in", () => {
  // The defaults: Ollama's OpenAI-compatible root on this machine, and a small instruct model.
  assert.deepEqual(storyboardLlm("", ""), { baseUrl: "http://127.0.0.1:11434/v1", model: "qwen2.5:7b-instruct", apiKey: "" });
  assert.deepEqual(storyboardLlm(undefined, undefined), { baseUrl: LOCAL_LLM_BASE_URL, model: STORYBOARD_LLM_MODEL, apiKey: "" });
  assert.deepEqual(storyboardLlm("   ", " \t"), { baseUrl: LOCAL_LLM_BASE_URL, model: STORYBOARD_LLM_MODEL, apiKey: "" });
  assert.equal(STORYBOARD_LLM_MODEL, "qwen2.5:7b-instruct");
  assert.equal(/uncensored|abliterat/i.test(STORYBOARD_LLM_MODEL), false);
  assert.notEqual(STORYBOARD_LLM_MODEL, LOCAL_LLM_MODEL, "not the 35B default of the Spark track");
  // As typed, trimmed; any loopback spelling the server takes.
  assert.deepEqual(storyboardLlm(" http://localhost:8080/v1 ", " llama3.2:3b-instruct-q4_K_M "), { baseUrl: "http://localhost:8080/v1", model: "llama3.2:3b-instruct-q4_K_M", apiKey: "" });
  for (const base of ["http://127.0.0.1:11434/v1", "http://127.0.0.1:1234/v1/", "http://localhost:11434/v1", "http://[::1]:11434/v1", "http://127.9.9.9/v1", "https://localhost/v1"]) {
    const llm = storyboardLlm(base, "m");
    assert.deepEqual(llm, { baseUrl: base, model: "m", apiKey: "" }, base);
    assert.equal(serverIsLoopbackUrl(llm.baseUrl), true, `the server calls ${base} this machine too: it asks for no key`);
  }
  // The key is the empty string, always: exactly three fields, and no argument a key could come in by.
  assert.equal(storyboardLlm.length, 2);
  assert.deepEqual(Object.keys(storyboardLlm("", "")), ["baseUrl", "model", "apiKey"]);
  assert.deepEqual(storyboardLlm("http://127.0.0.1:11434/v1", "m", STALE_LLM_KEY), { baseUrl: "http://127.0.0.1:11434/v1", model: "m", apiKey: "" });

  // Anything that is not this machine stops here, before a request: a cloud service, a machine on the LAN,
  // a name that only looks local, something that is not a URL. The message names the host — not the whole of
  // what was typed, so nothing pasted into the field by mistake (a key, credentials in a URL) is repeated.
  for (const [base, said] of [
    ["https://openrouter.ai/api/v1", "目前填的是 openrouter.ai"],
    ["https://api.openai.com/v1", "目前填的是 api.openai.com"],
    ["http://192.168.1.50:11434/v1", "目前填的是 192.168.1.50:11434"],
    ["http://spark.local:11434/v1", "目前填的是 spark.local:11434"],
    ["http://0.0.0.0:11434/v1", "目前填的是 0.0.0.0:11434"],
    ["http://localhost.example.com/v1", "目前填的是 localhost.example.com"],
    [`https://user:${STALE_LLM_KEY}@llm.example.com/v1?key=${STALE_LLM_KEY}`, "目前填的是 llm.example.com"],
    ["127.0.0.1:11434/v1", "目前填的不是網址"],
    ["localhost", "目前填的不是網址"],
    [STALE_LLM_KEY, "目前填的不是網址"],
    ["ftp://127.0.0.1/v1", "目前填的是 127.0.0.1"],
  ]) {
    assert.throws(
      () => storyboardLlm(base, "m"),
      (err) => {
        assert.equal(err.message, `分鏡的 LLM 必須在這台機器上：Base URL 只接受 http://127.0.0.1 或 http://localhost（${said}）`, base);
        assert.equal(err.storyboard, true);
        assert.equal(err.message.includes(STALE_LLM_KEY), false, "what was typed is not repeated");
        return true;
      },
      base,
    );
    assert.equal(serverIsLoopbackUrl(base), false, `${base}: the server would have demanded a key`);
  }
  // What it builds is what `splitText` posts, as it is.
  assert.equal(STORYBOARD_MATURE, "adapt");
  assert.ok(splitSystemPrompt(STORYBOARD_MATURE).includes("Mature content"), "the server's own 18+ rule is in the prompt of that mode");
});

test("brief 024, the words: what a failed storyboard says (the reason, where to fix it, and that nothing was cut mechanically), what a finished one says, and what stands under 製作影片", () => {
  const answered = (status, message) => Object.assign(new Error(message), { status });
  // The LLM's trouble, as the server reports it (an HTTP status came back): the pointer is to the two fields.
  for (const [err, why] of [
    [answered(502, "LLM request failed: connect ECONNREFUSED 127.0.0.1:11434"), "LLM request failed: connect ECONNREFUSED 127.0.0.1:11434"],
    [answered(502, "LLM request timed out after 600 s"), "LLM request timed out after 600 s"],
    [answered(502, "LLM reply has no usable scene plan"), "LLM reply has no usable scene plan"],
    [answered(502, "LLM request failed: HTTP 404 (model 'qwen2.5:7b-instruct' not found)"), "LLM request failed: HTTP 404 (model 'qwen2.5:7b-instruct' not found)"],
    [answered(400, "llm.baseUrl must be an http:// or https:// URL without query or fragment"), "llm.baseUrl must be an http:// or https:// URL without query or fragment"],
  ]) {
    assert.equal(storyboardProblem(err), `沒有產生分鏡：${why}\n${TO_THE_LLM_FIELDS}`);
  }
  // A Base URL that is not this machine never reached the server: the same pointer.
  let refused;
  try {
    storyboardLlm("https://openrouter.ai/api/v1", "m");
  } catch (err) {
    refused = err;
  }
  assert.equal(storyboardProblem(refused), `沒有產生分鏡：${refused.message}\n${TO_THE_LLM_FIELDS}`);
  // Anything else is not the LLM's trouble but the server's own — no answer at all, a Server URL that is not one,
  // a 2xx that is not a plan (something else is listening there): the pointer is to the Server URL. Still no mechanical cut.
  for (const err of [new TypeError("Failed to fetch"), new Error("server URL must start with http:// or https://"), new Error("server did not return a scene plan"), new Error("server returned something that is not a JSON object")]) {
    assert.equal(storyboardProblem(err), `沒有產生分鏡：${err.message}\n${TO_THE_SERVER_URL}`);
  }
  assert.equal(storyboardProblem("odd"), `沒有產生分鏡：odd\n${TO_THE_SERVER_URL}`);
  assert.ok(TO_THE_SERVER_URL.endsWith("ViVid 不會改用機械切段。") && TO_THE_LLM_FIELDS.endsWith("ViVid 不會改用機械切段。"));
  // The place it points at is the block's own title, as the page writes it.
  assert.equal(STORYBOARD_SETTINGS, "「設定」裡的「分鏡：本機 LLM」");
  assert.ok(LLM_BLOCK.includes('<div class="label">分鏡：本機 LLM</div>'));
  assert.ok(TO_THE_LLM_FIELDS.includes(STORYBOARD_SETTINGS));

  // A finished storyboard: read the bible first — or, when the LLM gave none, check the scenes by hand.
  assert.equal(storyboardReview(BIBLE), "請先看過上面的「角色設定」：每一段的 prompt 都會重複這些描述。");
  for (const none of ["", "   ", undefined, null]) {
    assert.equal(storyboardReview(none), "這次 LLM 沒有回傳角色設定：請展開「分鏡」，確認各段對同一個人物的描述一致。", String(none));
  }
  assert.ok(PLAN_READY.endsWith(storyboardReview(BIBLE)));
  // Under 製作影片, and while waiting: who is asked, that no key is involved and nothing is spent. No price, no estimate.
  assert.equal(STORYBOARD_NOTE, PLAN_NOTE);
  for (const part of ["這台機器上的 LLM", "不需要 key", "不花錢", "「開始生成」才開始計費"]) {
    assert.ok(STORYBOARD_NOTE.includes(part), part);
  }
  assert.equal(STORYBOARD_WAITING, "產生分鏡中…（LLM 正在讀全文、整理角色設定；第一次載入模型可能要幾分鐘）");
  for (const said of [STORYBOARD_NOTE, STORYBOARD_WAITING, PLAN_READY, TO_THE_LLM_FIELDS]) {
    assert.equal(/\$0|估計|預估|USD/.test(said), false, said);
  }
  // The rule the server gives the LLM is the one the page promises: describe each character once, repeat it in every scene.
  const rule = splitSystemPrompt("adapt");
  assert.match(rule, /describe each one's key look once in "style"/);
  assert.match(rule, /repeat those key descriptors in every scene prompt where they appear/);
  assert.match(rule, /3 to 12 scenes/);
});

test("brief 024, the markup: 角色設定（每鏡會重複這些描述） stands above the confirm step and the scene list, hidden until a plan has one; popup.js writes it in one place, as text", () => {
  const block = LEGACY_HTML.match(/<div id="styleBlock" hidden>([\s\S]*?)\n      <\/div>/);
  assert.ok(block, "one block of the chapter area, hidden as the page opens");
  assert.match(block[1], /<div class="label">角色設定（每鏡會重複這些描述）<\/div>\s*<div id="planStyle"><\/div>\s*<div class="note">[^<]*生成前請先看過[^<]*展開下面的「分鏡」[^<]*<\/div>/);
  // Nothing in it is typed or clicked: it is there to be read.
  assert.equal(/<input|<textarea|<select|<button/.test(block[1]), false);
  // Above the confirm step (開始生成) and above the scene list — in the main view, not in the settings.
  const order = ['<div id="chapterArea">', '<div id="styleBlock" hidden>', '<div id="confirm" hidden>', 'id="startBatch"', '<details id="planDetails" hidden>', '<div id="plan">', '<div id="settingsView" hidden>'].map((mark) => LEGACY_HTML.indexOf(mark));
  assert.ok(order.every((at) => at !== -1), order.join(","));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  // Written in one place, as text, from the plan; shown only while there is a plan with scenes and a bible.
  assert.equal(POPUP_JS.split('$("planStyle")').length - 1, 1);
  assert.equal(POPUP_JS.split('$("styleBlock")').length - 1, 1);
  assert.match(POPUP_JS, /const style = chapter\.planned && chapter\.scenes\.length > 0 \? chapter\.style : "";\n  \$\("planStyle"\)\.textContent = style;\n  \$\("styleBlock"\)\.hidden = style === "";/);
  // It is kept with the plan, and only when there is one to keep; it is in no request body (the popup tests check the wire).
  assert.match(POPUP_JS, /\.\.\.\(chapter\.style === "" \? \{\} : \{ style: chapter\.style \}\),/);
  assert.equal(/style: chapter\.style/.test(POPUP_JS.replace('...(chapter.style === "" ? {} : { style: chapter.style }),', "")), false);
});

test("brief 024, popup: the two fields are stored under llmBaseUrl and llmModel — typed, kept, back on the next open, and what the next plan is asked with; emptied, they are the defaults again", async (t) => {
  const popup = await openLocalPopup("llm-fields", {}, failingServer());
  t.after(popup.close);
  const { $ } = popup;
  assert.deepEqual(popup.storage, {}, "the defaults are the page's: nothing is stored for them");
  assert.ok(PERSISTED.includes("llmBaseUrl") && PERSISTED.includes("llmModel"));
  assert.ok(SETTINGS_FIELDS.includes("llmBaseUrl") && SETTINGS_FIELDS.includes("llmModel"));
  assert.equal(RETIRED_KEYS.includes("llmBaseUrl") || RETIRED_KEYS.includes("llmModel"), false, "or opening the panel would delete them again");

  await $("openSettings").fire("click");
  $("llmBaseUrl").value = " http://localhost:8080/v1 ";
  await $("llmBaseUrl").fire("input");
  $("llmModel").value = "llama3.2:3b-instruct-q4_K_M";
  await $("llmModel").fire("change");
  // The element id is the storage key; a single trimmed value each.
  assert.deepEqual(popup.storage, { llmBaseUrl: "http://localhost:8080/v1", llmModel: "llama3.2:3b-instruct-q4_K_M" });
  await $("closeSettings").fire("click");

  const text = chapterOf(3);
  $("mainText").value = text;
  await $("makeVideo").fire("click");
  await popup.settle();
  const custom = { baseUrl: "http://localhost:8080/v1", model: "llama3.2:3b-instruct-q4_K_M", apiKey: "" };
  assert.deepEqual(popup.requests.filter((request) => request.path.startsWith("/split")), [{ method: "POST", path: "/split", body: splitBodyOf(text, custom) }]);
  assert.equal($("planHeader").textContent, "3 段・費用以 Higgsfield 帳單為準");
  popup.close();

  // The next open: both are back in their fields, still in storage (opening retires neither), and still what a plan is asked with.
  const reopened = await openLocalPopup("llm-fields-reopened", popup.storage, failingServer());
  t.after(reopened.close);
  assert.equal(reopened.$("llmBaseUrl").value, "http://localhost:8080/v1");
  assert.equal(reopened.$("llmModel").value, "llama3.2:3b-instruct-q4_K_M");
  assert.equal(reopened.storage.llmBaseUrl, "http://localhost:8080/v1");
  assert.equal(reopened.storage.llmModel, "llama3.2:3b-instruct-q4_K_M");
  // The plan of before is back too, with its character bible.
  assert.equal(reopened.$("planHeader").textContent, "3 段・費用以 Higgsfield 帳單為準");
  assert.equal(reopened.$("styleBlock").hidden, false);
  assert.equal(reopened.$("planStyle").textContent, BIBLE);
  reopened.$("mainText").value = text;
  await reopened.$("makeVideo").fire("click");
  await reopened.settle();
  assert.deepEqual(reopened.requests.filter((request) => request.path.startsWith("/split")), [{ method: "POST", path: "/split", body: splitBodyOf(text, custom) }]);

  // Emptied: the entries are removed, and an empty field is the default — now, and on the open after this one.
  await reopened.$("openSettings").fire("click");
  reopened.$("llmBaseUrl").value = "";
  await reopened.$("llmBaseUrl").fire("input");
  reopened.$("llmModel").value = "   ";
  await reopened.$("llmModel").fire("input");
  assert.equal(Object.hasOwn(reopened.storage, "llmBaseUrl") || Object.hasOwn(reopened.storage, "llmModel"), false);
  await reopened.$("closeSettings").fire("click");
  await reopened.$("makeVideo").fire("click");
  await reopened.settle();
  assert.deepEqual(reopened.requests.filter((request) => request.path.startsWith("/split")).at(-1), { method: "POST", path: "/split", body: splitBodyOf(text) });
  assert.deepEqual(DEFAULT_LLM, storyboardLlm("", ""));
  reopened.close();
  const fresh = await openLocalPopup("llm-fields-defaults", reopened.storage, failingServer());
  t.after(fresh.close);
  assert.equal(fresh.$("llmBaseUrl").value, LOCAL_LLM_BASE_URL);
  assert.equal(fresh.$("llmModel").value, STORYBOARD_LLM_MODEL);
  for (const opened of [popup, reopened, fresh]) {
    assert.deepEqual(strayRequests(opened), []);
    assert.equal(Object.keys(opened.storage).some((key) => /key/i.test(key)), false, Object.keys(opened.storage).join(","));
  }
});

test("brief 024, popup: a storyboard of 5 scenes with repeated descriptors — the bible is shown for review, the quote and the batch carry the LLM's prompts at each scene's own length, edits and deletions still work, and no key is on the page, in storage, in a log or on the wire", async (t) => {
  const kept = keptConsole();
  const account = { authenticated: true };
  const tools = { models: [], quote: 55, balance: 300 };
  const generated = [];
  // An install that still holds what the versions before brief 018 stored for a cloud LLM — its key, the mode, the 18+ switch.
  const stored = { llmApiKey: STALE_LLM_KEY, splitMode: "lazy", llmMature: "off", higgsfieldKey: HF_CREDENTIAL };
  const popup = await openLocalPopup("storyboard", stored, toolServer(account, tools, generated), { ...handTimers().globals, ...kept.globals });
  t.after(popup.close);
  const { $ } = popup;
  assert.deepEqual(popup.storage, { higgsfieldKey: HF_CREDENTIAL }, "the LLM's key, the mode and the switch are deleted on opening");

  // Five beats of five sizes.
  const sizes = [40, 120, 260, 500, 900];
  const text = sizes.map((size, i) => paragraphOf(size, `第${i + 1}幕。`)).join("\n\n");
  const plan = storyboard(text);
  assert.equal(plan.scenes.length, 5);
  assert.ok(plan.scenes.length >= 3 && plan.scenes.length <= 12);
  assert.ok(plan.scenes.every((scene) => scene.prompt.startsWith(CAST)), "every prompt repeats the cast's descriptors");
  assert.deepEqual(plan.scenes.map((scene) => scene.prompt.length), [173, 253, 393, 633, 1033]);

  $("mainText").value = text;
  await $("makeVideo").fire("click");
  await popup.settle();
  // One `/split`: this machine, no key, 18+ adapted — the stored `off` is not read. Then the login's quote, for exactly this plan.
  assert.deepEqual(popup.requests.slice(1), [
    { method: "POST", path: "/split", body: { text, llm: { baseUrl: "http://127.0.0.1:11434/v1", model: "qwen2.5:7b-instruct", apiKey: "" }, mature: "adapt" } },
    { method: "GET", path: "/auth/status", body: undefined },
    { method: "POST", path: "/quote", body: { scenes: plan.scenes.map(({ prompt }, i) => ({ prompt, durationSec: [4, 6, 9, 14, 22][i] })) } },
    { method: "GET", path: "/credits", body: undefined },
  ]);
  // The character bible, for review: above the confirm step, as the LLM wrote it; the status says to read it first.
  assert.equal($("styleBlock").hidden, false);
  assert.equal($("planStyle").textContent, BIBLE);
  assert.equal($("chapterStatus").textContent, PLAN_READY);
  assert.equal($("planHeader").textContent, "5 段・費用以 Higgsfield 帳單為準");
  assert.equal($("creditsNote").textContent, "預計 55 credits／剩餘 300");
  assert.equal($("confirm").hidden, false);
  assert.equal($("durationNote").textContent, "依每段字數決定，2–30 秒。目前的分鏡：每段 4–22 秒");
  // The scene list: the LLM's titles and prompts, each in its own editable textarea.
  assert.deepEqual([1, 2, 3, 4, 5].map((n) => sceneRow(popup, n).prompt.value), plan.scenes.map((scene) => scene.prompt));
  assert.deepEqual($("plan").children.map((row) => row.children[0].children[0].textContent), ["1. Beat 1", "2. Beat 2", "3. Beat 3", "4. Beat 4", "5. Beat 5"]);
  assert.deepEqual(generated, [], "a plan is only a plan until 開始生成 — nothing was generated, nothing spent");
  assert.deepEqual(popup.storage.chapterDraft, { scenes: plan.scenes.map(({ title, prompt }) => ({ title, prompt, id: "" })), style: BIBLE, batchId: "", base: "" });

  // The owner reviews: one scene is dropped, one is rewritten (keeping the descriptors). The bible stays; the quote follows.
  const dropped = sceneRow(popup, 5).action;
  assert.equal(dropped.textContent, "刪除");
  await dropped.fire("click");
  await popup.settle();
  const rewritten = `${CAST} they wait under a stone bridge, lantern light on wet stone.`;
  sceneRow(popup, 2).prompt.value = rewritten;
  await sceneRow(popup, 2).prompt.fire("input");
  assert.equal($("planHeader").textContent, "4 段・費用以 Higgsfield 帳單為準");
  assert.equal($("planStyle").textContent, BIBLE);
  assert.equal($("durationNote").textContent, "依每段字數決定，2–30 秒。目前的分鏡：每段 4–14 秒");
  assert.equal(popup.requests.filter((request) => request.path === "/quote").at(-1).body.scenes.length, 4);

  // 開始生成: by login, the four prompts as they now are, each at the length its own text measures.
  await $("startBatch").fire("click");
  await popup.settle();
  const final = [plan.scenes[0].prompt, rewritten, plan.scenes[2].prompt, plan.scenes[3].prompt];
  assert.deepEqual(generated, [{ provider: "higgsfield", model: WAN, scenes: final.map((prompt) => ({ prompt, durationSec: secondsOf(prompt), resolution: "480p" })) }]);
  assert.deepEqual(generated[0].scenes.map((scene) => scene.durationSec), [4, 4, 9, 14]);
  // Every scene failed at once on this stub: 全部重生 is offered, as for any batch — the bulk retry works on the LLM's scenes.
  assert.equal($("regenerateAll").hidden, false);
  assert.equal($("regenerateAll").textContent, "全部重生（4）");
  assert.equal($("styleBlock").hidden, false, "the bible stays on screen beside the batch it belongs to");
  assert.equal(popup.storage.chapterDraft.style, BIBLE);

  // The wire: one `/split`, never the mechanical cut; the bible went nowhere (only the prompts that repeat it did).
  assert.equal(popup.requests.filter((request) => request.path === "/split").length, 1);
  assert.equal(popup.requests.some((request) => request.path === "/split-lazy"), false);
  assert.deepEqual(strayRequests(popup), []);
  for (const request of popup.requests) {
    const sent = JSON.stringify(request);
    assert.equal(sent.includes(BIBLE), false, line(request));
    // No key: not the stale LLM key, not the Higgsfield credential (a login generates) — and the one `apiKey` there is, is "".
    assert.equal(sent.includes(STALE_LLM_KEY) || sent.includes("STALE") || sent.includes("hf-test") || sent.includes("SECRET"), false, line(request));
    assert.equal(/authorization|bearer|token/i.test(sent), false, line(request));
    assert.deepEqual([...sent.matchAll(/"apiKey":("[^"]*")/g)].map(([, value]) => value), request.path === "/split" ? ['""'] : [], line(request));
  }
  // The page, storage and the log: no LLM key anywhere; the Higgsfield credential only where it was — its own field — and masked beside it.
  assert.equal(JSON.stringify(popup.storage).includes("STALE"), false);
  assert.equal(Object.keys(popup.storage).some((key) => /llm.*key|apiKey/i.test(key)), false, Object.keys(popup.storage).join(","));
  for (const said of [pageText(popup), kept.logged.join("\n")]) {
    assert.equal(said.includes("STALE") || said.includes(STALE_LLM_KEY), false);
    assert.equal(said.includes(HF_CREDENTIAL) || said.includes("SECRET"), false);
    assert.equal(/Bearer |access_token|refresh_token/i.test(said), false);
  }
  assert.deepEqual(kept.logged, [], "nothing is logged at all");
  const values = [...LEGACY_HTML.matchAll(/ id="([^"]+)"/g)].map(([, id]) => [id, String($(id).value ?? "")]);
  assert.deepEqual(values.filter(([, value]) => /STALE|SECRET|sk-/.test(value)).map(([id]) => id), ["higgsfieldKey"], "the one field that holds a secret is the Higgsfield credential's own");
});

test("brief 024, popup: no storyboard, no plan — the LLM down, timed out, answering nonsense, missing its model, refused by the server, or the server gone: each is an error in #chapterStatus with where to fix it, and nothing is cut mechanically instead", async (t) => {
  let answer = () => [200, storyboard("unused")];
  let down = false;
  const server = splitAnswering((text) => answer(text), () => {
    if (down) {
      throw new TypeError("Failed to fetch");
    }
    return undefined;
  });
  const popup = await openLocalPopup("storyboard-fails", { higgsfieldKey: HF_CREDENTIAL }, server, keptConsole().globals);
  t.after(popup.close);
  const { $ } = popup;
  const text = chapterOf(4);
  $("mainText").value = text;
  /** Ask for a plan; resolves to what was requested for it. */
  const ask = async () => {
    const from = popup.requests.length;
    await $("makeVideo").fire("click");
    await popup.settle();
    return popup.requests.slice(from);
  };
  const noPlan = (label) => {
    assert.equal($("confirm").hidden, true, label);
    assert.equal($("planDetails").hidden, true, label);
    assert.equal($("styleBlock").hidden, true, label);
    assert.equal($("planHeader").textContent, "", label);
    assert.equal($("plan").children.length, 0, label);
    assert.equal(Object.hasOwn(popup.storage, "chapterDraft"), false, label);
    assert.equal($("makeVideo").disabled, false, `${label}: the button is free to try again`);
    assert.equal($("makeVideo").textContent, "製作影片", label);
    assert.equal($("settingsView").hidden, true, `${label}: said where the plan would be — the settings are pointed at, not opened`);
  };

  // What the real server answers when the LLM lets it down (`POST /split`: 502 with the reason; 400 for a config it refuses; 409 while local clips render).
  const failures = [
    [502, "LLM request failed: connect ECONNREFUSED 127.0.0.1:11434", "endpoint down"],
    [502, "LLM request timed out after 600 s", "timeout"],
    [502, "LLM reply has no usable scene plan", "bad JSON"],
    [502, "LLM reply is not a chat completion", "not a chat completion"],
    [502, "LLM request failed: HTTP 404 (model 'qwen2.5:7b-instruct' not found)", "model missing"],
    [400, "llm.baseUrl must be an http:// or https:// URL without query or fragment", "refused by the server"],
    [409, "local video generation is still running: the local LLM would load into the same memory pool. Wait until the clips have finished, then make the scene plan.", "memory in use"],
  ];
  for (const [status, reason, label] of failures) {
    answer = () => [status, { error: reason }];
    const asked = await ask();
    // The one request, as for any plan — and nothing after it: no second try, no other route.
    assert.deepEqual(asked, [{ method: "POST", path: "/split", body: splitBodyOf(text) }], label);
    assert.equal($("chapterStatus").textContent, `錯誤：沒有產生分鏡：${reason}\n${TO_THE_LLM_FIELDS}`, label);
    noPlan(label);
  }
  // An answer that is no plan at all — a 200 without scenes (not what a ViVid server sends: the pointer is to the
  // Server URL), or scenes with nothing in them.
  answer = () => [200, { style: BIBLE }];
  assert.equal((await ask()).length, 1);
  assert.equal($("chapterStatus").textContent, `錯誤：沒有產生分鏡：server did not return a scene plan\n${TO_THE_SERVER_URL}`);
  noPlan("no scenes");
  answer = () => [200, { style: BIBLE, scenes: [{ title: "Empty", prompt: "   " }, null, { title: "No prompt" }] }];
  assert.equal((await ask()).length, 1);
  assert.equal($("chapterStatus").textContent, "錯誤：沒有產生任何分鏡");
  noPlan("empty scenes");

  // A Base URL that is not this machine: refused in the panel — nothing is requested at all.
  await $("openSettings").fire("click");
  $("llmBaseUrl").value = "http://192.168.1.50:11434/v1";
  await $("llmBaseUrl").fire("input");
  await $("closeSettings").fire("click");
  await popup.settle();
  answer = () => assert.fail("a plan was asked of an LLM that is not on this machine");
  assert.deepEqual(await ask(), []);
  assert.equal($("chapterStatus").textContent, `錯誤：沒有產生分鏡：分鏡的 LLM 必須在這台機器上：Base URL 只接受 http://127.0.0.1 或 http://localhost（目前填的是 192.168.1.50:11434）\n${TO_THE_LLM_FIELDS}`);
  noPlan("non-loopback");
  for (const typed of ["not a url", "https://api.openai.com/v1", "ftp://127.0.0.1/v1"]) {
    $("llmBaseUrl").value = typed;
    assert.deepEqual(await ask(), [], typed);
    assert.match($("chapterStatus").textContent, /^錯誤：沒有產生分鏡：分鏡的 LLM 必須在這台機器上：/, typed);
    assert.ok($("chapterStatus").textContent.endsWith(TO_THE_LLM_FIELDS), typed);
    noPlan(typed);
  }
  $("llmBaseUrl").value = "";
  await $("llmBaseUrl").fire("input");

  // The ViVid server itself gone: not the LLM's trouble — the pointer is to the Server URL. Still no plan.
  down = true;
  answer = () => {
    throw new TypeError("Failed to fetch");
  };
  assert.deepEqual((await ask()).map(line), ["POST /split"]);
  assert.equal($("chapterStatus").textContent, `錯誤：沒有產生分鏡：Failed to fetch\n${TO_THE_SERVER_URL}`);
  noPlan("server gone");
  down = false;

  // Through all of it: the mechanical cut was never asked, nothing was generated, nothing was stored for a plan, no key went anywhere.
  assert.equal(popup.requests.some((request) => /split-lazy/.test(request.path)), false);
  assert.equal(popup.requests.some((request) => request.path === "/batches" || request.path === "/generate" || request.path === "/quote"), false);
  assert.deepEqual(strayRequests(popup), []);
  for (const request of popup.requests) {
    assert.equal(JSON.stringify(request).includes("hf-test"), false, line(request));
  }

  // And once the LLM answers, the very next click makes the plan: nothing was left in a broken state.
  answer = (asked) => [200, storyboard(asked)];
  assert.deepEqual((await ask())[0], { method: "POST", path: "/split", body: splitBodyOf(text) });
  assert.equal($("chapterStatus").textContent, PLAN_READY);
  assert.equal($("planHeader").textContent, "4 段・費用以 Higgsfield 帳單為準");
  assert.equal($("planStyle").textContent, BIBLE);
});

test("brief 024, popup: a failed re-plan leaves the plan that was on screen as it was; a plan whose LLM gave no character bible says so; a plan saved before brief 024 has none to show", async (t) => {
  let answer = (text) => [200, storyboard(text)];
  const popup = await openLocalPopup("storyboard-keeps", {}, splitAnswering((text) => answer(text)));
  t.after(popup.close);
  const { $ } = popup;
  const text = chapterOf(3);
  $("mainText").value = text;
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.equal($("planHeader").textContent, "3 段・費用以 Higgsfield 帳單為準");
  assert.equal($("makeVideo").textContent, "重新產生分鏡");
  const draft = structuredClone(popup.storage.chapterDraft);

  // 重新產生分鏡, and the LLM is gone: the error is said, and the plan of before — scenes, bible, storage — is untouched.
  answer = () => [502, { error: "LLM request failed: connect ECONNREFUSED 127.0.0.1:11434" }];
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.equal($("chapterStatus").textContent, `錯誤：沒有產生分鏡：LLM request failed: connect ECONNREFUSED 127.0.0.1:11434\n${TO_THE_LLM_FIELDS}`);
  assert.equal($("planHeader").textContent, "3 段・費用以 Higgsfield 帳單為準");
  assert.equal($("confirm").hidden, false);
  assert.equal($("planStyle").textContent, BIBLE);
  assert.deepEqual([1, 2, 3].map((n) => sceneRow(popup, n).prompt.value), storyboard(text).scenes.map((scene) => scene.prompt));
  assert.deepEqual(popup.storage.chapterDraft, draft);

  // A plan without a bible (the model ignored that part): the scenes are kept, nothing is shown as a bible, and the status says to check by hand.
  answer = (asked) => [200, { scenes: storyboard(asked).scenes }];
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.equal($("planHeader").textContent, "3 段・費用以 Higgsfield 帳單為準");
  assert.equal($("styleBlock").hidden, true);
  assert.equal($("planStyle").textContent, "");
  assert.equal($("chapterStatus").textContent, "分鏡好了：確認段數和費用說明後按「開始生成」。要改內容可以展開「分鏡」。這次 LLM 沒有回傳角色設定：請展開「分鏡」，確認各段對同一個人物的描述一致。");
  assert.deepEqual(Object.keys(popup.storage.chapterDraft).sort(), ["base", "batchId", "scenes"], "no empty bible is stored");
  // A bible of blanks, or one that is not text, is none either.
  for (const style of ["  \n ", 7, null, ["LIN"]]) {
    answer = (asked) => [200, { style, scenes: storyboard(asked).scenes }];
    await $("makeVideo").fire("click");
    await popup.settle();
    assert.equal($("styleBlock").hidden, true, JSON.stringify(style));
    assert.equal(Object.hasOwn(popup.storage.chapterDraft, "style"), false, JSON.stringify(style));
  }
  // With one again, it is back — trimmed — and deleting every scene takes it off the screen with the plan it described.
  answer = (asked) => [200, { style: `\n ${BIBLE}  `, scenes: storyboard(asked).scenes.slice(0, 1) }];
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.equal($("planStyle").textContent, BIBLE);
  assert.equal($("styleBlock").hidden, false);
  await sceneRow(popup, 1).action.fire("click");
  await popup.settle();
  assert.equal($("styleBlock").hidden, true);
  assert.equal($("confirm").hidden, true);
  popup.close();

  // A plan saved by v17 or earlier (the mechanical cut) has no `style`: it opens as it was, with no bible block.
  const old = await openLocalPopup("storyboard-old-draft", { chapterDraft: { scenes: [{ title: "Scene 1", prompt: "夜色很深。", id: "" }, { title: "Scene 2", prompt: "他走進雨裡。", id: "" }], batchId: "", base: "" } }, vividServer());
  t.after(old.close);
  assert.equal(old.$("planHeader").textContent, "2 段・費用以 Higgsfield 帳單為準");
  assert.equal(old.$("styleBlock").hidden, true);
  assert.equal(old.$("planStyle").textContent, "");
  assert.deepEqual(old.requests.filter((request) => request.path.startsWith("/split")), [], "opening asks no LLM anything");
  for (const opened of [popup, old]) {
    assert.deepEqual(strayRequests(opened), []);
  }
});

// ---- Brief 025: 角色圖 — one image per character of the storyboard, made by Higgsfield on request ------

import {
  CAST_GONE,
  CAST_NEEDS_LOGIN,
  MAX_CAST,
  castButton,
  castPlan,
  describeCastResult,
  describeCastScenes,
  heldCharacterImages,
  isImageUrl,
  makeCharacterImage,
  planCharacters,
  sceneCast,
  sceneCharacters,
} from "../api.js";
import { MAX_CHARACTER_DESCRIPTION_CHARS, MAX_CHARACTER_NAME_CHARS, MAX_PLAN_CHARACTERS } from "../../server/src/llm.ts";

const LIN = { name: "LIN", description: "A lean man in his thirties, grey wool coat, short black hair." };
const MEI = { name: "MEI", description: "A young woman with a red scarf and a long braid." };
/** Listed by the LLM, seen in no scene: no image is made for him. */
const FERRYMAN = { name: "The Ferryman", description: "An old man in a straw hat." };
/** A storyboard as the server answers it once the LLM lists its characters: three scenes, the last with nobody in it. */
const CAST_STORY = {
  style: BIBLE,
  characters: [LIN, MEI, FERRYMAN],
  scenes: [
    { title: "At the gate", prompt: `${CAST} they meet at the city gate in soft rain.`, characters: ["LIN", "MEI"] },
    { title: "Alone", prompt: "LIN, a lean man in his thirties in a grey wool coat with short black hair, walks alone along the canal.", characters: ["LIN"] },
    { title: "The empty road", prompt: "An empty road at dusk, lantern light fading into the rain." },
  ],
};
const CAST_NOTE_WORDS = ["Higgsfield credits", "費用以 Higgsfield 帳單為準", "ViVid 不會替你加購", "需要先在設定登入 Higgsfield", "不產生也可以直接按「開始生成」", "登出或 server 重新啟動後要重新產生"];

/**
 * A ViVid server with a login, its tools (`toolServer`) and the character images of brief 025.
 * `state.plan` is what `/split` answers; `state.images` what the server holds, name → address —
 * a test empties it as a logout or a restart would; `state.fail[name]` makes that character's
 * image fail with those words. An image is `https://images.test/<name>-<n>.png`.
 */
function castServer(account, state, generated = []) {
  const tools = toolServer(account, { models: [], quote: 55, balance: 300 }, generated);
  return (request) => {
    const { method, path, body } = request;
    if (method === "POST" && path === "/split") {
      return [200, state.plan];
    }
    if (path === "/characters/images") {
      if (!account.authenticated) {
        return [401, { error: "請先登入 Higgsfield" }];
      }
      if (method === "GET") {
        return [200, { characters: [...state.images].map(([name, imageUrl]) => ({ name, imageUrl })) }];
      }
      const results = body.characters.map(({ name }) => {
        if (state.fail?.[name]) {
          return { name, error: state.fail[name] };
        }
        state.made = (state.made ?? 0) + 1;
        const imageUrl = `https://images.test/${encodeURIComponent(name)}-${state.made}.png`;
        state.images.set(name, imageUrl);
        // As the real route answers: the media id is in it. The panel has no use for it, and keeps none.
        return { name, mediaId: `media-char-${state.made}`, imageUrl };
      });
      return results.some((result) => result.imageUrl) ? [200, { characters: results }] : [502, { error: results[0].error, characters: results }];
    }
    return tools(request);
  };
}

/** The rows of 角色圖 as the page shows them: each character's name, description, where it is seen, and its thumbnail's address (`""` without one). */
function castRows(popup) {
  return popup.$("castList").children.map((row) => {
    const image = row.children.find((child) => child.tagName === "IMG");
    const [name, description, where] = row.children.at(-1).children.map((child) => child.textContent);
    return { name, description, where, image: image?.src ?? "" };
  });
}

/** The body of a quote or a batch scene for scene `n` (from 1) of `CAST_STORY`, naming `characters` when there are any. */
const castScene = (n, characters, extra = {}) => {
  const { prompt } = CAST_STORY.scenes[n - 1];
  return { prompt, durationSec: secondsOf(prompt), ...extra, ...(characters ? { characters } : {}) };
};

test("brief 025, the rules: the plan's characters and each scene's names are held to what the server takes; a thumbnail's address is plain https; the button counts the characters that are seen and have no image", () => {
  // The limits are the server's own.
  assert.equal(MAX_CAST, MAX_PLAN_CHARACTERS);
  assert.equal(MAX_CAST, 8);
  // planCharacters: what `/split` answered (or what was stored), tidied; anything that is no list is none.
  assert.deepEqual(planCharacters(CAST_STORY.characters), [LIN, MEI, FERRYMAN]);
  for (const none of [undefined, null, "LIN", 7, {}, [], [null, "LIN", 7], [{ name: "LIN" }], [{ description: "a man" }], [{ name: " ", description: "x" }], [{ name: "LIN", description: " " }], [{ name: 7, description: 7 }]]) {
    assert.deepEqual(planCharacters(none), [], JSON.stringify(none));
  }
  const tidy = planCharacters([
    { name: " Lin \n Wei ", description: "  a lean man " },
    { name: "Lin Wei", description: "listed twice" },
    { name: "n".repeat(MAX_CHARACTER_NAME_CHARS + 1), description: "not a name" },
    { name: "Long", description: "d".repeat(MAX_CHARACTER_DESCRIPTION_CHARS + 50), mediaId: "media-x", imageUrl: "https://evil.example/x.png" },
  ]);
  assert.deepEqual(tidy.map((character) => character.name), ["Lin Wei", "Long"]);
  assert.equal(tidy[0].description, "a lean man");
  assert.equal(tidy[1].description.length, MAX_CHARACTER_DESCRIPTION_CHARS);
  assert.deepEqual(Object.keys(tidy[1]), ["name", "description"], "a name and a description, and nothing else that came along");
  assert.equal(planCharacters(Array.from({ length: 12 }, (_, i) => ({ name: `P${i}`, description: "x" }))).length, 8);

  // sceneCharacters: the scene's names that the plan lists, once each, in the scene's order.
  assert.deepEqual(sceneCharacters(["MEI", "LIN", "MEI", "Nobody", 7, null], [LIN, MEI]), ["MEI", "LIN"]);
  for (const none of [undefined, null, "LIN", {}, []]) {
    assert.deepEqual(sceneCharacters(none, [LIN, MEI]), [], JSON.stringify(none));
  }
  assert.deepEqual(sceneCharacters(["LIN"], []), []);
  assert.deepEqual(sceneCharacters(["LIN"], undefined), []);

  // isImageUrl: plain https, nothing else.
  for (const ok of ["https://images.test/lin.png", "https://cdn.example.test/a/b.png?sig=abc&x=1"]) {
    assert.equal(isImageUrl(ok), true, ok);
  }
  for (const bad of ["http://images.test/lin.png", "http://127.0.0.1:8787/lin.png", "file:///etc/passwd", "data:image/png;base64,AAAA", "javascript:alert(1)", "chrome-extension://abc/x.png", "//images.test/lin.png", "images.test/lin.png", "https://user:pass@images.test/lin.png", "https://images.test/a b.png", "https://images.test/lin.png\n", "", " ", undefined, null, 7, ["https://images.test/lin.png"], `https://images.test/${"a".repeat(2100)}`]) {
    assert.equal(isImageUrl(bad), false, JSON.stringify(bad));
  }

  // castPlan: who is listed, where each is seen, and the image — only one this plan had made, that the server still holds, at an address that may be shown.
  const scenes = CAST_STORY.scenes;
  assert.deepEqual(castPlan(CAST_STORY.characters, scenes, [], new Map()), [
    { ...LIN, scenes: [1, 2], imageUrl: "" },
    { ...MEI, scenes: [1], imageUrl: "" },
    { ...FERRYMAN, scenes: [], imageUrl: "" },
  ]);
  const held = new Map([["LIN", "https://images.test/LIN-1.png"], ["MEI", "http://images.test/not-https.png"], ["The Ferryman", "https://images.test/of-another-plan.png"]]);
  assert.deepEqual(castPlan(CAST_STORY.characters, scenes, ["LIN", "MEI"], held).map((entry) => entry.imageUrl), ["https://images.test/LIN-1.png", "", ""]);
  assert.deepEqual(castPlan(CAST_STORY.characters, scenes, ["LIN"], undefined).map((entry) => entry.imageUrl), ["", "", ""]);
  assert.deepEqual(castPlan(undefined, scenes, ["LIN"], held), []);
  assert.equal(describeCastScenes({ scenes: [1, 2] }), "出現在第 1、2 段");
  assert.equal(describeCastScenes({ scenes: [] }), "沒有出現在任何一段：不會產生角色圖");

  // castButton: N is who is seen and has no image; with an image for each, all of them again; nobody seen, no button.
  const entries = castPlan(CAST_STORY.characters, scenes, [], new Map());
  assert.deepEqual(castButton(entries), { hidden: false, label: "產生角色圖（2）", wanted: [LIN, MEI] });
  const oneMade = castPlan(CAST_STORY.characters, scenes, ["LIN"], held);
  assert.deepEqual(castButton(oneMade), { hidden: false, label: "產生角色圖（1）", wanted: [MEI] });
  const allMade = castPlan(CAST_STORY.characters, scenes, ["LIN", "MEI"], new Map([["LIN", "https://images.test/LIN-1.png"], ["MEI", "https://images.test/MEI-2.png"]]));
  assert.deepEqual(castButton(allMade), { hidden: false, label: "重新產生角色圖（2）", wanted: [LIN, MEI] });
  assert.deepEqual(castButton(castPlan([FERRYMAN], scenes, [], new Map())), { hidden: true, label: "產生角色圖（0）", wanted: [] });
  assert.deepEqual(castButton([]), { hidden: true, label: "產生角色圖（0）", wanted: [] });
  assert.deepEqual(castButton(undefined), { hidden: true, label: "產生角色圖（0）", wanted: [] });

  // sceneCast: names, when there are any — otherwise nothing at all, so a scene without an image is exactly what it was.
  assert.deepEqual(sceneCast({ cast: ["LIN", "MEI"] }), { characters: ["LIN", "MEI"] });
  for (const none of [{}, { cast: [] }, { cast: undefined }, { cast: "LIN" }, { characters: ["LIN"] }, undefined, null]) {
    assert.deepEqual(sceneCast(none), {}, JSON.stringify(none));
  }
  assert.deepEqual(sceneCast({ cast: ["LIN", "", 7, null] }), { characters: ["LIN"] });
  // A quote carries them as the batch will; a plan without any is quoted exactly as before.
  assert.deepEqual(buildQuoteBody([{ prompt: "a cat walks in", duration: 5, cast: ["LIN"] }, { prompt: "rain", duration: 7, cast: [] }, { prompt: "dusk", duration: 9 }], {}), {
    scenes: [{ prompt: "a cat walks in", durationSec: 5, characters: ["LIN"] }, { prompt: "rain", durationSec: 7 }, { prompt: "dusk", durationSec: 9 }],
  });

  // What is said afterwards: how many, and for whom none came of it — nothing about a price.
  assert.equal(describeCastResult(2, []), "已產生 2 張角色圖：生成影片時，角色出現的段落會帶上他的圖。");
  assert.equal(describeCastResult(1, [{ name: "MEI", error: "moderation said no" }]), "已產生 1 張角色圖：生成影片時，角色出現的段落會帶上他的圖。\n1 個角色沒有產生圖（可以再按一次，只會重做沒有圖的）：\nMEI：moderation said no");
  assert.equal(describeCastResult(0, [{ name: "LIN", error: "a" }, { name: "MEI", error: "b" }]), "2 個角色沒有產生圖（可以再按一次，只會重做沒有圖的）：\nLIN：a\nMEI：b");
  assert.equal(describeCastResult(0, []), "");
  for (const said of [CAST_GONE, CAST_NEEDS_LOGIN, describeCastResult(3, [{ name: "MEI", error: "x" }])]) {
    assert.equal(/\$|USD|估計|預估/.test(said), false, said);
  }
});

test("brief 025, the clients: makeCharacterImage posts one { name, description } and keeps the image's address and nothing else; heldCharacterImages lists what the server holds", async () => {
  const made = fakeFetch([reply(200, { characters: [{ name: "LIN", mediaId: "media-char-1", imageUrl: "https://images.test/LIN-1.png" }] })]);
  assert.deepEqual(await makeCharacterImage(`${BASE}/`, { ...LIN, mediaId: "media-of-mine", imageUrl: "https://evil.example/x.png", prompt: "anything" }, made), { name: "LIN", imageUrl: "https://images.test/LIN-1.png" });
  assert.equal(made.calls.length, 1);
  assert.equal(made.calls[0].url, `${BASE}/characters/images`);
  assert.equal(made.calls[0].init.method, "POST");
  // The name and the description: no id, no address, no prompt, no key — whatever the caller's object carried.
  assert.deepEqual(JSON.parse(made.calls[0].init.body), { characters: [LIN] });
  assert.deepEqual(Object.keys(made.calls[0].init.headers).sort(), ["Accept", "Content-Type"]);

  // No image came of it: the reason is the error — and nothing is resolved in its place.
  const refused = "higgsfield-mcp: generate_image was refused: not enough credits";
  await assert.rejects(makeCharacterImage(BASE, LIN, fakeFetch([reply(200, { characters: [{ name: "LIN", error: refused }] })])), (err) => err.message === refused);
  await assert.rejects(makeCharacterImage(BASE, LIN, fakeFetch([reply(502, { error: refused, characters: [{ name: "LIN", error: refused }] })])), (err) => err.message === refused && err.status === 502);
  await assert.rejects(makeCharacterImage(BASE, LIN, fakeFetch([reply(401, { error: "請先登入 Higgsfield" })])), (err) => err.message === "請先登入 Higgsfield" && err.status === 401);
  // An answer for another name, without an address, or with one that may not be shown, is no image.
  for (const answer of [{}, { characters: [] }, { characters: "LIN" }, { characters: [{ name: "MEI", imageUrl: "https://images.test/MEI.png" }] }, { characters: [{ name: "LIN", mediaId: "media-char-1" }] }, { characters: [{ name: "LIN", imageUrl: "http://images.test/LIN.png" }] }, { characters: [{ name: "LIN", imageUrl: "javascript:alert(1)" }] }, { characters: [{ name: "LIN", imageUrl: "data:image/png;base64,AAAA" }] }]) {
    await assert.rejects(makeCharacterImage(BASE, LIN, fakeFetch([reply(200, answer)])), /^Error: server did not return an image for this character$/, JSON.stringify(answer));
  }
  // What is no character is not sent at all.
  const unsent = fakeFetch([reply(200, {})]);
  for (const bad of [undefined, {}, { name: "LIN" }, { name: "", description: "x" }, "LIN"]) {
    await assert.rejects(makeCharacterImage(BASE, bad, unsent), /^Error: 這個角色沒有名字或描述$/, JSON.stringify(bad));
  }
  assert.equal(unsent.calls.length, 0);

  const held = fakeFetch([reply(200, { characters: [{ name: "LIN", imageUrl: "https://images.test/LIN-1.png", mediaId: "media-char-1" }, { name: "MEI", imageUrl: "http://images.test/MEI.png" }, { name: "LIN", imageUrl: "https://images.test/LIN-again.png" }, { name: "", imageUrl: "https://images.test/x.png" }, { imageUrl: "https://images.test/y.png" }, null, "LIN"] })]);
  assert.deepEqual(await heldCharacterImages(BASE, held), [{ name: "LIN", imageUrl: "https://images.test/LIN-1.png" }]);
  assert.equal(held.calls[0].url, `${BASE}/characters/images`);
  assert.equal(held.calls[0].init, undefined, "a plain GET");
  await assert.rejects(heldCharacterImages(BASE, fakeFetch([reply(200, {})])), /server did not return the character images/);
  await assert.rejects(heldCharacterImages(BASE, fakeFetch([reply(401, { error: "請先登入 Higgsfield" })])), (err) => err.status === 401);
  await assert.rejects(heldCharacterImages(BASE, fakeFetch([reply(404, { error: "not found" })])), (err) => err.status === 404);
});

test("brief 025, the markup and the wiring: 角色圖（可選） stands between the character bible and the confirm step with one button and a note about credits — no field, no key; popup.js names no route, keeps no image and sends only names", () => {
  const block = LEGACY_HTML.match(/<div id="castBlock" hidden>([\s\S]*?)\n      <\/div>/);
  assert.ok(block, "one block of the chapter area, hidden as the page opens");
  assert.match(block[1], /<div class="label">角色圖（可選）<\/div>\s*<div id="castList"><\/div>\s*<button id="makeCast" type="button">產生角色圖<\/button>\s*<div id="castStatus" class="note"><\/div>\s*<div class="note">([^<]+)<\/div>$/);
  // The note says what a click costs and that nothing is bought — and that generation does not depend on it.
  for (const words of CAST_NOTE_WORDS) {
    assert.ok(block[1].includes(words), words);
  }
  assert.equal(/\$|USD|估計|預估/.test(block[1]), false, "no price is named: the bill is Higgsfield's");
  // One button, and nothing to type: no field of any kind, no key, no new setting.
  assert.equal(block[1].split("<button").length - 1, 1);
  assert.equal(/<input|<textarea|<select/.test(block[1]), false);
  assert.equal(/key|憑證|apiKey/i.test(block[1]), false);
  assert.deepEqual(SETTINGS_FIELDS, ["serverUrl", "higgsfieldKey", "duration", "resolution", "higgsfieldModel", "useCharacter", "splitEngine", "llmBaseUrl", "llmModel"], "no settings field was added (the one after useCharacter is brief 026's)");
  // After the bible, before 開始生成 — in the main view.
  const order = ['<div id="styleBlock" hidden>', '<div id="castBlock" hidden>', '<div id="confirm" hidden>', 'id="startBatch"', '<div id="settingsView" hidden>'].map((mark) => LEGACY_HTML.indexOf(mark));
  assert.ok(order.every((at) => at !== -1), order.join(","));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));

  // The wiring: one click handler, one chapter operation — so it never runs beside a generation.
  assert.equal(POPUP_JS.split('$("makeCast").addEventListener("click", () => chapterOp(makeCast));').length - 1, 1);
  assert.equal(POPUP_JS.split("makeCharacterImage(").length - 1, 1, "asked in one place");
  assert.equal(POPUP_JS.split("heldCharacterImages(").length - 1, 1);
  // The page spells no route, and nothing of how the server attaches an image.
  assert.equal(/\/characters|\/images/.test(POPUP_JS), false);
  assert.equal(/providerOptions|medias|media_id|mediaId/.test(POPUP_JS), false);
  assert.equal(/providerOptions|medias|media_id/.test(API_JS_SOURCE + LEGACY_HTML), false);
  assert.equal(/mediaId/.test(LEGACY_HTML), false);
  // A thumbnail is an element with a checked address — never markup; and it tells the image's site nothing of this page.
  assert.match(POPUP_JS, /const image = document\.createElement\("img"\);\n      image\.src = entry\.imageUrl;/);
  assert.match(POPUP_JS, /image\.referrerPolicy = "no-referrer";/);
  assert.equal(POPUP_JS.split(".src = ").length - 1, 5, "the two players and the thumbnail — since brief 028, the player of a finished clip — and, since brief 030, the player of the merged film");
  // That fifth one is never an address anyone sent: it is the `blob:` the panel made of the bytes it read from the ViVid server.
  assert.match(POPUP_JS, /press\.merged = URL\.createObjectURL\(film\);\n  const player = document\.createElement\("video"\);\n  player\.controls = true;\n  player\.src = press\.merged;\n  const link = document\.createElement\("a"\);\n  link\.href = press\.merged;/);
  // That fourth one is reached only past a check of the address: a plain https one, or no player and no link at all.
  assert.match(POPUP_JS, /if \(clip\.status !== "succeeded" \|\| !isStudioUrl\(clip\.url\)\) \{\n    return \[line\];\n  \}\n  const player = document\.createElement\("video"\);\n  player\.controls = true;\n  player\.preload = "none";\n  player\.src = clip\.url;/);
  // What is stored with the plan: the characters, each scene's names, and for whom an image was made — names. No address.
  assert.match(POPUP_JS, /\.\.\.\(chapter\.characters\.length === 0 \? \{\} : \{ characters: chapter\.characters \}\),\n    \.\.\.\(chapter\.cast\.length === 0 \? \{\} : \{ cast: chapter\.cast \}\),/);
  const save = POPUP_JS.slice(POPUP_JS.indexOf("function saveChapter() {")).split("\n}\n")[0];
  assert.equal(/images|imageUrl/.test(save), false, "the images are the server's to remember");
  // A batch names a scene's characters only when it goes out with the login.
  assert.match(POPUP_JS, /\.\.\.\(auth\.login \? sceneCast\(chapter\.scenes\[index\]\) : \{\}\),/);
  assert.equal(POPUP_JS.split("sceneCast(").length - 1, 1, "the quote's is api.js's own");
});

test("brief 025, popup: the LLM's characters are listed; 產生角色圖（N） has Higgsfield make one image each — thumbnails appear, the quote and the batch then name each scene's characters; a failed one keeps none; a new plan starts without any", async (t) => {
  const kept = keptConsole();
  const account = { authenticated: true };
  const state = { plan: CAST_STORY, images: new Map(), fail: {} };
  const generated = [];
  const popup = await openLocalPopup("cast", {}, castServer(account, state, generated), { ...handTimers().globals, ...kept.globals });
  t.after(popup.close);
  const { $ } = popup;
  const sentSince = (from) => popup.requests.slice(from).map((request) => ({ ...request }));
  assert.equal($("castBlock").hidden, true, "no plan, no characters");
  assert.equal($("makeCast").hidden, true);

  $("mainText").value = chapterOf(3);
  await $("makeVideo").fire("click");
  await popup.settle();
  // The plan: nothing more is asked of the server than before — the characters came with it.
  assert.deepEqual(popup.requests.slice(1).map(line), ["POST /split", "GET /auth/status", "POST /quote", "GET /credits"]);
  assert.deepEqual(popup.requests.find((request) => request.path === "/quote").body, { scenes: [castScene(1), castScene(2), castScene(3)] });
  // The block: every character with its description and where it is seen; no image yet; the button counts those that would get one.
  assert.equal($("castBlock").hidden, false);
  assert.deepEqual(castRows(popup), [
    { ...LIN, where: "出現在第 1、2 段", image: "" },
    { ...MEI, where: "出現在第 1 段", image: "" },
    { ...FERRYMAN, where: "沒有出現在任何一段：不會產生角色圖", image: "" },
  ]);
  assert.equal($("makeCast").hidden, false);
  assert.equal($("makeCast").disabled, false);
  assert.equal($("makeCast").textContent, "產生角色圖（2）");
  assert.equal($("castStatus").textContent, "");
  assert.equal($("styleBlock").hidden, false, "the bible of brief 024 is still there, above it");
  assert.equal($("chapterStatus").textContent, PLAN_READY);
  assert.equal($("startBatch").disabled, false, "generation never waits for the images");
  // Kept with the plan: the list and each scene's names. No image was made: nothing says one was.
  assert.deepEqual(popup.storage.chapterDraft, {
    scenes: [
      { title: "At the gate", prompt: CAST_STORY.scenes[0].prompt, id: "", characters: ["LIN", "MEI"] },
      { title: "Alone", prompt: CAST_STORY.scenes[1].prompt, id: "", characters: ["LIN"] },
      { title: "The empty road", prompt: CAST_STORY.scenes[2].prompt, id: "" },
    ],
    style: BIBLE,
    characters: [LIN, MEI, FERRYMAN],
    batchId: "",
    base: "",
  });

  // 產生角色圖（2）, and MEI's is refused: one request per character — a name and a description — and only LIN gets a thumbnail.
  state.fail.MEI = "higgsfield-mcp: generate_image was refused: this prompt was rejected by moderation";
  let from = popup.requests.length;
  await $("makeCast").fire("click");
  await popup.settle();
  assert.deepEqual(sentSince(from).slice(0, 3), [
    { method: "GET", path: "/auth/status", body: undefined },
    { method: "POST", path: "/characters/images", body: { characters: [LIN] } },
    { method: "POST", path: "/characters/images", body: { characters: [MEI] } },
  ]);
  assert.deepEqual(castRows(popup).map((row) => row.image), ["https://images.test/LIN-1.png", "", ""]);
  assert.equal($("castStatus").textContent, `已產生 1 張角色圖：生成影片時，角色出現的段落會帶上他的圖。\n1 個角色沒有產生圖（可以再按一次，只會重做沒有圖的）：\nMEI：${state.fail.MEI}`);
  assert.equal($("makeCast").textContent, "產生角色圖（1）");
  assert.equal($("makeCast").disabled, false);
  assert.deepEqual(popup.storage.chapterDraft.cast, ["LIN"]);
  // The quote is asked again, for what will now be sent: LIN's name where he is seen, and no name for MEI.
  assert.deepEqual(sentSince(from).slice(3).map(line), ["GET /auth/status", "POST /quote", "GET /credits"]);
  assert.deepEqual(popup.requests.findLast((request) => request.path === "/quote").body, { scenes: [castScene(1, ["LIN"]), castScene(2, ["LIN"]), castScene(3)] });

  // Pressed again: only the one without an image is made.
  delete state.fail.MEI;
  from = popup.requests.length;
  await $("makeCast").fire("click");
  await popup.settle();
  assert.deepEqual(sentSince(from).filter((request) => request.path === "/characters/images"), [{ method: "POST", path: "/characters/images", body: { characters: [MEI] } }]);
  assert.deepEqual(castRows(popup).map((row) => row.image), ["https://images.test/LIN-1.png", "https://images.test/MEI-2.png", ""]);
  assert.equal($("castStatus").textContent, "已產生 1 張角色圖：生成影片時，角色出現的段落會帶上他的圖。");
  assert.equal($("makeCast").textContent, "重新產生角色圖（2）", "each has one: the button would make them all again");
  assert.deepEqual(popup.storage.chapterDraft.cast, ["LIN", "MEI"]);
  assert.deepEqual(popup.requests.findLast((request) => request.path === "/quote").body, { scenes: [castScene(1, ["LIN", "MEI"]), castScene(2, ["LIN"]), castScene(3)] });
  assert.deepEqual(generated, [], "making images generated no video");

  // 開始生成: the server is asked what it still holds, then one batch — each scene with the names of its characters, and nothing else for them.
  from = popup.requests.length;
  await $("startBatch").fire("click");
  await popup.settle();
  assert.deepEqual(sentSince(from).slice(0, 3).map(line), ["GET /auth/status", "GET /characters/images", "POST /batches"]);
  assert.deepEqual(generated, [{ provider: "higgsfield", model: WAN, scenes: [castScene(1, ["LIN", "MEI"], { resolution: "480p" }), castScene(2, ["LIN"], { resolution: "480p" }), castScene(3, undefined, { resolution: "480p" })] }]);
  assert.equal(Object.hasOwn(generated[0].scenes[2], "characters"), false, "a scene with nobody in it is what it always was");
  assert.equal($("castBlock").hidden, false, "the characters stay on screen beside the batch");

  // The wire, the page, storage and the log: names went out — never a media id, never an address; no key anywhere.
  for (const request of popup.requests) {
    const sent = JSON.stringify(request.body ?? {});
    assert.equal(/media-char|mediaId|imageUrl|images\.test|https?:\/\/(?!127\.0\.0\.1)/.test(sent), false, line(request));
    assert.equal(/authorization|bearer|token/i.test(sent), false, line(request));
  }
  assert.equal(/media-char|mediaId/.test(JSON.stringify(popup.storage)), false, "no media id is kept in the browser");
  assert.equal(/images\.test|imageUrl/.test(JSON.stringify(popup.storage)), false, "nor an image's address: the server is asked");
  assert.equal(/media-char/.test(pageText(popup) + JSON.stringify(castRows(popup)) + $("castStatus").textContent), false);
  assert.deepEqual(kept.logged, [], "nothing is logged at all");
  assert.deepEqual(strayRequests(popup), []);

  // 重新產生分鏡: a new plan has no images, whatever its characters are called — the server may still hold the old ones.
  from = popup.requests.length;
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.equal(state.images.size, 2, "the server still holds both");
  assert.deepEqual(castRows(popup).map((row) => row.image), ["", "", ""]);
  assert.equal($("makeCast").textContent, "產生角色圖（2）");
  assert.equal($("castStatus").textContent, "");
  assert.equal(Object.hasOwn(popup.storage.chapterDraft, "cast"), false);
  assert.equal(sentSince(from).some((request) => request.path === "/characters/images"), false);
  assert.deepEqual(popup.requests.findLast((request) => request.path === "/quote").body, { scenes: [castScene(1), castScene(2), castScene(3)] });
});

test("brief 025, popup: a plan generates without any image — by login or by credential, with characters listed or not — and 產生角色圖 without a login opens the settings instead of spending anything", async (t) => {
  // By login, the characters listed, the button never pressed: the batch is exactly what it was before brief 025.
  const account = { authenticated: true };
  const state = { plan: CAST_STORY, images: new Map(), fail: {} };
  const generated = [];
  const popup = await openLocalPopup("cast-none", {}, castServer(account, state, generated), handTimers().globals);
  t.after(popup.close);
  const { $ } = popup;
  $("mainText").value = chapterOf(3);
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.equal($("makeCast").textContent, "產生角色圖（2）");
  await $("startBatch").fire("click");
  await popup.settle();
  assert.deepEqual(generated, [{ provider: "higgsfield", model: WAN, scenes: [castScene(1, undefined, { resolution: "480p" }), castScene(2, undefined, { resolution: "480p" }), castScene(3, undefined, { resolution: "480p" })] }]);
  assert.equal(popup.requests.some((request) => request.path === "/characters/images"), false, "no image was asked for, and none was asked about");
  assert.deepEqual(castRows(popup).map((row) => row.image), ["", "", ""]);
  assert.deepEqual(strayRequests(popup), []);

  // An LLM that lists no characters (or a plan of before): no block at all, and the same batch as ever.
  const plain = await openLocalPopup("cast-plain", {}, toolServer({ authenticated: true }, { models: [], quote: 5, balance: 9 }, generated), handTimers().globals);
  t.after(plain.close);
  plain.$("mainText").value = chapterOf(3);
  await plain.$("makeVideo").fire("click");
  await plain.settle();
  assert.equal(plain.$("castBlock").hidden, true);
  assert.equal(plain.$("makeCast").hidden, true);
  assert.equal(plain.$("castList").children.length, 0);
  assert.deepEqual(Object.keys(plain.storage.chapterDraft).sort(), ["base", "batchId", "scenes", "style"]);
  assert.deepEqual(plain.storage.chapterDraft.scenes.map((scene) => Object.keys(scene)), [["title", "prompt", "id"], ["title", "prompt", "id"], ["title", "prompt", "id"]]);
  await plain.$("startBatch").fire("click");
  await plain.settle();
  assert.deepEqual(generated[1].scenes.map((scene) => Object.keys(scene)), [["prompt", "durationSec", "resolution"], ["prompt", "durationSec", "resolution"], ["prompt", "durationSec", "resolution"]]);
  assert.equal(plain.requests.some((request) => request.path === "/characters/images"), false);

  // Not logged in, a credential saved: the characters are listed, and pressing the button opens the settings on the login — nothing is made.
  const keyedAccount = { authenticated: false };
  const keyedState = { plan: CAST_STORY, images: new Map(), fail: {} };
  const keyedGenerated = [];
  const keyed = await openLocalPopup("cast-keyed", { higgsfieldKey: HF_CREDENTIAL }, castServer(keyedAccount, keyedState, keyedGenerated), handTimers().globals);
  t.after(keyed.close);
  keyed.$("mainText").value = chapterOf(3);
  await keyed.$("makeVideo").fire("click");
  await keyed.settle();
  assert.equal(keyed.$("castBlock").hidden, false);
  assert.equal(keyed.$("makeCast").textContent, "產生角色圖（2）");
  const from = keyed.requests.length;
  await keyed.$("makeCast").fire("click");
  await keyed.settle();
  assert.equal(keyed.$("settingsView").hidden, false);
  assert.equal(keyed.$("settingsNotice").hidden, false);
  assert.equal(keyed.$("settingsNotice").textContent, CAST_NEEDS_LOGIN);
  assert.equal(keyed.requests.slice(from).some((request) => request.method === "POST"), false, "nothing was posted: no image, no spend");
  assert.equal(keyedState.images.size, 0);
  await keyed.$("closeSettings").fire("click");
  await keyed.settle();
  assert.equal(keyed.$("makeCast").disabled, false, "the button is free again");
  // And the plan still generates with the credential: prompts only — a credential has no character images.
  await keyed.$("startBatch").fire("click");
  await keyed.settle();
  assert.deepEqual(keyedGenerated, [{ provider: "higgsfield", apiKey: HF_CREDENTIAL, model: WAN, scenes: [castScene(1, undefined, { resolution: "480p" }), castScene(2, undefined, { resolution: "480p" }), castScene(3, undefined, { resolution: "480p" })] }]);
  assert.equal(keyed.requests.some((request) => request.path === "/characters/images"), false);
  assert.deepEqual(strayRequests(keyed), []);
});

test("brief 025, popup: reopened, the thumbnails come back from the server — and when it no longer holds them (a logout, a restart) the panel says so, sends no name, and still generates", async (t) => {
  const account = { authenticated: true };
  const state = { plan: CAST_STORY, images: new Map(), fail: {} };
  const generated = [];
  const first = await openLocalPopup("cast-first", {}, castServer(account, state, generated), handTimers().globals);
  t.after(first.close);
  first.$("mainText").value = chapterOf(3);
  await first.$("makeVideo").fire("click");
  await first.settle();
  await first.$("makeCast").fire("click");
  await first.settle();
  assert.deepEqual(first.storage.chapterDraft.cast, ["LIN", "MEI"]);
  first.close();

  // The next open: the plan is back, the server is asked which images it holds, and the thumbnails are there — then the quote counts them.
  const again = await openLocalPopup("cast-again", first.storage, castServer(account, state, generated), handTimers().globals);
  t.after(again.close);
  assert.deepEqual(again.requests.filter((request) => request.path === "/characters/images"), [{ method: "GET", path: "/characters/images", body: undefined }]);
  assert.deepEqual(castRows(again).map((row) => row.image), ["https://images.test/LIN-1.png", "https://images.test/MEI-2.png", ""]);
  assert.equal(again.$("makeCast").textContent, "重新產生角色圖（2）");
  assert.equal(again.$("castStatus").textContent, "");
  assert.deepEqual(again.requests.findLast((request) => request.path === "/quote").body, { scenes: [castScene(1, ["LIN", "MEI"]), castScene(2, ["LIN"]), castScene(3)] });
  // An image the server holds under a name this plan never had one made for is not this plan's: it is not shown, and not sent.
  state.images.set("The Ferryman", "https://images.test/of-another-plan.png");
  await again.$("openSettings").fire("click");
  await again.$("closeSettings").fire("click");
  await again.settle();
  assert.deepEqual(castRows(again).map((row) => row.image), ["https://images.test/LIN-1.png", "https://images.test/MEI-2.png", ""]);
  again.close();

  // The server lost one (it was restarted, and only MEI was made again by another panel): the panel follows the server.
  state.images.delete("LIN");
  const partly = await openLocalPopup("cast-partly", again.storage, castServer(account, state, generated), handTimers().globals);
  t.after(partly.close);
  assert.deepEqual(castRows(partly).map((row) => row.image), ["", "https://images.test/MEI-2.png", ""]);
  assert.equal(partly.$("castStatus").textContent, CAST_GONE);
  assert.equal(partly.$("makeCast").textContent, "產生角色圖（1）");
  assert.deepEqual(partly.storage.chapterDraft.cast, ["MEI"]);
  // Generated as it is: MEI's name where she is seen, LIN by his words alone.
  await partly.$("startBatch").fire("click");
  await partly.settle();
  assert.deepEqual(generated.at(-1).scenes, [castScene(1, ["MEI"], { resolution: "480p" }), castScene(2, undefined, { resolution: "480p" }), castScene(3, undefined, { resolution: "480p" })]);
  partly.close();

  // Logged out and in again while the panel was closed: the server holds nothing. Said, nothing named, and the plan still generates.
  state.images.clear();
  const gone = await openLocalPopup("cast-gone", again.storage, castServer(account, state, generated), handTimers().globals);
  t.after(gone.close);
  assert.deepEqual(castRows(gone).map((row) => row.image), ["", "", ""]);
  assert.equal(gone.$("castStatus").textContent, CAST_GONE);
  assert.equal(gone.$("makeCast").textContent, "產生角色圖（2）");
  assert.equal(Object.hasOwn(gone.storage.chapterDraft, "cast"), false);
  const before = generated.length;
  await gone.$("startBatch").fire("click");
  await gone.settle();
  assert.equal(generated.length, before + 1);
  assert.deepEqual(generated.at(-1).scenes, [castScene(1, undefined, { resolution: "480p" }), castScene(2, undefined, { resolution: "480p" }), castScene(3, undefined, { resolution: "480p" })]);
  assert.equal(gone.requests.filter((request) => request.path === "/characters/images").length, 1, "asked once, on opening: with nothing left to ask about, 開始生成 asks nothing more");
  gone.close();

  // The images vanish between the open and the click (a logout in another window): 開始生成 asks first, and names nobody.
  state.images = new Map([["LIN", "https://images.test/LIN-9.png"], ["MEI", "https://images.test/MEI-9.png"]]);
  const late = await openLocalPopup("cast-late", again.storage, castServer(account, state, generated), handTimers().globals);
  t.after(late.close);
  assert.deepEqual(castRows(late).map((row) => row.image), ["https://images.test/LIN-9.png", "https://images.test/MEI-9.png", ""]);
  state.images.clear();
  await late.$("startBatch").fire("click");
  await late.settle();
  assert.deepEqual(generated.at(-1).scenes, [castScene(1, undefined, { resolution: "480p" }), castScene(2, undefined, { resolution: "480p" }), castScene(3, undefined, { resolution: "480p" })]);
  assert.equal(late.$("castStatus").textContent, CAST_GONE);
  late.close();

  // A server that cannot be asked about the images (an older one: 404) shows none and names nobody — but forgets nothing: it gave no answer.
  const old = await openLocalPopup("cast-old-server", again.storage, toolServer(account, { models: [], quote: 5, balance: 9 }, generated), handTimers().globals);
  t.after(old.close);
  assert.deepEqual(castRows(old).map((row) => row.image), ["", "", ""]);
  assert.deepEqual(old.storage.chapterDraft.cast, ["LIN", "MEI"]);
  assert.equal(old.$("castStatus").textContent, "");
  await old.$("startBatch").fire("click");
  await old.settle();
  assert.deepEqual(generated.at(-1).scenes, [castScene(1, undefined, { resolution: "480p" }), castScene(2, undefined, { resolution: "480p" }), castScene(3, undefined, { resolution: "480p" })]);
  for (const opened of [first, again, partly, gone, late, old]) {
    assert.deepEqual(strayRequests(opened), []);
    assert.equal(/images\.test|media-char/.test(JSON.stringify(opened.storage)), false);
  }
});

// ---- Brief 026: the storyboard is written in the browser (WebGPU) by default ---------------------------
// The engine's own rules — the prompt, the parser, the context window, the offscreen document, the vendored
// bundle, the manifest — are tested in webgpu.test.js. Here: the panel. These tests open the page as it
// ships (`openPopup`), with a stand-in for WebLLM behind a real `createStoryboardHost` (`browserOf`).

import { OFFSCREEN_JUSTIFICATION, SPLIT_ENGINES, WEBGPU_MODEL, WEBGPU_NOTE, WEBGPU_WAITING, webgpuSystemPrompt } from "../api.js";

/** The address of the engine's document, as the panel asks Chrome about it. */
const OFFSCREEN_URL = "chrome-extension://vivid-test-id/offscreen.html";
/** What a model would send for `CAST_STORY`: prose, a code fence, and a last scene without a title or a list of characters. */
const MODEL_STORY = { ...CAST_STORY, scenes: [CAST_STORY.scenes[0], CAST_STORY.scenes[1], { prompt: CAST_STORY.scenes[2].prompt }] };
const modelReply = () => "Here is the scene plan:\n```json\n" + JSON.stringify(MODEL_STORY, null, 1) + "\n```\nEvery prompt repeats the descriptors of the cast.";
/** Where a failed storyboard of the browser engine points, whatever went wrong. */
const TO_THE_OTHER_ENGINE = "到「設定」裡的「分鏡引擎」改選「本機 LLM（進階）」";
/** Every text `element.textContent` is given from here on, in order. */
function textsOf(element) {
  const said = [];
  let now = element.textContent;
  Object.defineProperty(element, "textContent", {
    get: () => now,
    set: (value) => {
      now = value;
      said.push(value);
    },
  });
  return said;
}

test("brief 026, the markup and the wiring: 分鏡引擎 is one select in the settings — 瀏覽器 WebGPU（推薦、免安裝） first and selected, 本機 LLM（進階） second — with a note that does not oversell; makePlan goes by it, and neither engine stands in for the other", () => {
  // The block: a label, one select with exactly the two options, one note. In the settings, right above the LLM's own block.
  assert.deepEqual([...ENGINE_BLOCK.matchAll(/ id="([^"]+)"/g)].map(([, id]) => id), ["engineBlock", "splitEngine", "engineNote"]);
  assert.match(ENGINE_BLOCK, /<label for="splitEngine">分鏡引擎<\/label>\s*<select id="splitEngine">\s*<option value="webgpu" selected>瀏覽器 WebGPU（推薦、免安裝）<\/option>\s*<option value="local">本機 LLM（進階）<\/option>\s*<\/select>\s*<div id="engineNote" class="note">/);
  assert.deepEqual([...ENGINE_BLOCK.matchAll(/<option value="([^"]*)"/g)].map(([, value]) => value), SPLIT_ENGINES);
  assert.equal(ENGINE_BLOCK.split(" selected").length - 1, 1);
  assert.equal(/<input|<textarea|<button|type="password"|type="checkbox"/.test(ENGINE_BLOCK), false, "one choice, nothing to type, no key");
  const order = ['<div id="settingsView" hidden>', '<div id="higgsfieldKeyField">', '<div id="engineBlock">', '<div id="llmBlock">', '<details id="settingsAdvanced">'].map((mark) => LEGACY_HTML.indexOf(mark));
  assert.ok(order.every((at) => at !== -1), order.join(","));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.equal(/<div id="engineBlock"[^>]*hidden/.test(LEGACY_HTML), false);
  // The note: what it is, what the first use costs in time and disk, that the model is not ready until it is loaded,
  // that it is weaker than a 7B local model, and what happens when it fails — an error and a pointer, never another way of cutting.
  const note = ENGINE_BLOCK.match(/<div id="engineNote" class="note">([^<]*)<\/div>/)?.[1] ?? "";
  for (const part of ["不用安裝任何東西", "不需要 key", "Qwen2.5 1.5B", "約 1 GB", "瀏覽器的快取", "之後不用再下載", "進度會顯示在「製作影片」下面", "載入完成之前模型還不能用", "需要支援 WebGPU 的瀏覽器和顯示卡", "太長的文字這個模型讀不完", "品質比不上 7B 的本機模型", "生成前請看過角色設定和各段的 prompt", "直接顯示錯誤", "不會改用別的方式切段", "改選「本機 LLM（進階）」"]) {
    assert.ok(note.includes(part), part);
  }
  assert.equal(/最好|最佳|媲美|一樣好|不輸|保證|完美/.test(note), false, "nothing is promised of the small model");
  assert.equal(/\$0|估計|預估|USD/.test(note), false);
  // The LLM's own block says when it is used.
  assert.match(LLM_BLOCK, /<div id="llmNote" class="note">上面的分鏡引擎選「本機 LLM（進階）」時，整章的分鏡由這個 LLM 來寫：/);
  // Nothing in the page loads a script from anywhere but the extension — the engine's bundle is not loaded by the panel at all.
  assert.deepEqual([...LEGACY_HTML.matchAll(/<script([^>]*)>/g)].map(([, attributes]) => attributes.trim()), ['type="module" src="popup.js"']);
  assert.equal(/web-llm|vendor\//.test(LEGACY_HTML + POPUP_JS), false, "the bundle is the offscreen document's to read");

  // The wiring: the engine is read where the plan is made, and decides between the two — the browser unless "local" is chosen.
  assert.match(POPUP_JS, /const engine = splitEngineFor\(\$\("splitEngine"\)\.value\);\n  show\(\$\("chapterStatus"\), storyboardWaiting\(engine\)\);\n  const plan = engine === SPLIT_ENGINE_WEBGPU \? await browserPlan\(text\) : await serverPlan\(text\);/);
  assert.equal(POPUP_JS.split("browserPlan(").length - 1, 2, "defined, and called from that one place");
  assert.equal(POPUP_JS.split("serverPlan(").length - 1, 2);
  assert.equal(POPUP_JS.split("webgpuStoryboard(").length - 1, 1);
  // A failure of the browser engine is thrown on as what it is: never caught into the other engine, or into a cut of another kind.
  const browserPlan = POPUP_JS.slice(POPUP_JS.indexOf("async function browserPlan(text) {")).split("\n}\n")[0];
  assert.match(browserPlan, /\} catch \(err\) \{\n    throw new Error\(webgpuProblem\(err\)\);\n  \} finally \{\n    storyboardId = "";\n  \}/);
  assert.equal(/splitText|serverPlan|storyboardLlm|serverUrl/.test(browserPlan), false, "it never turns to the server");
  const serverPlan = POPUP_JS.slice(POPUP_JS.indexOf("async function serverPlan(text) {")).split("\n}\n")[0];
  assert.equal(/webgpu|browserPlan|chrome\./i.test(serverPlan), false, "nor the server's to the browser");
  assert.equal(/isLazy|splitLazy|split-lazy|LAZY_/.test(POPUP_JS), false);
  // The engine's document: opened through chrome.offscreen with the reason and the page api.js names; talked to over chrome.runtime.
  assert.match(POPUP_JS, /chrome\.offscreen\.createDocument\(\{ url: OFFSCREEN_PAGE, reasons: \[OFFSCREEN_REASON\], justification: OFFSCREEN_JUSTIFICATION \}\)/);
  assert.match(POPUP_JS, /chrome\.runtime\.getContexts\(\{ contextTypes: \["OFFSCREEN_DOCUMENT"\], documentUrls: \[chrome\.runtime\.getURL\(OFFSCREEN_PAGE\)\] \}\)/);
  assert.equal(POPUP_JS.split("chrome.runtime.sendMessage(").length - 1, 1);
  assert.match(POPUP_JS, /chrome\.runtime\.onMessage\.addListener\(showStoryboardProgress\);/);
  // The note under 製作影片 follows the choice.
  assert.match(POPUP_JS, /\$\("estimate"\)\.textContent = chapter\.planned \? "" : storyboardNote\(\$\("splitEngine"\)\.value\);/);
  assert.match(POPUP_JS, /\$\("splitEngine"\)\.addEventListener\("change", updateMode\);/);
  // The service worker has no part in it: it is as it was (its own test holds it to one job).
  assert.equal(/offscreen|onMessage|sendMessage/.test(BACKGROUND_JS), false);
});

test("brief 026, popup, fresh install: 製作影片 needs no setup — the storyboard is written by the model in the browser, no /split is asked, the character bible and the characters are shown, and 角色圖 and 開始生成 work as before", async (t) => {
  const kept = keptConsole();
  const account = { authenticated: true };
  // What `/split` would answer, if it were asked: a plan nobody must see.
  const state = { plan: { style: "FROM THE SERVER", scenes: [{ title: "Wrong", prompt: "This plan came from /split." }] }, images: new Map(), fail: {} };
  const generated = [];
  const engine = fakeWebLlm({ reply: modelReply });
  const browser = browserOf({ gpu: GPU, create: engine.create });
  const popup = await openPopup("webgpu-fresh", {}, castServer(account, state, generated), { ...handTimers().globals, ...kept.globals }, { browser });
  t.after(popup.close);
  const { $ } = popup;

  // Opening: the engine is the browser's, and nothing of it has started — no document, no model, nothing stored, one request.
  assert.equal($("splitEngine").value, "webgpu");
  assert.deepEqual($("splitEngine").options, [{ value: "webgpu", selected: true }, { value: "local", selected: false }]);
  assert.deepEqual(popup.requests.map(line), ["GET /health"]);
  assert.deepEqual(popup.storage, {});
  assert.deepEqual(browser.documents, []);
  assert.deepEqual(browser.asked, []);
  assert.deepEqual(engine.calls.created, []);
  assert.equal($("estimate").textContent, WEBGPU_NOTE);
  assert.equal($("makeVideo").textContent, "製作影片");

  const text = chapterOf(3);
  $("mainText").value = text;
  await $("makeVideo").fire("click");
  await popup.settle();

  // The settings did not open, and the server was asked nothing about a plan: no /split, of either kind.
  assert.equal($("settingsView").hidden, true);
  assert.equal($("settingsNotice").textContent, "");
  assert.deepEqual(popup.requests.slice(1).map(line), ["GET /auth/status", "POST /quote", "GET /credits"]);
  assert.deepEqual(popup.requests.filter((request) => request.path.startsWith("/split")), []);
  // The engine's document: looked for, opened once — offscreen.html, by the reason and the words api.js gives — and asked once.
  assert.deepEqual(browser.contexts, [{ contextTypes: ["OFFSCREEN_DOCUMENT"], documentUrls: [OFFSCREEN_URL] }]);
  assert.deepEqual(browser.documents, [{ url: "offscreen.html", reasons: ["WORKERS"], justification: OFFSCREEN_JUSTIFICATION }]);
  assert.equal(browser.asked.length, 1);
  const [{ id, ...asked }] = browser.asked;
  assert.deepEqual(asked, { target: "vivid-storyboard-host", type: "storyboard", text });
  assert.match(id, /^\d+-1$/);
  // The model: the one of the brief, loaded once; asked with the ported rules and the text.
  assert.deepEqual(engine.calls.created, [{ modelId: WEBGPU_MODEL, chatOpts: { context_window_size: 4096 } }]);
  assert.equal(engine.calls.requests.length, 1);
  assert.deepEqual(engine.calls.requests[0].messages, [
    { role: "system", content: webgpuSystemPrompt() },
    { role: "user", content: `${text}\n\nProduce about 3 scenes.` },
  ]);
  assert.match(engine.calls.requests[0].messages[0].content, /describe each one's key look once in "style", and\n  repeat those key descriptors in every scene prompt where they appear/);

  // The plan on screen is the model's — out of its fence and its prose, the untitled scene numbered — in the shape of briefs 024 and 025.
  assert.equal($("planHeader").textContent, "3 段・費用以 Higgsfield 帳單為準");
  assert.equal($("chapterStatus").textContent, PLAN_READY);
  assert.equal($("styleBlock").hidden, false);
  assert.equal($("planStyle").textContent, BIBLE);
  assert.equal($("confirm").hidden, false);
  assert.deepEqual($("plan").children.map((row) => row.children[0].children[0].textContent), ["1. At the gate", "2. Alone", "3. Scene 3"]);
  assert.deepEqual([1, 2, 3].map((n) => sceneRow(popup, n).prompt.value), CAST_STORY.scenes.map((scene) => scene.prompt), "each prompt as the model wrote it: nothing appended");
  assert.equal(pageText(popup).includes("FROM THE SERVER") || pageText(popup).includes("This plan came from /split."), false);
  assert.deepEqual(castRows(popup), [
    { ...LIN, where: "出現在第 1、2 段", image: "" },
    { ...MEI, where: "出現在第 1 段", image: "" },
    { ...FERRYMAN, where: "沒有出現在任何一段：不會產生角色圖", image: "" },
  ]);
  assert.equal($("makeCast").textContent, "產生角色圖（2）");
  assert.equal($("estimate").textContent, "", "with a plan on screen the note steps aside, as before");
  assert.equal($("makeVideo").textContent, "重新產生分鏡");
  // Kept as any plan is. The engine was not written down: nothing was chosen.
  assert.deepEqual(popup.storage, {
    chapterDraft: {
      scenes: [
        { title: "At the gate", prompt: CAST_STORY.scenes[0].prompt, id: "", characters: ["LIN", "MEI"] },
        { title: "Alone", prompt: CAST_STORY.scenes[1].prompt, id: "", characters: ["LIN"] },
        { title: "Scene 3", prompt: CAST_STORY.scenes[2].prompt, id: "" },
      ],
      style: BIBLE,
      characters: [LIN, MEI, FERRYMAN],
      batchId: "",
      base: "",
    },
  });
  assert.deepEqual(popup.requests.find((request) => request.path === "/quote").body, { scenes: [castScene(1), castScene(2), castScene(3)] });

  // 角色圖 and 開始生成, unchanged: one image per character seen, then one batch that names each scene's characters.
  await $("makeCast").fire("click");
  await popup.settle();
  assert.deepEqual(popup.requests.filter((request) => request.path === "/characters/images" && request.method === "POST").map((request) => request.body), [{ characters: [LIN] }, { characters: [MEI] }]);
  assert.deepEqual(castRows(popup).map((row) => row.image), ["https://images.test/LIN-1.png", "https://images.test/MEI-2.png", ""]);
  assert.equal($("makeCast").textContent, "重新產生角色圖（2）");
  await $("startBatch").fire("click");
  await popup.settle();
  assert.deepEqual(generated, [{ provider: "higgsfield", model: WAN, scenes: [castScene(1, ["LIN", "MEI"], { resolution: "480p" }), castScene(2, ["LIN"], { resolution: "480p" }), castScene(3, undefined, { resolution: "480p" })] }]);
  // Per-scene durations are still measured from each prompt.
  assert.deepEqual(generated[0].scenes.map((scene) => scene.durationSec), CAST_STORY.scenes.map((scene) => secondsOf(scene.prompt)));

  // The whole run: one document, one model load, nothing asked of an LLM through the server, no key, nothing logged.
  assert.equal(browser.documents.length, 1);
  assert.equal(engine.calls.created.length, 1);
  assert.deepEqual(strayRequests(popup), []);
  assert.equal(popup.requests.some((request) => /"llm"|"mature"|11434/.test(JSON.stringify(request.body ?? {}))), false);
  assert.equal(Object.keys(popup.storage).some((key) => /key|engine/i.test(key)), false, Object.keys(popup.storage).join(","));
  assert.deepEqual(kept.logged, []);
});

test("brief 026, popup: the engine's progress reaches #chapterStatus — the download and load in percent, never \"ready\" before the engine exists, then reading and writing — and 製作影片 waits meanwhile", async (t) => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const engine = fakeWebLlm({ reply: modelReply, gate });
  const browser = browserOf({ gpu: GPU, create: engine.create });
  const popup = await openPopup("webgpu-progress", {}, failingServer(), {}, { browser });
  t.after(popup.close);
  const { $ } = popup;
  const said = textsOf($("chapterStatus"));

  $("mainText").value = chapterOf(3);
  const clicked = $("makeVideo").fire("click");
  await popup.settle();
  // WebLLM has reported 100% and has not handed over the engine: the status is still about loading.
  assert.deepEqual(said, [
    WEBGPU_WAITING,
    "載入瀏覽器裡的模型中… 0%（第一次使用要下載約 1 GB；模型還沒準備好）",
    "載入瀏覽器裡的模型中… 25%（第一次使用要下載約 1 GB；模型還沒準備好）\nFetching param cache[10/40]: 250MB fetched.",
    "載入瀏覽器裡的模型中… 100%（第一次使用要下載約 1 GB；模型還沒準備好）\nFinish loading on WebGPU",
  ]);
  assert.equal(said.some((line) => /已載入|分鏡好了/.test(line)), false, "nothing says the model is ready");
  assert.equal($("makeVideo").disabled, true, "one storyboard at a time");
  assert.equal($("confirm").hidden, true);
  assert.equal(engine.calls.requests.length, 0);
  // A click meanwhile is ignored: nothing more is asked of the engine.
  await $("makeVideo").fire("click");
  assert.equal(browser.asked.length, 1);

  release();
  await clicked;
  await popup.settle();
  const after = said.slice(4);
  assert.deepEqual(after.slice(0, 2), ["模型已載入，正在讀全文、整理角色設定…", "模型正在讀全文、整理角色設定…（文字越長越久）"]);
  const writing = after.slice(2, -1);
  assert.ok(writing.length >= 2, "the panel hears that the plan is being written");
  for (const [index, line] of writing.entries()) {
    assert.equal(line, `模型正在寫分鏡…（已寫出 ${(index + 1) * 120} 個字元）`);
  }
  assert.equal(after.at(-1), PLAN_READY);
  assert.equal($("makeVideo").disabled, false);
  assert.equal($("planHeader").textContent, "3 段・費用以 Higgsfield 帳單為準");
  // Every note was about this request, and the panel answered none of them (the stand-in would have failed the test).
  assert.ok(browser.notes.length >= 7);
  assert.ok(browser.notes.every((note) => note.target === "vivid-storyboard-panel" && note.type === "storyboard-progress" && note.id === browser.asked[0].id));

  // A note that arrives when nothing is being waited for — a late one, another panel's — changes nothing on screen.
  const before = said.length;
  for (const listener of browser.panels) {
    listener({ ...browser.notes.at(-1) }, {}, () => assert.fail("answered"));
    listener({ target: "vivid-storyboard-panel", type: "storyboard-progress", id: "", phase: "read" }, {}, () => assert.fail("answered"));
  }
  assert.equal(said.length, before);
  assert.equal($("chapterStatus").textContent, PLAN_READY);
  assert.deepEqual(strayRequests(popup), []);
});

test("brief 026, popup: when the browser engine gives no storyboard the panel says why and points at 本機 LLM（進階） — it does not switch engines, asks no /split and no /split-lazy, and the plan on screen stays", async (t) => {
  const text = chapterOf(3);
  /** Open the page as it ships on `browser`, press 製作影片, and hand back what came of it. */
  const press = async (name, browser, stored = {}) => {
    const popup = await openPopup(name, stored, failingServer(), {}, { browser });
    t.after(popup.close);
    popup.$("mainText").value = text;
    await popup.$("makeVideo").fire("click");
    await popup.settle();
    return popup;
  };
  const noFallback = (popup, label) => {
    assert.deepEqual(popup.requests.filter((request) => /^\/split/.test(request.path)), [], `${label}: neither /split nor /split-lazy`);
    assert.deepEqual(strayRequests(popup), [], label);
    assert.equal(popup.$("splitEngine").value, "webgpu", `${label}: the choice is the owner's — it is not changed for them`);
    assert.equal(Object.hasOwn(popup.storage, "splitEngine"), false, label);
    assert.equal(popup.$("settingsView").hidden, true, label);
    assert.equal(popup.$("makeVideo").disabled, false, `${label}: it can be pressed again`);
    assert.ok(popup.$("chapterStatus").textContent.endsWith("ViVid 不會改用機械切段。"), label);
    assert.ok(popup.$("chapterStatus").textContent.includes(TO_THE_OTHER_ENGINE), label);
  };

  // A browser without WebGPU (what a test that brings no engine gets): said at once, and nothing is downloaded.
  const bare = browserOf();
  const unsupported = await press("webgpu-none", bare);
  assert.equal(
    unsupported.$("chapterStatus").textContent,
    `錯誤：沒有產生分鏡：這個瀏覽器沒有 WebGPU（navigator.gpu 不存在）\n這台電腦的瀏覽器不能用 WebGPU 產生分鏡：請${TO_THE_OTHER_ENGINE}。ViVid 不會改用機械切段。`,
  );
  assert.deepEqual(bare.notes, [], "no loading was shown: there was none");
  assert.equal(unsupported.$("confirm").hidden, true);
  assert.equal(unsupported.$("planDetails").hidden, true);
  assert.equal(Object.hasOwn(unsupported.storage, "chapterDraft"), false);
  assert.equal(unsupported.$("estimate").textContent, WEBGPU_NOTE);
  noFallback(unsupported, "no WebGPU");

  // A GPU without shader-f16.
  const weak = await press("webgpu-f16", browserOf({ gpu: { requestAdapter: async () => ({ features: new Set() }) } }));
  assert.equal(weak.$("chapterStatus").textContent, `錯誤：沒有產生分鏡：這台電腦的 WebGPU 不支援 shader-f16，這個模型需要它\n這台電腦的瀏覽器不能用 WebGPU 產生分鏡：請${TO_THE_OTHER_ENGINE}。ViVid 不會改用機械切段。`);
  noFallback(weak, "no shader-f16");

  // The model does not load (the download fails): WebLLM's own words, and what to check.
  const offline = fakeWebLlm({ reply: modelReply, loadError: new TypeError("Failed to fetch") });
  const down = await press("webgpu-offline", browserOf({ gpu: GPU, create: offline.create }));
  assert.equal(
    down.$("chapterStatus").textContent,
    `錯誤：沒有產生分鏡：Failed to fetch\n瀏覽器裡的模型沒有載入成功：第一次使用要下載約 1 GB，請確認網路和磁碟空間後再按一次「製作影片」；也可以${TO_THE_OTHER_ENGINE}。ViVid 不會改用機械切段。`,
  );
  noFallback(down, "load failed");

  // A Chrome without the offscreen API: the engine's document cannot be opened at all.
  const old = browserOf({ gpu: GPU, create: offline.create, offscreenApi: false });
  const ancient = await press("webgpu-no-offscreen", old);
  assert.equal(
    ancient.$("chapterStatus").textContent,
    `錯誤：沒有產生分鏡：這個 Chrome 沒有分鏡引擎需要的 offscreen API（需要 Chrome 116 以上）\n瀏覽器裡的模型沒有載入成功：第一次使用要下載約 1 GB，請確認網路和磁碟空間後再按一次「製作影片」；也可以${TO_THE_OTHER_ENGINE}。ViVid 不會改用機械切段。`,
  );
  assert.deepEqual(old.asked, [], "nothing was sent to a document that is not there");
  noFallback(ancient, "no offscreen API");

  // The model answers, and what it wrote is no plan.
  const rambling = fakeWebLlm({ reply: () => "I am sorry, I cannot write a storyboard for this text." });
  const useless = await press("webgpu-no-plan", browserOf({ gpu: GPU, create: rambling.create }));
  assert.equal(useless.$("chapterStatus").textContent, `錯誤：沒有產生分鏡：模型的回覆裡沒有可用的分鏡；模型回覆片段：I am sorry, I cannot write a storyboard for this text.\n可以再按一次「製作影片」重試；也可以${TO_THE_OTHER_ENGINE}。ViVid 不會改用機械切段。`);
  noFallback(useless, "no plan");

  // A text too long for the model's largest window: said before anything is loaded.
  const never = fakeWebLlm({ reply: modelReply });
  const longBrowser = browserOf({ gpu: GPU, create: never.create });
  const long = await openPopup("webgpu-too-long", {}, failingServer(), {}, { browser: longBrowser });
  t.after(long.close);
  long.$("mainText").value = "字".repeat(40000);
  await long.$("makeVideo").fire("click");
  await long.settle();
  assert.match(long.$("chapterStatus").textContent, /^錯誤：沒有產生分鏡：文字太長：這段文字大約要 \d+ tokens，瀏覽器裡的模型一次最多讀 32768 tokens\n請縮短文字後再按一次「製作影片」；較長的文字可以到「設定」裡的「分鏡引擎」改選「本機 LLM（進階）」。ViVid 不會改用機械切段。$/);
  assert.deepEqual(never.calls.created, []);
  noFallback(long, "too long");

  // With a plan on screen, a failed 重新產生分鏡 leaves it exactly as it was.
  let fail = false;
  const moody = fakeWebLlm({ reply: () => (fail ? "no." : modelReply()) });
  const kept = await press("webgpu-keeps-plan", browserOf({ gpu: GPU, create: moody.create }));
  assert.equal(kept.$("chapterStatus").textContent, PLAN_READY);
  const draft = structuredClone(kept.storage.chapterDraft);
  fail = true;
  await kept.$("makeVideo").fire("click");
  await kept.settle();
  assert.match(kept.$("chapterStatus").textContent, /^錯誤：沒有產生分鏡：模型的回覆裡沒有可用的分鏡；模型回覆片段：no\.\n/);
  assert.deepEqual(kept.storage.chapterDraft, draft);
  assert.equal(kept.$("planHeader").textContent, "3 段・費用以 Higgsfield 帳單為準");
  assert.equal(kept.$("planStyle").textContent, BIBLE);
  assert.equal(kept.$("confirm").hidden, false);
  noFallback(kept, "a plan was on screen");
});

test("brief 026, popup: 本機 LLM（進階） still writes the storyboard through /split with the settings of brief 024 — chosen in the settings, stored under splitEngine, back on the next open; the browser engine is not touched", async (t) => {
  const engine = fakeWebLlm({ reply: modelReply });
  const browser = browserOf({ gpu: GPU, create: engine.create });
  const popup = await openPopup("engine-local", {}, failingServer(), {}, { browser });
  t.after(popup.close);
  const { $ } = popup;
  assert.equal($("splitEngine").value, "webgpu");
  assert.equal($("estimate").textContent, WEBGPU_NOTE);

  // Chosen: written down under the element's id, and the note under 製作影片 is the local LLM's again.
  await $("openSettings").fire("click");
  $("splitEngine").value = "local";
  await $("splitEngine").fire("change");
  assert.deepEqual(popup.storage, { splitEngine: "local" });
  await $("closeSettings").fire("click");
  assert.equal($("estimate").textContent, PLAN_NOTE);

  const text = chapterOf(3);
  $("mainText").value = text;
  const said = textsOf($("chapterStatus"));
  await $("makeVideo").fire("click");
  await popup.settle();
  // One /split, exactly brief 024's: this machine, the default model, an empty key, 18+ adapted.
  assert.deepEqual(popup.requests.filter((request) => request.path.startsWith("/split")), [{ method: "POST", path: "/split", body: splitBodyOf(text) }]);
  assert.equal(said[0], "產生分鏡中…（LLM 正在讀全文、整理角色設定；第一次載入模型可能要幾分鐘）");
  assert.equal($("chapterStatus").textContent, PLAN_READY);
  assert.equal($("planStyle").textContent, BIBLE);
  assert.equal($("planHeader").textContent, "3 段・費用以 Higgsfield 帳單為準");
  // The browser engine had no part in it: no document, no message, no model.
  assert.deepEqual(browser.documents, []);
  assert.deepEqual(browser.contexts, []);
  assert.deepEqual(browser.asked, []);
  assert.deepEqual(engine.calls.created, []);
  popup.close();

  // The next open: the choice is back in the select, and a plan is asked of /split again — with the LLM fields as typed.
  const reopened = await openPopup("engine-local-reopened", { ...popup.storage, llmModel: "llama3.2:3b" }, failingServer(), {}, { browser });
  t.after(reopened.close);
  assert.equal(reopened.$("splitEngine").value, "local");
  assert.equal(reopened.storage.splitEngine, "local");
  reopened.$("mainText").value = text;
  await reopened.$("makeVideo").fire("click");
  await reopened.settle();
  assert.deepEqual(reopened.requests.filter((request) => request.path.startsWith("/split")), [{ method: "POST", path: "/split", body: splitBodyOf(text, { ...DEFAULT_LLM, model: "llama3.2:3b" }) }]);
  assert.deepEqual(browser.asked, []);
  // When that LLM is down the error is brief 024's — its own pointer, and no turn to the browser engine either.
  reopened.close();
  const down = await openPopup("engine-local-down", { splitEngine: "local" }, splitAnswering(() => [502, { error: "LLM request failed: connect ECONNREFUSED 127.0.0.1:11434" }]), {}, { browser });
  t.after(down.close);
  down.$("mainText").value = text;
  await down.$("makeVideo").fire("click");
  await down.settle();
  assert.equal(down.$("chapterStatus").textContent, `錯誤：沒有產生分鏡：LLM request failed: connect ECONNREFUSED 127.0.0.1:11434\n${TO_THE_LLM_FIELDS}`);
  assert.deepEqual(browser.asked, []);
  assert.deepEqual(engine.calls.created, []);

  // Switched back: stored as chosen, and the next plan is the browser's — no /split.
  await down.$("openSettings").fire("click");
  down.$("splitEngine").value = "webgpu";
  await down.$("splitEngine").fire("change");
  assert.equal(down.storage.splitEngine, "webgpu");
  await down.$("closeSettings").fire("click");
  const before = down.requests.filter((request) => request.path.startsWith("/split")).length;
  await down.$("makeVideo").fire("click");
  await down.settle();
  assert.equal(down.requests.filter((request) => request.path.startsWith("/split")).length, before);
  assert.equal(browser.asked.length, 1);
  assert.equal(down.$("chapterStatus").textContent, PLAN_READY);
  down.close();

  // Something else under that key (an older build's, a typo): not an engine — the page's default stands.
  for (const value of ["lazy", "llm", "LOCAL", ""]) {
    const odd = await openPopup(`engine-odd-${value}`, { splitEngine: value }, failingServer(), {}, { browser: browserOf() });
    assert.equal(odd.$("splitEngine").value, "webgpu", value);
    assert.equal(odd.$("estimate").textContent, WEBGPU_NOTE, value);
    odd.close();
  }
  for (const opened of [popup, reopened, down]) {
    assert.deepEqual(strayRequests(opened), []);
  }
});

test("brief 026, popup: the engine's document outlives the panel — reopened, the panel finds it, opens no second one, and the model is not loaded again", async (t) => {
  const engine = fakeWebLlm({ reply: modelReply });
  const browser = browserOf({ gpu: GPU, create: engine.create });
  const text = chapterOf(3);
  const first = await openPopup("webgpu-first", {}, failingServer(), {}, { browser });
  t.after(first.close);
  first.$("mainText").value = text;
  await first.$("makeVideo").fire("click");
  await first.settle();
  assert.equal(first.$("chapterStatus").textContent, PLAN_READY);
  first.close();

  const again = await openPopup("webgpu-again", first.storage, failingServer(), {}, { browser });
  t.after(again.close);
  // Opening asked nothing of the engine: the plan of before is back from storage.
  assert.equal(browser.asked.length, 1);
  assert.equal(again.$("planHeader").textContent, "3 段・費用以 Higgsfield 帳單為準");
  const said = textsOf(again.$("chapterStatus"));
  again.$("mainText").value = text;
  await again.$("makeVideo").fire("click");
  await again.settle();
  assert.equal(again.$("chapterStatus").textContent, PLAN_READY);
  // Looked for and found: one document in all, one model load in all, two storyboards.
  assert.equal(browser.contexts.length, 2);
  assert.equal(browser.documents.length, 1);
  assert.equal(engine.calls.created.length, 1);
  assert.equal(engine.calls.requests.length, 2);
  // No loading was shown the second time: the model was already there.
  assert.equal(said.some((line) => line.startsWith("載入瀏覽器裡的模型中")), false);
  assert.equal(said[0], WEBGPU_WAITING);
  assert.equal(said[1], "模型正在讀全文、整理角色設定…（文字越長越久）");
  assert.notEqual(browser.asked[0].id, browser.asked[1].id);
});

// ---- Brief 027: the panel as it ships — the whole text handed to Higgsfield's Studio ------------------
//
// Everything above this line that opens a panel opens the page of v19.4 (`LEGACY_HTML`). From here
// on it is `PANEL_HTML`, the app.html of today, run by the same popup.js. The stand-in for the DOM
// fails any `getElementById` for an id the document does not declare — so a panel that opens, and
// goes through a whole hand-over, has touched none of the controls that were taken off the screen.

import {
  STUDIO_FIELDS,
  STUDIO_GONE,
  STUDIO_MAX_CHARS,
  STUDIO_NAME_CHARS,
  STUDIO_NEEDS_LOGIN,
  STUDIO_POLL_MS,
  STUDIO_RETIRED_KEYS,
  STUDIO_WAIT_MS,
  describeStudioEpisode,
  describeStudioPreview,
  describeStudioStatus,
  isStudioUrl,
  studioApply,
  studioPhase,
  studioProjectName,
  studioStart,
  studioStatus,
  studioTextProblem,
} from "../api.js";

/** Every id app.html declares since brief 027, in document order. */
const PANEL_IDS = [
  "openSettings",
  "mainView",
  "serverDown",
  "serverDownText",
  "serverDownSettings",
  "serverHost",
  "mainText",
  "grabFull",
  "grab",
  "textCount",
  "grabStatus",
  // Brief 028: the one button of ②, its status line and its clips — and the fold everything else of ② is in.
  "oneClickNote",
  // Brief 029: what the one button will do while a project is loaded — a line of text, hidden until one is.
  "loadedNote",
  "oneClick",
  "oneClickStatus",
  // Brief 030: where the merged film of one press is shown — empty and hidden until there is one.
  "oneClickMerged",
  "oneClickClips",
  "studioAdvanced",
  "studioNote",
  "makeVideo",
  "switchProject",
  // Brief 029: the way back from a loaded project to the text of ①, in 進階 beside the picker.
  "unloadProject",
  "projectPicker",
  "projectSelect",
  "loadProject",
  "studioStatus",
  "studioCast",
  "studioCharacters",
  "studioPlan",
  "studioEpisodes",
  "studioActions",
  "openStudio",
  "applyStudio",
  "restartBreakdown",
  "studioPreview",
  "studioPreviewText",
  "confirmApply",
  "applyStatus",
  "settingsView",
  "closeSettings",
  "settingsNotice",
  "serverUrl",
  "checkHealth",
  "healthResult",
  "higgsfieldAccount",
  "accountStatus",
  "accountLogin",
  "accountLogout",
  "accountNote",
];
/** The part of popup.js that is the Studio panel's own: from its heading to the launcher's. */
const STUDIO_JS = POPUP_JS.slice(POPUP_JS.indexOf("// ---- Higgsfield Studio (brief 027)"), POPUP_JS.indexOf(" * popup.html: the launcher"));
const STUDIO_URL = "https://higgsfield.example/studio/proj-1";
const STUDIO_READY = {
  status: "ready",
  characters: [{ name: "林", description: "三十多歲的瘦高男子，灰色羊毛大衣。" }, { name: "Mei" }],
  episodes: [
    { key: "ep-1", ordinal: 1, title: "風起" },
    { key: "ep-2", ordinal: 2, title: "" },
  ],
  breakdownId: "bd-1",
};
const STUDIO_PREVIEW = { apply_preview: { characters: [{ name: "林" }, { name: "Mei" }], episodes: [{ key: "ep-1", title: "風起" }], scenes: 12 } };
/** Every route of the panels before brief 027, and of the tools of the login: the Studio panel asks none of them. */
const LEGACY_ROUTES = ["/split", "/split-lazy", "/generate", "/batches", "/quote", "/credits", "/mcp/models", "/mcp/tools", "/character", "/characters/images", "/models", "/jobs"];

/**
 * A ViVid server for the Studio panel: `/health`, the account routes, and the three Studio
 * routes. `state.status` is what `/studio/status` answers next (a test moves it along as
 * Higgsfield would); `state.start`, `state.poll` and `state.apply` answer in their stead when
 * set. Every other route is a 404 — the panel has no business asking it.
 */
function studioServer(account, state = {}) {
  let projects = 0;
  return accountServer(account, ({ method, path, body }) => {
    if (method === "POST" && path === "/studio/start") {
      if (state.start) {
        return state.start(body);
      }
      projects += 1;
      return [201, { projectId: `proj-${projects}`, workspaceId: "ws-mine", studioUrl: state.studioUrl ?? `https://higgsfield.example/studio/proj-${projects}`, breakdownId: state.breakdownId ?? `bd-${projects}` }];
    }
    if (method === "GET" && path === "/studio/status") {
      return state.poll ? state.poll() : [200, state.status ?? { status: "pending", characters: [], episodes: [], breakdownId: "bd-1" }];
    }
    if (method === "POST" && path === "/studio/apply") {
      if (state.apply) {
        return state.apply(body);
      }
      return [200, body.confirm === true ? { applied: true, preview: STUDIO_PREVIEW, studioUrl: STUDIO_URL } : { applied: false, preview: STUDIO_PREVIEW }];
    }
    if (method === "POST" && path === "/studio/restart") {
      state.status = { status: "pending", characters: [], episodes: [], breakdownId: "bd-9" };
      return [200, { breakdownId: "bd-9", status: "pending" }];
    }
    if (method === "GET" && path === "/studio/projects") {
      return [200, { projects: state.projects ?? [
        { projectId: "proj-1", name: "Shelly and Samantha", studioUrl: STUDIO_URL },
        { projectId: "proj-2", name: "Other chapter", studioUrl: "https://higgsfield.ai/studio/project/proj-2" },
      ] }];
    }
    if (method === "POST" && path === "/studio/adopt") {
      if (state.adoptStatus !== undefined) {
        return [state.adoptStatus, { error: "the project is not known on this server" }];
      }
      state.status = { status: "ready", characters: [{ name: "林" }], episodes: [{ key: "ep-1", ordinal: 1, title: "風起" }], breakdownId: "bd-1" };
      return [200, { projectId: body.projectId, breakdownId: "bd-1", status: "ready", studioUrl: body.studioUrl, scriptChars: 42 }];
    }
    // Brief 028: the clips of a project — `state.clips` is what both routes answer next; `state.render` and `state.renderPoll` answer in their stead when set.
    if (method === "POST" && path === "/studio/render") {
      return state.render ? state.render(body) : [201, state.clips ?? RENDER_QUEUED];
    }
    if (method === "GET" && path === "/studio/render") {
      return state.renderPoll ? state.renderPoll() : [200, state.clips ?? RENDER_QUEUED];
    }
    // Brief 030: the merge of a render's clips, and the film — as the real routes answer (apps/server/test/studio.test.ts);
    // `state.stitch` and `state.film` answer in their stead when set.
    if (method === "POST" && path === "/studio/render/stitch") {
      return state.stitch ? state.stitch(body) : [200, { status: "done", videoUrl: `/studio/render/video?project=${body.projectId}&breakdown=${body.breakdownId}`, bytes: FILM.byteLength, clips: 2 }];
    }
    if (method === "GET" && path === "/studio/render/video") {
      return state.film ? state.film() : [200, FILM];
    }
    // Brief 031: one failed clip sent again — `state.retry` answers; a stand-in that has none is a server of before, without the route.
    if (method === "POST" && path === "/studio/render/retry") {
      return state.retry ? state.retry(body) : [404, { error: "not found" }];
    }
    return undefined;
  });
}

function openPanel(name, stored, respond, extraGlobals = {}, options = {}) {
  return openPopup(name, stored, respond, extraGlobals, { html: PANEL_HTML, ...options });
}

/** What a panel asked that the Studio panel never asks: a route of before, or anything of the engine in the browser. */
function legacyAsks(popup) {
  return [
    ...popup.requests.filter(({ path }) => LEGACY_ROUTES.some((route) => path === route || path.startsWith(`${route}/`))).map(({ method, path }) => `${method} ${path}`),
    ...popup.browser.asked.map(() => "a message to the WebGPU host"),
    ...popup.browser.documents.map(() => "an offscreen document"),
    ...popup.browser.contexts.map(() => "a look for the offscreen document"),
  ];
}

test("brief 027, app.html is the Studio panel: ① 抓出文本, ② 製作影片 with one button, the lists to review, 在 Studio 開啟 and 套用分鏡 — and none of the controls of before", () => {
  assert.deepEqual([...PANEL_HTML.matchAll(/ id="([^"]+)"/g)].map(([, id]) => id), PANEL_IDS);
  assert.equal(new Set(PANEL_IDS).size, PANEL_IDS.length);

  // The gate, by name: none of these is in the page.
  for (const id of ["splitEngine", "llmBaseUrl", "characterFile", "quickSingle", "startBatch"]) {
    assert.equal(PANEL_HTML.includes(`id="${id}"`), false, `#${id}`);
    assert.equal(LEGACY_HTML.includes(`id="${id}"`), true, `#${id} was a control of the page of before`);
  }
  // And all of them, by what the page of v19.4 had: every id it declared that this page does not.
  const gone = [...LEGACY_HTML.matchAll(/ id="([^"]+)"/g)].map(([, id]) => id).filter((id) => !PANEL_IDS.includes(id));
  assert.deepEqual(gone, [
    // ②: 快速單支 and its note, 進階/補充說明, the estimate, the single clip's lines.
    "quickSingle", "modeNote", "videoAdvanced", "notes", "estimate", "singleArea", "status", "cost", "result",
    // ②: the storyboard of our own making — its character bible, the character images, the confirm step with its credits line, 重生, the editable scenes, the batch's progress and its player.
    "chapterArea", "styleBlock", "planStyle", "castBlock", "castList", "makeCast", "castStatus", "confirm", "planHeader", "creditsNote", "startBatch", "regenerateAll", "regenerateAllNote", "planDetails", "plan", "chapterStatus", "chapterResult",
    // Settings: the model, the character reference image, the API credential.
    "higgsfieldTools", "higgsfieldModel", "higgsfieldModelNote", "characterFile", "characterRemove", "characterStatus", "useCharacter", "higgsfieldKeyField", "higgsfieldKey", "higgsfieldKeySaved", "higgsfieldKeyClear", "higgsfieldNote",
    // Settings: the engine, the LLM on this machine, the clip length and the resolution.
    "engineBlock", "splitEngine", "engineNote", "llmBlock", "llmBaseUrl", "llmModel", "llmNote", "matureNote", "settingsAdvanced", "duration", "durationNote", "resolution",
  ]);
  // What is left of the page of before is what ① and the two settings need — nothing was renamed.
  const kept = PANEL_IDS.filter((id) => LEGACY_HTML.includes(` id="${id}"`));
  assert.deepEqual(PANEL_IDS.filter((id) => !kept.includes(id)), ["oneClickNote", "loadedNote", "oneClick", "oneClickStatus", "oneClickMerged", "oneClickClips", "studioAdvanced", "studioNote", "switchProject", "unloadProject", "projectPicker", "projectSelect", "loadProject", "studioStatus", "studioCast", "studioCharacters", "studioPlan", "studioEpisodes", "studioActions", "openStudio", "applyStudio", "restartBreakdown", "studioPreview", "studioPreviewText", "confirmApply", "applyStatus"]);

  // Two cards, and what can be typed into or pressed: one text, one address — no choice, no file, no key, no switch, no player in the markup —
  // and, since brief 028, exactly one fold: 進階, closed until it is opened.
  const titles = [...PANEL_HTML.matchAll(/<section class="card">\s*<h2><span class="step">(\d)<\/span>([^<]*)/g)];
  assert.deepEqual(titles.map(([, step, title]) => [step, title]), [["1", "抓出文本"], ["2", "製作影片"]]);
  assert.equal(PANEL_HTML.split("<section").length - 1, 2);
  assert.deepEqual([...PANEL_HTML.matchAll(/<input id="([^"]+)" type="([^"]+)"/g)].map(([, id, type]) => [id, type]), [["serverUrl", "url"]]);
  assert.equal(PANEL_HTML.split("<input").length - 1, 1);
  assert.deepEqual([...PANEL_HTML.matchAll(/<textarea id="([^"]+)"/g)].map(([, id]) => id), ["mainText"]);
  assert.equal(PANEL_HTML.split("<details").length - 1, 1);
  assert.equal(PANEL_HTML.split("<summary").length - 1, 1);
  assert.equal(PANEL_HTML.split('<details id="studioAdvanced">\n      <summary>進階</summary>').length - 1, 1, "one fold, with no `open` on it: closed by default");
  assert.equal(/<details[^>]*\bopen\b/.test(PANEL_HTML), false);
  assert.equal(
    /<select|<option|<details|<summary|<video|<img|<a\b|type="(password|file|checkbox|number|radio)"/.test(
      PANEL_HTML.replace('<select id="projectSelect"></select>', "").replace('<details id="studioAdvanced">\n      <summary>進階</summary>', ""),
    ),
    false,
  );
  assert.deepEqual(
    [...PANEL_HTML.matchAll(/<button id="([^"]+)"[^>]*>([^<]*)<\/button>/g)].map(([, id, label]) => [id, label]),
    [
      ["openSettings", "⚙"],
      ["serverDownSettings", "開啟設定"],
      ["grabFull", "抓取全章"],
      ["grab", "抓取頁面文字"],
      ["oneClick", "一鍵產出影片"],
      ["makeVideo", "交給 Higgsfield Studio（全文）"],
      ["switchProject", "其他專案…"],
      ["unloadProject", "改用上面的文字"],
      ["loadProject", "載入這個專案"],
      ["openStudio", "在 Studio 開啟"],
      ["applyStudio", "套用分鏡"],
      ["restartBreakdown", "重新分析"],
      ["confirmApply", "確認套用"],
      ["closeSettings", "完成"],
      ["checkHealth", "檢查連線"],
      ["accountLogin", "用 Higgsfield 登入"],
      ["accountLogout", "登出"],
    ],
  );
  assert.equal(PANEL_HTML.split("<button").length - 1, 17);

  // ②, in order. Since brief 028: the one button 一鍵產出影片 with its note, its status line and its clips — then the fold 進階, and in it
  // what ② was before: the note, the hand-over button, the status line, the two lists, the actions, the preview with its confirm, the apply line.
  const second = PANEL_HTML.slice(PANEL_HTML.indexOf('<span class="step">2</span>'), PANEL_HTML.indexOf('<div id="settingsView" hidden>'));
  const order = ['id="oneClickNote"', '<button id="oneClick" type="button" class="primary">一鍵產出影片</button>', '<div id="oneClickStatus"></div>', '<div id="oneClickMerged" hidden></div>', '<div id="oneClickClips" hidden></div>', '<details id="studioAdvanced">', '<summary>進階</summary>', 'id="studioNote"', '<button id="makeVideo" type="button" class="primary">交給 Higgsfield Studio（全文）</button>', '<button id="switchProject" type="button">其他專案…</button>', '<div id="projectPicker" class="card" hidden>', '<div id="studioStatus"></div>', '<div id="studioCast" hidden>', '<div id="studioPlan" hidden>', '<div id="studioActions" class="row" hidden>', '<button id="openStudio" type="button" hidden>在 Studio 開啟</button>', '<button id="applyStudio" type="button" hidden>套用分鏡</button>', '<button id="restartBreakdown" type="button" hidden>重新分析</button>', '<div id="studioPreview" hidden>', '<button id="confirmApply" type="button" class="primary">確認套用</button>', '<div id="applyStatus"></div>', '</details>'].map((mark) => second.indexOf(mark));
  assert.equal(order.includes(-1), false, JSON.stringify(order));
  assert.deepEqual(order, order.toSorted((a, b) => a - b));
  // Nothing of ② is on screen before there is something to show: the lists, the actions and the preview start hidden.
  assert.equal(second.split('class="primary"').length - 1, 3, "一鍵產出影片 — and, inside 進階, 交給 Higgsfield Studio and 確認套用 (that one inside the hidden preview)");
  // Brief 028: what is outside the fold is the one button and what it shows; everything else of ② is inside it — present, and out of sight by default.
  const idsOf = (html) => [...html.matchAll(/ id="([^"]+)"/g)].map(([, id]) => id);
  const fold = second.slice(second.indexOf('<details id="studioAdvanced">'), second.indexOf("</details>"));
  assert.deepEqual(idsOf(second.slice(0, second.indexOf('<details id="studioAdvanced">'))), ["oneClickNote", "loadedNote", "oneClick", "oneClickStatus", "oneClickMerged", "oneClickClips"]);
  // Brief 030: what was added outside the fold is one empty box for the merged film, hidden until there is one — no button, no player in the markup.
  assert.match(second, /<div id="oneClickStatus"><\/div>\s*<div id="oneClickMerged" hidden><\/div>\s*<div id="oneClickClips" hidden><\/div>/);
  // Brief 029: outside the fold there is still one button — what was added there is a line of text, hidden until a project is loaded.
  assert.deepEqual([...second.slice(0, second.indexOf('<details id="studioAdvanced">')).matchAll(/<button id="([^"]+)"/g)].map(([, id]) => id), ["oneClick"]);
  assert.match(second, /<div id="loadedNote" class="bar warn" hidden><\/div>\s*<button id="oneClick" type="button" class="primary">一鍵產出影片<\/button>/);
  assert.match(second, /<button id="unloadProject" type="button" hidden>改用上面的文字<\/button>/);
  assert.deepEqual(idsOf(fold), [
    "studioAdvanced", "studioNote", "makeVideo", "switchProject", "unloadProject", "projectPicker", "projectSelect", "loadProject", "studioStatus", "studioCast", "studioCharacters", "studioPlan", "studioEpisodes",
    "studioActions", "openStudio", "applyStudio", "restartBreakdown", "studioPreview", "studioPreviewText", "confirmApply", "applyStatus",
  ]);
  assert.deepEqual(idsOf(second.slice(second.indexOf("</details>"))), [], "nothing of ② comes after the fold");
  for (const label of ["在 Studio 開啟", "其他專案…", "改用上面的文字", "重新分析", "套用分鏡", "確認套用", "交給 Higgsfield Studio（全文）"]) {
    assert.equal(fold.includes(`>${label}</button>`), true, `${label} is in 進階`);
  }
  assert.equal(fold.includes("一鍵產出影片</button>"), false, "the one button is not in the fold: it stays in sight while 進階 is open");

  // The copy of the one button says it plainly (brief 028): the whole text goes as it is, the press is the approval to apply and to
  // generate, the clips play and download here — no trip to Studio — and it costs credits.
  const oneClickNote = PANEL_HTML.match(/<div id="oneClickNote" class="note">([^<]*)<\/div>/)?.[1] ?? "";
  for (const said of ["整篇文字會原封不動交給 Higgsfield", `最多 ${STUDIO_MAX_CHARS} 字`, "由 Higgsfield 自己讀全文、整理角色和分集", "整理好之後直接套用", "照 Higgsfield 的分集產出影片（一次最多 12 支）", "就在下面播放和下載，不用到 Studio 操作", "按下這個按鈕就代表同意套用分鏡並產出影片，中途不會再問", "ViVid 不會自己切段", "只用 Higgsfield 整理出的集名、內容和角色描述", "需要先在設定登入 Higgsfield", "每按一次都會在登入的帳號裡建立一個新的 Studio 專案並花費 credits", "費用以 Higgsfield 帳單為準"]) {
    assert.ok(oneClickNote.includes(said), said);
  }
  // Brief 029: and it says what the button does instead once a project was loaded — that one, no new project, no text, still credits.
  for (const said of ["在「進階」用「其他專案…」載入既有的 Studio 專案之後", "這個按鈕會直接用那個專案產出影片", "不建立新專案、不再交出文字", "一樣會花費 credits"]) {
    assert.ok(oneClickNote.includes(said), said);
  }
  const pickerNote = PANEL_HTML.match(/<div id="projectPicker" class="card" hidden>[\s\S]*?<div class="note">([^<]*)<\/div>/)?.[1] ?? "";
  for (const said of ["載入時會向 Higgsfield 核對，不重新上傳文字、不開新專案、不花費", "載入之後，上面的「一鍵產出影片」會直接用這個專案產出影片", "那時才會花費 credits", "按「改用上面的文字」"]) {
    assert.ok(pickerNote.includes(said), said);
  }
  // The copy of 進階 says what its hand-over button does — and, since brief 028, no longer that this panel generates nothing:
  // that button hands the text over and does no more; the videos of that path are made and downloaded in Higgsfield's Studio.
  const note = PANEL_HTML.match(/<div id="studioNote" class="note">([^<]*)<\/div>/)?.[1] ?? "";
  for (const said of ["整篇文字會原封不動交給 Higgsfield Studio", `最多 ${STUDIO_MAX_CHARS} 字`, "ViVid 不會先切段，也不會加上任何自己的 prompt 或角色設定", "這個按鈕只交出文字，不會套用，也不會產出影片", "再到 Higgsfield 的 Studio 裡生成和下載", "需要先在設定登入 Higgsfield", "每按一次都會在登入的帳號裡建立一個新的 Studio 專案"]) {
    assert.ok(note.includes(said), said);
  }
  assert.equal(/這個面板不生成影片|沒有下載/.test(PANEL_HTML), false, "the panel does generate and link clips now: it no longer says it does not");
  const preview = PANEL_HTML.match(/<div id="studioPreview" hidden>([\s\S]*?)\n    <\/div>/)?.[1] ?? "";
  for (const said of ["「套用分鏡」只會先讀出上面這份內容，不會套用", "按下「確認套用」才會把分鏡套用到 Studio 專案", "ViVid 不會自動套用，也不會替你加購 credits", "在 Higgsfield 的 Studio 裡生成和下載影片"]) {
    assert.ok(preview.includes(said), said);
  }
  // No word of what was taken off the screen: the engines, the LLM on this machine, a model to choose, a quote, a clip's length or size, 重生, 快速單支.
  assert.equal(/WebGPU|本機|LLM|Ollama|Qwen|模型|預計|剩餘|秒數|解析度|\b(480|720|1080)p\b|重生|快速單支|分鏡引擎|角色參考圖|角色圖|憑證|keyId|API key|補充說明|合併|開始生成/i.test(PANEL_HTML), false);
  // And what every page before it was held to.
  assert.equal(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(PANEL_HTML), false);
  assert.equal(/pika|\bfal\b|fal-ai|comfy|hugging|翻譯|譯文|translat|\$0|access_token|refresh_token|higgsfield\.ai|web-llm|vendor\//i.test(PANEL_HTML), false);
  assert.equal(/providerOptions|medias|media_id|mediaId|workspace|idempotency/i.test(PANEL_HTML), false);

  // Settings: the server's address with its check, and the Higgsfield login. Nothing else.
  const settings = PANEL_HTML.slice(PANEL_HTML.indexOf('<div id="settingsView" hidden>'));
  assert.deepEqual([...settings.matchAll(/ id="([^"]+)"/g)].map(([, id]) => id), ["settingsView", "closeSettings", "settingsNotice", "serverUrl", "checkHealth", "healthResult", "higgsfieldAccount", "accountStatus", "accountLogin", "accountLogout", "accountNote"]);
  assert.match(settings, /<input id="serverUrl" type="url" autocomplete="off" spellcheck="false" value="http:\/\/127\.0\.0\.1:8787">/);
  assert.match(settings, /<button id="accountLogin" type="button">用 Higgsfield 登入<\/button>\s*<button id="accountLogout" type="button" hidden>登出<\/button>/);
  const account = settings.match(/<div id="accountNote" class="note">([^<]*)<\/div>/)?.[1] ?? "";
  for (const said of ["登入資料（token）只放在 Server URL 那台 server 的記憶體裡", "不會進到瀏覽器，也不會寫進磁碟", "server 也不再記得之前建立的 Studio 專案（專案本身還在 Higgsfield）", "只支援和瀏覽器同一台機器上的 server"]) {
    assert.ok(account.includes(said), said);
  }

  // Still a side panel about 400 px wide (brief 022): one column, a text area with room to read in.
  const [, style] = PANEL_HTML.match(/<style>([\s\S]*?)<\/style>/);
  assert.match(style, /@media \(max-width: 480px\) \{[\s\S]*body \{ max-width: none; padding: 10px; \}[\s\S]*#mainText \{ min-height: 180px; \}/);
  assert.match(style, /\[hidden\] \{ display: none !important; \}/);
  // No rule is left for an element the page no longer has.
  for (const id of gone) {
    assert.equal(new RegExp(`#${id}\\b`).test(style), false, `a CSS rule for #${id}`);
  }
});

test("brief 027, the wiring: the Studio panel's part of popup.js names none of the paths of before — and the page that would run them is not one that ships", () => {
  assert.ok(STUDIO_JS.length > 2000 && STUDIO_JS.includes("async function startStudio()"));
  // The Studio part calls nothing of the storyboard, the batch, the single clip, the quote, the model list or the character images.
  assert.equal(
    /splitText|splitEngineFor|webgpuStoryboard|browserPlan|serverPlan|makePlan|ensureStoryboardHost|chrome\.offscreen|sendMessage|createBatch|startBatch|regenerate|stitchBatch|getBatch|generate\(|startSingle|quoteCredits|creditBalance|accountModels|characterStatus|uploadCharacter|makeCharacterImage|heldCharacterImages|buildBodyFor|generationAuth|credentialNow|composePrompt|durationForChars|KEY_ID|MODEL_ID|PERSISTED|chapter\.|single\./.test(
      STUDIO_JS,
    ),
    false,
  );
  // Every element it asks for by name is one the page declares.
  const asked = [...new Set([...STUDIO_JS.matchAll(/\$\("([^"]+)"\)/g)].map(([, id]) => id))];
  assert.deepEqual(asked.filter((id) => !PANEL_IDS.includes(id)), []);
  // Its eight buttons, each wired once; `confirm: true` is written in two places — the handler of 確認套用 and, since brief 028,
  // the one press of 一鍵產出影片, which is itself the approval: once, after the breakdown is ready, never in a loop.
  assert.match(STUDIO_JS, /\$\("oneClick"\)\.addEventListener\("click", \(\) => void oneClickVideo\(\)\);/);
  assert.equal(STUDIO_JS.split('$("oneClick").addEventListener(').length - 1, 1);
  assert.match(STUDIO_JS, /\$\("makeVideo"\)\.addEventListener\("click", \(\) => studioOp\(handToStudio\)\);/);
  assert.match(STUDIO_JS, /\$\("switchProject"\)\.addEventListener\("click", \(\) => studioOp\(listStudioProjects\)\);/);
  assert.match(STUDIO_JS, /\$\("loadProject"\)\.addEventListener\("click", \(\) => studioOp\(loadPickedProject\)\);/);
  // Brief 029: 改用上面的文字 lets go of a loaded project — and asks no one anything.
  assert.match(STUDIO_JS, /\$\("unloadProject"\)\.addEventListener\("click", \(\) => studioOp\(unloadStudioProject\)\);/);
  const unloadJs = POPUP_JS.slice(POPUP_JS.indexOf("function unloadStudioProject() {")).split("\n}\n")[0];
  assert.ok(unloadJs.length > 40);
  assert.equal(/await |studio[A-Z]\w*\(|fetch/.test(unloadJs.replace("unloadStudioProject", "")), false, "it only forgets: no request, nothing awaited");
  assert.match(STUDIO_JS, /\$\("openStudio"\)\.addEventListener\("click", openStudio\);/);
  assert.match(STUDIO_JS, /\$\("applyStudio"\)\.addEventListener\("click", \(\) => studioOp\(previewStudioApply\)\);/);
  assert.match(STUDIO_JS, /\$\("restartBreakdown"\)\.addEventListener\("click", \(\) => studioOp\(restartStudioBreakdown\)\);/);
  assert.match(STUDIO_JS, /\$\("confirmApply"\)\.addEventListener\("click", \(\) => studioOp\(confirmStudioApply\)\);/);
  assert.equal(POPUP_JS.split("confirm: true").length - 1, 2);
  const oneClickJs = POPUP_JS.slice(POPUP_JS.indexOf("async function oneClickVideo() {")).split("\n}\n")[0];
  assert.equal(oneClickJs.split("confirm: true").length - 1, 1);
  assert.match(oneClickJs, /stage = "apply";\n[\s\S]*?const applied = await studioApply\(base, \{ projectId, breakdownId, confirm: true \}\);\n    if \(!applied\.applied\) \{\n      throw new Error/);
  // In that press, each step that changes or spends is written once and outside any loop: the hand-over, the apply, the start of the clips.
  for (const once of ["await studioStart(", "await studioApply(", "await studioRender("]) {
    assert.equal(oneClickJs.split(once).length - 1, 1, once);
  }
  assert.equal(/\bfor \(|\bwhile \(/.test(oneClickJs), false, "no loop in the press itself: the waiting is watchStudio's and watchRender's, and they only read");
  const watchRenderJs = POPUP_JS.slice(POPUP_JS.indexOf("async function watchRender(")).split("\n}\n")[0];
  assert.equal(/studioStart|studioApply|studioRender\(/.test(watchRenderJs), false, "the wait for the clips starts nothing: it asks with studioRenderStatus");
  assert.match(POPUP_JS, /async function confirmStudioApply\(\) \{\n  if \(studio\.preview === ""\) \{\n    return;\n  \}[\s\S]*?studioApplyOrGone\(base, \{ projectId, breakdownId, confirm: true \}\);/);
  // What it keeps is the address of the server and the text, plus the last project's ids — no key, no plan.
  assert.deepEqual(STUDIO_FIELDS, ["serverUrl", "mainText"]);
  for (const key of STUDIO_FIELDS) {
    assert.equal(PANEL_HTML.split(`id="${key}"`).length - 1, 1, key);
  }
  assert.match(STUDIO_JS, /storeSet\(STUDIO_KEY, \{ projectId: studio\.projectId, base: studio\.base, breakdownId: studio\.breakdownId, studioUrl: studio\.studioUrl \}\);/);
  // What it deletes on opening: every key an earlier version retired — as the panel of before did — and the API credential,
  // which has no field here to show or clear it. Nothing that it keeps is among them.
  assert.deepEqual(STUDIO_RETIRED_KEYS, [...RETIRED_KEYS, "higgsfieldKey"]);
  assert.deepEqual(STUDIO_RETIRED_KEYS.filter((key) => STUDIO_FIELDS.includes(key) || PANEL_IDS.includes(key)), []);
  assert.match(STUDIO_JS, /chrome\.storage\.local\.remove\(STUDIO_RETIRED_KEYS\)/);
  assert.equal(STUDIO_JS.split("chrome.storage.local.remove(").length - 1, 1);
  // The wiring of the page of before is still in the file, for a document that names no page; neither document that ships is one.
  assert.match(POPUP_JS, /async function startApp\(\) \{/);
  assert.match(PANEL_HTML, /<body data-page="studio">/);
  assert.match(LAUNCHER_HTML, /<body data-page="launcher">/);
  assert.deepEqual(MANIFEST.side_panel, { default_path: "app.html" });
});

test("brief 027, studioTextProblem and studioProjectName: a text is handed over whole or not at all; the project is named after its first line", () => {
  assert.equal(STUDIO_MAX_CHARS, 500000);
  assert.equal(studioTextProblem("第一章"), "");
  assert.equal(studioTextProblem("x".repeat(STUDIO_MAX_CHARS)), "");
  for (const empty of ["", "  \n\t ", undefined, null, []]) {
    assert.equal(studioTextProblem(empty), "請先抓取或貼上文字", JSON.stringify(empty));
  }
  assert.equal(studioTextProblem("x".repeat(STUDIO_MAX_CHARS + 1)), "文字有 500001 字，超過 Higgsfield Studio 的上限 500000 字");

  assert.equal(STUDIO_NAME_CHARS, 60);
  assert.equal(studioProjectName("\n\n  第一章　風起  \r\n\r\n「你來了。」"), "第一章 風起");
  assert.equal(studioProjectName("One\tline   with  spaces\nsecond"), "One line with spaces");
  assert.equal(studioProjectName("x".repeat(200)), "x".repeat(60));
  // Never half a character.
  assert.equal(studioProjectName(`${"x".repeat(59)}🌧️ rain`), "x".repeat(59));
  for (const none of ["", " \n \n", undefined, null]) {
    assert.equal(studioProjectName(none), "", JSON.stringify(none));
  }
});

test("brief 027, studioStart posts the whole text to /studio/start — exactly as it is, with the first line as the name — and nothing else", async () => {
  const text = "\n  第一章　風起\n\n「你來了。」林說。\n\nHe said: \"wait\" — and left.\n\n";
  const fetchImpl = fakeFetch([reply(201, { projectId: "proj-1", workspaceId: "ws-mine", studioUrl: STUDIO_URL, breakdownId: "bd-1" })]);
  assert.deepEqual(await studioStart(`${BASE}/`, text, fetchImpl), { projectId: "proj-1", breakdownId: "bd-1", studioUrl: STUDIO_URL });
  const [{ url, init }] = fetchImpl.calls;
  assert.equal(url, `${BASE}/studio/start`);
  assert.equal(init.method, "POST");
  assert.equal(init.headers["Content-Type"], "application/json");
  // The body: the text, untouched — white space at both ends and all — and the name. No plan, no characters, no suffix, no workspace.
  assert.deepEqual(JSON.parse(init.body), { text, name: "第一章 風起" });
  assert.equal(JSON.parse(init.body).text === text, true);

  // The longest text Studio takes goes in one request; one character more is refused here, and nothing is sent.
  const longest = fakeFetch([reply(201, { projectId: "proj-2", breakdownId: "" })]);
  const whole = `${"風".repeat(STUDIO_MAX_CHARS - 1)}\n`;
  assert.deepEqual(await studioStart(BASE, whole, longest), { projectId: "proj-2", breakdownId: "", studioUrl: "" });
  assert.equal(JSON.parse(longest.calls[0].init.body).text === whole, true);
  assert.equal(longest.calls.length, 1);
  const none = fakeFetch([reply(201, { projectId: "proj-3" })]);
  await assert.rejects(studioStart(BASE, `${whole}風`, none), { message: "文字有 500001 字，超過 Higgsfield Studio 的上限 500000 字" });
  await assert.rejects(studioStart(BASE, "   ", none), { message: "請先抓取或貼上文字" });
  assert.equal(none.calls.length, 0);

  // An address that is not a plain https one is not an address to open; an answer without a project is not one.
  for (const studioUrl of ["http://higgsfield.example/p", "javascript:alert(1)", "https://user:pass@higgsfield.example/p", "", undefined, 7]) {
    const answer = await studioStart(BASE, "a chapter", fakeFetch([reply(201, { projectId: "proj-1", studioUrl, breakdownId: "bd-1" })]));
    assert.equal(answer.studioUrl, "", JSON.stringify(studioUrl));
  }
  assert.equal(isStudioUrl(STUDIO_URL), true);
  for (const answer of [{}, { projectId: "" }, { projectId: 7 }, { studioUrl: STUDIO_URL }]) {
    await assert.rejects(studioStart(BASE, "a chapter", fakeFetch([reply(201, answer)])), { message: "server did not return a Studio project" }, JSON.stringify(answer));
  }
  // The server's own words, and its status, for what it refuses.
  await assertErrorsPropagate((base, fetchImpl2) => studioStart(base, "a chapter", fetchImpl2));
  await assert.rejects(studioStart(BASE, "a chapter", fakeFetch([reply(401, { error: "請先登入 Higgsfield" })])), (err) => err.message === "請先登入 Higgsfield" && err.status === 401);
});

test("brief 027, studioStatus and studioApply: the breakdown is asked about by project, read as texts and numbers — and confirm goes out only when it is exactly true", async () => {
  const fetchImpl = fakeFetch([reply(200, { ...STUDIO_READY, characters: [...STUDIO_READY.characters, { name: "" }, { description: "nobody" }, "a string", null], episodes: [...STUDIO_READY.episodes, { ordinal: 9 }, { key: 3, title: " Third " }, null] })]);
  assert.deepEqual(await studioStatus(BASE, "proj 1/&?", fetchImpl), {
    status: "ready",
    characters: [{ name: "林", description: "三十多歲的瘦高男子，灰色羊毛大衣。" }, { name: "Mei", description: "" }],
    episodes: [
      { key: "ep-1", ordinal: 1, title: "風起" },
      { key: "ep-2", ordinal: 2, title: "" },
      { key: "3", ordinal: 3, title: "Third" },
    ],
    breakdownId: "bd-1",
    error: "",
  });
  // The project id is one query value, whatever is in it; nothing else is in the request.
  assert.equal(fetchImpl.calls[0].url, `${BASE}/studio/status?project=proj%201%2F%26%3F`);
  assert.equal(fetchImpl.calls[0].init, undefined);
  assert.deepEqual(await studioStatus(BASE, "proj-1", fakeFetch([reply(200, { status: "failed", error: "the script is empty" })])), { status: "failed", characters: [], episodes: [], breakdownId: "", error: "the script is empty" });
  for (const answer of [{}, { status: "" }, { status: 7 }, { characters: [] }]) {
    await assert.rejects(studioStatus(BASE, "proj-1", fakeFetch([reply(200, answer)])), { message: "server did not return the breakdown's status" }, JSON.stringify(answer));
  }
  await assert.rejects(studioStatus(BASE, "proj-1", fakeFetch([reply(404, { error: "unknown Studio project" })])), (err) => err.status === 404);
  assert.deepEqual(["ready", "failed", "pending", "processing", "", undefined].map(studioPhase), ["ready", "failed", "working", "working", "working", "working"]);

  // Apply: without confirm the body has no such field at all — and anything but `true` is "without".
  for (const confirm of [undefined, false, "true", 1, "yes", null, {}]) {
    const asked = fakeFetch([reply(200, { applied: false, preview: STUDIO_PREVIEW })]);
    assert.deepEqual(await studioApply(BASE, { projectId: "proj-1", breakdownId: "bd-1", confirm }, asked), { applied: false, preview: STUDIO_PREVIEW, studioUrl: "" });
    assert.equal(asked.calls[0].url, `${BASE}/studio/apply`);
    assert.equal(asked.calls[0].init.method, "POST");
    assert.deepEqual(JSON.parse(asked.calls[0].init.body), { projectId: "proj-1", breakdownId: "bd-1" }, JSON.stringify(confirm));
  }
  const confirmed = fakeFetch([reply(200, { applied: true, preview: STUDIO_PREVIEW, studioUrl: STUDIO_URL })]);
  assert.deepEqual(await studioApply(BASE, { projectId: "proj-1", breakdownId: "bd-1", confirm: true }, confirmed), { applied: true, preview: STUDIO_PREVIEW, studioUrl: STUDIO_URL });
  assert.deepEqual(JSON.parse(confirmed.calls[0].init.body), { projectId: "proj-1", breakdownId: "bd-1", confirm: true });
  // `applied` is only ever what the server said, as a yes.
  for (const applied of [undefined, "true", 1, null]) {
    assert.equal((await studioApply(BASE, { projectId: "proj-1", breakdownId: "bd-1", confirm: true }, fakeFetch([reply(200, { applied, preview: "nothing" })]))).applied, false, JSON.stringify(applied));
  }
  await assert.rejects(studioApply(BASE, { projectId: "proj-1", breakdownId: "bd-1" }, fakeFetch([reply(409, { error: "not ready" })])), (err) => err.message === "not ready" && err.status === 409);
});

test("brief 027, what the panel says: the status line, an episode, and the preview laid out as Higgsfield answered it — not interpreted", () => {
  assert.equal(describeStudioStatus({ status: "pending" }, 12.4), "Higgsfield 正在讀全文、整理角色和分集…（pending，已等 12 秒）。這時 Studio 裡還不會出現內容，是正常的。");
  assert.equal(describeStudioStatus({ status: "processing" }), "Higgsfield 正在讀全文、整理角色和分集…（processing，已等 0 秒）。這時 Studio 裡還不會出現內容，是正常的。");
  assert.equal(
    describeStudioStatus(STUDIO_READY, 40),
    "Higgsfield 的分鏡好了：2 個角色、2 集。請看過下面的角色和分集；要採用就按「套用分鏡」，然後在 Studio 開啟——影片的生成和下載都在 Higgsfield 的 Studio 裡進行。",
  );
  assert.equal(describeStudioStatus({ status: "failed", error: "the script is empty" }), "Higgsfield 的分鏡失敗了：the script is empty。可以修改文字後重新交給 Higgsfield Studio（會建立新的專案）。");
  assert.equal(describeStudioStatus({ status: "failed" }), "Higgsfield 的分鏡失敗了：Higgsfield 沒有說明原因。可以修改文字後重新交給 Higgsfield Studio（會建立新的專案）。");
  assert.equal(describeStudioEpisode({ key: "ep-1", ordinal: 1, title: "風起" }), "1. 風起");
  assert.equal(describeStudioEpisode({ key: "ep-2", ordinal: 2, title: "" }), "2. ep-2");

  // A list is its length and the names in it; a value is itself; what is nested is indented. No field is singled out or renamed.
  assert.equal(describeStudioPreview(STUDIO_PREVIEW), ["apply_preview：", "　characters：2 項（林、Mei）", "　episodes：1 項（風起）", "　scenes：12"].join("\n"));
  assert.equal(describeStudioPreview({ will_create: ["A", "B"], cost: { credits: 40, currency: "credits" }, ok: true, note: "  two\nlines  " }), ["will_create：2 項（A、B）", "cost：", "　credits：40", "　currency：credits", "ok：true", "note：two lines"].join("\n"));
  // More names than fit are counted, not listed; a long value is cut; a long answer is cut and says so.
  assert.equal(describeStudioPreview({ shots: Array.from({ length: 30 }, (_, n) => ({ title: `shot ${n + 1}` })) }), "shots：30 項（shot 1、shot 2、shot 3、shot 4、shot 5、shot 6、shot 7、shot 8…）");
  assert.equal(describeStudioPreview({ text: "x".repeat(500) }), `text：${"x".repeat(120)}…`);
  const many = describeStudioPreview(Object.fromEntries(Array.from({ length: 60 }, (_, n) => [`k${n}`, n]))).split("\n");
  assert.equal(many.length, 41);
  assert.equal(many.at(-1), "…（其餘省略）");
  // Nothing to show is said, not left blank.
  for (const empty of [{}, undefined, null, "a string", [], { a: null, b: undefined }]) {
    assert.equal(describeStudioPreview(empty), "Higgsfield 沒有列出套用後會建立的內容。", JSON.stringify(empty));
  }
  assert.equal(STUDIO_POLL_MS, 3000);
  assert.equal(STUDIO_WAIT_MS, 60 * 60 * 1000);
});

test("brief 027, the panel opens: it asks the server whether it is there and nothing else — what the panels before it left in storage is not read, not shown and not sent, and the keys among it are deleted", async (t) => {
  const account = { authenticated: true };
  // An install that used every panel before this one: a credential, the engine and the LLM of the storyboard, a plan with a batch, a single clip.
  const stored = {
    serverUrl: "http://127.0.0.1:9000",
    mainText: "第一章\n\n夜色很深。",
    higgsfieldKey: HF_CREDENTIAL,
    higgsfieldModel: "kling-3.0",
    useCharacter: "1",
    splitEngine: "local",
    llmBaseUrl: "http://127.0.0.1:11434/v1",
    llmModel: "qwen2.5:7b-instruct",
    resolution: "1080p",
    quickSingle: "1",
    notes: "ink-wash",
    chapterDraft: { scenes: [{ title: "One", prompt: "a scene", id: "s1" }], batchId: "batch-1", base: BASE },
    singleJob: { id: "job-1", base: BASE, started: 1 },
    // And what versions before brief 018 kept: the key pika and fal shared, a cloud LLM's key, a provider.
    apiKey: KEY,
    llmApiKey: "sk-llm-test-not-a-real-key",
    provider: "comfy",
  };
  const popup = await openPanel("studio-open", stored, studioServer(account));
  t.after(popup.close);
  const { $ } = popup;

  // One request: is the server there. Not the batch, not the clip, not the login, not a model list.
  assert.deepEqual(popup.requests.map(({ method, path }) => `${method} ${path}`), ["GET /health"]);
  assert.deepEqual(legacyAsks(popup), []);
  // The two things this panel keeps came back; the main view is what shows.
  assert.equal($("serverUrl").value, "http://127.0.0.1:9000");
  assert.equal($("mainText").value, "第一章\n\n夜色很深。");
  assert.equal($("textCount").textContent, "10 字");
  assert.equal($("mainView").hidden, false);
  assert.equal($("settingsView").hidden, true);
  assert.equal($("makeVideo").disabled, false);
  for (const id of ["studioCast", "studioPlan", "studioActions", "openStudio", "applyStudio", "studioPreview"]) {
    assert.equal($(id).hidden, true, id);
  }
  assert.equal($("studioStatus").textContent, "");
  // The keys are gone from storage: the three in plain text — this panel has no field to show or clear one — and the retired
  // provider with them. Everything else is as it was (unread), and nothing was added.
  const { higgsfieldKey, apiKey, llmApiKey, provider, ...rest } = stored;
  assert.deepEqual([higgsfieldKey, apiKey, llmApiKey, provider], [HF_CREDENTIAL, KEY, "sk-llm-test-not-a-real-key", "comfy"]);
  assert.deepEqual(popup.storage, rest);
  assert.equal(JSON.stringify(popup.storage).includes("SECRET") || JSON.stringify(popup.storage).includes("sk-"), false);
  // No key is on any element of the page, and none went out with a request.
  for (const id of PANEL_IDS) {
    assert.equal(/SECRET|sk-/.test(String($(id).value ?? "") + $(id).textContent), false, id);
  }
  assert.equal(/SECRET|sk-/.test(JSON.stringify(popup.requests)), false);

  // The settings: the address and the login — opening them asks about the login, and about nothing of the login's tools.
  await $("openSettings").fire("click");
  await popup.settle();
  assert.equal($("settingsView").hidden, false);
  assert.equal($("accountStatus").textContent, "已登入");
  assert.equal($("accountLogin").hidden, true);
  assert.equal($("accountLogout").hidden, false);
  assert.deepEqual(popup.requests.map(({ method, path }) => `${method} ${path}`), ["GET /health", "GET /auth/status"]);
  // 登出 goes to the server; the panel is then logged out.
  await $("accountLogout").fire("click");
  await popup.settle();
  assert.equal($("accountStatus").textContent, "尚未登入");
  assert.deepEqual(paths(popup, "/auth"), ["GET /auth/status", "POST /auth/logout", "GET /auth/status"]);
  await $("closeSettings").fire("click");
  await popup.settle();
  assert.equal($("mainView").hidden, false);
  assert.deepEqual(legacyAsks(popup), []);
  assert.deepEqual(strayRequests(popup), []);
});

test("brief 027, 製作影片: the whole text is posted to /studio/start, the breakdown is polled until it is ready, and its characters and episodes are shown — /split, /split-lazy and the WebGPU host are never asked", async (t) => {
  const timers = handTimers();
  const account = { authenticated: true };
  const state = {};
  // Longer than the 100 000 characters a scene plan of before could take: Studio takes it whole.
  const text = `\n  第一章　風起\n\n${"夜色很深，風從河面上吹過來。".repeat(9000)}\n\n「你來了。」林說。\n`;
  assert.ok(text.length > 100000 && text.length < STUDIO_MAX_CHARS);
  const popup = await openPanel("studio-make", {}, studioServer(account, state), timers.globals);
  t.after(popup.close);
  const { $ } = popup;
  const said = textsOf($("studioStatus"));
  $("mainText").value = text;
  await $("mainText").fire("input");
  assert.equal($("textCount").textContent, `${text.length} 字`, "not over a limit: Studio's is 500000");
  // The draft of ① is saved a moment after the last keystroke, as it always was.
  await timers.fire();
  assert.equal(popup.storage.mainText === text, true);

  await $("makeVideo").fire("click");
  await popup.settle();
  // In order: is there a login; the hand-over; the first look at the breakdown.
  assert.deepEqual(popup.requests.map(({ method, path }) => `${method} ${path}`), ["GET /health", "GET /auth/status", "POST /studio/start", "GET /studio/status"]);
  const start = popup.requests[2];
  // The whole text, exactly as it stands in ① — and the first line as the project's name. Nothing else: no plan, no characters of our guessing, no prompt suffix.
  assert.deepEqual(Object.keys(start.body), ["text", "name"]);
  assert.equal(start.body.text === text, true, "all of it, unchanged");
  assert.equal(start.body.name, "第一章 風起");
  assert.equal(popup.requests[3].search, "?project=proj-1");
  assert.deepEqual(said.slice(0, 2), ["交給 Higgsfield Studio 中…（建立專案、寫入全文、開始分鏡）", "Higgsfield 正在讀全文、整理角色和分集…（pending，已等 0 秒）。這時 Studio 裡還不會出現內容，是正常的。"]);
  // While Higgsfield works the project can already be opened; there is nothing to review or apply yet, and the button is free again.
  assert.equal($("studioActions").hidden, false);
  assert.equal($("openStudio").hidden, false);
  assert.equal($("applyStudio").hidden, true);
  assert.equal($("restartBreakdown").hidden, false, "a working breakdown can be superseded without re-uploading");
  assert.equal($("studioCast").hidden, true);
  assert.equal($("makeVideo").disabled, false);

  // 3 s later it is asked again; still being made.
  assert.equal([...timers.pending.values()].at(-1).ms, STUDIO_POLL_MS);
  state.status = { status: "processing", characters: [], episodes: [], breakdownId: "bd-1" };
  await timers.fire();
  await popup.settle();
  assert.equal($("studioStatus").textContent, "Higgsfield 正在讀全文、整理角色和分集…（processing，已等 0 秒）。這時 Studio 裡還不會出現內容，是正常的。");
  assert.equal($("applyStudio").hidden, true);

  // Ready: the status says what to do, the two lists are Higgsfield's own words, and 套用分鏡 is there.
  state.status = STUDIO_READY;
  await timers.fire();
  await popup.settle();
  assert.equal($("studioStatus").textContent, describeStudioStatus(STUDIO_READY));
  assert.equal($("studioCast").hidden, false);
  assert.deepEqual($("studioCharacters").children.map((row) => row.children.map((cell) => cell.textContent)), [["林", "三十多歲的瘦高男子，灰色羊毛大衣。"], ["Mei"]]);
  assert.equal($("studioPlan").hidden, false);
  assert.deepEqual($("studioEpisodes").children.map((row) => row.children.map((cell) => cell.textContent)), [["1. 風起"], ["2. ep-2"]]);
  assert.equal($("applyStudio").hidden, false);
  assert.equal($("studioPreview").hidden, true, "nothing to confirm until 套用分鏡 was pressed");
  // The asking stops: no timer is left, and nothing was applied.
  assert.equal(timers.pending.size, 0);
  assert.deepEqual(paths(popup, "/studio"), ["POST /studio/start", "GET /studio/status", "GET /studio/status", "GET /studio/status"]);

  // 在 Studio 開啟: the project's address, in a tab.
  await $("openStudio").fire("click");
  assert.deepEqual(popup.tabs, [{ url: STUDIO_URL }]);

  // What is kept of the project: its ids and its address — the text is in ①'s own draft and nowhere else, and there is nothing of a plan.
  assert.deepEqual(popup.storage.studioProject, { projectId: "proj-1", base: BASE, breakdownId: "bd-1", studioUrl: STUDIO_URL });
  assert.equal(JSON.stringify(popup.storage.studioProject).includes("夜色"), false);
  assert.deepEqual(Object.keys(popup.storage).sort(), ["mainText", "studioProject"]);

  // Through all of it: no scene plan was asked of anyone — not the server's LLM, not the mechanical cut, not the model in the browser — and nothing was generated here.
  assert.deepEqual(legacyAsks(popup), []);
  assert.deepEqual(strayRequests(popup), []);
  assert.equal(popup.requests.some(({ path }) => path === "/split" || path === "/split-lazy"), false);
  assert.deepEqual([popup.browser.asked.length, popup.browser.documents.length, popup.browser.contexts.length], [0, 0, 0]);
});

test("brief 027, 重新分析 supersedes a stuck breakdown without re-uploading the text", async (t) => {
  const timers = handTimers();
  const account = { authenticated: true };
  const state = { status: { status: "in_progress", characters: [], episodes: [], breakdownId: "bd-1" } };
  const popup = await openPanel(
    "studio-restart",
    { studioProject: { projectId: "proj-1", base: BASE, breakdownId: "bd-1", studioUrl: STUDIO_URL } },
    studioServer(account, state),
    timers.globals,
  );
  t.after(popup.close);
  const { $ } = popup;
  await popup.settle();
  assert.equal($("restartBreakdown").hidden, false);
  assert.equal($("applyStudio").hidden, true);

  const said = textsOf($("studioStatus"));
  await $("restartBreakdown").fire("click");
  await popup.settle();
  assert.deepEqual(paths(popup, "/studio"), ["GET /studio/status", "POST /studio/restart", "GET /studio/status"]);
  assert.deepEqual(popup.requests.find(({ path }) => path === "/studio/restart").body, {}, "no fields: the server reuses the script it holds");
  assert.equal(popup.requests.filter(({ path }) => path === "/studio/status").at(-1).search, "?project=proj-1", "the same project id is kept after the retry");
  assert.equal(said.includes("重新分析中…（不重抓文字、不重新上傳）"), true);
  assert.deepEqual(popup.storage.studioProject, { projectId: "proj-1", base: BASE, breakdownId: "bd-9", studioUrl: STUDIO_URL });
  assert.deepEqual(strayRequests(popup), []);
});

test("brief 027, after a server restart the panel re-registers its saved project and keeps watching it", async (t) => {
  const timers = handTimers();
  const account = { authenticated: true };
  const state = {};
  let polls = 0;
  state.poll = () => (++polls === 1 ? [404, { error: "unknown Studio project" }] : [200, state.status ?? { status: "pending", characters: [], episodes: [], breakdownId: "bd-1" }]);
  const popup = await openPanel(
    "studio-adopt",
    { studioProject: { projectId: "proj-1", base: BASE, breakdownId: "bd-1", studioUrl: STUDIO_URL } },
    studioServer(account, state),
    timers.globals,
  );
  t.after(popup.close);
  const said = textsOf(popup.$("studioStatus"));
  await popup.settle();
  assert.deepEqual(paths(popup, "/studio"), ["GET /studio/status", "POST /studio/adopt", "GET /studio/status"]);
  const adoptRequest = popup.requests.find(({ path }) => path === "/studio/adopt");
  assert.deepEqual(Object.keys(adoptRequest.body).sort(), ["projectId", "studioUrl"]);
  assert.equal(adoptRequest.body.projectId, "proj-1");
  assert.equal(adoptRequest.body.studioUrl, STUDIO_URL);
  assert.equal(popup.$("studioCast").hidden, false, "the adopted project's characters are shown");
  assert.equal(popup.$("applyStudio").hidden, false, "and it can be applied again");
  assert.deepEqual(popup.storage.studioProject, { projectId: "proj-1", base: BASE, breakdownId: "bd-1", studioUrl: STUDIO_URL });
  assert.deepEqual(strayRequests(popup), []);
});

test("brief 027, 其他專案 lists the account's Studio projects and loads the chosen one through adopt", async (t) => {
  const timers = handTimers();
  const account = { authenticated: true };
  const state = { status: { status: "pending", characters: [], episodes: [], breakdownId: "bd-1" } };
  const popup = await openPanel("studio-picker", {}, studioServer(account, state), timers.globals);
  t.after(popup.close);
  const { $ } = popup;
  await popup.settle();
  assert.equal($("projectPicker").hidden, true);

  await $("switchProject").fire("click");
  await popup.settle();
  assert.equal($("projectPicker").hidden, false);
  assert.deepEqual($("projectSelect").children.map((option) => [option.value, option.textContent]), [
    ["proj-1", "Shelly and Samantha"], ["proj-2", "Other chapter"],
  ]);
  assert.deepEqual(paths(popup, "/studio/projects"), ["GET /studio/projects"]);

  $("projectSelect").value = "proj-2";
  await $("loadProject").fire("click");
  await popup.settle();
  const adopt = popup.requests.find(({ path }) => path === "/studio/adopt");
  assert.equal(adopt.body.projectId, "proj-2");
  assert.equal(adopt.body.studioUrl, "https://higgsfield.ai/studio/project/proj-2");
  assert.equal(popup.storage.studioProject.projectId, "proj-2");
  assert.equal(popup.storage.studioProject.studioUrl, "https://higgsfield.ai/studio/project/proj-2");
  assert.equal($("projectPicker").hidden, true);
  assert.equal($("studioCast").hidden, false, "the loaded project's characters are now shown");
  assert.deepEqual(strayRequests(popup), []);
});

test("brief 027, 製作影片 sends nothing it should: no text, too much text, or no login — the settings open on the login instead", async (t) => {
  const account = { authenticated: false };
  const popup = await openPanel("studio-refuse", {}, studioServer(account), handTimers().globals);
  t.after(popup.close);
  const { $ } = popup;

  await $("makeVideo").fire("click");
  assert.equal($("studioStatus").textContent, "錯誤：請先抓取或貼上文字");
  $("mainText").value = "x".repeat(STUDIO_MAX_CHARS + 1);
  await $("mainText").fire("input");
  assert.equal($("textCount").textContent, "500001 字（超過上限 500000 字）");
  await $("makeVideo").fire("click");
  assert.equal($("studioStatus").textContent, "錯誤：文字有 500001 字，超過 Higgsfield Studio 的上限 500000 字");
  assert.deepEqual(popup.requests.map(({ path }) => path), ["/health"], "neither reached the server");

  // A text, but no login: the settings open on 用 Higgsfield 登入 and say why. Nothing is handed over.
  $("mainText").value = "第一章\n\n夜色很深。";
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.equal($("settingsView").hidden, false);
  assert.equal($("settingsNotice").textContent, STUDIO_NEEDS_LOGIN);
  assert.equal($("settingsNotice").hidden, false);
  assert.equal(paths(popup, "/studio").length, 0);
  assert.equal($("makeVideo").disabled, false);

  // Logged in now: the same press goes through.
  account.authenticated = true;
  await $("closeSettings").fire("click");
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.deepEqual(paths(popup, "/studio"), ["POST /studio/start", "GET /studio/status"]);
  assert.deepEqual(legacyAsks(popup), []);
});

test("brief 027, 套用分鏡 only looks; 確認套用 is the one press that applies — and it is not there until the preview was shown", async (t) => {
  const timers = handTimers();
  const account = { authenticated: true };
  const state = { status: STUDIO_READY };
  const popup = await openPanel("studio-apply", { mainText: "第一章\n\n夜色很深。" }, studioServer(account, state), timers.globals);
  t.after(popup.close);
  const { $ } = popup;
  const applies = () => popup.requests.filter(({ path }) => path === "/studio/apply").map(({ body }) => body);

  // Before there is a breakdown, and before 套用分鏡 was pressed, 確認套用 does nothing at all.
  await $("confirmApply").fire("click");
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.equal($("applyStudio").hidden, false);
  await $("confirmApply").fire("click");
  await popup.settle();
  assert.deepEqual(applies(), [], "no preview was shown: nothing to confirm");

  // 套用分鏡: one request without `confirm` — the server reads the preview and applies nothing.
  await $("applyStudio").fire("click");
  await popup.settle();
  assert.deepEqual(applies(), [{ projectId: "proj-1", breakdownId: "bd-1" }]);
  assert.equal($("studioPreview").hidden, false);
  assert.equal($("studioPreviewText").textContent, describeStudioPreview(STUDIO_PREVIEW));
  assert.equal($("applyStatus").textContent, "還沒有套用：請看過上面的內容，確定後按「確認套用」。");
  // Pressed again, it looks again — still nothing applied.
  await $("applyStudio").fire("click");
  await popup.settle();
  assert.deepEqual(applies().map((body) => body.confirm), [undefined, undefined]);

  // 確認套用: the one request that says confirm: true, for the same project and breakdown.
  await $("confirmApply").fire("click");
  await popup.settle();
  assert.deepEqual(applies().at(-1), { projectId: "proj-1", breakdownId: "bd-1", confirm: true });
  assert.equal(applies().filter((body) => body.confirm === true).length, 1);
  assert.equal($("applyStatus").textContent, "已套用分鏡。接下來請按「在 Studio 開啟」：影片的生成和下載都在 Higgsfield 的 Studio 裡進行。");
  assert.equal($("studioPreview").hidden, true, "applied: nothing is left to confirm");
  // A second press of 確認套用 does not apply a second time.
  await $("confirmApply").fire("click");
  await popup.settle();
  assert.equal(applies().filter((body) => body.confirm === true).length, 1);

  // The server refuses: said in the apply line, and nothing claims to be applied.
  state.apply = () => [409, { error: "this breakdown is not one GET /studio/status has reported as ready for the project: nothing was previewed or applied" }];
  await $("applyStudio").fire("click");
  await popup.settle();
  assert.equal($("applyStatus").textContent, "錯誤：this breakdown is not one GET /studio/status has reported as ready for the project: nothing was previewed or applied");
  // A server that answers a confirmed request without saying it applied is not taken at its word.
  state.apply = () => [200, { applied: false, preview: STUDIO_PREVIEW }];
  await $("applyStudio").fire("click");
  await popup.settle();
  await $("confirmApply").fire("click");
  await popup.settle();
  assert.equal($("applyStatus").textContent, "錯誤：server 沒有回報已套用");
  // Nothing was generated, quoted or bought anywhere in this.
  assert.deepEqual(legacyAsks(popup), []);
  assert.deepEqual([...new Set(popup.requests.map(({ path }) => path))], ["/health", "/auth/status", "/studio/start", "/studio/status", "/studio/apply"]);
});

test("brief 027, a breakdown that fails, a start the server refuses, and an address that may not be opened: each is said, and nothing is offered that cannot be done", async (t) => {
  const timers = handTimers();
  const account = { authenticated: true };
  const state = { status: { status: "failed", characters: [], episodes: [], breakdownId: "bd-1", error: "the script has no dialogue" }, studioUrl: "http://higgsfield.example/studio/proj-1" };
  const popup = await openPanel("studio-fail", { mainText: "第一章" }, studioServer(account, state), timers.globals);
  t.after(popup.close);
  const { $ } = popup;

  await $("makeVideo").fire("click");
  await popup.settle();
  assert.equal($("studioStatus").textContent, "Higgsfield 的分鏡失敗了：the script has no dialogue。可以修改文字後重新交給 Higgsfield Studio（會建立新的專案）。");
  assert.equal($("applyStudio").hidden, true, "a failed breakdown is not one to apply");
  // The address the server gave is plain http: it is not opened, and there is no button for it.
  assert.equal($("openStudio").hidden, true);
  assert.equal($("studioActions").hidden, true);
  await $("openStudio").fire("click");
  assert.deepEqual(popup.tabs, []);
  assert.equal(popup.storage.studioProject.studioUrl, "");
  assert.equal(timers.pending.size, 0, "failed is an end: the asking stops");

  // The server refuses the hand-over: its reason, in red — and the project of before stays what is on record.
  state.start = () => [502, { error: "the selected workspace could not be read: higgsfield-mcp: no workspace is selected in the Higgsfield account" }];
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.equal($("studioStatus").textContent, "錯誤：the selected workspace could not be read: higgsfield-mcp: no workspace is selected in the Higgsfield account");
  assert.equal(popup.storage.studioProject.projectId, "proj-1");
  assert.equal($("makeVideo").disabled, false);
  // A server from before brief 027 has no such route: said as what it is.
  state.start = () => [404, { error: "not found" }];
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.equal($("studioStatus").textContent, "錯誤：not found");
  assert.deepEqual(legacyAsks(popup), []);
});

test("brief 027, the panel reopened: the last project is looked at again — and a project the server no longer holds is said to be gone, with its address in Studio still there", async (t) => {
  const timers = handTimers();
  const account = { authenticated: true };
  const state = {};
  const stored = { mainText: "第一章", studioProject: { projectId: "proj-1", base: BASE, breakdownId: "bd-1", studioUrl: STUDIO_URL } };
  const popup = await openPanel("studio-resume", stored, studioServer(account, state), timers.globals);
  t.after(popup.close);
  const { $ } = popup;

  // On opening: is the server there, and how the breakdown stands. Nothing is handed over again.
  assert.deepEqual(popup.requests.map(({ method, path }) => `${method} ${path}`).sort(), ["GET /health", "GET /studio/status"]);
  assert.equal(popup.requests.find(({ path }) => path === "/studio/status").search, "?project=proj-1");
  assert.equal($("studioStatus").textContent, "Higgsfield 正在讀全文、整理角色和分集…（pending，已等 0 秒）。這時 Studio 裡還不會出現內容，是正常的。");
  assert.equal($("openStudio").hidden, false);
  state.status = STUDIO_READY;
  await timers.fire();
  await popup.settle();
  assert.equal($("applyStudio").hidden, false);
  assert.equal($("studioCharacters").children.length, 2);
  popup.close();

  // The server was restarted, or the login changed: it does not know the project any more.
  const goneState = { poll: () => [404, { error: "unknown Studio project" }], adoptStatus: 404 };
  const gone = await openPanel("studio-gone", stored, studioServer(account, goneState), handTimers().globals);
  t.after(gone.close);
  assert.equal(gone.$("studioStatus").textContent.includes(STUDIO_GONE), true);
  assert.equal(gone.$("applyStudio").hidden, true, "nothing the server does not hold can be applied");
  assert.equal(gone.$("studioCast").hidden, true);
  assert.equal(gone.$("openStudio").hidden, false, "the project itself is still at Higgsfield");
  await gone.$("openStudio").fire("click");
  assert.deepEqual(gone.tabs, [{ url: STUDIO_URL }]);
  assert.equal(paths(gone, "/studio").length, 2, "one status check, one failed re-registration — not a loop");

  // Logged out on the server: said as that, and the asking stops.
  const out = await openPanel("studio-loggedout", stored, studioServer(account, { poll: () => [401, { error: "請先登入 Higgsfield" }] }), handTimers().globals);
  t.after(out.close);
  assert.equal(out.$("studioStatus").textContent, "錯誤：請先登入 Higgsfield");
  assert.equal(paths(out, "/studio").length, 1);

  // What was stored for a project is ids and an https address: anything else is not brought back.
  for (const bad of [{ projectId: "", base: BASE }, { projectId: 7, base: BASE }, { base: BASE }, "proj-1", null]) {
    const none = await openPanel(`studio-bad-${JSON.stringify(bad).length}`, { studioProject: bad }, studioServer(account), handTimers().globals);
    assert.deepEqual(none.requests.map(({ path }) => path), ["/health"], JSON.stringify(bad));
    none.close();
  }
  const unsafe = await openPanel("studio-unsafe", { studioProject: { projectId: "proj-1", base: BASE, studioUrl: "javascript:alert(1)" } }, studioServer(account, { status: STUDIO_READY }), handTimers().globals);
  t.after(unsafe.close);
  assert.equal(unsafe.$("openStudio").hidden, true);
  await unsafe.$("openStudio").fire("click");
  assert.deepEqual(unsafe.tabs, []);
});

test("brief 027, another text handed over while the first is still being read: the panel follows the new project, and the old one's answers change nothing", async (t) => {
  const timers = handTimers();
  const account = { authenticated: true };
  const state = {};
  const popup = await openPanel("studio-again", { mainText: "第一章" }, studioServer(account, state), timers.globals);
  t.after(popup.close);
  const { $ } = popup;

  await $("makeVideo").fire("click");
  await popup.settle();
  assert.equal(popup.storage.studioProject.projectId, "proj-1");
  $("mainText").value = "第二章";
  await $("makeVideo").fire("click");
  await popup.settle();
  // A new project, with a key and a name of its own on the server's side; the panel now keeps this one.
  assert.equal(popup.storage.studioProject.projectId, "proj-2");
  assert.deepEqual(popup.requests.filter(({ path }) => path === "/studio/start").map(({ body }) => body), [{ text: "第一章", name: "第一章" }, { text: "第二章", name: "第二章" }]);
  // Both waits are still on the clock; when the old one wakes it asks once more and lets go — it shows nothing.
  assert.equal(timers.pending.size, 2);
  const [[first, old]] = timers.pending;
  timers.pending.delete(first);
  state.status = STUDIO_READY;
  await old.run();
  await popup.settle();
  assert.equal($("applyStudio").hidden, true, "the answer for the project before is not this project's");
  assert.equal(timers.pending.size, 1);
  await timers.fire();
  await popup.settle();
  assert.equal($("applyStudio").hidden, false);
  assert.equal(popup.requests.filter(({ path }) => path === "/studio/status").at(-1).search, "?project=proj-2");
});

test("brief 027, ① is as it was: the Studio panel grabs the page beside it, and keeps the text — and the server's address — in storage", async (t) => {
  const scripting = { executeScript: async () => [{ result: "第一章　夜色很深。" }] };
  const permissions = { request: async () => true };
  const popup = await openPanel("studio-grab", {}, studioServer({ authenticated: false }), {}, { scripting, permissions, activeTab: { id: 7, url: "https://novel.example/book/1/ch/3" } });
  t.after(popup.close);
  const { $ } = popup;
  await $("grabFull").fire("click");
  assert.equal($("mainText").value, "第一章　夜色很深。");
  assert.equal($("grabStatus").textContent, "已抓取 9 字");
  assert.equal($("textCount").textContent, "9 字");
  assert.equal(popup.storage.mainText, "第一章　夜色很深。");
  // The address of the server is the one other thing it keeps; a server on another machine is said, without a word of a credential.
  $("serverUrl").value = "http://192.168.1.20:8787";
  await $("serverUrl").fire("input");
  assert.equal(popup.storage.serverUrl, "http://192.168.1.20:8787");
  assert.equal($("serverHost").hidden, false);
  assert.equal($("serverHost").textContent, "Server：192.168.1.20:8787 — 文字會送到這台主機；Higgsfield 登入只支援和瀏覽器同一台機器上的 server");
  assert.deepEqual(Object.keys(popup.storage).sort(), ["mainText", "serverUrl"]);
  assert.deepEqual(legacyAsks(popup), []);
});

// ---- Brief 028: 一鍵產出影片 — one press from the text to clips that play in the panel ---------------
//
// The server is a stand-in, as everywhere in this file: what it answers for `/studio/render` is the
// shape the real route answers (apps/server/test/studio.test.ts); nothing here reaches Higgsfield.

import {
  MAX_POLL_ERRORS,
  ONE_CLICK_GONE,
  ONE_CLICK_NEEDS_LOGIN,
  ONE_CLICK_STAGES,
  describeClip,
  describeClipCounts,
  describeOneClickFailure,
  describeOneClickResult,
  describeOneClickStage,
  studioRender,
  studioRenderStatus,
} from "../api.js";

const CLIP_URL = "https://cdn.higgsfield.example/clips/job-1.mp4?sig=abc";
const queuedClip = (index, title, more = {}) => ({ index, jobId: `job-${index + 1}`, status: "queued", episode: index + 1, title, promptSource: "title", ...more });
function renderOf(clips, more = {}) {
  return { projectId: "proj-1", breakdownId: "bd-1", status: "running", clips, episodes: clips.length, skipped: 0, episodeFields: ["key", "ordinal", "title"], applied: { applied: true, episodes: 2, elements: 3 }, ...more };
}
const RENDER_QUEUED = renderOf([queuedClip(0, "風起"), queuedClip(1, "")]);
const CHAPTER_TEXT = "\n  第一章　風起\n\n夜色很深，風從河面上吹過來。\n\n「你來了。」林說。\n";
/** The rows of the clips: the children of #oneClickClips — or, once the clips' film is shown (brief 030), of the fold the same rows were put under. */
const clipRowElements = (popup) => {
  const box = popup.$("oneClickClips").children;
  return box[0]?.tagName === "DETAILS" ? box[0].children.slice(1) : box;
};
/** What the rows of #oneClickClips show: per clip, the text of each part — and for a player or a link, where it points. */
const clipRows = (popup) => clipRowElements(popup).map((row) => row.children.map((part) => (part.tagName === "DIV" ? part.textContent : `${part.tagName} ${part.src ?? part.href}`)));
/** The merged film of the stand-in server (brief 030): a few bytes — what matters here is where they go, not what they play. */
const FILM = new TextEncoder().encode("<merged film>");
/** The line of a finished press with what a merge that worked says under it. */
const mergedLine = (line, clips = 2) => `${line}\n${describeStitchDone({ clips, bytes: FILM.byteLength })}`;
const studioPaths = (popup) => paths(popup, "/studio");

test("brief 028, the one-click client: studioRender posts the project and its breakdown and nothing else; a clip's address is kept only when it is a plain https one; the lines say the stage, the time and the counts", async () => {
  const seen = [];
  const answering = (status, body) => async (url, init = {}) => {
    seen.push({ url, method: init.method ?? "GET", body: init.body === undefined ? undefined : JSON.parse(init.body) });
    return reply(status, body);
  };
  const answer = renderOf([
    queuedClip(0, " 風起 ", { status: "succeeded", url: CLIP_URL, promptSource: "episode" }),
    queuedClip(1, "夜雨", { status: "running" }),
    queuedClip(2, "三", { status: "failed", error: "nsfw" }),
    // What may never reach the page: an address that is not plain https — whatever the server calls the clip.
    queuedClip(3, "四", { status: "succeeded", url: "http://cdn.higgsfield.example/4.mp4" }),
    queuedClip(4, "五", { status: "succeeded", url: "javascript:alert(1)" }),
    queuedClip(5, "六", { status: "succeeded", url: "https://user:pw@cdn.higgsfield.example/6.mp4" }),
    queuedClip(6, "七", { status: "succeeded" }),
    // An address on a clip that is not done is not one to show either; a status no one knows is a failure, not a wait without end.
    queuedClip(7, "八", { status: "running", url: CLIP_URL }),
    queuedClip(8, "九", { status: "exploded", url: CLIP_URL, promptSource: "our-own" }),
    "not a clip",
  ], { skipped: 3, episodes: 12 });
  const render = await studioRender(`${BASE}/`, { projectId: "proj-1", breakdownId: "bd-1", prompt: "ours", model: "x", scenes: [1] }, answering(201, answer));
  assert.deepEqual(seen, [{ url: `${BASE}/studio/render`, method: "POST", body: { projectId: "proj-1", breakdownId: "bd-1" } }]);
  assert.deepEqual(render.clips.map((clip) => [clip.index, clip.status, clip.url, clip.title, clip.promptSource]), [
    [0, "succeeded", CLIP_URL, "風起", "episode"],
    [1, "running", "", "夜雨", "title"],
    [2, "failed", "", "三", "title"],
    [3, "failed", "", "四", "title"],
    [4, "failed", "", "五", "title"],
    [5, "failed", "", "六", "title"],
    [6, "failed", "", "七", "title"],
    [7, "running", "", "八", "title"],
    [8, "failed", "", "九", ""],
  ]);
  assert.equal(JSON.stringify(render).includes("javascript:") || JSON.stringify(render).includes("http://") || JSON.stringify(render).includes("user:pw"), false);
  assert.deepEqual([render.status, render.episodes, render.skipped], ["running", 12, 3]);
  // The whole is worked out from the clips: a server that calls it done while a clip runs is not believed, nor one that calls it running when all ended.
  assert.equal((await studioRenderStatus(BASE, "proj 1", answering(200, renderOf([queuedClip(0, "風起", { status: "running" })], { status: "done" })))).status, "running");
  assert.equal(seen.at(-1).url, `${BASE}/studio/render?project=proj%201`);
  assert.equal(seen.at(-1).method, "GET");
  assert.equal((await studioRenderStatus(BASE, "proj-1", answering(200, renderOf([queuedClip(0, "風起", { status: "succeeded", url: CLIP_URL }), queuedClip(1, "", { status: "failed" })])))).status, "done");
  assert.equal((await studioRenderStatus(BASE, "proj-1", answering(200, renderOf([queuedClip(0, "風起", { status: "failed" })])))).status, "failed");
  assert.equal((await studioRenderStatus(BASE, "proj-1", answering(200, renderOf([queuedClip(0, "風起", { status: "succeeded", url: "file:///etc/passwd" })])))).status, "failed");
  // An answer with no clips is not a render that was started; a refusal carries the server's words and status.
  await assert.rejects(studioRender(BASE, { projectId: "proj-1", breakdownId: "bd-1" }, answering(201, { clips: [] })), /^Error: server did not return any clip$/);
  await assert.rejects(studioRenderStatus(BASE, "proj-1", answering(200, {})), /^Error: server did not return the clips$/);
  await assert.rejects(studioRender(BASE, { projectId: "proj-1", breakdownId: "bd-1" }, answering(409, { error: "nothing was generated: no folder" })), (err) => err.message === "nothing was generated: no folder" && err.status === 409);

  // The lines.
  assert.deepEqual(ONE_CLICK_STAGES, ["create", "analyze", "apply", "generate", "done"]);
  assert.equal(describeOneClickStage("create", 0), "1/5 建立專案：把全文交給 Higgsfield…（已經 0 秒）");
  assert.equal(describeOneClickStage("analyze", 185.4, "episode_split"), "2/5 Higgsfield analyzing：Higgsfield 正在讀全文、整理角色和分集（episode_split）…（已經 3 分 05 秒）。這一步通常要幾分鐘。");
  assert.equal(describeOneClickStage("apply", 59.4), "3/5 套用：把 Higgsfield 整理好的分鏡套用到專案…（已經 59 秒）");
  assert.equal(describeOneClickStage("generate", 60, "2 支影片：0 支完成、2 支製作中"), "4/5 generating：Higgsfield 正在產出影片（2 支影片：0 支完成、2 支製作中）…（已經 1 分 00 秒）");
  assert.equal(describeOneClickStage("done", 3600, "2 支影片：2 支完成"), "5/5 完成（2 支影片：2 支完成）（共 60 分 00 秒）");
  assert.equal(describeOneClickStage("nowhere", 3), "");
  for (const [stage, where] of [["create", "1/5 建立專案"], ["analyze", "2/5 Higgsfield analyzing"], ["apply", "3/5 套用"], ["generate", "4/5 generating"]]) {
    assert.equal(describeOneClickFailure(stage, "why"), `${where} 失敗：why`);
  }
  assert.equal(describeOneClickFailure("generate", ""), "4/5 generating 失敗：沒有說明原因");
  assert.equal(describeClipCounts(render), "9 支影片：1 支完成、6 支失敗、2 支製作中；另外 3 集超過一次 9 支的上限，沒有產出");
  assert.equal(describeClipCounts({ clips: [{ status: "succeeded" }] }), "1 支影片：1 支完成");
  // A clip made from a title alone is said to be that: it can only be as specific as its title.
  assert.equal(describeOneClickResult({ clips: [{ status: "succeeded", promptSource: "episode" }, { status: "succeeded", promptSource: "title" }] }), "2 支影片：2 支完成；其中 1 支的 prompt 只有 Higgsfield 給的集名和角色描述（Higgsfield 沒有給這幾集的內容）");
  assert.equal(describeOneClickResult({ clips: [{ status: "succeeded", promptSource: "script" }] }), "1 支影片：1 支完成");
  // Only a clip that was made counts there: one that failed has nothing to be thin about.
  assert.equal(describeOneClickResult({ clips: [{ status: "succeeded", promptSource: "episode" }, { status: "failed", promptSource: "title" }] }), "2 支影片：1 支完成、1 支失敗");
  assert.equal(describeClip({ episode: 1, title: "風起", status: "succeeded" }), "1. 風起 — 完成");
  assert.equal(describeClip({ episode: 2, title: "", status: "failed", error: "nsfw" }), "2. （Higgsfield 沒有給這一集標題） — 失敗：nsfw");
  assert.equal(describeClip({ episode: 3, title: "三", status: "running" }), "3. 三 — 製作中…");
  assert.equal(describeClip({ episode: 4, title: "四", status: "queued" }), "4. 四 — 排隊中…");
});

test("brief 028, 一鍵產出影片: one press — the whole text posted once, the breakdown polled to ready, the apply confirmed once, the clips started once and polled to their end — and they play and link in the panel; 進階 stays folded, and no scene plan is asked of anyone", async (t) => {
  const timers = handTimers();
  const account = { authenticated: true };
  const state = {};
  const popup = await openPanel("oneclick-run", { mainText: CHAPTER_TEXT }, studioServer(account, state), timers.globals);
  t.after(popup.close);
  const { $ } = popup;
  const said = textsOf($("oneClickStatus"));

  // As it opens: the one button, nothing under it, and everything else of ② folded away.
  assert.equal($("oneClick").disabled, false);
  assert.equal($("studioAdvanced").open, false);
  assert.equal($("oneClickClips").hidden, true);
  assert.equal($("oneClickStatus").textContent, "");
  assert.deepEqual(popup.requests.map(({ method, path }) => `${method} ${path}`), ["GET /health"]);

  await $("oneClick").fire("click");
  await popup.settle();
  // Stage 1, then 2: is there a login; the hand-over; the first look at the breakdown.
  assert.deepEqual(popup.requests.map(({ method, path }) => `${method} ${path}`), ["GET /health", "GET /auth/status", "POST /studio/start", "GET /studio/status"]);
  const start = popup.requests[2];
  assert.deepEqual(Object.keys(start.body), ["text", "name"]);
  assert.equal(start.body.text === CHAPTER_TEXT, true, "the whole text, exactly as it stands in ①");
  assert.equal(start.body.name, "第一章 風起");
  assert.deepEqual(said, ["1/5 建立專案：把全文交給 Higgsfield…（已經 0 秒）", describeOneClickStage("analyze", 0), describeOneClickStage("analyze", 0, "pending")]);
  // While it runs the button waits — and so do the buttons of 進階: one press, one chain.
  assert.equal($("oneClick").disabled, true);
  assert.equal($("makeVideo").disabled, true);
  await $("oneClick").fire("click");
  await $("makeVideo").fire("click");
  await $("switchProject").fire("click");
  await popup.settle();
  assert.deepEqual(studioPaths(popup), ["POST /studio/start", "GET /studio/status"], "a press while one is running starts nothing");

  // 3 s later Higgsfield is still reading.
  assert.equal([...timers.pending.values()].at(-1).ms, STUDIO_POLL_MS);
  state.status = { status: "episode_split", characters: [], episodes: [], breakdownId: "bd-1" };
  await timers.fire();
  await popup.settle();
  assert.equal($("oneClickStatus").textContent, describeOneClickStage("analyze", 0, "episode_split"));
  assert.deepEqual(studioPaths(popup).slice(2), ["GET /studio/status"]);

  // Ready: applied at once — this press is the approval — and the clips are started. No further question.
  state.status = STUDIO_READY;
  await timers.fire();
  await popup.settle();
  assert.deepEqual(studioPaths(popup), ["POST /studio/start", "GET /studio/status", "GET /studio/status", "GET /studio/status", "POST /studio/apply", "POST /studio/render"]);
  assert.deepEqual(popup.requests.find(({ path }) => path === "/studio/apply").body, { projectId: "proj-1", breakdownId: "bd-1", confirm: true });
  // The render is asked for by project and breakdown: no prompt, no scene, no model goes out of the panel.
  assert.deepEqual(popup.requests.find(({ path }) => path === "/studio/render").body, { projectId: "proj-1", breakdownId: "bd-1" });
  assert.deepEqual(said.slice(-4), [describeOneClickStage("analyze", 0, "ready"), describeOneClickStage("apply", 0), describeOneClickStage("generate", 0), "4/5 generating：Higgsfield 正在產出影片（2 支影片：0 支完成、2 支製作中）…（已經 0 秒）"]);
  assert.equal($("oneClickClips").hidden, false);
  assert.deepEqual(clipRows(popup), [["1. 風起 — 排隊中…"], ["2. （Higgsfield 沒有給這一集標題） — 排隊中…"]]);
  assert.deepEqual(popup.storage.oneClickRender, { projectId: "proj-1", base: BASE });

  // One clip is done: a player and a link, both on Higgsfield's own https address. The other is still being made.
  state.clips = renderOf([queuedClip(0, "風起", { status: "succeeded", url: CLIP_URL, promptSource: "episode" }), queuedClip(1, "", { status: "running" })]);
  await timers.fire();
  await popup.settle();
  assert.deepEqual(clipRows(popup), [["1. 風起 — 完成", `VIDEO ${CLIP_URL}`, `A ${CLIP_URL}`], ["2. （Higgsfield 沒有給這一集標題） — 製作中…"]]);
  const [firstRow] = $("oneClickClips").children;
  const [, player, link] = firstRow.children;
  assert.deepEqual([player.controls, player.preload, link.target, link.rel, link.textContent], [true, "none", "_blank", "noopener noreferrer", "下載／在新分頁開啟"]);
  assert.equal($("oneClickStatus").textContent, "4/5 generating：Higgsfield 正在產出影片（2 支影片：1 支完成、1 支製作中）…（已經 0 秒）");
  assert.equal(popup.requests.at(-1).search, "?project=proj-1");

  // The other ends — badly: said with its reason. The first clip's player is the same element: it was not rebuilt under the viewer.
  state.clips = renderOf([queuedClip(0, "風起", { status: "succeeded", url: CLIP_URL, promptSource: "episode" }), queuedClip(1, "", { status: "failed", error: "rejected by Higgsfield's content moderation (nsfw)" })]);
  await timers.fire();
  await popup.settle();
  assert.equal($("oneClickClips").children[0], firstRow);
  assert.equal($("oneClickClips").children[0].children[1], player);
  assert.deepEqual(clipRows(popup)[1], ["2. （Higgsfield 沒有給這一集標題） — 失敗：rejected by Higgsfield's content moderation (nsfw)"]);
  assert.equal($("oneClickStatus").textContent, "5/5 完成（2 支影片：1 支完成、1 支失敗）（共 0 秒）");
  assert.equal($("oneClickStatus").classList !== undefined, true);
  // It has ended: nothing is waiting, the button is free again.
  assert.equal(timers.pending.size, 0);
  assert.equal($("oneClick").disabled, false);
  assert.equal($("makeVideo").disabled, false);

  // The whole press, counted: the text went out once, the confirm once, the clips were started once.
  assert.deepEqual(studioPaths(popup), [
    "POST /studio/start", "GET /studio/status", "GET /studio/status", "GET /studio/status", "POST /studio/apply", "POST /studio/render", "GET /studio/render", "GET /studio/render",
  ]);
  assert.equal(popup.requests.filter(({ path }) => path === "/studio/apply").length, 1);
  assert.equal(popup.requests.filter(({ path, body }) => typeof body?.text === "string").length, 1);
  // No jump to Studio: no tab was opened, and 進階 was never unfolded by the panel — though what it holds is there, kept up to date.
  assert.deepEqual(popup.tabs, []);
  assert.equal($("studioAdvanced").open, false);
  assert.equal($("openStudio").hidden, false);
  assert.equal($("studioCharacters").children.length, 2);
  assert.equal($("studioEpisodes").children.length, 2);
  // What is kept: the text's own draft, the project's ids, and which project's clips to look at again — no address of a clip, no prompt.
  assert.deepEqual(Object.keys(popup.storage).sort(), ["mainText", "oneClickRender", "studioProject"]);
  assert.equal(JSON.stringify(popup.storage).includes("cdn.higgsfield"), false);
  // And through all of it: not the server's LLM, not the mechanical cut, not the model in the browser, no batch of our own scenes.
  assert.deepEqual(legacyAsks(popup), []);
  assert.deepEqual(strayRequests(popup), []);
  assert.equal(popup.requests.some(({ path }) => ["/split", "/split-lazy", "/batches", "/generate"].includes(path)), false);
  assert.deepEqual([popup.browser.asked.length, popup.browser.documents.length, popup.browser.contexts.length], [0, 0, 0]);
  assert.deepEqual([...new Set(popup.requests.map(({ path }) => path))], ["/health", "/auth/status", "/studio/start", "/studio/status", "/studio/apply", "/studio/render"]);
});

test("brief 028, 一鍵產出影片 stops where it fails and says in which stage: nothing to send, no login, the hand-over, the breakdown, the apply, the clips — and what did not happen is never claimed", async (t) => {
  const account = { authenticated: false };
  /** A panel with a text in ①, pressed; `state` scripts the server. Resolves once the press has come to rest. */
  const pressed = async (name, state, stored = { mainText: CHAPTER_TEXT }) => {
    const timers = handTimers();
    const popup = await openPanel(`oneclick-${name}`, stored, studioServer(account, state), timers.globals);
    t.after(popup.close);
    await popup.$("oneClick").fire("click");
    await popup.settle();
    return { popup, timers, line: () => popup.$("oneClickStatus").textContent };
  };

  // No text, too much text: said, and nothing reaches the server.
  let run = await pressed("empty", {}, {});
  assert.equal(run.line(), "錯誤：請先抓取或貼上文字");
  run.popup.$("mainText").value = "x".repeat(STUDIO_MAX_CHARS + 1);
  await run.popup.$("oneClick").fire("click");
  assert.equal(run.line(), "錯誤：文字有 500001 字，超過 Higgsfield Studio 的上限 500000 字");
  assert.deepEqual(run.popup.requests.map(({ path }) => path), ["/health"]);
  assert.equal(run.popup.$("oneClick").disabled, false);

  // No login: the settings open on 用 Higgsfield 登入 and say why. Nothing is handed over, and the button is free again.
  run = await pressed("login", {});
  assert.equal(run.popup.$("settingsView").hidden, false);
  assert.equal(run.popup.$("settingsNotice").textContent, ONE_CLICK_NEEDS_LOGIN);
  assert.deepEqual(studioPaths(run.popup), []);
  assert.equal(run.popup.$("oneClick").disabled, false);
  account.authenticated = true;

  // 1 建立專案: the server refuses the hand-over.
  run = await pressed("start", { start: () => [502, { error: "the selected workspace could not be read: no workspace is selected" }] });
  assert.equal(run.line(), "1/5 建立專案 失敗：the selected workspace could not be read: no workspace is selected");
  assert.deepEqual(studioPaths(run.popup), ["POST /studio/start"]);
  assert.equal(run.popup.$("oneClick").disabled, false);
  assert.equal(run.timers.pending.size, 0);

  // 2 Higgsfield analyzing: the breakdown fails; the login ends meanwhile; the server forgets the project.
  run = await pressed("breakdown", { status: { status: "failed", characters: [], episodes: [], breakdownId: "bd-1", error: "the script has no dialogue" } });
  assert.equal(run.line(), "2/5 Higgsfield analyzing 失敗：Higgsfield 的分鏡失敗了：the script has no dialogue。可以修改文字後再按一次（會建立新的專案）");
  assert.deepEqual(studioPaths(run.popup), ["POST /studio/start", "GET /studio/status"], "a breakdown that failed is not applied, and nothing is generated from it");
  run = await pressed("loggedout", { poll: () => [401, { error: "請先登入 Higgsfield" }] });
  assert.equal(run.line(), "2/5 Higgsfield analyzing 失敗：請先登入 Higgsfield");
  run = await pressed("forgotten", { poll: () => [404, { error: "unknown Studio project" }], adoptStatus: 404 });
  assert.equal(run.line(), `2/5 Higgsfield analyzing 失敗：${STUDIO_GONE}`);
  assert.equal(run.popup.requests.some(({ path }) => path === "/studio/apply" || path === "/studio/render"), false);

  // 3 套用: refused — said, not sent again, and no clip is started. And a server that does not say it applied is not taken at its word.
  let state = { status: STUDIO_READY, apply: () => [502, { error: "higgsfield-mcp: update_project_script (apply) was refused: Outcome unknown; the state shows no episodes or elements, so nothing was applied." }] };
  run = await pressed("apply", state);
  assert.equal(run.line(), "3/5 套用 失敗：higgsfield-mcp: update_project_script (apply) was refused: Outcome unknown; the state shows no episodes or elements, so nothing was applied.");
  assert.deepEqual(studioPaths(run.popup), ["POST /studio/start", "GET /studio/status", "POST /studio/apply"]);
  assert.equal(run.popup.$("oneClick").disabled, false);
  run = await pressed("unapplied", { status: STUDIO_READY, apply: () => [200, { applied: false, preview: STUDIO_PREVIEW }] });
  assert.equal(run.line(), "3/5 套用 失敗：server 沒有回報已套用，沒有產出影片");
  assert.equal(run.popup.requests.some(({ path }) => path === "/studio/render"), false);

  // 4 generating: the server starts nothing (no folder, no episode with a title) — its reason; nothing is kept to look at again.
  run = await pressed("render", { status: STUDIO_READY, render: () => [409, { error: "nothing was generated: Higgsfield's breakdown gives none of its 2 episodes a title or a text, and no prompt is made up for one" }] });
  assert.equal(run.line(), "4/5 generating 失敗：nothing was generated: Higgsfield's breakdown gives none of its 2 episodes a title or a text, and no prompt is made up for one");
  assert.equal(run.popup.storage.oneClickRender, undefined);
  assert.equal(run.popup.$("oneClickClips").hidden, true);
  // Every clip is refused (no credits): not "done" — failed, each clip with its reason.
  const refused = renderOf([queuedClip(0, "風起", { jobId: "", status: "failed", error: "not enough credits" }), queuedClip(1, "夜雨", { jobId: "", status: "failed", error: "not enough credits" })], { status: "failed" });
  run = await pressed("refused", { status: STUDIO_READY, clips: refused });
  assert.equal(run.line(), "4/5 generating 失敗：沒有一支影片成功（2 支影片：0 支完成、2 支失敗）。原因列在下面每一支的後面");
  assert.deepEqual(clipRows(run.popup), [["1. 風起 — 失敗：not enough credits"], ["2. 夜雨 — 失敗：not enough credits"]]);
  assert.deepEqual(studioPaths(run.popup).slice(-1), ["POST /studio/render"], "nothing is left to wait for");
  assert.equal(run.timers.pending.size, 0);

  // A clip the server calls done at an address that is not plain https: no player, no link — it is not shown anywhere on the page.
  const bad = ["http://cdn.higgsfield.example/1.mp4", "javascript:alert(1)", "https://user:pw@cdn.higgsfield.example/3.mp4", ""];
  run = await pressed("unsafe", { status: STUDIO_READY, clips: renderOf(bad.map((url, at) => queuedClip(at, `第${at + 1}集`, { status: "succeeded", url })), { status: "done" }) });
  assert.equal(run.line(), "4/5 generating 失敗：沒有一支影片成功（4 支影片：0 支完成、4 支失敗）。原因列在下面每一支的後面");
  for (const row of run.popup.$("oneClickClips").children) {
    assert.deepEqual(row.children.map((part) => part.tagName), ["DIV"], "a line of text, and nothing that points anywhere");
  }
  assert.equal(JSON.stringify(clipRows(run.popup)).includes("cdn.higgsfield") || JSON.stringify(clipRows(run.popup)).includes("javascript"), false);

  // The server forgets the clips while they are being made (a restart, a new login): said as that, and what was kept is dropped.
  state = { status: STUDIO_READY, renderPoll: () => [404, { error: "unknown Studio project" }] };
  run = await pressed("gone", state);
  assert.equal(run.popup.storage.oneClickRender?.projectId, "proj-1");
  await run.timers.fire();
  await run.popup.settle();
  assert.equal(run.line(), `4/5 generating 失敗：${ONE_CLICK_GONE}`);
  assert.equal(run.popup.storage.oneClickRender, undefined);
  assert.equal(run.popup.$("oneClick").disabled, false);
  // It cannot be asked for a moment: asked again, up to five times in a row; one more and it gives up and says so.
  let failures = 0;
  state = { status: STUDIO_READY, renderPoll: () => (failures-- > 0 ? [502, { error: "jobs_wait failed: try later" }] : [200, renderOf([queuedClip(0, "風起", { status: "succeeded", url: CLIP_URL })])]) };
  failures = MAX_POLL_ERRORS;
  run = await pressed("flaky", state);
  for (let n = 0; n <= MAX_POLL_ERRORS; n += 1) {
    await run.timers.fire();
    await run.popup.settle();
  }
  assert.equal(run.line(), "5/5 完成（1 支影片：1 支完成；其中 1 支的 prompt 只有 Higgsfield 給的集名和角色描述（Higgsfield 沒有給這幾集的內容））（共 0 秒）");
  failures = MAX_POLL_ERRORS + 1;
  run = await pressed("down", state);
  for (let n = 0; n <= MAX_POLL_ERRORS; n += 1) {
    await run.timers.fire();
    await run.popup.settle();
  }
  assert.equal(run.line(), "4/5 generating 失敗：jobs_wait failed: try later");
  assert.equal(run.timers.pending.size, 0);
  assert.equal(run.popup.storage.oneClickRender?.projectId, "proj-1", "the clips may well be finished at Higgsfield: the panel can look again when it is reopened");
  // Whatever went wrong, the clips were started at most once per press, and never through a route of before.
  assert.equal(run.popup.requests.filter(({ method, path }) => method === "POST" && path === "/studio/render").length, 1);
  assert.deepEqual(legacyAsks(run.popup), []);
});

test("brief 028, the 60-minute cap: a breakdown that never gets ready stops the press without applying anything, and clips that never end stop the asking — both said, neither claimed done", async (t) => {
  const clock = { now: 1_700_000_000_000 };
  class TestDate extends Date {
    static now() {
      return clock.now;
    }
  }
  const account = { authenticated: true };
  const open = async (name, state) => {
    const timers = handTimers();
    const popup = await openPanel(`oneclick-cap-${name}`, { mainText: CHAPTER_TEXT }, studioServer(account, state), { ...timers.globals, Date: TestDate });
    t.after(popup.close);
    await popup.$("oneClick").fire("click");
    await popup.settle();
    return { popup, timers };
  };
  assert.equal(STUDIO_WAIT_MS, 60 * 60 * 1000);

  // Higgsfield never finishes reading (this happened live): after an hour the press ends. Nothing was applied, nothing generated.
  let { popup, timers } = await open("analysis", {});
  clock.now += 185_000;
  await timers.fire();
  await popup.settle();
  assert.equal(popup.$("oneClickStatus").textContent, describeOneClickStage("analyze", 185, "pending"), "the line says how long the press has taken");
  clock.now += STUDIO_WAIT_MS;
  await timers.fire();
  await popup.settle();
  assert.equal(popup.$("oneClickStatus").textContent, "2/5 Higgsfield analyzing 失敗：Higgsfield 等了 60 分鐘還沒有整理完，面板已停止等待。專案還在 Higgsfield：可以到「進階」重新開啟面板後按「重新分析」，或再按一次重新開始");
  assert.equal(timers.pending.size, 0);
  assert.equal(popup.requests.some(({ path }) => path === "/studio/apply" || path === "/studio/render"), false);
  assert.equal(popup.$("oneClick").disabled, false);

  // The clips never end: after an hour the panel stops asking — and says they are still being made, not that they are done or failed.
  ({ popup, timers } = await open("clips", { status: STUDIO_READY }));
  assert.equal(popup.$("oneClickStatus").textContent, "4/5 generating：Higgsfield 正在產出影片（2 支影片：0 支完成、2 支製作中）…（已經 0 秒）");
  clock.now += STUDIO_WAIT_MS;
  await timers.fire();
  await popup.settle();
  assert.equal(popup.$("oneClickStatus").textContent, "4/5 generating：已經等了 60 分鐘，面板停止自動檢查（2 支影片：0 支完成、2 支製作中）。影片還在 Higgsfield 製作：重新開啟這個面板會再檢查一次。");
  assert.equal(timers.pending.size, 0);
  assert.equal(popup.$("oneClick").disabled, false);
  assert.equal(popup.storage.oneClickRender?.projectId, "proj-1");
});

test("brief 028, the panel reopened while clips were being made: they are looked at again — a read, nothing handed over, applied or generated — and clips the server no longer holds are said to be gone", async (t) => {
  const timers = handTimers();
  const account = { authenticated: true };
  const state = { status: STUDIO_READY, clips: renderOf([queuedClip(0, "風起", { status: "running" }), queuedClip(1, "夜雨")]) };
  const stored = { mainText: CHAPTER_TEXT, studioProject: { projectId: "proj-1", base: BASE, breakdownId: "bd-1", studioUrl: STUDIO_URL }, oneClickRender: { projectId: "proj-1", base: BASE } };
  const popup = await openPanel("oneclick-reopen", stored, studioServer(account, state), timers.globals);
  t.after(popup.close);
  const { $ } = popup;

  assert.deepEqual(popup.requests.map(({ method, path }) => `${method} ${path}`).sort(), ["GET /health", "GET /studio/render", "GET /studio/status"]);
  assert.equal(popup.requests.find(({ path }) => path === "/studio/render").search, "?project=proj-1");
  assert.deepEqual(clipRows(popup), [["1. 風起 — 製作中…"], ["2. 夜雨 — 排隊中…"]]);
  assert.equal($("oneClickStatus").textContent, "4/5 generating：Higgsfield 正在產出影片（2 支影片：0 支完成、2 支製作中）…（已經 0 秒）");
  // Looking is not pressing: the button is free, and nothing but reads went out.
  assert.equal($("oneClick").disabled, false);
  state.clips = renderOf([queuedClip(0, "風起", { status: "succeeded", url: CLIP_URL, promptSource: "episode" }), queuedClip(1, "夜雨", { status: "succeeded", url: `${CLIP_URL}&n=2`, promptSource: "episode" })]);
  await timers.fire();
  await popup.settle();
  assert.deepEqual(clipRows(popup), [["1. 風起 — 完成", `VIDEO ${CLIP_URL}`, `A ${CLIP_URL}`], ["2. 夜雨 — 完成", `VIDEO ${CLIP_URL}&n=2`, `A ${CLIP_URL}&n=2`]]);
  // Brief 030: both clips are done, so their film is asked for — the line of before stays, and what came of the merge is said under it.
  assert.equal($("oneClickStatus").textContent, mergedLine("5/5 完成（2 支影片：2 支完成）（共 0 秒）"));
  assert.equal(timers.pending.size, 0);
  // Brief 030: the one POST of a reopened panel is the merge of clips that exist — it starts no clip (the server's side of that: apps/server/test/studio.test.ts).
  assert.deepEqual(popup.requests.filter(({ method }) => method === "POST").map(({ path, body }) => [path, body]), [["/studio/render/stitch", { projectId: "proj-1", breakdownId: "bd-1" }]], "reopening hands nothing over, applies nothing, starts nothing");
  assert.deepEqual(popup.storage.oneClickRender, { projectId: "proj-1", base: BASE });
  popup.close();

  // The server was restarted, or the login changed: it holds no clips for the project. Said — and not asked again on the next open.
  const gone = await openPanel("oneclick-reopen-gone", stored, studioServer(account, { status: STUDIO_READY, renderPoll: () => [404, { error: "no clips were started for this Studio project on this server" }] }), handTimers().globals);
  t.after(gone.close);
  assert.equal(gone.$("oneClickStatus").textContent, `4/5 generating 失敗：${ONE_CLICK_GONE}`);
  assert.equal(gone.storage.oneClickRender, undefined);
  assert.equal(gone.$("oneClickClips").hidden, true);
  assert.equal(gone.requests.some(({ method }) => method === "POST"), false);
  // What was stored is an id and an address of the server: anything else is not looked at.
  for (const bad of [{ projectId: "", base: BASE }, { projectId: 7, base: BASE }, { projectId: "proj-1" }, "proj-1", null]) {
    const none = await openPanel(`oneclick-bad-${JSON.stringify(bad).length}`, { oneClickRender: bad }, studioServer(account), handTimers().globals);
    assert.deepEqual(none.requests.map(({ path }) => path), ["/health"], JSON.stringify(bad));
    none.close();
  }
  // A new press lets go of the clips that were being looked at: their late answer shows nothing.
  const again = handTimers();
  const next = await openPanel("oneclick-reopen-press", stored, studioServer(account, { clips: state.clips, status: { status: "pending", characters: [], episodes: [], breakdownId: "bd-1" }, renderPoll: () => [200, renderOf([queuedClip(0, "風起", { status: "running" })])] }), again.globals);
  t.after(next.close);
  assert.deepEqual(clipRows(next), [["1. 風起 — 製作中…"]]);
  await next.$("oneClick").fire("click");
  await next.settle();
  assert.equal(next.$("oneClickClips").hidden, true, "the list is the new press's, and it has no clips yet");
  assert.equal(next.storage.oneClickRender, undefined);
  for (const [id, timer] of [...again.pending]) {
    again.pending.delete(id);
    await timer.run();
    await next.settle();
  }
  assert.equal(next.$("oneClickClips").hidden, true);
  assert.equal(next.$("oneClickStatus").textContent.startsWith("2/5 Higgsfield analyzing"), true);
});

// ---- Brief 029: a loaded project — 一鍵產出影片 renders it, and hands no text over ------------------
//
// "Loaded" is what the owner did in 進階: 其他專案… → 載入這個專案. A project the panel merely
// remembers from a press before is not loaded: the next press hands the text over, as in brief 028.

import { ONE_CLICK_ALREADY_APPLIED, ONE_CLICK_RESUMED, describeLoadedNote, describeLoadedProblem, isStudioId, studioAdopt, studioProjects } from "../api.js";
// Brief 030 (its tests are further down; the tests of 028 and 029 above say what a merge adds to their lines).
import {
  STITCH_LINK,
  STITCH_MIN_CLIPS,
  STITCH_NEEDS_FFMPEG,
  STITCH_WORKING,
  describeClipFold,
  describeStitchDone,
  describeStitchFailure,
  shouldStitch,
  stitchedFileName,
  studioStitch,
  studioStitchedVideo,
} from "../api.js";
import { STITCH_NEEDS_FFMPEG as SERVER_STITCH_NEEDS_FFMPEG } from "../../server/src/server.ts";

const PROJECT_2_URL = "https://higgsfield.ai/studio/project/proj-2";
const LISTED_PROJECTS = [
  { projectId: "proj-1", name: "Shelly and Samantha", studioUrl: STUDIO_URL, defaultFolderId: "folder-1" },
  { projectId: "proj-2", name: "Other chapter", studioUrl: PROJECT_2_URL, defaultFolderId: "folder-2" },
  { projectId: "proj-3", name: "No folder listed", studioUrl: "" },
];
const LOADED_STORED = { projectId: "proj-2", base: BASE, breakdownId: "bd-1", studioUrl: PROJECT_2_URL, loaded: true, defaultFolderId: "folder-2" };
const CLIPS_DONE = renderOf([queuedClip(0, "風起", { status: "succeeded", url: CLIP_URL, promptSource: "episode" }), queuedClip(1, "夜雨", { status: "succeeded", url: `${CLIP_URL}&n=2`, promptSource: "episode" })]);
const WORKING = { status: "episode_split", characters: [], episodes: [], breakdownId: "bd-1" };
/** What a press asked of the server from request number `from` on. */
const askedSince = (popup, from) => popup.requests.slice(from).map(({ method, path }) => `${method} ${path}`);
/** Whether anything the panel sent carried a text: a `text` field, or a word of the chapter anywhere in a body. */
const sentText = (popup) => popup.requests.some(({ body }) => typeof body?.text === "string" || JSON.stringify(body ?? null).includes("夜色"));
const starts = (popup) => popup.requests.filter(({ path }) => path === "/studio/start");

/** A panel in which the owner opened the picker and loaded `pick`: 進階 → 其他專案… → 載入這個專案. */
async function loadedPanel(t, name, state, pick = "proj-2", stored = { mainText: CHAPTER_TEXT }) {
  const timers = handTimers();
  state.projects ??= LISTED_PROJECTS;
  const popup = await openPanel(name, stored, studioServer({ authenticated: true }, state), timers.globals);
  t.after(popup.close);
  await popup.settle();
  await popup.$("switchProject").fire("click");
  await popup.settle();
  popup.$("projectSelect").value = pick;
  await popup.$("loadProject").fire("click");
  await popup.settle();
  return { popup, timers, $: popup.$ };
}

test("brief 029, the client of a loaded project: the picker's list keeps the folder, adopt hands it back as a plain id or not at all, an apply that was already there and a render that was already started are said — and the lines say a loaded project is used, not made", async () => {
  // The list: the folder the server read from Higgsfield's list goes with the entry — as a plain id, or "".
  const listed = fakeFetch([reply(200, { projects: [
    { projectId: "proj-1", name: "Shelly", studioUrl: STUDIO_URL, defaultFolderId: "9f8e7d6c-1111-4222-8333-444455556666" },
    { projectId: "proj-2", name: "No folder", studioUrl: "" },
    { projectId: "proj-3", name: "Not an id", defaultFolderId: "a folder" },
    { projectId: "proj-4", name: "A number", defaultFolderId: 7 },
    { projectId: "proj-5", name: "An address", defaultFolderId: "https://higgsfield.example/folder/5" },
    { projectId: "", name: "no id", defaultFolderId: "folder-6" },
  ] })]);
  assert.deepEqual(await studioProjects(`${BASE}/`, listed), [
    { projectId: "proj-1", name: "Shelly", studioUrl: STUDIO_URL, defaultFolderId: "9f8e7d6c-1111-4222-8333-444455556666" },
    { projectId: "proj-2", name: "No folder", studioUrl: "", defaultFolderId: "" },
    { projectId: "proj-3", name: "Not an id", studioUrl: "", defaultFolderId: "" },
    { projectId: "proj-4", name: "A number", studioUrl: "", defaultFolderId: "" },
    { projectId: "proj-5", name: "An address", studioUrl: "", defaultFolderId: "" },
  ]);
  assert.equal(listed.calls[0].url, `${BASE}/studio/projects`);
  assert.equal(listed.calls[0].init, undefined, "a read");
  assert.deepEqual(["folder-1", "9f8e7d6c-1111-4222-8333-444455556666", "a:b.c_d-9", "", "a b", "-x", "x".repeat(129), 7, null, undefined, {}].map(isStudioId), [true, true, true, false, false, false, false, false, false, false, false]);

  // Adopt: the id, the address — and the folder only when it is one.
  const adopt = async (given) => {
    const asked = fakeFetch([reply(200, { projectId: "proj-1", breakdownId: "bd-1", status: "ready", studioUrl: STUDIO_URL, scriptChars: 42 })]);
    const out = await studioAdopt(BASE, given, asked);
    assert.equal(asked.calls[0].url, `${BASE}/studio/adopt`);
    assert.equal(asked.calls[0].init.method, "POST");
    return { body: JSON.parse(asked.calls[0].init.body), out };
  };
  const withFolder = await adopt({ projectId: "proj-1", studioUrl: STUDIO_URL, defaultFolderId: "folder-1" });
  assert.deepEqual(withFolder.body, { projectId: "proj-1", studioUrl: STUDIO_URL, defaultFolderId: "folder-1" });
  assert.deepEqual(withFolder.out, { projectId: "proj-1", breakdownId: "bd-1", status: "ready", studioUrl: STUDIO_URL });
  for (const none of ["", undefined, null, 7, "a folder", "https://higgsfield.example/folder/1", "x".repeat(129), {}]) {
    assert.deepEqual((await adopt({ projectId: "proj-1", studioUrl: STUDIO_URL, defaultFolderId: none })).body, { projectId: "proj-1", studioUrl: STUDIO_URL }, JSON.stringify(none));
  }
  await assert.rejects(studioAdopt(BASE, { projectId: "proj-1", defaultFolderId: "folder-1" }, fakeFetch([reply(404, { error: "Higgsfield does not know that project for this login: nothing was registered" })])), (err) => err.status === 404);

  // An apply the server did not send because Higgsfield's state shows one: said as that. Otherwise the answer is as it was.
  const already = await studioApply(BASE, { projectId: "proj-1", breakdownId: "bd-1", confirm: true }, fakeFetch([reply(200, { applied: true, already: true, verified: "state", episodes: 2, elements: 3, preview: {}, studioUrl: STUDIO_URL })]));
  assert.deepEqual(already, { applied: true, preview: {}, studioUrl: STUDIO_URL, already: true });
  for (const not of [undefined, false, "true", 1]) {
    assert.equal("already" in (await studioApply(BASE, { projectId: "proj-1", breakdownId: "bd-1", confirm: true }, fakeFetch([reply(200, { applied: true, already: not, preview: {} })]))), false, JSON.stringify(not));
  }
  // A render the server already held: `resumed`, as its word — and only as a yes.
  assert.equal((await studioRender(BASE, { projectId: "proj-1", breakdownId: "bd-1" }, fakeFetch([reply(200, { ...RENDER_QUEUED, resumed: true })]))).resumed, true);
  for (const not of [undefined, false, "true", 1]) {
    assert.equal("resumed" in (await studioRender(BASE, { projectId: "proj-1", breakdownId: "bd-1" }, fakeFetch([reply(201, { ...RENDER_QUEUED, resumed: not })]))), false, JSON.stringify(not));
  }

  // The lines. Stage 1 of a loaded project says it is used — never that a project is being made.
  assert.equal(describeOneClickStage("load", 0, "Shelly"), "1/5 使用已載入的專案「Shelly」：不建立新專案，也不送出上面的文字…（已經 0 秒）");
  assert.equal(describeOneClickStage("load", 61), "1/5 使用已載入的專案：不建立新專案，也不送出上面的文字…（已經 1 分 01 秒）");
  assert.equal(/建立專案：|把全文交給/.test(describeOneClickStage("load", 0, "Shelly")), false);
  // The name is shown the same in every line: on one line, cut as a project's name is cut.
  assert.equal(describeOneClickStage("load", 0, " 第二章　夜雨\n "), "1/5 使用已載入的專案「第二章 夜雨」：不建立新專案，也不送出上面的文字…（已經 0 秒）");
  assert.ok(describeLoadedNote(" 第二章　夜雨\n ").startsWith("已載入 Studio 專案「第二章 夜雨」："));
  assert.ok(describeOneClickStage("load", 0, "x".repeat(200)).startsWith(`1/5 使用已載入的專案「${"x".repeat(STUDIO_NAME_CHARS)}」`));
  assert.equal(describeOneClickFailure("load", "why"), "1/5 使用已載入的專案 失敗：why");
  assert.equal(ONE_CLICK_RESUMED, "沿用已經開始的影片，沒有再產出一次");
  assert.equal(ONE_CLICK_ALREADY_APPLIED, "分鏡已經套用過，沒有再套用一次");
  assert.deepEqual(ONE_CLICK_STAGES, ["create", "analyze", "apply", "generate", "done"], "the five stages are the five of before");
  // The note above the button while a project is loaded: which one, what the press does, what it does not — and the way back.
  const note = describeLoadedNote("Shelly");
  for (const said of ["已載入 Studio 專案「Shelly」", "按「一鍵產出影片」會直接用這個專案", "會花費 credits", "不會建立新專案", "也不會送出上面的文字", "到「進階」按「改用上面的文字」"]) {
    assert.ok(note.includes(said), said);
  }
  assert.ok(describeLoadedNote("").startsWith("已載入 Studio 專案："));
  assert.equal(describeLoadedNote(7).includes("「"), describeLoadedNote("").includes("「"));
  // A loaded project that cannot be rendered yet: why, that nothing was made or sent instead, and where to look.
  assert.equal(describeLoadedProblem(STUDIO_READY, "bd-1"), "");
  const working = describeLoadedProblem(WORKING, "bd-1");
  assert.equal(working, "這個專案的分鏡還沒整理好（Higgsfield 的狀態：episode_split）。沒有建立新專案，也沒有送出上面的文字：請到「進階」看進度，整理好之後再按一次；一直沒有進展的話，可以在「進階」按「重新分析」");
  assert.ok(describeLoadedProblem({ status: "" }, "").includes("Higgsfield 的狀態：pending"));
  const failed = describeLoadedProblem({ status: "failed", error: "the script has no dialogue" }, "bd-1");
  assert.equal(failed, "這個專案的分鏡在 Higgsfield 失敗了：the script has no dialogue。沒有建立新專案，也沒有送出上面的文字：請到「進階」按「其他專案…」改選別的專案，或按「改用上面的文字」後用文字建立新的專案");
  assert.ok(describeLoadedProblem({ status: "failed" }, "bd-1").includes("Higgsfield 沒有說明原因"));
  assert.ok(describeLoadedProblem(STUDIO_READY, "").includes("沒有建立新專案，也沒有送出上面的文字"), "ready, but no breakdown to name: not rendered, and not replaced");
  for (const problem of [working, failed, describeLoadedProblem(STUDIO_READY, "")]) {
    assert.ok(problem.includes("進階"), problem);
  }
});

test("brief 029, the picker keeps the folder: 載入這個專案 hands default_folder_id to /studio/adopt, the panel remembers that a project is loaded — its ids, never a text — and says above the button what the button will do now", async (t) => {
  const state = {};
  const { popup, $ } = await loadedPanel(t, "loaded-pick", state);
  assert.deepEqual(studioPaths(popup), ["GET /studio/projects", "POST /studio/adopt", "GET /studio/status"]);
  assert.deepEqual(popup.requests.find(({ path }) => path === "/studio/adopt").body, { projectId: "proj-2", studioUrl: PROJECT_2_URL, defaultFolderId: "folder-2" });
  assert.deepEqual(popup.storage.studioProject, LOADED_STORED);
  assert.equal(JSON.stringify(popup.storage.studioProject).includes("Other chapter"), false, "the project's name is on screen, not in storage");
  assert.deepEqual(Object.keys(popup.storage).sort(), ["mainText", "studioProject"]);
  // Above the button: the note of a loaded project stands in for the note of a new one.
  assert.equal($("loadedNote").hidden, false);
  assert.equal($("loadedNote").textContent, describeLoadedNote("Other chapter"));
  assert.equal($("oneClickNote").hidden, true);
  assert.equal($("unloadProject").hidden, false);
  assert.equal($("oneClick").disabled, false);
  // Loading is a read: nothing was handed over, applied or generated by it.
  assert.equal(popup.requests.some(({ method, path }) => method === "POST" && path !== "/studio/adopt"), false);
  assert.equal(sentText(popup), false);

  // An entry Higgsfield's list names no folder for: loaded all the same, with no folder — none is made up.
  const bare = await loadedPanel(t, "loaded-pick-bare", {}, "proj-3");
  assert.deepEqual(bare.popup.requests.find(({ path }) => path === "/studio/adopt").body, { projectId: "proj-3", studioUrl: "" });
  assert.deepEqual(bare.popup.storage.studioProject, { projectId: "proj-3", base: BASE, breakdownId: "bd-1", studioUrl: "", loaded: true, defaultFolderId: "" });
  assert.equal(bare.$("loadedNote").textContent, describeLoadedNote("No folder listed"));
  // Its press is not turned into a new project either: the server's own refusal is what is said (apps/server/test/studio.test.ts).
  const refusal = "nothing was generated: this server does not know the project's folder (default_folder_id is answered by create_project, and Higgsfield's state names none for this project)";
  const noFolder = await loadedPanel(t, "loaded-pick-nofolder", { render: () => [409, { error: refusal }] }, "proj-3");
  await noFolder.$("oneClick").fire("click");
  await noFolder.popup.settle();
  assert.equal(noFolder.$("oneClickStatus").textContent, `4/5 generating 失敗：${refusal}`);
  assert.deepEqual(starts(noFolder.popup), []);
  assert.equal(sentText(noFolder.popup), false);
  assert.equal(noFolder.popup.storage.oneClickRender, undefined);

  // Before a project was ever loaded, and for a panel that only remembers the project of a press: the note of before, no way back to offer.
  const fresh = await openPanel("loaded-pick-fresh", { mainText: CHAPTER_TEXT, studioProject: { projectId: "proj-1", base: BASE, breakdownId: "bd-1", studioUrl: STUDIO_URL } }, studioServer({ authenticated: true }, { status: STUDIO_READY }), handTimers().globals);
  t.after(fresh.close);
  assert.deepEqual([fresh.$("loadedNote").hidden, fresh.$("oneClickNote").hidden, fresh.$("unloadProject").hidden], [true, false, true]);
  assert.deepEqual(strayRequests(popup), []);
});

test("brief 029, 一鍵產出影片 with a loaded project: no /studio/start, no text — one look at the breakdown, the apply, the clips; the lines say the loaded project is used; a second press asks the server and shows the render it already holds", async (t) => {
  const state = {};
  const { popup, timers, $ } = await loadedPanel(t, "loaded-run", state);
  const said = textsOf($("oneClickStatus"));
  let from = popup.requests.length;

  await $("oneClick").fire("click");
  await popup.settle();
  // Is there a login; is the project still the server's and its breakdown ready; then straight to the apply and the clips.
  assert.deepEqual(askedSince(popup, from), ["GET /auth/status", "GET /studio/status", "POST /studio/apply", "POST /studio/render"]);
  assert.equal(popup.requests[from + 1].search, "?project=proj-2");
  assert.deepEqual(popup.requests[from + 2].body, { projectId: "proj-2", breakdownId: "bd-1", confirm: true });
  assert.deepEqual(popup.requests[from + 3].body, { projectId: "proj-2", breakdownId: "bd-1" });
  assert.deepEqual(said, [
    "1/5 使用已載入的專案「Other chapter」：不建立新專案，也不送出上面的文字…（已經 0 秒）",
    describeOneClickStage("apply", 0),
    describeOneClickStage("generate", 0),
    "4/5 generating：Higgsfield 正在產出影片（2 支影片：0 支完成、2 支製作中）…（已經 0 秒）",
  ]);
  assert.equal(said.some((line) => line.includes("建立專案：") || line.includes("把全文交給") || line.includes("analyzing")), false, "it never says a project is being made, or a text read");
  assert.deepEqual(clipRows(popup), [["1. 風起 — 排隊中…"], ["2. （Higgsfield 沒有給這一集標題） — 排隊中…"]]);
  assert.deepEqual(popup.storage.oneClickRender, { projectId: "proj-2", base: BASE });
  assert.equal($("oneClick").disabled, true, "one press at a time, as before");

  state.clips = CLIPS_DONE;
  await timers.fire();
  await popup.settle();
  // Brief 030: two clips are done, so their film follows — said under the line of before.
  assert.equal($("oneClickStatus").textContent, mergedLine("5/5 完成（2 支影片：2 支完成）（共 0 秒）"));
  assert.deepEqual(clipRows(popup).map((row) => row[0]), ["1. 風起 — 完成", "2. 夜雨 — 完成"]);
  assert.equal(timers.pending.size, 0);
  assert.equal($("oneClick").disabled, false);

  // The same button again, on the same loaded project. The panel does not decide whether that spends: it asks, and the server
  // answers with what it holds — the apply Higgsfield's state already shows, the render that was started (`resumed`).
  state.apply = () => [200, { applied: true, already: true, verified: "state", episodes: 2, elements: 3, preview: {}, studioUrl: PROJECT_2_URL }];
  state.render = () => [200, { ...CLIPS_DONE, resumed: true }];
  from = popup.requests.length;
  said.length = 0;
  await $("oneClick").fire("click");
  await popup.settle();
  // Brief 030: after the four requests of before, the film of the clips that are held is asked for — and read.
  assert.deepEqual(askedSince(popup, from), ["GET /auth/status", "GET /studio/status", "POST /studio/apply", "POST /studio/render", "POST /studio/render/stitch", "GET /studio/render/video"]);
  // What was not done again is said in lines that stay on screen — the last one above all: a line of its own between two
  // steps would be replaced before Chrome painted it (the real-Chrome smoke of this brief showed exactly that).
  const repeated = "5/5 完成（分鏡已經套用過，沒有再套用一次；沿用已經開始的影片，沒有再產出一次；2 支影片：2 支完成）（共 0 秒）";
  assert.deepEqual(said, [
    "1/5 使用已載入的專案「Other chapter」：不建立新專案，也不送出上面的文字…（已經 0 秒）",
    describeOneClickStage("apply", 0),
    "4/5 generating：Higgsfield 正在產出影片（分鏡已經套用過，沒有再套用一次）…（已經 0 秒）",
    repeated,
    // Brief 030: that line stays, with the merge said under it.
    `${repeated}\n${STITCH_WORKING}`,
    mergedLine(repeated),
  ]);
  assert.equal($("oneClickStatus").textContent, said.at(-1));
  assert.deepEqual(clipRows(popup).map((row) => row[0]), ["1. 風起 — 完成", "2. 夜雨 — 完成"]);
  assert.equal(timers.pending.size, 0);
  assert.equal($("oneClick").disabled, false);

  // Both presses, counted: no project was made, no text left the panel, and nothing went out more than once per press.
  assert.deepEqual(starts(popup), []);
  assert.equal(sentText(popup), false);
  assert.equal(popup.requests.filter(({ path }) => path === "/studio/apply").length, 2);
  assert.equal(popup.requests.filter(({ method, path }) => method === "POST" && path === "/studio/render").length, 2);
  assert.deepEqual([...new Set(popup.requests.map(({ path }) => path))], ["/health", "/studio/projects", "/studio/adopt", "/studio/status", "/auth/status", "/studio/apply", "/studio/render", "/studio/render/stitch", "/studio/render/video"]);
  // Brief 030: one merge per press, each for the loaded project's clips.
  assert.deepEqual(popup.requests.filter(({ path }) => path === "/studio/render/stitch").map(({ body }) => body), [{ projectId: "proj-2", breakdownId: "bd-1" }, { projectId: "proj-2", breakdownId: "bd-1" }]);
  // Still loaded, still no trip to Studio, 進階 never unfolded by the panel.
  assert.deepEqual(popup.storage.studioProject, LOADED_STORED);
  assert.equal($("loadedNote").hidden, false);
  assert.deepEqual(popup.tabs, []);
  assert.equal($("studioAdvanced").open, false);
  assert.deepEqual(legacyAsks(popup), []);
  assert.deepEqual(strayRequests(popup), []);

  // The text of ① is not even needed: with none there, a loaded project is rendered all the same.
  const empty = await loadedPanel(t, "loaded-run-empty", {}, "proj-2", {});
  from = empty.popup.requests.length;
  await empty.$("oneClick").fire("click");
  await empty.popup.settle();
  assert.deepEqual(askedSince(empty.popup, from), ["GET /auth/status", "GET /studio/status", "POST /studio/apply", "POST /studio/render"]);
  // And without a login nothing is asked of the project at all: the settings open on the login.
  const loggedOut = await openPanel("loaded-run-loggedout", { mainText: CHAPTER_TEXT, studioProject: LOADED_STORED }, studioServer({ authenticated: false }, { status: STUDIO_READY }), handTimers().globals);
  t.after(loggedOut.close);
  await loggedOut.$("oneClick").fire("click");
  await loggedOut.settle();
  assert.equal(loggedOut.$("settingsNotice").textContent, ONE_CLICK_NEEDS_LOGIN);
  assert.equal(loggedOut.requests.some(({ method }) => method === "POST"), false);
});

test("brief 029, a loaded project that cannot be rendered is reported, not replaced: a breakdown that is not ready or failed, a project the server cannot take back, another server — each said with where to look in 進階, and the text is never handed over in its stead", async (t) => {
  const state = {};
  const { popup, timers, $ } = await loadedPanel(t, "loaded-unready", state);
  const line = () => $("oneClickStatus").textContent;
  const press = async () => {
    const from = popup.requests.length;
    await $("oneClick").fire("click");
    await popup.settle();
    return askedSince(popup, from);
  };

  // Higgsfield is still reading (the project was analysed again, say): said — and 進階 goes on following it.
  state.status = WORKING;
  let asked = await press();
  assert.deepEqual(asked, ["GET /auth/status", "GET /studio/status", "GET /studio/status"], "the look of the press, then 進階's own poll — reads");
  assert.equal(line(), `1/5 使用已載入的專案 失敗：${describeLoadedProblem(WORKING, "bd-1")}`);
  assert.ok(line().includes("還沒整理好") && line().includes("進階") && line().includes("沒有建立新專案，也沒有送出上面的文字"));
  assert.equal($("oneClick").disabled, false);
  assert.equal($("restartBreakdown").hidden, false, "what 進階 offers for a breakdown that is stuck");
  assert.equal(timers.pending.size, 1, "進階 keeps asking how the breakdown stands");
  assert.equal([...timers.pending.values()][0].ms, STUDIO_POLL_MS);

  // It failed at Higgsfield: said as that.
  state.status = { status: "failed", characters: [], episodes: [], breakdownId: "bd-1", error: "the script has no dialogue" };
  asked = await press();
  assert.deepEqual(asked, ["GET /auth/status", "GET /studio/status"]);
  assert.equal(line(), `1/5 使用已載入的專案 失敗：${describeLoadedProblem(state.status, "bd-1")}`);
  assert.ok(line().includes("the script has no dialogue") && line().includes("其他專案…"));

  // The server restarted and Higgsfield no longer answers for the project under this login: it cannot be taken back.
  state.poll = () => [404, { error: "unknown Studio project" }];
  state.adoptStatus = 404;
  asked = await press();
  assert.deepEqual(asked, ["GET /auth/status", "GET /studio/status", "POST /studio/adopt"]);
  assert.ok(line().startsWith("1/5 使用已載入的專案 失敗：server 已經不記得這個專案，也接不回來（the project is not known on this server）。沒有建立新專案，也沒有送出上面的文字"), line());
  assert.ok(line().includes("進階"));
  assert.equal($("applyStudio").hidden, true, "nothing is offered for a project the server does not hold");

  // The server's address was changed since the project was loaded: it is that server's project, not this one's.
  state.poll = undefined;
  state.adoptStatus = undefined;
  state.status = STUDIO_READY;
  $("serverUrl").value = "http://127.0.0.1:9999";
  asked = await press();
  assert.deepEqual(asked, ["GET /auth/status"]);
  assert.ok(line().startsWith(`1/5 使用已載入的專案 失敗：這個專案是在另一個 server（${BASE}）載入的。沒有建立新專案，也沒有送出上面的文字`), line());
  $("serverUrl").value = BASE;

  // Through all of it: nothing handed over, nothing applied, nothing generated — and the project is still the loaded one.
  assert.deepEqual(starts(popup), []);
  assert.equal(sentText(popup), false);
  assert.equal(popup.requests.some(({ path }) => path === "/studio/apply" || path === "/studio/render"), false);
  assert.equal(popup.storage.oneClickRender, undefined);
  assert.equal(popup.storage.studioProject.loaded, true);
  assert.equal(popup.storage.studioProject.projectId, "proj-2");
  assert.equal($("loadedNote").hidden, false);

  // Once its breakdown is ready the same press renders it.
  asked = await press();
  assert.deepEqual(asked, ["GET /auth/status", "GET /studio/status", "POST /studio/apply", "POST /studio/render"]);
  assert.deepEqual(starts(popup), []);
});

test("brief 029, a loaded project stays loaded: the panel reopened shows it again, and a restarted server takes it back with its folder — in the background, or inside the press — without a new project or a text", async (t) => {
  const stored = { mainText: CHAPTER_TEXT, studioProject: LOADED_STORED };
  // Reopened: one look at the project, and the note above the button — without its name, which was never stored.
  const timers = handTimers();
  const popup = await openPanel("loaded-reopen", stored, studioServer({ authenticated: true }, { status: STUDIO_READY }), timers.globals);
  t.after(popup.close);
  assert.deepEqual(popup.requests.map(({ method, path }) => `${method} ${path}`).sort(), ["GET /health", "GET /studio/status"]);
  assert.equal(popup.$("loadedNote").hidden, false);
  assert.equal(popup.$("loadedNote").textContent, describeLoadedNote(""));
  assert.equal(popup.$("unloadProject").hidden, false);
  let from = popup.requests.length;
  await popup.$("oneClick").fire("click");
  await popup.settle();
  assert.deepEqual(askedSince(popup, from), ["GET /auth/status", "GET /studio/status", "POST /studio/apply", "POST /studio/render"]);
  assert.equal(popup.$("oneClickStatus").textContent.startsWith("4/5 generating"), true);
  assert.deepEqual(starts(popup), []);
  assert.equal(sentText(popup), false);

  // The server restarted while the panel was closed: opening it takes the project back, folder and all.
  let polls = 0;
  const state = { poll: () => (++polls === 1 ? [404, { error: "unknown Studio project" }] : [200, STUDIO_READY]) };
  const back = await openPanel("loaded-reopen-restart", stored, studioServer({ authenticated: true }, state), handTimers().globals);
  t.after(back.close);
  await back.settle();
  assert.deepEqual(studioPaths(back), ["GET /studio/status", "POST /studio/adopt", "GET /studio/status"]);
  assert.deepEqual(back.requests.find(({ path }) => path === "/studio/adopt").body, { projectId: "proj-2", studioUrl: PROJECT_2_URL, defaultFolderId: "folder-2" });
  assert.deepEqual(back.storage.studioProject, LOADED_STORED);
  assert.equal(back.$("loadedNote").hidden, false);

  // The server restarted while the panel was open: the press finds out, takes the project back once, and goes on.
  polls = 0;
  const during = await loadedPanel(t, "loaded-press-restart", state);
  polls = 0;
  from = during.popup.requests.length;
  await during.$("oneClick").fire("click");
  await during.popup.settle();
  assert.deepEqual(askedSince(during.popup, from), ["GET /auth/status", "GET /studio/status", "POST /studio/adopt", "GET /studio/status", "POST /studio/apply", "POST /studio/render"]);
  assert.deepEqual(during.popup.requests.filter(({ path }) => path === "/studio/adopt").at(-1).body, { projectId: "proj-2", studioUrl: PROJECT_2_URL, defaultFolderId: "folder-2" });
  assert.deepEqual(starts(during.popup), []);
  assert.equal(sentText(during.popup), false);

  // What was stored is held to what it may be: `loaded` only as `true`, a folder only as a plain id.
  for (const [kept, loaded, folder] of [
    [{ ...LOADED_STORED, loaded: "true" }, false, undefined],
    [{ ...LOADED_STORED, loaded: 1 }, false, undefined],
    [{ ...LOADED_STORED, defaultFolderId: "a folder" }, true, undefined],
    [{ ...LOADED_STORED, defaultFolderId: 7 }, true, undefined],
    [{ ...LOADED_STORED, defaultFolderId: undefined }, true, undefined],
    [LOADED_STORED, true, "folder-2"],
  ]) {
    let asks = 0;
    const server = studioServer({ authenticated: true }, { poll: () => (++asks === 1 ? [404, { error: "unknown Studio project" }] : [200, STUDIO_READY]) });
    const panel = await openPanel(`loaded-stored-${JSON.stringify(kept).length}-${String(kept.loaded)}-${String(kept.defaultFolderId)}`, { mainText: CHAPTER_TEXT, studioProject: kept }, server, handTimers().globals);
    await panel.settle();
    assert.equal(panel.$("loadedNote").hidden, !loaded, JSON.stringify(kept));
    assert.equal(panel.requests.find(({ path }) => path === "/studio/adopt").body.defaultFolderId, loaded ? folder : undefined, JSON.stringify(kept));
    panel.close();
  }
});

test("brief 029, with no project loaded the press is the press of before — the whole text, posted once: on a panel that never loaded one, on one that only remembers a project, after 改用上面的文字, and after a hand-over in 進階", async (t) => {
  // A panel that remembers the project of an earlier press — which the server still holds, ready — and was never told to load one.
  const remembered = { projectId: "proj-1", base: BASE, breakdownId: "bd-1", studioUrl: STUDIO_URL };
  const first = await openPanel("unloaded-remembered", { mainText: CHAPTER_TEXT, studioProject: remembered }, studioServer({ authenticated: true }, { status: STUDIO_READY }), handTimers().globals);
  t.after(first.close);
  let from = first.requests.length;
  await first.$("oneClick").fire("click");
  await first.settle();
  assert.deepEqual(askedSince(first, from).slice(0, 2), ["GET /auth/status", "POST /studio/start"]);
  assert.equal(starts(first).length, 1);
  assert.equal(starts(first)[0].body.text === CHAPTER_TEXT, true, "the whole text, exactly as it stands in ①");

  // Loaded, then 改用上面的文字: the panel lets go — it asks no one — and says so; the project is still the one 進階 shows.
  const state = {};
  const { popup, $ } = await loadedPanel(t, "unloaded-after", state);
  from = popup.requests.length;
  await $("unloadProject").fire("click");
  await popup.settle();
  assert.deepEqual(askedSince(popup, from), [], "letting go is not a request");
  assert.deepEqual(popup.storage.studioProject, { projectId: "proj-2", base: BASE, breakdownId: "bd-1", studioUrl: PROJECT_2_URL });
  assert.deepEqual([$("loadedNote").hidden, $("oneClickNote").hidden, $("unloadProject").hidden], [true, false, true]);
  assert.equal($("loadedNote").textContent, "");
  assert.ok($("studioStatus").textContent.includes("已改回使用上面的文字"));
  assert.equal($("studioCast").hidden, false, "what 進階 shows of the project stays");
  // Now the button is the button of before: it needs a text, and hands the whole of it over once.
  $("mainText").value = "";
  await $("oneClick").fire("click");
  await popup.settle();
  assert.equal($("oneClickStatus").textContent, "錯誤：請先抓取或貼上文字");
  assert.deepEqual(starts(popup), []);
  $("mainText").value = CHAPTER_TEXT;
  const said = textsOf($("oneClickStatus"));
  await $("oneClick").fire("click");
  await popup.settle();
  assert.equal(said[0], "1/5 建立專案：把全文交給 Higgsfield…（已經 0 秒）");
  assert.equal(starts(popup).length, 1);
  assert.deepEqual(Object.keys(starts(popup)[0].body), ["text", "name"]);
  assert.equal(starts(popup)[0].body.text === CHAPTER_TEXT, true);
  assert.equal(popup.requests.filter(({ body }) => typeof body?.text === "string").length, 1, "the text went out once");
  assert.equal(popup.storage.studioProject.loaded, undefined, "the project of a press is one the panel made, not one that was loaded");
  assert.equal($("loadedNote").hidden, true);

  // Loaded, then 交給 Higgsfield Studio（全文） in 進階: the new project is the one made for the text — not a loaded one.
  const handed = await loadedPanel(t, "unloaded-handover", {});
  await handed.$("makeVideo").fire("click");
  await handed.popup.settle();
  assert.equal(starts(handed.popup).length, 1);
  assert.deepEqual(handed.popup.storage.studioProject, { projectId: "proj-1", base: BASE, breakdownId: "bd-1", studioUrl: "https://higgsfield.example/studio/proj-1" });
  assert.deepEqual([handed.$("loadedNote").hidden, handed.$("oneClickNote").hidden, handed.$("unloadProject").hidden], [true, false, true]);
});

// ---- Brief 030: the clips of one press, merged into one film ------------------------------------------
//
// The server is the stand-in of the tests above: what it answers for `/studio/render/stitch` and
// `/studio/render/video` is the shape the real routes answer (apps/server/test/studio.test.ts).
// No ffmpeg runs here and no film plays: these are about what the panel asks, shows and says.

/** `URL` for a panel under test: the addresses it makes of bytes it holds, and the ones it lets go of, are kept — nothing else about `URL` changes. */
function blobUrls() {
  const made = [];
  const revoked = [];
  class PanelURL extends URL {
    static createObjectURL(blob) {
      made.push(blob);
      return `blob:vivid-test/${made.length}`;
    }
    static revokeObjectURL(url) {
      revoked.push(url);
    }
  }
  return { made, revoked, globals: { URL: PanelURL } };
}
/** What #oneClickMerged holds: per part, its tag and where it points. */
const mergedParts = (popup) => popup.$("oneClickMerged").children.map((part) => `${part.tagName} ${part.src ?? part.href}`);
const THREE_CLIPS = renderOf([
  queuedClip(0, "風起", { status: "succeeded", url: CLIP_URL, promptSource: "episode" }),
  queuedClip(1, "夜雨", { status: "failed", error: "rejected by Higgsfield's content moderation (nsfw)" }),
  queuedClip(2, "三", { status: "succeeded", url: `${CLIP_URL}&n=3`, promptSource: "episode" }),
]);
const DONE_LINE = "5/5 完成（3 支影片：2 支完成、1 支失敗）（共 0 秒）";

test("brief 030, the merge client: studioStitch posts the project and its breakdown and nothing else, and takes only the ViVid server's own video route for an answer; studioStitchedVideo reads an MP4 or rejects; the lines say what was merged, or why not — and that the clips are still there", async () => {
  const stitchAnswer = (more = {}) => reply(200, { status: "done", videoUrl: "/studio/render/video?project=proj-1&breakdown=bd-1", bytes: 3_400_000, clips: 2, ...more });
  const asked = fakeFetch([stitchAnswer()]);
  const stitched = await studioStitch(`${BASE}/`, { projectId: "proj-1", breakdownId: "bd-1", urls: ["https://elsewhere.example/a.mp4"], order: [1, 0] }, asked);
  assert.deepEqual(stitched, { videoUrl: `${BASE}/studio/render/video?project=proj-1&breakdown=bd-1`, bytes: 3_400_000, clips: 2 });
  assert.equal(asked.calls.length, 1);
  assert.equal(asked.calls[0].url, `${BASE}/studio/render/stitch`);
  assert.equal(asked.calls[0].init.method, "POST");
  assert.deepEqual(JSON.parse(asked.calls[0].init.body), { projectId: "proj-1", breakdownId: "bd-1" });
  assert.equal((await studioStitch(BASE, { projectId: "proj-1", breakdownId: "bd-1" }, fakeFetch([stitchAnswer({ resumed: true })]))).resumed, true);
  // Ids are put into the path encoded, as the server encodes them.
  const odd = await studioStitch(BASE, { projectId: "proj 1", breakdownId: "bd/1" }, fakeFetch([reply(200, { status: "done", videoUrl: "/studio/render/video?project=proj%201&breakdown=bd%2F1", bytes: 1, clips: 2 })]));
  assert.equal(odd.videoUrl, `${BASE}/studio/render/video?project=proj%201&breakdown=bd%2F1`);
  // Anything but this server's own route for these two ids is not a merged film: a CDN's address, another site, another project, no address, not "done".
  for (const videoUrl of ["https://cdn.higgsfield.example/merged.mp4", `${BASE}/studio/render/video?project=proj-1&breakdown=bd-1`, "//elsewhere.example/studio/render/video?project=proj-1&breakdown=bd-1", "/studio/render/video?project=proj-2&breakdown=bd-1", "/studio/render/video?project=proj-1&breakdown=bd-1&x=1", "javascript:alert(1)", "", undefined, 7]) {
    await assert.rejects(studioStitch(BASE, { projectId: "proj-1", breakdownId: "bd-1" }, fakeFetch([stitchAnswer({ videoUrl })])), /^Error: server did not return a merged video of its own$/, JSON.stringify(videoUrl));
  }
  await assert.rejects(studioStitch(BASE, { projectId: "proj-1", breakdownId: "bd-1" }, fakeFetch([stitchAnswer({ status: "running" })])), /^Error: server did not return a merged video of its own$/);
  // Clips that cannot be named are not asked about at all (a server of before says no breakdown for a render).
  for (const target of [{ projectId: "proj-1" }, { projectId: "proj-1", breakdownId: "" }, { breakdownId: "bd-1" }, {}, undefined]) {
    const none = fakeFetch([stitchAnswer()]);
    await assert.rejects(studioStitch(BASE, target, none), /^Error: server did not say which breakdown these clips are of$/);
    assert.equal(none.calls.length, 0);
  }
  // A refusal carries the server's words, its status, and its kind when it names one.
  await assert.rejects(
    studioStitch(BASE, { projectId: "proj-1", breakdownId: "bd-1" }, fakeFetch([reply(409, { error: "nothing was stitched — ffmpeg is required for stitching", code: "ffmpeg_missing" })])),
    (err) => err.message === "nothing was stitched — ffmpeg is required for stitching" && err.status === 409 && err.code === STITCH_NEEDS_FFMPEG,
  );
  await assert.rejects(studioStitch(BASE, { projectId: "proj-1", breakdownId: "bd-1" }, fakeFetch([reply(502, { error: "nothing was stitched — the clip of episode 2 could not be downloaded" })])), (err) => err.status === 502 && err.code === undefined);
  assert.equal(STITCH_NEEDS_FFMPEG, SERVER_STITCH_NEEDS_FFMPEG, "the word the panel goes by is the server's");

  // The film: read whole, as video/mp4 — from the route made of the two ids, a read with nothing sent along.
  const film = fakeFetch([bytesReply(200, FILM)]);
  const blob = await studioStitchedVideo(`${BASE}/`, { projectId: "proj-1", breakdownId: "bd-1" }, film);
  assert.deepEqual([blob instanceof Blob, blob.type, blob.size], [true, "video/mp4", FILM.byteLength]);
  assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), FILM);
  assert.deepEqual(film.calls, [{ url: `${BASE}/studio/render/video?project=proj-1&breakdown=bd-1`, init: undefined }]);
  // Not a film: a refusal (with the server's reason), something that is not an MP4, an MP4 with nothing in it.
  await assert.rejects(studioStitchedVideo(BASE, { projectId: "proj-1", breakdownId: "bd-1" }, fakeFetch([reply(409, { error: "no stitched video is held for that breakdown of the project" })])), (err) => err.message === "no stitched video is held for that breakdown of the project" && err.status === 409);
  await assert.rejects(studioStitchedVideo(BASE, { projectId: "proj-1", breakdownId: "bd-1" }, fakeFetch([reply(500, undefined)])), (err) => err.message === "HTTP 500" && err.status === 500);
  await assert.rejects(studioStitchedVideo(BASE, { projectId: "proj-1", breakdownId: "bd-1" }, fakeFetch([bytesReply(200, FILM, "text/html")])), /^Error: server did not return an MP4$/);
  await assert.rejects(studioStitchedVideo(BASE, { projectId: "proj-1", breakdownId: "bd-1" }, fakeFetch([reply(200, { status: "done" })])), /^Error: server did not return an MP4$/);
  await assert.rejects(studioStitchedVideo(BASE, { projectId: "proj-1", breakdownId: "bd-1" }, fakeFetch([bytesReply(200, new Uint8Array(0))])), /^Error: server returned an empty video$/);

  // When to merge: every clip has ended and at least two succeeded. One clip is its own film.
  assert.equal(STITCH_MIN_CLIPS, 2);
  assert.equal(shouldStitch({ status: "done", clips: [{ status: "succeeded" }, { status: "failed" }, { status: "succeeded" }] }), true);
  assert.equal(shouldStitch({ status: "done", clips: [{ status: "succeeded" }, { status: "failed" }] }), false);
  assert.equal(shouldStitch({ status: "running", clips: [{ status: "succeeded" }, { status: "succeeded" }, { status: "running" }] }), false);
  assert.equal(shouldStitch({ status: "failed", clips: [{ status: "failed" }, { status: "failed" }] }), false);
  for (const nothing of [undefined, null, {}, { status: "done" }, { status: "done", clips: "two" }]) {
    assert.equal(shouldStitch(nothing), false);
  }
  // A render keeps which breakdown it is of — what its merge is asked for by — when the server says so.
  assert.equal((await studioRenderStatus(BASE, "proj-1", fakeFetch([reply(200, CLIPS_DONE)]))).breakdownId, "bd-1");
  for (const none of [undefined, "", 7, null]) {
    assert.equal("breakdownId" in (await studioRenderStatus(BASE, "proj-1", fakeFetch([reply(200, { ...CLIPS_DONE, breakdownId: none })]))), false, JSON.stringify(none));
  }

  // The lines, and the name of the file.
  assert.equal(STITCH_WORKING, "正在合併…");
  assert.equal(STITCH_LINK, "下載合併影片");
  assert.equal(describeStitchDone({ clips: 2, bytes: 34_500_000 }), "已合併成一支影片（2 支，35 MB）：在下面播放，或按「下載合併影片」。每一支個別的影片收在下面的「個別影片」裡。");
  assert.equal(describeStitchDone({ bytes: 1_200_000_000 }), "已合併成一支影片（1.2 GB）：在下面播放，或按「下載合併影片」。每一支個別的影片收在下面的「個別影片」裡。");
  assert.equal(describeClipFold(12), "個別影片（12 支）");
  assert.equal(describeClipFold(undefined), "個別影片（0 支）");
  const missing = describeStitchFailure(Object.assign(new Error("nothing was stitched — ffmpeg is required for stitching"), { status: 409, code: "ffmpeg_missing" }));
  for (const said of ["沒有合併成一支影片", "找不到 ffmpeg", "下面每一支影片還是可以個別播放和下載", "brew install ffmpeg", "重新開啟這個面板會再合併一次", "不會重新產出影片", "也不會再花費 credits", "server 會忘記這批影片"]) {
    assert.ok(missing.includes(said), said);
  }
  assert.equal(
    describeStitchFailure(Object.assign(new Error("nothing was stitched — the clip of episode 2 could not be downloaded (HTTP 403)"), { status: 502 })),
    "沒有合併成一支影片：nothing was stitched — the clip of episode 2 could not be downloaded (HTTP 403)。下面每一支影片還是可以個別播放和下載。重新開啟這個面板會再合併一次，不會重新產出影片，也不會再花費 credits。",
  );
  assert.ok(describeStitchFailure(undefined).startsWith("沒有合併成一支影片：沒有說明原因。"));
  assert.equal(describeStitchFailure("x").includes("完成") || describeStitchFailure("x").includes("失敗："), false, "neither done nor a failed press: the clips were made");
  assert.equal(stitchedFileName("9f8e7d6c-2222-4222-8333-444455556666"), "vivid-9f8e7d6c-2222-4222-8333-444455556666.mp4");
  assert.equal(stitchedFileName('proj/../1"; rm'), "vivid-proj_.._1___rm.mp4");
  assert.equal(stitchedFileName(undefined), "vivid-video.mp4");
});

test("brief 030, 一鍵產出影片 ends with one film: once the clips have ended the merge is asked for once, 正在合併… is said, and one player with 下載合併影片 is shown first — on bytes the panel read from the ViVid server; the clips' own rows stay, folded under it", async (t) => {
  const timers = handTimers();
  const urls = blobUrls();
  const state = { status: STUDIO_READY };
  const popup = await openPanel("merge-run", { mainText: CHAPTER_TEXT }, studioServer({ authenticated: true }, state), { ...timers.globals, ...urls.globals });
  t.after(popup.close);
  const { $ } = popup;
  const said = textsOf($("oneClickStatus"));

  // As it opens, and while the clips are being made: no film, nothing asked about one.
  assert.equal($("oneClickMerged").hidden, true);
  await $("oneClick").fire("click");
  await popup.settle();
  assert.equal($("oneClickStatus").textContent.startsWith("4/5 generating"), true);
  assert.deepEqual([$("oneClickMerged").hidden, mergedParts(popup)], [true, []]);
  assert.equal(popup.requests.some(({ path }) => path.startsWith("/studio/render/")), false);
  state.clips = renderOf([THREE_CLIPS.clips[0], queuedClip(1, "夜雨", { status: "running" }), queuedClip(2, "三", { status: "running" })]);
  await timers.fire();
  await popup.settle();
  assert.equal(popup.requests.some(({ path }) => path.startsWith("/studio/render/")), false, "one clip is done, two are not: nothing is merged yet");
  const rowsBefore = [...$("oneClickClips").children];
  assert.equal(rowsBefore.length, 3);

  // They end — two succeeded, one failed: the line of a finished press, then the merge under it.
  state.clips = THREE_CLIPS;
  const from = popup.requests.length;
  said.length = 0;
  await timers.fire();
  await popup.settle();
  assert.deepEqual(askedSince(popup, from), ["GET /studio/render", "POST /studio/render/stitch", "GET /studio/render/video"]);
  assert.deepEqual(popup.requests[from + 1].body, { projectId: "proj-1", breakdownId: "bd-1" }, "the project and its breakdown — no address of a clip, no order, nothing else");
  assert.equal(popup.requests[from + 2].search, "?project=proj-1&breakdown=bd-1");
  assert.equal(popup.requests[from + 2].body, undefined);
  assert.deepEqual(said, [DONE_LINE, `${DONE_LINE}\n正在合併…`, mergedLine(DONE_LINE)]);
  assert.equal($("oneClickStatus").textContent, `${DONE_LINE}\n已合併成一支影片（2 支，1 MB）：在下面播放，或按「下載合併影片」。每一支個別的影片收在下面的「個別影片」裡。`);

  // The film, first: one player and one link, both on the `blob:` the panel made of what it read — video/mp4, the server's bytes.
  assert.equal($("oneClickMerged").hidden, false);
  assert.deepEqual(mergedParts(popup), ["VIDEO blob:vivid-test/1", "A blob:vivid-test/1"]);
  const [player, link] = $("oneClickMerged").children;
  assert.deepEqual([player.controls, link.textContent, link.download], [true, "下載合併影片", "vivid-proj-1.mp4"]);
  assert.equal(urls.made.length, 1);
  assert.equal(urls.made[0].type, "video/mp4");
  assert.deepEqual(new Uint8Array(await urls.made[0].arrayBuffer()), FILM);
  // The clips' rows: the same elements as before, in order, each still with its own player and link — under one fold, closed.
  assert.equal($("oneClickClips").hidden, false);
  assert.equal($("oneClickClips").children.length, 1);
  const [fold] = $("oneClickClips").children;
  assert.deepEqual([fold.tagName, fold.open, fold.children[0].tagName, fold.children[0].textContent], ["DETAILS", false, "SUMMARY", "個別影片（3 支）"]);
  assert.deepEqual(fold.children.slice(1), rowsBefore);
  assert.deepEqual(clipRows(popup), [
    ["1. 風起 — 完成", `VIDEO ${CLIP_URL}`, `A ${CLIP_URL}`],
    ["2. 夜雨 — 失敗：rejected by Higgsfield's content moderation (nsfw)"],
    ["3. 三 — 完成", `VIDEO ${CLIP_URL}&n=3`, `A ${CLIP_URL}&n=3`],
  ]);
  // It has ended: nothing is waiting, the button is free — and it waited until the film was there.
  assert.equal(timers.pending.size, 0);
  assert.equal($("oneClick").disabled, false);

  // Counted over the whole press: the clips were started once, the merge asked for once, the film read once — and no route of before.
  for (const [method, path] of [["POST", "/studio/render"], ["POST", "/studio/render/stitch"], ["GET", "/studio/render/video"], ["POST", "/studio/start"], ["POST", "/studio/apply"]]) {
    assert.equal(popup.requests.filter((request) => request.method === method && request.path === path).length, 1, `${method} ${path}`);
  }
  assert.deepEqual(legacyAsks(popup), []);
  assert.deepEqual(strayRequests(popup), []);
  // Still one button outside 進階, which the panel never unfolded; no tab was opened.
  assert.equal($("studioAdvanced").open, false);
  assert.deepEqual(popup.tabs, []);
  // What is kept: what was kept before. No film, no address of one.
  assert.deepEqual(Object.keys(popup.storage).sort(), ["mainText", "oneClickRender", "studioProject"]);
  assert.equal(JSON.stringify(popup.storage).includes("blob:") || JSON.stringify(popup.storage).includes("/studio/render/video"), false);

  // The next press starts over: the film of the one before is taken off the page and its bytes let go; the rows are the new press's.
  state.clips = undefined;
  await $("oneClick").fire("click");
  await popup.settle();
  assert.deepEqual([$("oneClickMerged").hidden, mergedParts(popup)], [true, []]);
  assert.deepEqual(urls.revoked, ["blob:vivid-test/1"]);
  assert.deepEqual(clipRows(popup), [["1. 風起 — 排隊中…"], ["2. （Higgsfield 沒有給這一集標題） — 排隊中…"]]);
  assert.equal($("oneClickClips").children.some((child) => child.tagName === "DETAILS"), false);
  assert.equal(popup.requests.filter(({ path }) => path === "/studio/render/stitch").length, 1, "nothing is merged before the new clips have ended");
});

test("brief 030, a merge that cannot be made is said under the finished line — never as a film: no ffmpeg, a clip the server could not download, a film it does not serve, an answer that is no MP4 or names someone else's address — and the clips stay playable one by one", async (t) => {
  /** A panel whose press has ended with THREE_CLIPS; `state` scripts the merge. */
  const ended = async (name, state) => {
    const timers = handTimers();
    const urls = blobUrls();
    const popup = await openPanel(`merge-${name}`, { mainText: CHAPTER_TEXT }, studioServer({ authenticated: true }, { status: STUDIO_READY, clips: THREE_CLIPS, ...state }), { ...timers.globals, ...urls.globals });
    t.after(popup.close);
    await popup.$("oneClick").fire("click");
    await popup.settle();
    return { popup, urls, timers, line: () => popup.$("oneClickStatus").textContent };
  };
  /** After a merge that failed: no film on the page, and the rows as a press without a merge leaves them — each finished clip with its player and link. */
  const clipsOnly = (run, what) => {
    assert.deepEqual([run.popup.$("oneClickMerged").hidden, mergedParts(run.popup)], [true, []], what);
    assert.deepEqual(run.urls.made, [], what);
    assert.deepEqual(clipRows(run.popup), [
      ["1. 風起 — 完成", `VIDEO ${CLIP_URL}`, `A ${CLIP_URL}`],
      ["2. 夜雨 — 失敗：rejected by Higgsfield's content moderation (nsfw)"],
      ["3. 三 — 完成", `VIDEO ${CLIP_URL}&n=3`, `A ${CLIP_URL}&n=3`],
    ], what);
    assert.equal(run.popup.$("oneClickClips").children.some((child) => child.tagName === "DETAILS"), false, `${what}: the rows are not folded away when there is no film above them`);
    assert.equal(run.popup.$("oneClickClips").hidden, false, what);
    assert.equal(run.line().startsWith(`${DONE_LINE}\n沒有合併成一支影片：`), true, run.line());
    assert.ok(run.line().includes("下面每一支影片還是可以個別播放和下載"), what);
    assert.equal(run.popup.$("oneClick").disabled, false, what);
    assert.equal(run.timers.pending.size, 0, what);
    assert.equal(run.popup.requests.filter(({ path }) => path === "/studio/render/stitch").length, 1, `${what}: asked once, not again and again`);
  };

  // The server's machine has no ffmpeg: said as that, with what to do — in the panel's words, not the server's sentence.
  let run = await ended("noffmpeg", { stitch: () => [409, { error: "nothing was stitched — ffmpeg is required for stitching — install it (e.g. brew install ffmpeg); the clips are as they were", code: "ffmpeg_missing" }] });
  clipsOnly(run, "no ffmpeg");
  assert.equal(run.line(), `${DONE_LINE}\n${describeStitchFailure({ code: "ffmpeg_missing" })}`);
  assert.ok(run.line().includes("server 那台電腦找不到 ffmpeg") && run.line().includes("brew install ffmpeg"));
  assert.equal(run.popup.requests.some(({ path }) => path === "/studio/render/video"), false, "no film is read when none was made");

  // A clip's address expired: the server's reason.
  const expired = "nothing was stitched — the clip of episode 3 could not be downloaded (higgsfield-mcp: GET https://cdn.higgsfield.example/clips/job-3.mp4 → HTTP 403); the clips are as they were: each can still be played and downloaded on its own";
  run = await ended("expired", { stitch: () => [502, { error: expired, episode: 3 }] });
  clipsOnly(run, "a clip that could not be downloaded");
  assert.equal(run.line(), `${DONE_LINE}\n沒有合併成一支影片：${expired}。下面每一支影片還是可以個別播放和下載。重新開啟這個面板會再合併一次，不會重新產出影片，也不會再花費 credits。`);
  // A server of before has no such route.
  run = await ended("oldserver", { stitch: () => [404, { error: "not found" }] });
  clipsOnly(run, "a server without the route");

  // The server says done — and then does not serve the film, or serves something that is not one: no player, no link.
  run = await ended("nofilm", { film: () => [409, { error: "no stitched video is held for that breakdown of the project" }] });
  clipsOnly(run, "a film that is not served");
  assert.ok(run.line().includes("no stitched video is held for that breakdown of the project"));
  run = await ended("emptyfilm", { film: () => [200, new Uint8Array(0)] });
  clipsOnly(run, "an empty film");
  run = await ended("notafilm", { film: () => [200, { status: "done" }] });
  clipsOnly(run, "an answer that is not an MP4");

  // The server answers the merge with an address that is not its own video route — a CDN's, say: not shown, not fetched, not linked.
  for (const [at, videoUrl] of ["https://cdn.higgsfield.example/merged.mp4", "/studio/render/video?project=proj-9&breakdown=bd-1", undefined].entries()) {
    run = await ended(`foreign-${at}`, { stitch: () => [200, { status: "done", videoUrl, bytes: 10, clips: 2 }] });
    clipsOnly(run, `videoUrl ${JSON.stringify(videoUrl)}`);
    assert.equal(run.popup.requests.some(({ path }) => path === "/studio/render/video"), false);
    assert.equal(JSON.stringify(mergedParts(run.popup)).includes("cdn.higgsfield"), false);
  }

  // Fewer than two clips that succeeded: nothing is asked for — the one clip is its own film, shown as before.
  const single = await ended("single", { clips: renderOf([THREE_CLIPS.clips[0], THREE_CLIPS.clips[1]]) });
  assert.equal(single.line(), "5/5 完成（2 支影片：1 支完成、1 支失敗）（共 0 秒）");
  assert.equal(single.popup.requests.some(({ path }) => path.startsWith("/studio/render/")), false);
  assert.deepEqual([single.popup.$("oneClickMerged").hidden, mergedParts(single.popup)], [true, []]);
  // And a server that does not say which breakdown the clips are of (one of before): said, and nothing asked.
  const unnamed = await ended("unnamed", { clips: { ...THREE_CLIPS, breakdownId: undefined } });
  assert.equal(unnamed.line().startsWith(`${DONE_LINE}\n沒有合併成一支影片：server did not say which breakdown these clips are of。`), true, unnamed.line());
  assert.equal(unnamed.popup.requests.some(({ path }) => path.startsWith("/studio/render/")), false);
});

test("brief 030, a merge belongs to the look that asked for it: a press that takes over while the film is being read shows nothing of it — and the wiring asks for the merge once, after the clips have ended, outside every loop", async (t) => {
  // The panel was reopened on clips that are done: it asks for their film. While the film is being read, the owner presses 一鍵產出影片.
  const timers = handTimers();
  const urls = blobUrls();
  let pressed = false;
  const state = {
    status: STUDIO_READY,
    clips: renderOf([queuedClip(0, "風起", { status: "running" }), queuedClip(1, "夜雨")]),
    film: () => {
      if (!pressed) {
        pressed = true;
        void popup.$("oneClick").fire("click");
      }
      return [200, FILM];
    },
  };
  const stored = { mainText: CHAPTER_TEXT, studioProject: { projectId: "proj-1", base: BASE, breakdownId: "bd-1", studioUrl: STUDIO_URL }, oneClickRender: { projectId: "proj-1", base: BASE } };
  const popup = await openPanel("merge-overtaken", stored, studioServer({ authenticated: true }, state), { ...timers.globals, ...urls.globals });
  t.after(popup.close);
  state.clips = CLIPS_DONE;
  // What the press that takes over will find: a new project whose breakdown Higgsfield is still reading.
  state.status = { status: "pending", characters: [], episodes: [], breakdownId: "bd-1" };
  await timers.fire();
  await popup.settle();
  assert.equal(pressed, true);
  assert.equal(popup.requests.filter(({ path }) => path === "/studio/render/video").length, 1);
  // The film arrived after the new press began: it is not shown, no address was made of it, and the line is the new press's.
  assert.deepEqual([popup.$("oneClickMerged").hidden, mergedParts(popup)], [true, []]);
  assert.deepEqual(urls.made, []);
  assert.equal(/合併/.test(popup.$("oneClickStatus").textContent), false, popup.$("oneClickStatus").textContent);
  assert.equal(popup.$("oneClickStatus").textContent.startsWith("2/5 Higgsfield analyzing"), true, popup.$("oneClickStatus").textContent);
  assert.equal(popup.requests.filter(({ path }) => path === "/studio/start").length, 1);

  // The wiring. The merge is asked for in one function, guarded by the counter every press and every look bumps.
  const mergeJs = POPUP_JS.slice(POPUP_JS.indexOf("async function mergeClips(")).split("\n}\n")[0];
  assert.equal(POPUP_JS.split("studioStitch(").length - 1, 1, "asked in one place");
  assert.equal(POPUP_JS.split("studioStitchedVideo(").length - 1, 1);
  assert.equal(mergeJs.split("await studioStitch(").length - 1, 1);
  assert.equal(/\bfor \(|\bwhile \(/.test(mergeJs), false, "no loop: one merge per look at the clips");
  assert.equal(mergeJs.split("run !== press.run").length - 1, 2, "let go of after each of its two requests when another press took over");
  assert.match(mergeJs, /if \(line === "" \|\| !shouldStitch\(render\)\) \{\n    return;\n  \}/);
  assert.equal(/studioStart|studioApply|studioRender\(|studioAdopt/.test(mergeJs), false, "a merge starts nothing");
  // It is called by the press, after its clips have ended, and by a reopened panel's look — each time with the line of a finished press —
  // and, since brief 031, by 重新合併: a third caller, behind a button that is only there once a clip that was sent again has succeeded.
  assert.equal(POPUP_JS.split("await mergeClips(").length - 1, 3);
  const remergeJs = POPUP_JS.slice(POPUP_JS.indexOf("function showRemerge(")).split("\n}\n")[0];
  assert.equal(remergeJs.split("await mergeClips(").length - 1, 1);
  assert.match(remergeJs, /button\.addEventListener\("click", async \(\) => \{\n    if \(button\.disabled \|\| run !== press\.run\) \{\n      return;\n    \}\n    button\.disabled = true;\n    await mergeClips\(target\.base, target\.projectId, render, run, line\);/, "only on a press, once at a time, and only for the look it belongs to");
  const oneClickJs = POPUP_JS.slice(POPUP_JS.indexOf("async function oneClickVideo() {")).split("\n}\n")[0];
  assert.match(oneClickJs, /const render = await watchRender\([\s\S]*?\n    if \(render === undefined\) \{\n      return;\n    \}\n[\s\S]*?await mergeClips\(base, projectId, render, run, showOneClickEnd\(render, seconds\(\), notes\)\);\n  \} catch/);
  const watchRenderJs = POPUP_JS.slice(POPUP_JS.indexOf("async function watchRender(")).split("\n}\n")[0];
  assert.equal(/mergeClips|studioStitch/.test(watchRenderJs), false, "the wait for the clips merges nothing: the merge comes after it, once");
  // The film is only ever put on the page from bytes: the address of the player and the link is the panel's own blob, made in one place.
  assert.equal(POPUP_JS.split("URL.createObjectURL(").length - 1, 1);
  assert.equal(POPUP_JS.split("URL.revokeObjectURL(").length - 1, 1);
  assert.equal(/videoUrl/.test(POPUP_JS.slice(POPUP_JS.indexOf("function clearMerged()"), POPUP_JS.indexOf("async function watchRender("))), false, "no address from an answer reaches the film's player or link");
  // The page itself still has no player, no link and no second button: the film's box is empty until the panel fills it.
  assert.match(PANEL_HTML, /<div id="oneClickMerged" hidden><\/div>/);
  assert.equal(/<video|<a\b/.test(PANEL_HTML), false);
});

// ---- Brief 031: a failed clip, its prompt corrected, sent again — that clip only -------------------
//
// The stand-in answers `/studio/render/retry` as the real route does (apps/server/test/studio.test.ts):
// the render, with the clip queued again under `edited: true`, or still failed with the new reason.

import {
  RETRY_BUTTON,
  RETRY_HINT,
  RETRY_NOTE,
  RETRY_PROMPT_CAP,
  RETRY_REMERGE,
  RETRY_SENDING,
  RETRY_STALE,
  RETRY_STALE_NOTE,
  canRetry,
  describeRetryEnd,
  describeRetryFailure,
  finishedClipsKey,
  retryPromptProblem,
  studioRetry,
} from "../api.js";

const NSFW = "rejected by Higgsfield's content moderation (nsfw)";
/** The prompt the server wrote for the second episode — with something in it that would be markup, were it ever treated as such. */
const PROMPT_2 = "夜雨\n\n<img src=x onerror=alert(1)> Characters: 林 — 三十多歲的瘦高男子，灰色羊毛大衣。";
const EDITED_2 = "夜雨，林撐著傘走過石橋。";
/** The second clip, failed, as a server of brief 031 answers it: with its prompt and how long an edit may be. */
const failedClip = (more = {}) => queuedClip(1, "夜雨", { status: "failed", error: NSFW, prompt: PROMPT_2, promptMax: 2000, ...more });
/** Two clips done, the one between them failed — and it can be sent again. */
const ONE_TO_RETRY = renderOf([THREE_CLIPS.clips[0], failedClip(), THREE_CLIPS.clips[2]]);
const withSecond = (clip) => renderOf([THREE_CLIPS.clips[0], clip, THREE_CLIPS.clips[2]]);
const HINTED_LINE = `${DONE_LINE}\n${RETRY_HINT}`;
/** What the row of the clip at `at` holds for a retry — `field` is `undefined` for a row that offers none. */
const retryOfRow = (popup, at) => {
  const [line, box] = clipRowElements(popup)[at].children;
  const [field, button, note, said] = box?.tagName === "DIV" ? box.children : [];
  return { line, box, field, button, note, said };
};
const retryPosts = (popup) => popup.requests.filter(({ method, path }) => method === "POST" && path === "/studio/render/retry");
/** A panel whose press has ended with `clips` — merged, when two of them succeeded. */
async function endedPanel(t, name, state, clips = ONE_TO_RETRY) {
  const timers = handTimers();
  const urls = blobUrls();
  Object.assign(state, { status: STUDIO_READY, clips });
  const popup = await openPanel(`retry-${name}`, { mainText: CHAPTER_TEXT }, studioServer({ authenticated: true }, state), { ...timers.globals, ...urls.globals });
  t.after(popup.close);
  await popup.$("oneClick").fire("click");
  await popup.settle();
  return { popup, timers, urls, $: popup.$, line: () => popup.$("oneClickStatus").textContent };
}

test("brief 031, the retry client: a failed clip keeps the prompt the server sent — a text, held to its limit — and no other clip does; studioRetry posts the project, its breakdown, the clip's index and the prompt, and nothing else; the lines say what a retry costs and what came of it", async () => {
  // What is read of a render: `prompt` and `promptMax` on a clip that failed, when the server sends a text; `edited` when it says so.
  const read = async (clips) => (await studioRenderStatus(BASE, "proj-1", fakeFetch([reply(200, renderOf(clips))]))).clips;
  const clips = await read([
    queuedClip(0, "風起", { status: "succeeded", url: CLIP_URL, prompt: "never shown", promptMax: 2000 }),
    failedClip(),
    queuedClip(2, "三", { status: "running", prompt: "never shown", promptMax: 2000, edited: true }),
    // Finished at an address that may not be shown: failed as the panel sees it — and so one to correct.
    queuedClip(3, "四", { status: "succeeded", url: "http://cdn.higgsfield.example/4.mp4", prompt: "四", promptMax: 2000 }),
    // No prompt could be made for it: an empty one, to be written.
    queuedClip(4, "", { status: "failed", error: "not generated", prompt: "", promptMax: 2000 }),
    // A prompt that is not a text is no prompt; a limit that is no whole number above 0 is no limit.
    queuedClip(5, "六", { status: "failed", prompt: { html: "<b>x</b>" }, promptMax: 2000 }),
    queuedClip(6, "七", { status: "failed", prompt: "七", promptMax: "2000", edited: "yes" }),
    // A server of before sends neither.
    queuedClip(7, "八", { status: "failed", error: NSFW }),
  ]);
  assert.deepEqual(clips.map((clip) => [clip.status, clip.prompt, clip.promptMax, clip.edited]), [
    ["succeeded", undefined, undefined, undefined],
    ["failed", PROMPT_2, 2000, undefined],
    ["running", undefined, undefined, true],
    ["failed", "四", 2000, undefined],
    ["failed", "", 2000, undefined],
    ["failed", undefined, undefined, undefined],
    ["failed", "七", 0, undefined],
    ["failed", undefined, undefined, undefined],
  ]);
  assert.deepEqual(clips.map((clip) => canRetry(clip)), [false, true, false, true, true, false, true, false]);
  assert.equal("prompt" in clips[0] || "prompt" in clips[2] || "prompt" in clips[7], false);
  // The text is held to the limit the server names — else to the panel's own — never cut inside a surrogate pair.
  const [held] = await read([failedClip({ prompt: "雨".repeat(50), promptMax: 40 })]);
  assert.equal(held.prompt, "雨".repeat(40));
  const [unlimited] = await read([failedClip({ prompt: "雨".repeat(RETRY_PROMPT_CAP + 5), promptMax: undefined })]);
  assert.deepEqual([unlimited.prompt.length, unlimited.promptMax], [RETRY_PROMPT_CAP, 0]);
  assert.equal((await read([failedClip({ prompt: "😀😀", promptMax: 3 })]))[0].prompt, "😀");
  for (const nothing of [undefined, null, {}, { status: "failed" }, { status: "failed", url: "", prompt: 7 }, { status: "succeeded", url: "", prompt: "x" }, { status: "failed", url: CLIP_URL, prompt: "x" }]) {
    assert.equal(canRetry(nothing), false, JSON.stringify(nothing));
  }

  // The request: four fields, the prompt as it was written.
  const asked = fakeFetch([reply(201, withSecond(queuedClip(1, "夜雨", { edited: true })))]);
  const render = await studioRetry(`${BASE}/`, { projectId: "proj-1", breakdownId: "bd-1", index: 1, prompt: EDITED_2, model: "x", folderId: "f", url: CLIP_URL }, asked);
  assert.equal(asked.calls.length, 1);
  assert.equal(asked.calls[0].url, `${BASE}/studio/render/retry`);
  assert.equal(asked.calls[0].init.method, "POST");
  assert.deepEqual(JSON.parse(asked.calls[0].init.body), { projectId: "proj-1", breakdownId: "bd-1", index: 1, prompt: EDITED_2 });
  assert.deepEqual(render.clips.map((clip) => [clip.status, clip.edited]), [["succeeded", undefined], ["queued", true], ["succeeded", undefined]]);
  assert.equal(render.status, "running");
  // Nothing is asked for a clip that cannot be named, or with nothing to say.
  for (const [target, said] of [
    [{ breakdownId: "bd-1", index: 1, prompt: "x" }, /which breakdown/],
    [{ projectId: "proj-1", index: 1, prompt: "x" }, /which breakdown/],
    [{ projectId: "proj-1", breakdownId: "bd-1", prompt: "x" }, /no index/],
    [{ projectId: "proj-1", breakdownId: "bd-1", index: "1", prompt: "x" }, /no index/],
    [{ projectId: "proj-1", breakdownId: "bd-1", index: -1, prompt: "x" }, /no index/],
    [{ projectId: "proj-1", breakdownId: "bd-1", index: 1, prompt: " \n " }, /the prompt is empty/],
    [{ projectId: "proj-1", breakdownId: "bd-1", index: 1 }, /the prompt is empty/],
    [undefined, /which breakdown/],
  ]) {
    const none = fakeFetch([reply(201, ONE_TO_RETRY)]);
    await assert.rejects(studioRetry(BASE, target, none), said, JSON.stringify(target));
    assert.equal(none.calls.length, 0);
  }
  // A refusal carries the server's words and status; an answer without clips is not a retry that was taken.
  await assert.rejects(
    studioRetry(BASE, { projectId: "proj-1", breakdownId: "bd-1", index: 0, prompt: "x" }, fakeFetch([reply(409, { error: "nothing was generated: the clip of episode 1 succeeded — only a clip that failed is sent again" })])),
    (err) => err.status === 409 && err.message.startsWith("nothing was generated: the clip of episode 1 succeeded"),
  );
  await assert.rejects(studioRetry(BASE, { projectId: "proj-1", breakdownId: "bd-1", index: 1, prompt: "x" }, fakeFetch([reply(201, { clips: [] })])), /^Error: server did not return any clip$/);

  // The words. A retry costs credits, and says so where it is pressed.
  assert.equal(RETRY_BUTTON, "修改後重試這一集");
  for (const said of ["只會重新產出這一集", "其他已經完成的影片不會重做", "不會建立新專案", "每重試一次都會花費 Higgsfield credits", "費用以 Higgsfield 帳單為準"]) {
    assert.ok(RETRY_NOTE.includes(said), said);
  }
  assert.ok(RETRY_SENDING.includes("只有這一集"));
  assert.equal(RETRY_STALE, "已修改，請重新合併");
  assert.equal(RETRY_REMERGE, "重新合併");
  for (const said of ["已經移除", "不會重新產出影片", "也不會花費 credits"]) {
    assert.ok(RETRY_STALE_NOTE.includes(said), said);
  }
  assert.ok(RETRY_HINT.includes("修改 prompt 後重試") && RETRY_HINT.includes("花費 credits"));
  assert.equal(retryPromptProblem(EDITED_2, 2000), "");
  assert.equal(retryPromptProblem(`  ${"雨".repeat(40)}\n`, 40), "", "what the server trims away does not count");
  assert.equal(retryPromptProblem("雨".repeat(41), 0), "", "no limit named: the server's to say");
  assert.match(retryPromptProblem(" \n", 2000), /^請先在上面寫這一集的 prompt.*沒有送出，也沒有花費。$/);
  assert.equal(retryPromptProblem(undefined, 2000), retryPromptProblem("", 2000));
  assert.equal(retryPromptProblem("雨".repeat(41), 40), "prompt 太長：現在 41 字，這次最多 40 字。請縮短後再按重試。沒有送出，也沒有花費。");
  assert.equal(describeRetryFailure(Object.assign(new Error("nothing was generated: the clip of episode 2 is still being made"), { status: 409 })), "重試沒有送出成功：nothing was generated: the clip of episode 2 is still being made。可以修改 prompt 後再按一次。");
  assert.equal(describeRetryFailure(undefined), "重試沒有送出成功：沒有說明原因。可以修改 prompt 後再按一次。");
  assert.equal(describeRetryEnd(ONE_TO_RETRY), "重試結束（3 支影片：2 支完成、1 支失敗）");
  // A clip that was sent again says so while it is made and when it failed again; one that succeeded is a clip like any other.
  assert.equal(describeClip({ episode: 2, title: "夜雨", status: "queued", edited: true }), "2. 夜雨 — 已修改 prompt，重試排隊中…");
  assert.equal(describeClip({ episode: 2, title: "夜雨", status: "running", edited: true }), "2. 夜雨 — 已修改 prompt，重試製作中…");
  assert.equal(describeClip({ episode: 2, title: "夜雨", status: "failed", error: NSFW, edited: true }), `2. 夜雨 — 重試失敗：${NSFW}`);
  assert.equal(describeClip({ episode: 2, title: "夜雨", status: "succeeded", edited: true }), "2. 夜雨 — 完成");
  // And it is no longer a clip "made from a title alone": its prompt is the owner's.
  assert.equal(describeOneClickResult({ clips: [{ status: "succeeded", promptSource: "title", edited: true }, { status: "succeeded", promptSource: "episode" }] }), "2 支影片：2 支完成");
  assert.equal(describeOneClickResult({ clips: [{ status: "succeeded", promptSource: "title", edited: true }, { status: "succeeded", promptSource: "title" }] }), "2 支影片：2 支完成；其中 1 支的 prompt 只有 Higgsfield 給的集名和角色描述（Higgsfield 沒有給這幾集的內容）");
  // Which clips a film is of: the ones that succeeded, by their jobs — a clip that succeeded since, or under another job, makes it another film.
  assert.equal(finishedClipsKey(ONE_TO_RETRY), JSON.stringify([[0, "job-1"], [2, "job-3"]]));
  assert.equal(finishedClipsKey(withSecond(failedClip({ error: "another reason", edited: true }))), finishedClipsKey(ONE_TO_RETRY));
  assert.notEqual(finishedClipsKey(withSecond(queuedClip(1, "夜雨", { status: "succeeded", url: CLIP_URL, jobId: "job-4" }))), finishedClipsKey(ONE_TO_RETRY));
  assert.equal(finishedClipsKey(undefined), "[]");
});

test("brief 031, 修改後重試這一集: the row of a failed clip — and no other — holds its prompt in a text field, the button and the note that a retry costs credits; a press sends that one clip again while only its row waits; when it succeeds the clip is shown like any other, the film of before is taken off, and 重新合併 asks for the merge again", async (t) => {
  let during;
  const state = {
    retry: (body) => {
      during?.(body);
      state.clips = withSecond(queuedClip(1, "夜雨", { jobId: "job-4", edited: true }));
      return [201, state.clips];
    },
  };
  const { popup, timers, urls, $, line } = await endedPanel(t, "succeeds", state);

  // The press has ended as before — two clips done, one failed, the film of the two merged — and says where the failed one can be corrected.
  assert.equal(line(), mergedLine(HINTED_LINE));
  assert.deepEqual(mergedParts(popup), ["VIDEO blob:vivid-test/1", "A blob:vivid-test/1"]);
  // The rows are under the film's fold — which is open: a clip that can be corrected is not folded out of sight.
  const [fold] = $("oneClickClips").children;
  assert.deepEqual([fold.tagName, fold.open, fold.children[0].textContent], ["DETAILS", true, "個別影片（3 支）"]);
  // The failed row: its line, then the prompt in a text field — as its value, markup and all, a text — the button, the note, and an empty line for what comes of a press.
  const row = retryOfRow(popup, 1);
  assert.equal(row.line.textContent, `2. 夜雨 — 失敗：${NSFW}`);
  assert.deepEqual(row.box.children.map((part) => part.tagName), ["TEXTAREA", "BUTTON", "DIV", "DIV"]);
  assert.deepEqual([row.field.value, row.field.maxLength, row.field.disabled], [PROMPT_2, 2000, false]);
  assert.deepEqual([row.button.textContent, row.button.type, row.button.disabled], [RETRY_BUTTON, "button", false]);
  assert.equal(row.note.textContent, RETRY_NOTE);
  assert.ok(row.note.textContent.includes("每重試一次都會花費 Higgsfield credits"));
  assert.equal(row.said.textContent, "");
  assert.equal(row.box.children.some((part) => part.tagName === "IMG" || part.children.length > 0), false, "the prompt made no element");
  // The rows of the clips that succeeded hold what they held: a line, a player, a link — nothing to edit, nothing to press.
  for (const at of [0, 2]) {
    assert.deepEqual(clipRowElements(popup)[at].children.map((part) => part.tagName), ["DIV", "VIDEO", "A"]);
    assert.equal(retryOfRow(popup, at).field, undefined);
  }
  // Nothing was sent by showing it.
  assert.deepEqual(retryPosts(popup), []);
  assert.equal(timers.pending.size, 0);

  // The owner corrects the wording and presses. While the server is asked: this row waits and says so — and nothing else of the panel does.
  const firstRows = clipRowElements(popup);
  const firstPlayer = firstRows[0].children[1];
  let seenDuring;
  during = () => {
    seenDuring = {
      row: [row.field.disabled, row.button.disabled, row.said.textContent],
      panel: [$("oneClick").disabled, $("makeVideo").disabled, $("switchProject").disabled, line()],
      film: mergedParts(popup),
    };
  };
  row.field.value = `  ${EDITED_2}\n`;
  const from = popup.requests.length;
  await row.button.fire("click");
  await popup.settle();
  assert.deepEqual(seenDuring, {
    row: [true, true, RETRY_SENDING],
    panel: [false, false, false, mergedLine(HINTED_LINE)],
    film: ["VIDEO blob:vivid-test/1", "A blob:vivid-test/1"],
  });
  // One request: the project, its breakdown, the clip's index, the prompt as it stands in the field. Nothing else — and nothing else was asked.
  assert.deepEqual(askedSince(popup, from), ["POST /studio/render/retry"]);
  assert.deepEqual(popup.requests[from].body, { projectId: "proj-1", breakdownId: "bd-1", index: 1, prompt: `  ${EDITED_2}\n` });
  // Higgsfield took it: the row says it is being made again — no field, no button while it is — and the other rows are the same elements.
  assert.deepEqual(clipRows(popup), [
    ["1. 風起 — 完成", `VIDEO ${CLIP_URL}`, `A ${CLIP_URL}`],
    ["2. 夜雨 — 已修改 prompt，重試排隊中…"],
    ["3. 三 — 完成", `VIDEO ${CLIP_URL}&n=3`, `A ${CLIP_URL}&n=3`],
  ]);
  assert.equal(clipRowElements(popup)[0], firstRows[0]);
  assert.equal(clipRowElements(popup)[0].children[1], firstPlayer, "a clip that is playing is not rebuilt by another clip's retry");
  // The film of before is still the film of the clips that are done; the one button is free; one wait is on the clock — the retry's.
  assert.deepEqual(mergedParts(popup), ["VIDEO blob:vivid-test/1", "A blob:vivid-test/1"]);
  assert.equal($("oneClick").disabled, false);
  assert.equal(timers.pending.size, 1);
  assert.equal([...timers.pending.values()][0].ms, STUDIO_POLL_MS);

  // 3 s later it is being made; the panel asked how the clips stand — a read.
  state.clips = withSecond(queuedClip(1, "夜雨", { jobId: "job-4", status: "running", edited: true }));
  await timers.fire();
  await popup.settle();
  assert.deepEqual(clipRows(popup)[1], ["2. 夜雨 — 已修改 prompt，重試製作中…"]);
  assert.deepEqual(askedSince(popup, from), ["POST /studio/render/retry", "GET /studio/render"]);
  assert.deepEqual(mergedParts(popup), ["VIDEO blob:vivid-test/1", "A blob:vivid-test/1"]);

  // It succeeds: shown like any other clip — a player and a link on its own https address.
  const RETRIED_URL = `${CLIP_URL}&n=2-again`;
  state.clips = withSecond(queuedClip(1, "夜雨", { jobId: "job-4", status: "succeeded", url: RETRIED_URL, edited: true }));
  await timers.fire();
  await popup.settle();
  assert.deepEqual(clipRows(popup), [
    ["1. 風起 — 完成", `VIDEO ${CLIP_URL}`, `A ${CLIP_URL}`],
    ["2. 夜雨 — 完成", `VIDEO ${RETRIED_URL}`, `A ${RETRIED_URL}`],
    ["3. 三 — 完成", `VIDEO ${CLIP_URL}&n=3`, `A ${CLIP_URL}&n=3`],
  ]);
  assert.equal(clipRowElements(popup)[0].children[1], firstPlayer);
  assert.equal(line(), "重試結束（3 支影片：3 支完成）");
  assert.equal(timers.pending.size, 0);
  // The film of before was of two clips: it is off the page, its bytes let go — and in its place it says so, with the way to merge again.
  assert.deepEqual(urls.revoked, ["blob:vivid-test/1"]);
  assert.equal($("oneClickMerged").hidden, false);
  assert.deepEqual($("oneClickMerged").children.map((part) => [part.tagName, part.textContent]), [["DIV", RETRY_STALE], ["BUTTON", RETRY_REMERGE], ["DIV", RETRY_STALE_NOTE]]);
  assert.equal($("oneClickMerged").children.some((part) => part.tagName === "VIDEO" || part.tagName === "A"), false, "no player and no link for a film that is no longer the film");
  assert.equal($("oneClickClips").children.some((child) => child.tagName === "DETAILS"), false, "the rows are out of the fold: there is no film above them");
  // Nothing was merged by itself: one merge so far — the press's.
  assert.equal(popup.requests.filter(({ path }) => path === "/studio/render/stitch").length, 1);
  assert.deepEqual(askedSince(popup, from), ["POST /studio/render/retry", "GET /studio/render", "GET /studio/render"]);

  // 重新合併: the merge of brief 030 — the same route, the same two ids — and the film of the three clips is shown.
  state.stitch = (body) => [200, { status: "done", videoUrl: `/studio/render/video?project=${body.projectId}&breakdown=${body.breakdownId}`, bytes: FILM.byteLength, clips: 3 }];
  const merge = popup.requests.length;
  const [, remerge] = $("oneClickMerged").children;
  await remerge.fire("click");
  await popup.settle();
  assert.deepEqual(askedSince(popup, merge), ["POST /studio/render/stitch", "GET /studio/render/video"]);
  assert.deepEqual(popup.requests[merge].body, { projectId: "proj-1", breakdownId: "bd-1" });
  assert.deepEqual(mergedParts(popup), ["VIDEO blob:vivid-test/2", "A blob:vivid-test/2"]);
  assert.equal(line(), mergedLine("重試結束（3 支影片：3 支完成）", 3));
  const [again] = $("oneClickClips").children;
  assert.deepEqual([again.tagName, again.open, again.children[0].textContent], ["DETAILS", false, "個別影片（3 支）"]);

  // Counted over all of it: one project, one apply, one batch, one retry — and what is kept is what was kept before: no prompt.
  for (const [method, path, count] of [["POST", "/studio/start", 1], ["POST", "/studio/apply", 1], ["POST", "/studio/render", 1], ["POST", "/studio/render/retry", 1], ["POST", "/studio/render/stitch", 2]]) {
    assert.equal(popup.requests.filter((request) => request.method === method && request.path === path).length, count, `${method} ${path}`);
  }
  assert.deepEqual(Object.keys(popup.storage).sort(), ["mainText", "oneClickRender", "studioProject"]);
  assert.equal(JSON.stringify(popup.storage).includes("石橋") || JSON.stringify(popup.storage).includes("onerror"), false);
  assert.deepEqual(legacyAsks(popup), []);
  assert.deepEqual(strayRequests(popup), []);
  assert.equal($("studioAdvanced").open, false);
  assert.deepEqual(popup.tabs, []);
});

test("brief 031, a retry that does not come off says why beside the row and keeps the prompt to correct again: nothing written, too long, a refusal of the server, a refusal of Higgsfield, a clip that failed again — the film of the other clips stays, and one press is one request", async (t) => {
  const state = {};
  const { popup, timers, urls, $, line } = await endedPanel(t, "fails", state);
  const film = ["VIDEO blob:vivid-test/1", "A blob:vivid-test/1"];
  /** Nothing of the film changed: the same player and link, nothing let go, no merge asked for again. */
  const filmStays = (what) => {
    assert.deepEqual(mergedParts(popup), film, what);
    assert.deepEqual(urls.revoked, [], what);
    assert.equal(popup.requests.filter(({ path }) => path === "/studio/render/stitch").length, 1, what);
  };
  let row = retryOfRow(popup, 1);

  // Nothing written, or more than the server takes: said in the row, and nothing is asked — nothing is spent.
  row.field.value = " \n ";
  await row.button.fire("click");
  await popup.settle();
  assert.equal(row.said.textContent, retryPromptProblem("", 2000));
  row.field.value = "雨".repeat(2001);
  await row.button.fire("click");
  await popup.settle();
  assert.equal(row.said.textContent, "prompt 太長：現在 2001 字，這次最多 2000 字。請縮短後再按重試。沒有送出，也沒有花費。");
  assert.deepEqual([row.field.disabled, row.button.disabled], [false, false]);
  assert.deepEqual(retryPosts(popup), []);

  // The server refuses (the clip is not one to send again, say) — and a second press while the first is on its way does nothing.
  state.retry = () => {
    void row.button.fire("click");
    return [409, { error: "nothing was generated a second time: the clip of episode 2 is already being sent again" }];
  };
  row.field.value = EDITED_2;
  await row.button.fire("click");
  await popup.settle();
  assert.equal(retryPosts(popup).length, 1, "one press, one request");
  assert.equal(row.said.textContent, "重試沒有送出成功：nothing was generated a second time: the clip of episode 2 is already being sent again。可以修改 prompt 後再按一次。");
  assert.deepEqual([row.field.value, row.field.disabled, row.button.disabled], [EDITED_2, false, false], "the edit is still there, and can be sent again");
  assert.equal(clipRowElements(popup)[1].children[1], row.box, "the row is as it was");
  assert.equal(timers.pending.size, 0);
  filmStays("a refusal of the server");
  // A server of before has no such route: said as that.
  state.retry = undefined;
  await row.button.fire("click");
  await popup.settle();
  assert.equal(row.said.textContent, "重試沒有送出成功：not found。可以修改 prompt 後再按一次。");

  // Higgsfield refuses the prompt at once — with the very words of the failure before: the row is built anew from the answer all the same,
  // with the prompt the server kept (the edit, as it sent it), and no wait is started for a clip that is not being made.
  state.retry = (body) => {
    state.clips = withSecond(failedClip({ jobId: "", prompt: body.prompt.trim(), edited: true }));
    return [200, state.clips];
  };
  row.field.value = `${EDITED_2}  `;
  await row.button.fire("click");
  await popup.settle();
  const refused = retryOfRow(popup, 1);
  assert.notEqual(refused.box, row.box, "a new answer, a new row");
  assert.equal(refused.line.textContent, `2. 夜雨 — 重試失敗：${NSFW}`);
  assert.deepEqual([refused.field.value, refused.field.disabled, refused.button.disabled, refused.said.textContent], [EDITED_2, false, false, ""]);
  assert.equal(timers.pending.size, 0);
  filmStays("a refusal of Higgsfield");
  // Refused a second time, in exactly the same words: nothing of the clip's line changed — and still the row is not left waiting.
  refused.field.value = "夜雨，再改一次。";
  await refused.button.fire("click");
  await popup.settle();
  const refusedAgain = retryOfRow(popup, 1);
  assert.notEqual(refusedAgain.box, refused.box, "built anew from the second answer");
  assert.equal(refusedAgain.line.textContent, `2. 夜雨 — 重試失敗：${NSFW}`);
  assert.deepEqual([refusedAgain.field.value, refusedAgain.field.disabled, refusedAgain.button.disabled], ["夜雨，再改一次。", false, false], "it can be corrected and pressed again");
  filmStays("a second refusal of Higgsfield");
  row = refusedAgain;

  // Corrected again: taken, made — and failed at Higgsfield. The reason is beside the row, the second edit is in the field, and the film stays.
  state.retry = (body) => {
    state.clips = withSecond(queuedClip(1, "夜雨", { jobId: "job-5", edited: true }));
    state.sent = body.prompt;
    return [201, state.clips];
  };
  row.field.value = "夜雨，第二次修改。";
  await row.button.fire("click");
  await popup.settle();
  assert.deepEqual(clipRows(popup)[1], ["2. 夜雨 — 已修改 prompt，重試排隊中…"]);
  state.clips = withSecond(failedClip({ jobId: "job-5", error: "the model gave up", prompt: state.sent, edited: true }));
  await timers.fire();
  await popup.settle();
  const failedAgain = retryOfRow(popup, 1);
  assert.equal(failedAgain.line.textContent, "2. 夜雨 — 重試失敗：the model gave up");
  assert.deepEqual([failedAgain.field.value, failedAgain.button.textContent, failedAgain.note.textContent], ["夜雨，第二次修改。", RETRY_BUTTON, RETRY_NOTE]);
  assert.equal(line(), "重試結束（3 支影片：2 支完成、1 支失敗）");
  assert.equal(timers.pending.size, 0);
  filmStays("a retry that failed at Higgsfield");
  assert.equal($("oneClickMerged").children.some((part) => part.tagName === "BUTTON"), false, "nothing to merge again: the film is still the film of the clips that are done");
  // Every press that reached the server was one request, with that press's words; no project, no apply and no batch were made by any of them.
  assert.deepEqual(retryPosts(popup).map(({ body }) => body.prompt), [EDITED_2, EDITED_2, `${EDITED_2}  `, "夜雨，再改一次。", "夜雨，第二次修改。"]);
  for (const path of ["/studio/start", "/studio/apply", "/studio/render"]) {
    assert.equal(popup.requests.filter((request) => request.method === "POST" && request.path === path).length, 1, path);
  }
  assert.equal($("oneClick").disabled, false);
});

test("brief 031, where a retry is offered and what follows it: not for a server that sends no prompt; during a press the press's own wait carries it — no second one — and its end merges once; on a reopened panel it names the clips that were kept; a retry that makes a second finished clip offers the merge there was none of; and the wiring sends one clip, once, outside every loop", async (t) => {
  // A server of before brief 031: a failed clip comes without a prompt — its row is a line, as it was, and nothing can be pressed.
  const old = await endedPanel(t, "oldserver", {}, THREE_CLIPS);
  assert.deepEqual(clipRows(old.popup)[1], [`2. 夜雨 — 失敗：${NSFW}`]);
  assert.equal(retryOfRow(old.popup, 1).field, undefined);
  assert.equal(old.line(), mergedLine(DONE_LINE), "and nothing is said of a retry");
  assert.equal(old.$("oneClickClips").children[0].open, false);

  // During a press: one clip is still being made, another has failed. Its retry is taken — and the press's own wait goes on asking: one timer, not two.
  const state = {
    retry: () => {
      state.clips = renderOf([queuedClip(0, "風起", { status: "running" }), queuedClip(1, "夜雨", { jobId: "job-4", edited: true }), THREE_CLIPS.clips[2]]);
      return [201, state.clips];
    },
  };
  const running = await endedPanel(t, "midpress", state, renderOf([queuedClip(0, "風起", { status: "running" }), failedClip(), THREE_CLIPS.clips[2]]));
  assert.equal(running.line().startsWith("4/5 generating"), true);
  assert.equal(running.timers.pending.size, 1);
  const mid = retryOfRow(running.popup, 1);
  mid.field.value = EDITED_2;
  await mid.button.fire("click");
  await running.popup.settle();
  assert.equal(retryPosts(running.popup).length, 1);
  assert.equal(running.timers.pending.size, 1, "the press is already asking about the clips");
  assert.deepEqual(clipRows(running.popup)[1], ["2. 夜雨 — 已修改 prompt，重試排隊中…"]);
  assert.equal(running.$("oneClick").disabled, true, "the press itself is still running");
  // All three end well: the press ends as a press does — its own line, one merge, of the three.
  state.clips = renderOf([THREE_CLIPS.clips[0], queuedClip(1, "夜雨", { jobId: "job-4", status: "succeeded", url: `${CLIP_URL}&n=2`, edited: true }), THREE_CLIPS.clips[2]]);
  await running.timers.fire();
  await running.popup.settle();
  assert.equal(running.line(), mergedLine("5/5 完成（3 支影片：3 支完成）（共 0 秒）"));
  assert.deepEqual(mergedParts(running.popup), ["VIDEO blob:vivid-test/1", "A blob:vivid-test/1"]);
  assert.equal(running.popup.requests.filter(({ path }) => path === "/studio/render/stitch").length, 1);
  assert.equal(running.timers.pending.size, 0);
  assert.equal(running.$("oneClick").disabled, false);

  // A panel that was reopened on clips that had ended: the failed one can be sent again — for the project and the server that were kept.
  const reopenState = { status: STUDIO_READY, clips: ONE_TO_RETRY, retry: () => [201, withSecond(queuedClip(1, "夜雨", { jobId: "job-4", edited: true }))] };
  const timers = handTimers();
  const stored = { mainText: CHAPTER_TEXT, studioProject: { projectId: "proj-1", base: BASE, breakdownId: "bd-1", studioUrl: STUDIO_URL }, oneClickRender: { projectId: "proj-1", base: BASE } };
  const reopened = await openPanel("retry-reopened", stored, studioServer({ authenticated: true }, reopenState), { ...timers.globals, ...blobUrls().globals });
  t.after(reopened.close);
  assert.deepEqual(studioPaths(reopened).toSorted(), ["GET /studio/render", "GET /studio/render/video", "GET /studio/status", "POST /studio/render/stitch"], "reads, and the merge of brief 030 — nothing made");
  const kept = retryOfRow(reopened, 1);
  assert.equal(kept.field.value, PROMPT_2);
  kept.field.value = EDITED_2;
  await kept.button.fire("click");
  await reopened.settle();
  assert.deepEqual(retryPosts(reopened).map(({ body }) => body), [{ projectId: "proj-1", breakdownId: "bd-1", index: 1, prompt: EDITED_2 }]);
  assert.equal(reopened.requests.some(({ method, path }) => method === "POST" && ["/studio/start", "/studio/apply", "/studio/render"].includes(path)), false, "a reopened panel's retry starts nothing else");

  // One clip had succeeded, so there was no film; the retry of the other makes two — and the merge is offered, not made by itself.
  const THIRD_FAILED = failedClip({ index: 2, jobId: "job-3", episode: 3, title: "三", prompt: "三" });
  const pair = { retry: () => {
    pair.clips = renderOf([THREE_CLIPS.clips[0], queuedClip(1, "夜雨", { jobId: "job-4", edited: true }), THIRD_FAILED]);
    return [201, pair.clips];
  } };
  const two = await endedPanel(t, "second-clip", pair, renderOf([THREE_CLIPS.clips[0], failedClip(), THIRD_FAILED]));
  assert.equal(two.line(), `5/5 完成（3 支影片：1 支完成、2 支失敗）（共 0 秒）\n${RETRY_HINT}`);
  assert.equal(two.popup.requests.some(({ path }) => path === "/studio/render/stitch"), false);
  assert.deepEqual([two.$("oneClickMerged").hidden, mergedParts(two.popup)], [true, []]);
  // Both failed rows offer a retry, each with its own field and its own prompt; the second is sent — the third row is left as it is, still to be pressed.
  assert.deepEqual([retryOfRow(two.popup, 1).field.value, retryOfRow(two.popup, 2).field.value], [PROMPT_2, "三"]);
  const thirdRow = retryOfRow(two.popup, 2);
  thirdRow.field.value = "三，還在改";
  const second = retryOfRow(two.popup, 1);
  second.field.value = EDITED_2;
  await second.button.fire("click");
  await two.popup.settle();
  assert.deepEqual(retryPosts(two.popup).map(({ body }) => [body.index, body.prompt]), [[1, EDITED_2]]);
  assert.equal(clipRowElements(two.popup)[2].children[1], thirdRow.box, "the other failed row is the same row");
  assert.deepEqual([thirdRow.field.value, thirdRow.field.disabled, thirdRow.button.disabled], ["三，還在改", false, false], "what is being typed into it is not replaced, and it can be pressed");
  pair.clips = renderOf([THREE_CLIPS.clips[0], queuedClip(1, "夜雨", { jobId: "job-4", status: "succeeded", url: `${CLIP_URL}&n=2`, edited: true }), THIRD_FAILED]);
  await two.timers.fire();
  await two.popup.settle();
  assert.equal(two.line(), "重試結束（3 支影片：2 支完成、1 支失敗）");
  assert.deepEqual(two.$("oneClickMerged").children.map((part) => [part.tagName, part.textContent]), [["DIV", RETRY_STALE], ["BUTTON", RETRY_REMERGE], ["DIV", RETRY_STALE_NOTE]]);
  assert.equal(two.popup.requests.some(({ path }) => path === "/studio/render/stitch"), false, "offered, not done by itself");
  assert.equal(retryOfRow(two.popup, 2).field.value, "三，還在改", "and the third row still holds what was typed");

  // A clip that was sent again and never ends: after the 60 minutes of every wait the panel stops asking, and says it is still being made.
  const clock = { now: 1_700_000_000_000 };
  class TestDate extends Date {
    static now() {
      return clock.now;
    }
  }
  const slowState = { status: STUDIO_READY, clips: ONE_TO_RETRY, retry: () => {
    slowState.clips = withSecond(queuedClip(1, "夜雨", { jobId: "job-4", status: "running", edited: true }));
    return [201, slowState.clips];
  } };
  const slowTimers = handTimers();
  const slow = await openPanel("retry-slow", { mainText: CHAPTER_TEXT }, studioServer({ authenticated: true }, slowState), { ...slowTimers.globals, ...blobUrls().globals, Date: TestDate });
  t.after(slow.close);
  await slow.$("oneClick").fire("click");
  await slow.settle();
  const slowRow = retryOfRow(slow, 1);
  slowRow.field.value = EDITED_2;
  await slowRow.button.fire("click");
  await slow.settle();
  clock.now += STUDIO_WAIT_MS;
  await slowTimers.fire();
  await slow.settle();
  assert.equal(slow.$("oneClickStatus").textContent, "4/5 generating：已經等了 60 分鐘，面板停止自動檢查（3 支影片：2 支完成、1 支製作中）。影片還在 Higgsfield 製作：重新開啟這個面板會再檢查一次。");
  assert.equal(slowTimers.pending.size, 0);
  assert.deepEqual(clipRows(slow)[1], ["2. 夜雨 — 已修改 prompt，重試製作中…"]);
  assert.deepEqual(mergedParts(slow), ["VIDEO blob:vivid-test/1", "A blob:vivid-test/1"], "the film of the clips that are done stays");
  assert.equal(retryPosts(slow).length, 1);

  // The wiring. The retry is asked for in one function — one request, no loop, nothing else started — behind the button of a failed row.
  const retryJs = POPUP_JS.slice(POPUP_JS.indexOf("async function retryClip(")).split("\n}\n")[0];
  assert.equal(POPUP_JS.split("studioRetry(").length - 1, 1, "asked in one place");
  assert.equal(retryJs.split("await studioRetry(").length - 1, 1);
  assert.equal(/\bfor \(|\bwhile \(/.test(retryJs), false, "no loop: one press, one request");
  assert.equal(/studioStart|studioApply|studioRender\(|studioAdopt|studioStitch|mergeClips/.test(retryJs), false, "a retry makes no project, applies nothing, starts no batch and merges nothing");
  assert.match(retryJs, /if \(!target \|\| button\.disabled\) \{\n    return;\n  \}/, "a row that is waiting is not sent a second time");
  assert.match(retryJs, /field\.disabled = true;\n  button\.disabled = true;\n  show\(said, RETRY_SENDING\);/);
  assert.equal(/studio\.busy|\$\("oneClick"\)|updateStudio/.test(retryJs), false, "only the row waits: the panel's own buttons are not touched");
  const partsJs = POPUP_JS.slice(POPUP_JS.indexOf("function retryParts(")).split("\n}\n")[0];
  assert.match(partsJs, /field\.value = clip\.prompt;/, "the prompt is a text field's value");
  assert.equal(POPUP_JS.split("retryClip(").length - 1, 2, "the definition, and the button of a failed row");
  assert.match(POPUP_JS, /if \(canRetry\(clip\)\) \{\n    return \[line, retryParts\(clip\)\];\n  \}/);
  // The wait after a retry is the wait of every press — a read — and what follows it merges nothing by itself.
  const followJs = POPUP_JS.slice(POPUP_JS.indexOf("async function followRetry(")).split("\n}\n")[0];
  assert.equal(/studioRetry|studioStitch|mergeClips|studioStart|studioApply|studioRender\(/.test(followJs), false);
  assert.match(followJs, /render = await watchRender\(target\.base, target\.projectId, first, run, \(\) => \{\}\);/);
  // The page itself gained no control: the field and the buttons are built for a failed row, by the panel. And it still has no word of merging.
  assert.equal(PANEL_HTML.split("<textarea").length - 1, 1);
  assert.equal(PANEL_HTML.split("<button").length - 1, 17);
  assert.equal(/重試|retry/i.test(PANEL_HTML.replace(/<style>[\s\S]*?<\/style>/, "")), false, "outside its style sheet the page says nothing of a retry: there is none until a clip has failed");
  assert.equal(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(POPUP_JS), false);
  assert.equal(POPUP_JS.split("confirm: true").length - 1, 2, "no new approval is written anywhere");
});

test("these tests never used the real fetch", () => {
  // Runs last: every request above went to a fake handed in, or to a popup's own stand-in.
  assert.deepEqual(USED_THE_REAL_FETCH, []);
});
