import assert from "node:assert/strict";
import test from "node:test";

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
import { durationForChars } from "../api.js";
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
const APP_HTML = readFileSync(new URL("../app.html", import.meta.url), "utf8");
const LAUNCHER_HTML = readFileSync(new URL("../popup.html", import.meta.url), "utf8");
const POPUP_JS = readFileSync(new URL("../popup.js", import.meta.url), "utf8");

test("the settings kept in storage are Higgsfield's four and, since brief 020, the login's two (its model, its character-image switch); of the six keys of earlier versions only serverUrl is still one", () => {
  assert.deepEqual(SETTINGS_FIELDS, ["serverUrl", "higgsfieldKey", "duration", "resolution", "higgsfieldModel", "useCharacter"]);
  assert.deepEqual(DRAFT_FIELDS, ["mainText", "notes", "quickSingle"]);
  assert.deepEqual(PERSISTED, [...SETTINGS_FIELDS, ...DRAFT_FIELDS]);
  assert.equal(new Set(PERSISTED).size, PERSISTED.length);
  // The six keys of the first versions: the server URL keeps its name (an old install keeps its
  // server); the other five went with the providers and the LLM they belonged to (brief 018).
  const legacy = ["serverUrl", "apiKey", "llmBaseUrl", "llmModel", "llmApiKey", "llmMature"];
  assert.deepEqual(legacy.filter((key) => PERSISTED.includes(key)), ["serverUrl"]);
  assert.deepEqual(legacy.filter((key) => RETIRED_KEYS.includes(key)), legacy.slice(1));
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
    assert.equal(APP_HTML.split(`id="${key}"`).length - 1, 1, key);
  }
  // The credential stays in a password field; the popup takes its list from api.js rather than keeping its own.
  assert.match(APP_HTML, /<input id="higgsfieldKey" type="password"/);
  assert.match(POPUP_JS, /\bPERSISTED\b/);
  assert.match(POPUP_JS, /chrome\.storage\.local/);
  assert.equal(/chrome\.storage\.(sync|session)/.test(POPUP_JS), false);
});

test("the popup never builds markup from text: no innerHTML, outerHTML, insertAdjacentHTML or document.write", () => {
  for (const source of [POPUP_JS, APP_HTML]) {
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
    "mainText",
    "notes",
    "quickSingle",
  ]);
  for (const key of PERSISTED) {
    assert.equal(/translat|lang/i.test(key), false, key);
    // Each one is the id of exactly one element of the popup.
    assert.equal(APP_HTML.split(`id="${key}"`).length - 1, 1, key);
  }
  // What a removed feature kept in storage is retired: never persisted again, no element left, deleted on opening.
  // Brief 010: the translation card. Brief 018: the provider choice, 分鏡方式, the text LLM and the key pika and fal shared.
  assert.deepEqual(RETIRED_KEYS, [
    "translationDraft",
    "defaultTargetLang",
    "provider",
    "model",
    "splitMode",
    "apiKey",
    "llmBaseUrl",
    "llmModel",
    "llmApiKey",
    "llmMature",
  ]);
  for (const key of RETIRED_KEYS) {
    assert.equal(PERSISTED.includes(key), false, key);
    assert.equal(APP_HTML.includes(`id="${key}"`), false, key);
  }
  assert.match(POPUP_JS, /chrome\.storage\.local\.remove\(RETIRED_KEYS\)/);
});

test("the popup has exactly two cards, 抓出文本 and 製作影片, and nothing of the translation", () => {
  const titles = [...APP_HTML.matchAll(/<section class="card">\s*<h2><span class="step">(\d)<\/span>([^<]*)/g)];
  assert.deepEqual(titles.map(([, step, title]) => [step, title]), [["1", "抓出文本"], ["2", "製作影片"]]);
  assert.equal(APP_HTML.split("<section").length - 1, 2);
  for (const source of [APP_HTML, POPUP_JS]) {
    assert.equal(/翻譯|譯文|translat|targetLang/i.test(source), false);
  }
  for (const id of ["targetLang", "translate", "translation", "translationBox", "translateStatus", "translateParts", "copyTranslation", "retryFailed", "copyStatus", "defaultTargetLang"]) {
    assert.equal(APP_HTML.includes(`id="${id}"`), false, id);
  }
  // The settings view keeps the server URL, the Higgsfield credential and the advanced fold;
  // the two keys of the other providers and the LLM's 18+ switch are gone (brief 018).
  for (const id of ["serverUrl", "higgsfieldKey", "settingsAdvanced"]) {
    assert.equal(APP_HTML.split(`id="${id}"`).length - 1, 1, id);
  }
  for (const id of ["apiKey", "llmApiKey", "llmMature"]) {
    assert.equal(APP_HTML.includes(`id="${id}"`), false, id);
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
    assert.equal(APP_HTML.includes(`id="${id}"`), false, id);
    assert.equal(POPUP_JS.includes(`$("${id}")`), false, id);
  }
  assert.equal(/#provider\b/.test(APP_HTML + POPUP_JS), false);
  // Two selects: the resolution, and — brief 020 — the model of a generation by login. Neither is a choice
  // of provider, and the page itself offers one model: `auto`. The rest of that list is the account's own.
  assert.deepEqual([...APP_HTML.matchAll(/<select id="([^"]+)"/g)].map(([, id]) => id), ["higgsfieldModel", "resolution"]);
  const modelSelect = APP_HTML.slice(APP_HTML.indexOf('<select id="higgsfieldModel">')).split("</select>")[0];
  assert.deepEqual([...modelSelect.matchAll(/<option value="([^"]*)"/g)].map(([, value]) => value), ["auto"]);
  // Not a word of the other providers or of local generation, in the markup or in the wiring.
  for (const source of [APP_HTML, POPUP_JS]) {
    assert.equal(/pika|\bfal\b|fal-ai|comfy|hugging|wan2\.2|TI2V|DGX|Spark|本機|全本機/i.test(source), false);
    assert.equal(/isLocal|LOCAL_|estimateTime|describeTime|waitBudgetMs|estimateCost|keyFieldFor|\bMODELS\b|DEFAULT_PROVIDER/.test(source), false);
  }

  // The confirm step: the header next to 開始生成, the login's credits under it (brief 020: what Higgsfield
  // quotes, in its credits), and nothing else — no note for a local estimate.
  const confirm = APP_HTML.match(/<div id="confirm" hidden>([\s\S]*?)<\/div>\s*<details id="planDetails"/);
  assert.ok(confirm);
  // (Brief 021 puts 全部重生 and its one note next to 開始生成: still an exact list, two ids longer.)
  assert.deepEqual([...confirm[1].matchAll(/ id="([^"]+)"/g)].map(([, id]) => id), ["planHeader", "creditsNote", "startBatch", "regenerateAll", "regenerateAllNote"]);
  // What it says is whose bill it is — the one string, from api.js. No price is computed, so none can be zero.
  assert.match(POPUP_JS, /\$\("planHeader"\)\.textContent = chapter\.planned \? `\$\{chapter\.scenes\.length\} 段・\$\{HIGGSFIELD_COST_NOTE\}` : "";/);
  assert.equal(POPUP_JS.split('$("planHeader").textContent').length - 1, 1, "the header is written in one place");
  for (const source of [APP_HTML, POPUP_JS]) {
    assert.equal(/\$0|預估時間|估計|預估 ≈|toFixed/.test(source), false);
  }
  // Generation still starts from that button and nowhere else.
  assert.equal(POPUP_JS.split("batchOp(startBatch)").length - 1, 1);

  assert.equal(APP_HTML.split("<section").length - 1, 2);
  assert.equal(APP_HTML.split('class="card"').length - 1, 2);
});

test("the manifest grants only this machine up front; any other host is optional, asked for one host at a time", () => {
  assert.deepEqual(MANIFEST.host_permissions, ["http://127.0.0.1/*", "http://localhost/*"]);
  // Brief 022: https as well as http — the page beside the side panel is asked for, by its own host, before it is read.
  assert.deepEqual(MANIFEST.optional_host_permissions, ["http://*/*", "https://*/*"]);
  // Brief 022: the side panel, and `tabs` — the address of the tab beside it, which is what the host is asked by.
  assert.deepEqual(MANIFEST.permissions, ["storage", "activeTab", "scripting", "sidePanel", "tabs"]);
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

test("the text-LLM presets are kept in api.js — Ollama on this machine, OpenRouter in the cloud — and none of it is a field of the popup", () => {
  assert.equal(LOCAL_LLM_BASE_URL, "http://127.0.0.1:11434/v1");
  assert.equal(isLoopbackUrl(LOCAL_LLM_BASE_URL), true);
  assert.ok(LOCAL_LLM_MODEL.length > 0);
  // The cloud option is what it was.
  assert.equal(CLOUD_LLM_BASE_URL, "https://openrouter.ai/api/v1");
  assert.equal(CLOUD_LLM_MODEL, "deepseek/deepseek-chat");
  assert.equal(isLoopbackUrl(CLOUD_LLM_BASE_URL), false);

  // Brief 018: the popup has no LLM field of any kind — no base URL, no model, no key, no preset, no 18+ switch —
  // and neither default is written anywhere in it.
  for (const id of ["llmBaseUrl", "llmModel", "llmApiKey", "llmApiKeySaved", "llmApiKeyClear", "llmKeyField", "llmLocalNote", "llmUseLocal", "llmUseCloud", "llmMature", "llmFields"]) {
    assert.equal(APP_HTML.includes(`id="${id}"`), false, id);
  }
  for (const source of [APP_HTML, POPUP_JS]) {
    assert.equal(/11434|ollama|openrouter|deepseek|qwen|gguf|Base URL/i.test(source), false);
    assert.equal(/\$\("llm|llmDefaults|buildLlm|LLM_BASE_URL|LLM_MODEL/.test(source), false);
  }
  // The 進階 fold holds what is left to tune: the resolution — and, since brief 023, the clip length as a read-only display with its note.
  const fold = APP_HTML.match(/<details id="settingsAdvanced">([\s\S]*?)<\/details>/);
  assert.ok(fold);
  assert.deepEqual([...fold[1].matchAll(/ id="([^"]+)"/g)].map(([, id]) => id), ["duration", "durationNote", "resolution"]);
  // No uncensored model is named anywhere in the extension: the model id is the user's to fill in.
  for (const source of [APP_HTML, POPUP_JS, readFileSync(new URL("../api.js", import.meta.url), "utf8")]) {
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
  assert.equal(/18 GB|三個檔案/.test(APP_HTML), false);
});

test("the settings: one secret field — the Higgsfield credential — no model loader, no LLM key; still two cards, nothing new asked of Chrome", () => {
  // Exactly one password field in the whole popup, and exactly one input that is a key.
  assert.equal(APP_HTML.split('type="password"').length - 1, 1);
  assert.match(APP_HTML, /<input id="higgsfieldKey" type="password"/);
  // (Brief 020 adds two inputs, neither of them a key: the character image's file field and its switch.)
  assert.deepEqual([...APP_HTML.matchAll(/<input id="([^"]+)"/g)].map(([, id]) => id), ["quickSingle", "serverUrl", "characterFile", "useCharacter", "higgsfieldKey", "duration"]);
  assert.match(APP_HTML, /<input id="characterFile" type="file" accept="image\/\*">/);
  assert.match(APP_HTML, /<input id="useCharacter" type="checkbox">/);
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
  assert.equal(/requireKey|NEED_HIGGSFIELD_KEY|還沒有 Higgsfield 憑證/.test(POPUP_JS + APP_HTML + API_JS_SOURCE), false);

  // No model loader: nothing to paste a link into, nothing to download, no route for it.
  assert.equal(/listModels|downloadModel|cancelModelDownload|describeModels|describeDownload|\/models/.test(POPUP_JS), false);
  assert.equal(/huggingface/i.test(POPUP_JS + APP_HTML), false);

  assert.equal(APP_HTML.split("<section").length - 1, 2);
  assert.equal(APP_HTML.split('class="card"').length - 1, 2);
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
async function openPopup(name, stored, respond, extraGlobals = {}, { html = APP_HTML, hash = "", activeTab = { id: 7 }, scripting, permissions } = {}) {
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
      runtime: { getURL: (file) => `chrome-extension://vivid-test-id/${file}` },
      ...(scripting ? { scripting } : {}),
      // Brief 022: Chrome's answer to a request for a host. A popup opened without one has no such API to ask.
      ...(permissions ? { permissions } : {}),
    },
    fetch: async (url, init = {}) => {
      // A JSON body is read as JSON; an upload's body (a file) is kept as it was handed over.
      const request = { method: init.method ?? "GET", path: new URL(url).pathname, body: typeof init.body === "string" ? JSON.parse(init.body) : init.body };
      requests.push(request);
      const [status, body] = respond(request);
      answers.push([status, body]);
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
  return { $: (id) => elements.get(id), storage, requests, answers, tabs, page, settle, close: restoreGlobals };
}

/**
 * A ViVid server that is up, as the Higgsfield-only popup needs it: `/health`, and `/split-lazy`
 * answered by the server's real chunker. Everything else is a 404 — in particular `/split`
 * (the text LLM) and `/models` (local weights), which the popup has no business asking.
 */
function vividServer() {
  return ({ method, path, body }) => {
    if (path === "/health") {
      return [200, { ok: true, providers: ["fal", "pika", "comfy", "higgsfield"] }];
    }
    if (method === "POST" && path === "/split-lazy") {
      return [200, lazySplit(body.text, { maxScenes: body.maxScenes, charsPerScene: body.charsPerScene })];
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
 * What a popup asked for that the Higgsfield-only flow must never ask: the routes of the text
 * LLM and of the local models, a request that names another provider, and a `/generate` or
 * `/batches` that goes out with the wrong thing — without a credential when the server had not
 * just said it holds a login (the keyless local path of before brief 018), or with a credential
 * when it had (brief 019: a saved key does not go out in the login's place).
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
      return (
        /^\/(split|models)(\/|$)/.test(path) ||
        (body !== undefined && Object.hasOwn(body, "provider") && body.provider !== "higgsfield") ||
        (generating && body?.provider !== "higgsfield") ||
        (generating && !keyed && !loggedInAt(index)) ||
        (generating && !keyed && Object.hasOwn(body, "apiKey")) ||
        (generating && keyed && loggedInAt(index)) ||
        /pika|comfy|wan2\.2|11434|openrouter|"llm"|"mature"/i.test(JSON.stringify(body ?? {}))
      );
    })
    .map(({ method, path }) => `${method} ${path}`);
}

/** What the lazy chunker makes of `text`, as the popup keeps it: one plan of at most 20 scenes. */
const lazyScenes = (text) => lazySplit(text, { maxScenes: 21 }).scenes.slice(0, 20);

test("popup, fresh install: one path — nothing of a provider, a model or an LLM is on screen, in storage or on the wire", async (t) => {
  const popup = await openPopup("fresh", {}, failingServer());
  t.after(popup.close);
  const { $ } = popup;

  // What popup.html does not declare, popup.js cannot show: none of these elements exists.
  for (const id of ["provider", "model", "apiKey", "useLocal", "localModels", "hfLink", "splitMode", "llmBaseUrl", "llmModel", "llmApiKey", "llmMature", "planNote"]) {
    assert.equal($(id), undefined, id);
  }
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
  assert.equal($("estimate").textContent, "產生分鏡不會呼叫任何 LLM，也不花錢；影片要等你按下「開始生成」才開始計費。");

  // A plan needs no key: it goes straight to the server — the settings do not open to demand anything.
  const text = chapterOf(2);
  $("mainText").value = text;
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.equal($("settingsView").hidden, true);
  assert.equal($("settingsNotice").textContent, "");
  // Brief 020: with the plan on screen the server is asked, once, whether it holds a login — a plan generated
  // by login is quoted in credits. This one holds none (it has no such route): nothing more is asked, nothing shown.
  // Brief 022: before the plan the server is asked, once, for the account's models — the chosen one's prompt limit
  // is what a scene is sized by. This server has no such route: no limit, so no `charsPerScene` — the plan is cut as before.
  assert.deepEqual(popup.requests.slice(1), [
    { method: "GET", path: "/mcp/models", body: undefined },
    { method: "POST", path: "/split-lazy", body: { text, maxScenes: 21 } },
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

test("popup, an install left on 全本機模式 (comfy, the local LLM, 智慧): it opens on Higgsfield — the saved local settings are ignored and deleted, and no local route is asked", async (t) => {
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
  const popup = await openPopup("was-local", stored, failingServer());
  t.after(popup.close);
  const { $ } = popup;

  // The local settings are gone from storage; what is still a setting stays.
  assert.deepEqual(popup.storage, { duration: "5", mainText: stored.mainText });
  // The main view speaks of Higgsfield's bill, never of 本機 or $0.
  assert.equal($("estimate").textContent, "產生分鏡不會呼叫任何 LLM，也不花錢；影片要等你按下「開始生成」才開始計費。");
  assert.equal($("higgsfieldKeyField").hidden, false);

  // The settings, opened: the account is asked about, the local model list is not.
  await $("openSettings").fire("click");
  await popup.settle();
  assert.deepEqual(popup.requests.map((request) => `${request.method} ${request.path}`), ["GET /health", "GET /auth/status"]);
  await $("closeSettings").fire("click");

  // 製作影片: the plan comes from /split-lazy. The path that asked the local LLM (and, before a
  // local batch, tried to unload it — the error in the owner's screenshot) is not taken.
  await $("makeVideo").fire("click");
  await popup.settle();
  const scenes = lazyScenes(stored.mainText);
  assert.equal(scenes.length, 2);
  assert.equal($("planHeader").textContent, "2 段・費用以 Higgsfield 帳單為準");
  assert.equal(/本機|\$0|估計|分鐘/.test($("planHeader").textContent), false);
  assert.equal(popup.requests.some((request) => request.path === "/split"), false);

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
  // Nothing the session stored brings the local path back on the next open.
  assert.deepEqual(Object.keys(popup.storage).sort(), ["chapterDraft", "duration", "higgsfieldKey", "mainText"]);
});

test("popup, an install with a pika key and an OpenRouter key: neither is read, shown or sent — both are deleted on opening, and neither stands in for the Higgsfield credential", async (t) => {
  const stored = { apiKey: KEY, llmApiKey: LLM_KEY, llmBaseUrl: CLOUD_LLM_BASE_URL, llmModel: CLOUD_LLM_MODEL, provider: "pika", model: "pika/pika-h3-flex/text-to-video", duration: "3", serverUrl: BASE };
  const popup = await openPopup("was-cloud", stored, failingServer());
  t.after(popup.close);
  const { $ } = popup;

  // Both keys are gone from storage: no field is left that could show or clear them.
  assert.deepEqual(popup.storage, { duration: "3", serverUrl: BASE });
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
  for (const request of popup.requests) {
    assert.equal(JSON.stringify(request).includes(KEY), false, `${request.method} ${request.path}`);
    assert.equal(JSON.stringify(request).includes(LLM_KEY), false, `${request.method} ${request.path}`);
  }
  assert.deepEqual(strayRequests(popup), []);
});

// ---- Found in review before the first commit -------------------------------------------------------

test("an emptied Base URL is read by one rule — buildLlm sends what llmDefaults says (kept in api.js; the popup has no such field)", () => {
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
  assert.equal(APP_HTML.includes('<select id="provider"'), false);
  assert.equal(/<option value="(fal|pika|comfy|higgsfield)"/.test(APP_HTML), false);

  // The credential is one password field in one block of the settings view, on screen from the start (not `hidden`).
  const block = APP_HTML.match(/<div id="higgsfieldKeyField">([\s\S]*?)\n  <\/div>/);
  assert.ok(block, "the credential field is one block, and is not hidden");
  assert.ok(APP_HTML.indexOf('<div id="settingsView" hidden>') < APP_HTML.indexOf('<div id="higgsfieldKeyField">'));
  for (const id of ["higgsfieldKey", "higgsfieldKeySaved", "higgsfieldKeyClear", "higgsfieldNote"]) {
    assert.ok(block[1].includes(`id="${id}"`), id);
    assert.equal(APP_HTML.split(`id="${id}"`).length - 1, 1, id);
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
  const resolutions = [...APP_HTML.slice(APP_HTML.indexOf('<select id="resolution">')).split("</select>")[0].matchAll(/<option value="([^"]*)"/g)];
  assert.deepEqual(resolutions.map(([, value]) => value), [...HIGGSFIELD_LIMITS.resolutions]);
  assert.deepEqual(resolutions.map(([, value]) => value), ["480p", "720p", "1080p"]);
  assert.ok(APP_HTML.includes('<input id="duration" type="text" value="自動" readonly>'));
  assert.ok(
    APP_HTML.includes(
      `<div id="durationNote" class="note">依每段字數決定，${HIGGSFIELD_LIMITS.minDurationSec}–${HIGGSFIELD_LIMITS.maxDurationSec} 秒</div>`,
    ),
  );
  assert.ok(APP_HTML.includes('<div id="durationNote" class="note">依每段字數決定，2–30 秒</div>'));
  assert.equal(APP_HTML.includes('type="number"'), false, "no number is typed anywhere in the page");

  // The wiring: the login or the credential is asked for in both paths, and the note stands where a price would.
  assert.equal(POPUP_JS.split("const auth = await credentialNow();").length - 1, 2, "asked for in both paths: single clip and batch");
  assert.match(POPUP_JS, /\$\("estimate"\)\.textContent = HIGGSFIELD_COST_NOTE;/);
  // The secret is only ever sent to the ViVid server: neither the popup nor the manifest knows Higgsfield's host.
  for (const source of [POPUP_JS, API_JS_SOURCE, APP_HTML, JSON.stringify(MANIFEST)]) {
    assert.equal(/higgsfield\.ai/i.test(source), false);
  }
  assert.deepEqual(MANIFEST.host_permissions, ["http://127.0.0.1/*", "http://localhost/*"]);
});

test("popup, Higgsfield from the first open: the credential field is there, and the credential is what /generate and /batches get", async (t) => {
  const moderated = "rejected by Higgsfield's content moderation (nsfw) — not billed";
  const popup = await openPopup(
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
      scenes: lazyScenes(text).map(({ prompt }) => ({ prompt, durationSec: secondsOf(prompt), resolution: "1080p" })),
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
  const popup = await openPopup(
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
  const popup = await openPopup("comfy-saved", stored, failingServer("stopped by the test"));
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
    { provider: "higgsfield", apiKey: HF_CREDENTIAL, model: WAN, scenes: lazyScenes(text).map(({ prompt }) => ({ prompt, durationSec: secondsOf(prompt), resolution: "480p" })) },
  ]);

  // Every request that generates names Higgsfield and carries its credential; the pika key went nowhere;
  // and nothing was asked of the local LLM or the local models.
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
    // (Brief 022: a plan first asks for the account's models — the prompt limit a scene is sized by. A single clip does not.)
    ["GET /health", "GET /auth/status", "POST /generate", "GET /mcp/models", "POST /split-lazy", "GET /auth/status", "GET /auth/status", "POST /batches"],
  );
  assert.equal($("creditsNote").textContent, "");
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
// The server's own chunker: the popup tests run against what `/split-lazy` really answers (`vividServer`).
import { LAZY_CHARS_PER_SCENE as SERVER_LAZY_CHARS, LAZY_MAX_SCENES, LAZY_SHOT_SUFFIX, lazySplit } from "../../server/src/lazy-split.ts";

/** `count` paragraphs of 200 characters: no two fit one lazy scene, so the plan has one scene per paragraph. */
function chapterOf(count) {
  return Array.from({ length: count }, (_, i) => `第${i + 1}幕。` + "景".repeat(200 - `第${i + 1}幕。`.length - 1) + "。").join("\n\n");
}

test("分鏡方式 (the rule is kept in api.js; the popup has no such setting): 懶人 for a fresh install, 智慧 for one that already stored anything — and what is stored always wins", () => {
  assert.equal(SPLIT_LAZY, "lazy");
  assert.equal(SPLIT_LLM, "llm");
  assert.deepEqual(SPLIT_MODES, ["lazy", "llm"]);
  // Brief 018: it is not a setting any more — the popup plans through /split-lazy whatever was stored.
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
  assert.ok(APP_HTML.includes(`每段約 ${LAZY_CHARS_PER_SCENE} 字的分鏡（一次最多 ${LAZY_PLAN_SCENES} 段`));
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

test("the settings have no 分鏡方式 selector and no LLM block: one note says how the scenes are cut and what happens to 18+ text", () => {
  for (const id of ["splitMode", "llmFields", "llmMature"]) {
    assert.equal(APP_HTML.includes(`id="${id}"`), false, id);
  }
  assert.equal(/智慧|懶人（免 key）/.test(APP_HTML), false, "there is no other mode to name");

  // What the plan is, said plainly: no key, text as written, and what Higgsfield's moderation may do with 18+ text.
  assert.match(APP_HTML, /<div id="lazyNote" class="note">[^<]*不需要 key[^<]*不改寫[^<]*18\+[^<]*內容審核可能拒絕[^<]*不計費[^<]*不會替你改寫[^<]*<\/div>/);
  const note = APP_HTML.match(/<div id="lazyNote" class="note">([^<]*)<\/div>/)[1];
  assert.ok(note.includes("原樣送給 Higgsfield"), "the one provider is named, not 影片供應商");
  assert.equal(note.includes("智慧"), false);
  // It is in the settings view, in plain sight: not hidden, not inside the 進階 fold.
  assert.ok(APP_HTML.indexOf('<div id="settingsView" hidden>') < APP_HTML.indexOf('<div id="lazyNote"'));
  const fold = APP_HTML.match(/<details id="settingsAdvanced">([\s\S]*?)<\/details>/);
  assert.equal(fold[1].includes('id="lazyNote"'), false);
  assert.equal(POPUP_JS.includes('$("lazyNote")'), false, "nothing hides it");

  // makePlan has one way to make a plan, and it reads no LLM setting: there is none to read.
  assert.equal(/isLazy|else \{\s*const llm/.test(POPUP_JS), false);
  // (Brief 022: the body also takes the chosen model's prompt limit — a number read from the server's model list, no LLM setting.)
  assert.match(POPUP_JS, /const promptMax = await planPromptMax\(\);\n  const body = buildLazySplitBody\(text, promptMax\);\n  const plan = await splitLazy\(serverUrl\(\), body\);/);
  assert.equal(POPUP_JS.split("buildLazySplitBody(").length - 1, 1);
  assert.equal(POPUP_JS.split("splitLazy(").length - 1, 1);
  assert.equal(/\$\("llm|llmConfig|buildLlm|splitText|mature/.test(POPUP_JS), false);
});

test("popup, fresh install: 製作影片 makes a plan with no key and no LLM, and the plan goes to Higgsfield as it is", async (t) => {
  const popup = await openPopup("lazy-fresh", {}, failingServer());
  t.after(popup.close);
  const { $ } = popup;

  // Nothing about an LLM or a 分鏡方式 exists — in the main view or in the settings.
  for (const id of ["splitMode", "llmKeyField", "llmFields", "llmLocalNote"]) {
    assert.equal($(id), undefined, id);
  }
  assert.equal($("lazyNote").hidden, false);
  assert.equal(Object.hasOwn(popup.storage, "splitMode"), false, "there is no mode to write down");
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
  assert.equal($("planHeader").textContent, "3 段・費用以 Higgsfield 帳單為準");
  assert.equal($("chapterStatus").textContent, "分鏡好了：確認段數和費用說明後按「開始生成」。要改內容可以展開「分鏡」。");
  assert.equal($("confirm").hidden, false);
  assert.equal($("estimate").textContent, "", "with a plan on screen the header is what says whose bill it is");
  assert.equal(popup.requests.some((request) => request.path === "/batches" || request.path === "/generate"), false, "a plan is only a plan until 開始生成");
  assert.equal(Object.keys(popup.storage).some((key) => /key/i.test(key)), false, "no key was written along the way");
  // The plan is kept like any other: prompts as the server made them, in the source language.
  assert.deepEqual(popup.storage.chapterDraft.scenes.map((scene) => scene.prompt), plan.scenes.map((scene) => scene.prompt));
  assert.ok(plan.scenes[0].prompt.startsWith("第1幕。景景"));
  assert.ok(plan.scenes[0].prompt.endsWith(LAZY_SHOT_SUFFIX));
  // Nothing about where or how long it would run locally is kept with it.
  assert.deepEqual(Object.keys(popup.storage.chapterDraft).sort(), ["base", "batchId", "scenes"]);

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
  // No LLM was ever asked, and nothing that looks like an LLM setting went anywhere.
  assert.equal(popup.requests.some((request) => request.path === "/split"), false);
  for (const request of popup.requests) {
    assert.equal(/"llm"|llmApiKey|openrouter|11434/.test(JSON.stringify(request)), false, `${request.method} ${request.path}`);
  }
  assert.deepEqual(strayRequests(popup), []);
});

test("popup, an install that was on 智慧 with a cloud LLM key: the saved mode is ignored — the plan comes from /split-lazy, the key never leaves, and the next open is the same", async (t) => {
  const stored = { splitMode: "llm", llmBaseUrl: CLOUD_LLM_BASE_URL, llmModel: CLOUD_LLM_MODEL, llmApiKey: LLM_KEY, llmMature: "off", higgsfieldKey: HF_CREDENTIAL };
  const popup = await openPopup("was-llm", stored, failingServer());
  t.after(popup.close);
  const { $ } = popup;

  // Not a trace of the LLM setup: no field for it, no entry in storage — only the Higgsfield credential is left.
  assert.equal($("splitMode"), undefined);
  assert.equal($("llmApiKey"), undefined);
  assert.deepEqual(popup.storage, { higgsfieldKey: HF_CREDENTIAL });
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
    // The Higgsfield credential goes where a video key always went — the batch — and nowhere else.
    assert.equal(JSON.stringify(request).includes(HF_CREDENTIAL), request.path === "/batches", `${request.method} ${request.path}`);
  }
  assert.deepEqual(strayRequests(popup), []);
  popup.close();

  // The next open, from what that session stored: still no mode, still no /split.
  const reopened = await openPopup("was-llm-reopened", popup.storage, failingServer());
  t.after(reopened.close);
  assert.equal(Object.keys(reopened.storage).some((key) => /llm|splitMode|provider|model/i.test(key)), false, Object.keys(reopened.storage).join(","));
  reopened.$("mainText").value = text;
  await reopened.$("makeVideo").fire("click");
  await reopened.settle();
  assert.equal(reopened.requests.some((request) => request.path === "/split"), false);
  assert.equal(reopened.requests.filter((request) => request.path === "/split-lazy").length, 1);
  for (const request of reopened.requests) {
    assert.equal(JSON.stringify(request).includes(LLM_KEY), false, `${request.method} ${request.path}`);
  }
  assert.deepEqual(strayRequests(reopened), []);
});

test("popup, a long text: the plan stops at 20 scenes — one batch — and says that the rest is in no scene", async (t) => {
  const popup = await openPopup("lazy-long", { higgsfieldKey: HF_CREDENTIAL }, failingServer());
  t.after(popup.close);
  const { $ } = popup;

  $("mainText").value = chapterOf(30);
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.equal($("planHeader").textContent, "20 段・費用以 Higgsfield 帳單為準");
  assert.equal(
    $("chapterStatus").textContent,
    "分鏡好了：確認段數和費用說明後按「開始生成」。要改內容可以展開「分鏡」。一次最多 20 段：文字比較長，後面的部分沒有排進分鏡（可以分次貼上）。",
  );
  assert.equal(popup.storage.chapterDraft.scenes.length, 20);
  // The 20th scene is the 20th stretch of the text, in order. Since brief 022 a scene is filled before the next
  // opens: the first holds 第1幕 whole and the short opening sentence of 第2幕 (200 + 1 + 4 of 240 characters),
  // and so on down — the 20th is the rest of 第20幕 and the opening sentence of 第21幕, where the plan stops.
  const drafted = popup.storage.chapterDraft.scenes.map((scene) => scene.prompt);
  assert.equal(drafted[0], `第1幕。${"景".repeat(195)}。\n第2幕。\n\n${LAZY_SHOT_SUFFIX}`);
  assert.equal(drafted[19], `${"景".repeat(194)}。\n第21幕。\n\n${LAZY_SHOT_SUFFIX}`);
  assert.deepEqual(drafted, lazyScenes(chapterOf(30)).map((scene) => scene.prompt));
  assert.equal(drafted.join("").includes("第22幕"), false, "what came after the 20th scene is in none");

  await $("startBatch").fire("click");
  await popup.settle();
  const [batch] = popup.requests.filter((request) => request.path === "/batches");
  assert.equal(batch.body.scenes.length, 20);
  assert.equal(batch.body.provider, "higgsfield");

  // A text that fits says nothing of the kind.
  $("mainText").value = chapterOf(20);
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.equal($("planHeader").textContent, "20 段・費用以 Higgsfield 帳單為準");
  assert.equal($("chapterStatus").textContent, "分鏡好了：確認段數和費用說明後按「開始生成」。要改內容可以展開「分鏡」。");
});

test("popup, a saved LLM setup that would have demanded a key (智慧, a cloud base URL, no key): the plan is made without asking for anything; an empty text is an error, not a request", async (t) => {
  // Before brief 018 this storage opened the settings on the LLM key field at 製作影片.
  const popup = await openPopup("was-llm-keyless", { splitMode: "llm", llmBaseUrl: CLOUD_LLM_BASE_URL }, failingServer());
  t.after(popup.close);
  const { $ } = popup;
  assert.deepEqual(popup.storage, {});
  $("mainText").value = chapterOf(2);
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.equal($("settingsView").hidden, true);
  assert.equal($("settingsNotice").textContent, "");
  assert.equal(popup.requests.filter((request) => request.path === "/split-lazy").length, 1);
  assert.equal(popup.requests.some((request) => request.path === "/split"), false);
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
  const block = APP_HTML.match(/<div id="higgsfieldAccount">([\s\S]*?)\n  <\/div>/);
  assert.ok(block, "the account is one block of the settings view");
  assert.ok(APP_HTML.indexOf('<div id="settingsView" hidden>') < APP_HTML.indexOf('<div id="higgsfieldAccount">'));
  for (const id of ["accountStatus", "accountLogin", "accountLogout", "accountNote"]) {
    assert.ok(block[1].includes(`id="${id}"`), id);
    assert.equal(APP_HTML.split(`id="${id}"`).length - 1, 1, id);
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
  assert.equal(/還不會用來生成影片|生成仍然使用/.test(APP_HTML + POPUP_JS), false);

  // The fallback: the API credential field, one password input, in a block of its own — after
  // the account (the login comes first), before the notes and the 進階 fold, and never hidden.
  assert.equal(block[1].includes('id="higgsfieldKey"'), false);
  assert.match(APP_HTML, /<input id="higgsfieldKey" type="password" autocomplete="off"/);
  // (Brief 020: what the login can be told — its model, its character image — sits between the two, with the account it belongs to.)
  const order = ['<div id="settingsView" hidden>', 'id="serverUrl"', '<div id="higgsfieldAccount">', '<div id="higgsfieldTools">', '<div id="higgsfieldKeyField">', '<div id="lazyNote"', '<details id="settingsAdvanced">'].map((mark) => APP_HTML.indexOf(mark));
  assert.ok(order.every((at) => at !== -1), order.join(","));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.equal(APP_HTML.split('type="password"').length - 1, 1);
  assert.equal(APP_HTML.split("<section").length - 1, 2);
  assert.equal(APP_HTML.split('class="card"').length - 1, 2);
  // Nothing of the login is a setting: no storage key for it, so nothing of it is ever written to chrome.storage.
  for (const key of PERSISTED) {
    assert.equal(/account|auth|token|login|state/i.test(key), false, key);
  }

  // The wiring: one place opens a tab; the popup knows no authorization host of its own. What that place is
  // handed is the URL the server gave for a login — or, since brief 020, one of the extension's own two pages.
  assert.equal(POPUP_JS.split("chrome.tabs.create(").length - 1, 1);
  assert.match(POPUP_JS, /await chrome\.tabs\.create\(\{ url \}\);/);
  assert.match(POPUP_JS, /async function openTab\(url\) \{\n  await chrome\.tabs\.create\(\{ url \}\);\n\}/);
  assert.deepEqual(
    [...POPUP_JS.matchAll(/openTab\(([^)]*\)?)\)/g)].map(([, argument]) => argument),
    ["url", "url", 'chrome.runtime.getURL("app.html")', 'chrome.runtime.getURL("app.html#settings")'],
    "the definition, the login's URL, and the two pages of the launcher",
  );
  assert.match(POPUP_JS, /\$\("accountLogin"\)\.addEventListener\("click", loginAccount\);/);
  assert.match(POPUP_JS, /\$\("accountLogout"\)\.addEventListener\("click", logoutAccount\);/);
  for (const source of [POPUP_JS, API_JS_SOURCE, APP_HTML, JSON.stringify(MANIFEST)]) {
    assert.equal(/higgsfield\.ai|_clerk|oauth-authorization-server|github\.io/i.test(source), false);
    assert.equal(/access_token|refresh_token|code_verifier|client_secret/i.test(source), false);
  }
  // Opening a tab needs no permission of its own. (The two after `scripting` are the side panel's: brief 022.)
  assert.deepEqual(MANIFEST.permissions, ["storage", "activeTab", "scripting", "sidePanel", "tabs"]);
  assert.deepEqual(MANIFEST.host_permissions, ["http://127.0.0.1/*", "http://localhost/*"]);
  // Brief 018: Higgsfield is not one option among several — no other is offered.
  assert.equal(DEFAULT_PROVIDER, "higgsfield");
  assert.equal(/<option value="(pika|fal|comfy)"/.test(APP_HTML), false);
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
  // The login asked nothing of the routes the popup no longer uses, and generated nothing.
  assert.deepEqual(strayRequests(popup), []);
  assert.equal(popup.requests.some((request) => request.path === "/generate" || request.path === "/batches"), false);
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
  const old = await openPopup("account-old", {}, vividServer(), handTimers().globals);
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
  const popup = await openPopup(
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
 * Exports of api.js that belong to what the popup no longer offers — pika and fal, local
 * generation, the text LLM, models by Hugging Face link. They stay in the file (like the
 * adapters and the server routes they go with); `popup.js` imports none of them.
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
  "splitText",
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

test("brief 018: popup.js imports nothing of the hidden providers — and api.js still has every one of those exports", () => {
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
  // What it needs for the one path: the plan, the request — by login or by credential (brief 019) — and the account.
  for (const name of ["buildLazySplitBody", "splitLazy", "generationAuth", "buildBodyFor", "generate", "createBatch", "getBatch", "stitchBatch", "regenerateScene", "usableSettings", "startLogin", "authStatus", "logout", "HIGGSFIELD_COST_NOTE"]) {
    assert.ok(imported.includes(name), name);
  }
  // The routes it can reach are the ones of that path: no /split, no /models, by any spelling.
  assert.equal(/["'`/]split(?!-lazy)\b|\/models/.test(POPUP_JS), false);
});

test("brief 018: usableSettings — a saved comfy provider, a local model, an LLM setup and another provider's key are ignored; only what Higgsfield takes is restored", () => {
  // An install left on 全本機模式: nothing of it comes back but the clip length, which Wan 3.0 also takes.
  assert.deepEqual(
    usableSettings({ provider: "comfy", model: "wan2.2-ti2v-5b", duration: "5", splitMode: "llm", llmBaseUrl: "http://127.0.0.1:11434/v1", llmModel: "hf.co/unsloth/Qwen4-35B-A3B-GGUF:UD-Q3_K_XL", llmMature: "off" }),
    { duration: "5" },
  );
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
  const everything = Object.fromEntries([...PERSISTED, ...RETIRED_KEYS, "chapterDraft", "singleJob", "bogus"].map((key) => [key, key === "duration" ? "5" : key === "resolution" ? "480p" : "x"]));
  assert.deepEqual(Object.keys(usableSettings(everything)), PERSISTED);
});

test("brief 018, popup: a clip length and a resolution left from another provider do not fail every request — the resolution falls back to Higgsfield's default, and the clip length is measured from the text (brief 023)", async (t) => {
  // pika allowed 1 s clips; a hand-edited or older install may hold a resolution Wan 3.0 does not have.
  const popup = await openPopup("stale-limits", { provider: "pika", duration: "1", resolution: "4k", higgsfieldKey: HF_CREDENTIAL, quickSingle: "1", mainText: "a cat walks in" }, failingServer());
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
  const popup = await openPopup("stale-batch", stored, failingServer());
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
  const popup = await openPopup("login-generates", {}, generatingServer(account, generated), { ...timers.globals, setInterval: () => 0, clearInterval() {} });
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
      body: { provider: "higgsfield", model: WAN, scenes: lazyScenes(text).map(({ prompt }) => ({ prompt, durationSec: secondsOf(prompt), resolution: "480p" })) },
    },
  ]);
  assert.equal(Object.hasOwn(generated[1], "apiKey"), false);
  assert.equal($("settingsView").hidden, true);
  assert.equal($("settingsNotice").textContent, "");
  // What became of the scenes is Higgsfield's answer, shown as it is — not a demand for a key.
  assert.equal($("chapterStatus").textContent, "沒有任何一段成功，無法合併");
  assert.equal(/憑證|API key|登入/.test($("chapterStatus").textContent + $("status").textContent), false);

  // Nothing that generates carried a credential, nothing of one — or of the login — was stored.
  assert.deepEqual(strayRequests(popup), []);
  for (const request of popup.requests) {
    assert.equal(/apiKey|keyId|secret/i.test(JSON.stringify(request.body ?? {})), false, `${request.method} ${request.path}`);
  }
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
  const popup = await openPopup("login-over-saved-key", stored, server, handTimers().globals);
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
  const popup = await openPopup("login-unknown", { quickSingle: "1", mainText: "a cat walks in" }, server, handTimers().globals);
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
  assert.deepEqual(MANIFEST.permissions, ["storage", "activeTab", "scripting", "sidePanel", "tabs"], "the side panel, and the address of the tab beside it");
  assert.deepEqual(MANIFEST.host_permissions, ["http://127.0.0.1/*", "http://localhost/*"]);
  assert.deepEqual(MANIFEST.background, { service_worker: "background.js" });
  assert.equal(Object.hasOwn(MANIFEST, "options_page"), false);
  // The launcher stays a file of the extension, where it was — unreferenced, not deleted.
  assert.match(LAUNCHER_HTML, /<button id="openApp" type="button" class="primary">開啟完整介面<\/button>/);
  // Both documents are run by the one popup.js — no second copy of the logic, and no inline script (MV3 forbids one).
  for (const [name, html] of [["app.html", APP_HTML], ["popup.html", LAUNCHER_HTML]]) {
    assert.deepEqual([...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)].map(([, attrs, body]) => [attrs.trim(), body]), [['type="module" src="popup.js"', ""]], name);
    assert.equal(/\son\w+=/.test(html), false, `${name}: no inline handler`);
  }
  // The document says which it is: popup.html is the launcher, app.html says nothing.
  assert.match(LAUNCHER_HTML, /<body data-page="launcher">/);
  assert.equal(/data-page/.test(APP_HTML), false);
  assert.match(POPUP_JS, /const LAUNCHER = document\.body\?\.dataset\?\.page === "launcher";/);
  assert.match(POPUP_JS, /await \(LAUNCHER \? startLauncher\(\) : startApp\(\)\);/);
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
    assert.equal(APP_HTML.split(` id="${id}"`).length - 1, 1, id);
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
  const settings = await openPopup("app-settings", {}, accountServer(account), handTimers().globals, { hash: "#settings" });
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
    const main = await openPopup(`app-main-${hash.length}`, {}, accountServer(account), handTimers().globals, { hash });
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
  const popup = await openPopup("app-grab", { sourceTab: 41 }, vividServer(), {}, { scripting, activeTab: { id: 7 } });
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
  const popup = await openPopup("model", { quickSingle: "1", mainText: "a cat walks in" }, toolServer(account, tools, generated), handTimers().globals);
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
    scenes: lazyScenes(text).map(({ prompt }) => ({ prompt, durationSec: secondsOf(prompt), resolution: "480p" })),
  });
  for (const body of generated) {
    assert.equal(Object.hasOwn(body, "apiKey"), false);
    assert.equal(/providerOptions/.test(JSON.stringify(body)), false, "the choice is a field of its own, never an escape hatch");
  }
  assert.deepEqual(strayRequests(popup), []);

  // Reopened: the choice is back before any list is — as an option of its own — and the list, once loaded, keeps it.
  const reopened = await openPopup("model-reopened", popup.storage, toolServer(account, { models: [MODELS_OF_THE_ACCOUNT[1]] }), handTimers().globals);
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
  const popup = await openPopup("model-by-key", { higgsfieldKey: HF_CREDENTIAL, higgsfieldModel: "kling-3.0", useCharacter: "1", quickSingle: "1", mainText: "a cat walks in" }, toolServer(account, { models: MODELS_OF_THE_ACCOUNT }, generated), handTimers().globals);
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
  const old = await openPopup("model-old-server", {}, accountServer({ authenticated: true }), handTimers().globals);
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
  const popup = await openPopup("credits", {}, toolServer(account, tools, generated), handTimers().globals);
  t.after(popup.close);
  const { $ } = popup;
  assert.deepEqual(popup.requests.map(line), ["GET /health"], "no plan: nothing to quote");
  assert.equal($("creditsNote").textContent, "");

  const text = chapterOf(2);
  const scenes = lazyScenes(text);
  $("mainText").value = text;
  await $("makeVideo").fire("click");
  await popup.settle();
  // The account's models first (brief 022: the chosen model's prompt limit sizes the scenes — these two report
  // none, so the body is what it was). The plan, then: is a login held? It is — a quote for exactly this plan, and the balance.
  assert.deepEqual(popup.requests.slice(1), [
    { method: "GET", path: "/mcp/models", body: undefined },
    { method: "POST", path: "/split-lazy", body: { text, maxScenes: 21 } },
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
  const popup = await openPopup("credits-failing", {}, toolServer(account, tools, generated), handTimers().globals);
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
  const popup = await openPopup("character", { quickSingle: "1", mainText: "a cat walks in" }, toolServer(account, tools, generated), handTimers().globals);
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
  assert.equal(/providerOptions|medias|media_id/.test(POPUP_JS + API_JS_SOURCE + APP_HTML), false, "a media id never comes to the browser");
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
  const [head, prompt, status] = popup.$("plan").children[n - 1].children;
  return { prompt, status, action: head.children[1] };
}

/** Everything the page says: the text of every declared element, and of every scene row with what its textarea holds. */
function pageText(popup) {
  const said = [...APP_HTML.matchAll(/ id="([^"]+)"/g)].map(([, id]) => popup.$(id).textContent);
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
  const placed = APP_HTML.match(/<button id="startBatch" type="button" class="primary">開始生成<\/button>\s*<button id="regenerateAll" type="button" hidden>全部重生<\/button>\s*<div id="regenerateAllNote" class="note" hidden>([^<]+)<\/div>/);
  assert.ok(placed, "the button and its note follow 開始生成, inside the confirm step of card 2");
  const note = placed[1];
  assert.match(note, /ip_detected/);
  assert.match(note, /原樣重送通常會再被擋/);
  assert.match(note, /請先展開「分鏡」改寫那一段，再按「全部重生」/);
  assert.match(note, /成功的片段不動/);
  assert.match(note, /ViVid 不會替你改寫/, "no automatic rewriting: there is no LLM in this build");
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
  const popup = await openPopup("retry-visible", {}, server, timers.globals);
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
  popup = await openPopup("retry-all", { higgsfieldKey: HF_CREDENTIAL, chapterDraft: savedBatch(5) }, serverWith(retryRoutes(state, { seen })), { ...timers.globals, ...kept.globals });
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
  const popup = await openPopup("retry-refused", { higgsfieldKey: HF_CREDENTIAL, chapterDraft: savedBatch(5) }, serverWith(retryRoutes(state, { refuse })), timers.globals);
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

/** Every id app.html declared as the full page of brief 020 (v15), in document order. The side panel is the same document. Brief 023 added one: `durationNote`. */
const APP_IDS = [
  "openSettings", "mainView", "serverDown", "serverDownText", "serverDownSettings", "serverHost", "mainText", "grabFull", "grab", "textCount",
  "grabStatus", "quickSingle", "modeNote", "videoAdvanced", "notes", "estimate", "makeVideo", "singleArea", "status", "cost", "result",
  "chapterArea", "confirm", "planHeader", "creditsNote", "startBatch", "regenerateAll", "regenerateAllNote", "planDetails", "plan",
  "chapterStatus", "chapterResult", "settingsView", "closeSettings", "settingsNotice", "serverUrl", "checkHealth", "healthResult",
  "higgsfieldAccount", "accountStatus", "accountLogin", "accountLogout", "accountNote", "higgsfieldTools", "higgsfieldModel",
  "higgsfieldModelNote", "characterFile", "characterRemove", "characterStatus", "useCharacter", "higgsfieldKeyField", "higgsfieldKey",
  "higgsfieldKeySaved", "higgsfieldKeyClear", "higgsfieldNote", "lazyNote", "settingsAdvanced", "duration", "durationNote", "resolution",
];

test("brief 022, app.html is the side panel's document: the ids and storage keys of the full page, unchanged (but for the one note brief 023 added), and CSS that fits a panel about 400 px wide", () => {
  assert.deepEqual([...APP_HTML.matchAll(/ id="([^"]+)"/g)].map(([, id]) => id), APP_IDS, "no id removed, renamed or moved — and none added but durationNote");
  assert.equal(new Set(APP_IDS).size, APP_IDS.length);
  // What is kept in chrome.storage.local goes by the same names: the fields, the plan, the last clip, the noted tab.
  assert.deepEqual(PERSISTED, ["serverUrl", "higgsfieldKey", "duration", "resolution", "higgsfieldModel", "useCharacter", "mainText", "notes", "quickSingle"]);
  assert.match(POPUP_JS, /\nconst CHAPTER_KEY = "chapterDraft";\nconst SINGLE_KEY = "singleJob";\n/);
  assert.match(POPUP_JS, /\nconst SOURCE_TAB_KEY = "sourceTab";\n/);
  // No field was added for the scene size (it is read from the model, never typed) and none for the clip length (brief 023: measured from the text — its element is a read-only display).
  assert.equal(APP_HTML.split("<input").length - 1, 6);
  assert.equal(APP_HTML.split("<textarea").length - 1, 2);
  assert.equal(APP_HTML.split("<select").length - 1, 2);
  assert.match(APP_HTML, /<input id="duration" type="text" value="自動" readonly>/);

  const [, style] = APP_HTML.match(/<style>([\s\S]*?)<\/style>/);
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
  assert.ok(APP_HTML.includes("抓的是這個面板旁邊、目前顯示的那個分頁"));
  assert.equal(APP_HTML.includes("按下工具列 ViVid 圖示時所在的那個分頁"), false);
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
  const popup = await openPopup("panel-grab", { sourceTab: 41 }, vividServer(), {}, { scripting, permissions, activeTab: { id: 7, url: "https://novel.example/book/1/ch/3?p=2#top" } });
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

test("brief 022, popup: a plan is sized by the chosen model's prompt limit — fewer, fuller scenes; no limit or no login leaves the body as it was; 20 scenes is still the most; the clip length follows each scene's text (brief 023)", async (t) => {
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
  const popup = await openPopup("sized-plan", { higgsfieldModel: "kling-3.0" }, toolServer(account, tools, generated), handTimers().globals);
  t.after(popup.close);
  const { $ } = popup;
  const READY = "分鏡好了：確認段數和費用說明後按「開始生成」。要改內容可以展開「分鏡」。";
  const CUT = "一次最多 20 段：文字比較長，後面的部分沒有排進分鏡（可以分次貼上）。";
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
  const text = chapterOf(30); // 6058 characters: 21 scenes and more at 240 a scene

  // The model of the settings takes 2000 characters: the server is asked for the list, and the plan for scenes of 2000 − 185.
  const kling = await planWith("kling-3.0", text);
  assert.deepEqual(kling.asked.slice(0, 2), [
    { method: "GET", path: "/mcp/models", body: undefined },
    { method: "POST", path: "/split-lazy", body: { text, maxScenes: 21, charsPerScene: 1815 } },
  ]);
  assert.equal($("planHeader").textContent, "4 段・費用以 Higgsfield 帳單為準");
  assert.deepEqual(kling.prompts.map((prompt) => prompt.length), [1999, 1994, 1994, 782], "full to the limit, never over it; the last holds what is left");
  assert.equal($("chapterStatus").textContent, `${READY}每段依模型的 prompt 上限（2000 字）盡量排滿，最多 1815 字原文。`, "nothing was cut off: the whole text is in the plan");
  for (const n of [1, 15, 30]) {
    assert.ok(kling.prompts.join("\n").includes(`第${n}幕。`), `第${n}幕`);
  }
  // Brief 023: the clip length follows the size. Scenes filled to a 2000-character limit are 30 s clips (the last,
  // 782 characters, 17 s) — said under the field, which itself only says 自動 — and that is what is quoted for the plan.
  assert.equal($("duration").value, "自動");
  assert.deepEqual(kling.prompts.map(secondsOf), [30, 30, 30, 17]);
  assert.equal($("durationNote").textContent, "依每段字數決定，2–30 秒。目前的分鏡：每段 17–30 秒");
  assert.deepEqual(kling.asked.find((request) => request.path === "/quote").body, { scenes: kling.prompts.map((prompt) => ({ prompt, durationSec: secondsOf(prompt) })), account: { model: "kling-3.0" } });

  // A model that reports no limit: nothing about size goes out, and the plan is the one of before — 20 scenes, the rest left out.
  const wan = await planWith("wan-3.0", text);
  assert.deepEqual(wan.asked[1], { method: "POST", path: "/split-lazy", body: { text, maxScenes: 21 } });
  assert.equal($("planHeader").textContent, "20 段・費用以 Higgsfield 帳單為準");
  assert.equal($("chapterStatus").textContent, `${READY}${CUT}`);
  assert.deepEqual(wan.prompts, lazyScenes(text).map((scene) => scene.prompt));
  assert.ok(kling.prompts.length < wan.prompts.length / 4 && Math.min(...kling.prompts.slice(0, -1).map((prompt) => prompt.length)) > 4 * Math.max(...wan.prompts.map((prompt) => prompt.length)), "fewer scenes, each several times fuller");

  // A wider limit, a single scene; auto, the smallest limit any listed model reports.
  const cinema = await planWith("cinema-studio-4.0", text);
  assert.deepEqual(cinema.asked[1].body, { text, maxScenes: 21, charsPerScene: 9815 });
  assert.equal($("planHeader").textContent, "1 段・費用以 Higgsfield 帳單為準");
  const auto = await planWith("auto", text);
  assert.deepEqual(auto.asked[1].body, { text, maxScenes: 21, charsPerScene: 1815 });
  assert.deepEqual(auto.prompts, kling.prompts);

  // The list is read anew for each plan: a model that now reports 800 gets scenes of 615 — and a text too long
  // even so still stops at 20 scenes and still says so.
  tools.models = [...tools.models, { id: "short-prompt", purpose: "", promptMax: 800 }];
  const short = await planWith("short-prompt", text);
  assert.deepEqual(short.asked[1].body, { text, maxScenes: 21, charsPerScene: 615 });
  assert.equal($("planHeader").textContent, "10 段・費用以 Higgsfield 帳單為準");
  assert.ok(short.prompts.every((prompt) => prompt.length <= 800));
  const long = chapterOf(80);
  const cut = await planWith("short-prompt", long);
  assert.deepEqual(cut.asked[1].body, { text: long, maxScenes: 21, charsPerScene: 615 });
  assert.equal($("planHeader").textContent, "20 段・費用以 Higgsfield 帳單為準");
  assert.equal(cut.prompts.length, 20);
  assert.equal($("chapterStatus").textContent, `${READY}每段依模型的 prompt 上限（800 字）盡量排滿，最多 615 字原文。${CUT}`);
  assert.deepEqual(cut.prompts, lazySplit(long, { maxScenes: 21, charsPerScene: 615 }).scenes.slice(0, 20).map((scene) => scene.prompt));

  // The settings say what the chosen model's limit means for a plan — and nothing about one for a model that reports none.
  await $("openSettings").fire("click");
  await popup.settle();
  assert.equal($("higgsfieldModelNote").textContent, "已載入 4 個影片模型。這個模型的 prompt 上限是 800 字：分鏡每段會盡量排滿 615 字（已扣掉固定的鏡頭描述）。");
  $("higgsfieldModel").value = "wan-3.0";
  await $("higgsfieldModel").fire("change");
  assert.equal($("higgsfieldModelNote").textContent, "已載入 4 個影片模型。");
  $("higgsfieldModel").value = "kling-3.0";
  await $("higgsfieldModel").fire("change");
  assert.equal($("higgsfieldModelNote").textContent, "已載入 4 個影片模型。這個模型的 prompt 上限是 2000 字：分鏡每段會盡量排滿 1815 字（已扣掉固定的鏡頭描述）。");
  await $("closeSettings").fire("click");
  await popup.settle();

  // Logged out: the server refuses the list (401), so there is no limit to go by, whatever was read before.
  account.authenticated = false;
  const loggedOut = await planWith("kling-3.0", text);
  assert.deepEqual(loggedOut.asked.slice(0, 2), [
    { method: "GET", path: "/mcp/models", body: undefined },
    { method: "POST", path: "/split-lazy", body: { text, maxScenes: 21 } },
  ]);
  assert.equal($("chapterStatus").textContent, `${READY}${CUT}`);
  assert.deepEqual(loggedOut.prompts, wan.prompts);

  // Planning generated nothing, and every body that named a size named a whole number the server takes.
  assert.deepEqual(generated, []);
  assert.deepEqual(strayRequests(popup), []);
  for (const { path, body } of popup.requests) {
    if (path === "/split-lazy" && Object.hasOwn(body, "charsPerScene")) {
      assert.ok(Number.isInteger(body.charsPerScene) && body.charsPerScene >= SERVER_LAZY_RANGE.min && body.charsPerScene <= SERVER_LAZY_RANGE.max, String(body.charsPerScene));
    }
  }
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
  assert.ok(APP_HTML.includes(`<div id="durationNote" class="note">${DURATION_NOTE}</div>`));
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
  const fold = APP_HTML.match(/<details id="settingsAdvanced">([\s\S]*?)<\/details>/)[1];
  // The label says it is automatic; the field cannot be typed in; the note under it says the rule.
  assert.match(fold, /<label for="duration">每段秒數（自動）<\/label>\s*<input id="duration" type="text" value="自動" readonly>\s*<div id="durationNote" class="note">依每段字數決定，2–30 秒<\/div>/);
  assert.equal(/每段秒數(?!（自動）)/.test(fold), false, "the label is never without （自動）");
  // No field was added in its place: the fold holds that one input and the resolution's select, as before.
  assert.equal(fold.split("<input").length - 1, 1);
  assert.equal(fold.split("<select").length - 1, 1);
  assert.equal(fold.split("<textarea").length - 1, 0);
  assert.equal(APP_HTML.split(" readonly").length - 1, 1);
  // 解析度: unchanged, and still the owner's to choose.
  assert.match(fold, /<label>解析度\s*<select id="resolution">\s*<option value="480p" selected>480p<\/option>\s*<option value="720p">720p<\/option>\s*<option value="1080p">1080p<\/option>\s*<\/select>\s*<\/label>/);
  assert.equal(/<select id="resolution"[^>]*(disabled|readonly)/.test(APP_HTML), false);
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
  const popup = await openPopup("auto-duration", { duration: "12" }, toolServer(account, tools, generated), handTimers().globals);
  t.after(popup.close);
  const { $ } = popup;

  // Before any plan: the field says 自動 — not the 12 s an earlier version stored — and the note says the rule.
  assert.equal($("duration").value, "自動");
  assert.equal($("durationNote").textContent, "依每段字數決定，2–30 秒");
  assert.deepEqual(popup.storage, { duration: "12" }, "what was stored is left alone");

  // Three scenes of three sizes: the chunker's own cut of this text.
  const text = [paragraphOf(230, "第一幕。"), paragraphOf(30, "第二幕。"), paragraphOf(230, "第三幕。")].join("\n\n");
  const scenes = lazyScenes(text);
  assert.deepEqual(scenes.map(({ prompt }) => prompt.length), [420, 216, 411]);
  $("mainText").value = text;
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.equal($("planHeader").textContent, "3 段・費用以 Higgsfield 帳單為準");
  // The quote: one length per scene, each from its own prompt — 420 characters are 9 s, 216 are 5 s, 411 are 9 s.
  const quoted = popup.requests.filter((request) => request.path === "/quote");
  assert.deepEqual(quoted.map((request) => request.body), [
    { scenes: [{ prompt: scenes[0].prompt, durationSec: 9 }, { prompt: scenes[1].prompt, durationSec: 5 }, { prompt: scenes[2].prompt, durationSec: 9 }] },
  ]);
  // The note under the field now says what this plan's clips are.
  assert.equal($("durationNote").textContent, "依每段字數決定，2–30 秒。目前的分鏡：每段 5–9 秒");
  assert.equal($("duration").value, "自動");
  // The length is not stored with the plan (it is what the prompt measures), and the old setting is not written over.
  assert.deepEqual(popup.storage.chapterDraft.scenes.map((scene) => Object.keys(scene)), [["title", "prompt", "id"], ["title", "prompt", "id"], ["title", "prompt", "id"]]);
  assert.equal(popup.storage.duration, "12");

  // The owner tries the field anyway (a browser does not let them; the stub does): nothing is saved, nothing changes.
  $("duration").value = "8";
  await $("duration").fire("input");
  await $("duration").fire("change");
  assert.equal(popup.storage.duration, "12", "not written over");
  assert.equal($("durationNote").textContent, "依每段字數決定，2–30 秒。目前的分鏡：每段 5–9 秒");

  // The owner rewrites the short scene into a long one, and trims the first: the note follows as they type.
  const long = "雨".repeat(1000);
  sceneRow(popup, 2).prompt.value = long;
  await sceneRow(popup, 2).prompt.fire("input");
  assert.equal($("durationNote").textContent, "依每段字數決定，2–30 秒。目前的分鏡：每段 9–21 秒");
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
      { prompt: scenes[2].prompt, durationSec: 9, resolution: "720p" },
    ],
  }]);
  // Not one global value: nothing that went out carried the 8 that was typed, or the 12 that was stored.
  for (const { path, body } of popup.requests) {
    for (const scene of body?.scenes ?? []) {
      assert.equal(scene.durationSec, secondsOf(scene.prompt), `${path}: ${scene.prompt.length} characters`);
      assert.equal(scene.durationSec === 8 || scene.durationSec === 12, false, path);
    }
  }
  assert.equal(popup.storage.duration, "12");
  assert.deepEqual(strayRequests(popup), []);
});

test("brief 023, popup: a plan edited through its textareas without an input event (pasted by a script, restored by the browser) is still measured when it is sent", async (t) => {
  const generated = [];
  const popup = await openPopup("auto-duration-sync", { higgsfieldKey: HF_CREDENTIAL }, toolServer({ authenticated: false }, {}, generated), handTimers().globals);
  t.after(popup.close);
  const { $ } = popup;
  $("mainText").value = chapterOf(2);
  await $("makeVideo").fire("click");
  await popup.settle();
  assert.equal($("durationNote").textContent, "依每段字數決定，2–30 秒。目前的分鏡：每段 8–9 秒", "390 characters and 381: 9 s and 8 s");
  const long = "雪".repeat(1393);
  sceneRow(popup, 2).prompt.value = long; // no input event
  await $("startBatch").fire("click");
  await popup.settle();
  assert.deepEqual(generated[0].scenes.map((scene) => [scene.prompt.length, scene.durationSec]), [[390, 9], [1393, 30]]);
  assert.equal($("durationNote").textContent, "依每段字數決定，2–30 秒。目前的分鏡：每段 9–30 秒");
});

test("brief 023, popup: 重生 and 全部重生 measure the prompt again — an edited scene is sent with the length its new text asks for", async (t) => {
  const timers = handTimers();
  const state = { scenes: [failed("s1"), done("s2"), failed("s3", NSFW_REJECTED), failed("s4")], stitched: true };
  const popup = await openPopup("retry-measured", { higgsfieldKey: HF_CREDENTIAL, chapterDraft: savedBatch(4) }, serverWith(retryRoutes(state)), timers.globals);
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
  const popup = await openPopup("single-measured", { higgsfieldKey: HF_CREDENTIAL, quickSingle: "1", duration: "12" }, toolServer({ authenticated: false }, {}, generated), handTimers().globals);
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

test("these tests never used the real fetch", () => {
  // Runs last: every request above went to a fake handed in, or to a popup's own stand-in.
  assert.deepEqual(USED_THE_REAL_FETCH, []);
});
