import assert from "node:assert/strict";
import test from "node:test";

import {
  MODELS,
  batchVideoUrl,
  buildGenerateBody,
  composePrompt,
  createBatch,
  estimateCost,
  generate,
  getBatch,
  health,
  pollUntilDone,
  regenerateScene,
  splitText,
  stitchBatch,
  videoUrl,
} from "../api.js";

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
