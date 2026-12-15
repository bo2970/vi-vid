import assert from "node:assert/strict";
import test from "node:test";

import { readFileSync } from "node:fs";

import {
  DEFAULT_TARGET_LANG,
  DRAFT_FIELDS,
  LEGACY_FIELDS,
  MODELS,
  PERSISTED,
  SETTINGS_FIELDS,
  TARGET_LANGS,
  TRANSLATE_SEGMENT_CHARS,
  UPDATE_SERVER_MESSAGE,
  batchVideoUrl,
  buildGenerateBody,
  clipText,
  composePrompt,
  createBatch,
  estimateCost,
  generate,
  getBatch,
  getJob,
  health,
  joinTranslation,
  looksTooShort,
  maskKey,
  pollUntilDone,
  regenerateScene,
  remoteHost,
  segmentText,
  splitText,
  stitchBatch,
  translateSegments,
  translateText,
  translationProgress,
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
  for (const key of ["provider", "model", "duration", "resolution", "defaultTargetLang"]) {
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

// ---- Translation ----------------------------------------------------------------------------

/** No lone surrogate at either end of `segment`. */
function wholeCharacters(segment) {
  const first = segment.charCodeAt(0);
  const last = segment.charCodeAt(segment.length - 1);
  return !(first >= 0xdc00 && first <= 0xdfff) && !(last >= 0xd800 && last <= 0xdbff);
}

/** The three things every segmentation must hold to. */
function assertSegments(source, limit) {
  const segments = segmentText(source, limit);
  assert.equal(segments.join(""), source);
  for (const segment of segments) {
    assert.ok(segment.length >= 1 && segment.length <= limit, `a segment of ${segment.length} at limit ${limit}`);
    assert.ok(wholeCharacters(segment), "a surrogate pair was split");
  }
  return segments;
}

test("the target languages: 繁中 first and by default, then 简中, English, 日本語", () => {
  assert.deepEqual(TARGET_LANGS.map(([code]) => code), ["zh-TW", "zh-CN", "en", "ja"]);
  assert.deepEqual(TARGET_LANGS.map(([, label]) => label), ["繁體中文", "简体中文", "English", "日本語"]);
  assert.equal(DEFAULT_TARGET_LANG, "zh-TW");
  assert.ok(TRANSLATE_SEGMENT_CHARS <= 3000); // what one /translate call takes
});

test("segmentText: the segments put back together are the original text, none over the limit", () => {
  assert.deepEqual(segmentText(""), []);
  assert.deepEqual(segmentText(undefined), []);
  assert.deepEqual(segmentText("短短一段。"), ["短短一段。"]);
  assert.deepEqual(segmentText("x".repeat(TRANSLATE_SEGMENT_CHARS)), ["x".repeat(TRANSLATE_SEGMENT_CHARS)]);
  assert.equal(segmentText("x".repeat(TRANSLATE_SEGMENT_CHARS + 1)).length, 2);

  const chapter = "第一章 夜\n\n" + "他推開門，走進了雨裡。她在橋下等著，手裡提著一盞燈。\n\n".repeat(400);
  const segments = assertSegments(chapter, TRANSLATE_SEGMENT_CHARS);
  assert.equal(segments.length, Math.ceil(chapter.length / TRANSLATE_SEGMENT_CHARS));
  for (const limit of [3000, 1000, 333, 50, 7, 2]) {
    assertSegments(chapter, limit);
  }
  // No boundary of any kind: cut at the limit.
  assert.deepEqual(segmentText("x".repeat(25), 10), ["x".repeat(10), "x".repeat(10), "x".repeat(5)]);
  // Whitespace only, or with a long run of it, is carried along like anything else.
  assertSegments(" \n\n ".repeat(50), 16);
  assertSegments("字".repeat(30) + "\n".repeat(40) + "字".repeat(30), 16);
});

test("segmentText: a surrogate pair is never split", () => {
  assert.deepEqual(segmentText("ab😀cd", 3), ["ab", "😀c", "d"]);
  assert.deepEqual(segmentText("😀😀😀", 3), ["😀", "😀", "😀"]);
  assert.deepEqual(segmentText("😀😀😀", 2), ["😀", "😀", "😀"]);
  // A limit under 2 could not hold a pair: 2 is the floor.
  assert.deepEqual(segmentText("😀😀", 1), ["😀", "😀"]);
  assert.deepEqual(segmentText("abc", 0), ["ab", "c"]);

  // Texts of emoji, CJK, punctuation and whitespace in every mix, at limits that land everywhere.
  const alphabet = ["😀", "🌧️", "𠀋", "字", "a", " ", "\n", "\n\n", "。", ". ", "！", "…"];
  let seed = 20261215;
  const next = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed;
  };
  for (let round = 0; round < 300; round += 1) {
    let source = "";
    for (let i = 0, length = 1 + (next() % 120); i < length; i += 1) {
      source += alphabet[next() % alphabet.length];
    }
    assertSegments(source, 2 + (next() % 40));
  }
});

test("segmentText: a cut falls on a paragraph boundary when there is one, then a line, a sentence, a space", () => {
  const paragraph = "他推開門，走進了雨裡。她在橋下等著，手裡提著一盞燈，燈光在水面上碎成一片。"; // 37 characters
  const paragraphs = Array.from({ length: 40 }, (_, i) => `${i + 1}. ${paragraph}`);
  const chapter = paragraphs.join("\n\n");
  const segments = assertSegments(chapter, 200);
  assert.ok(segments.length > 5);
  for (const segment of segments.slice(0, -1)) {
    assert.ok(segment.endsWith("\n\n"), JSON.stringify(segment.slice(-12)));
    assert.ok(segment.length > 100); // as many whole paragraphs as fit, not one each
  }
  // Every segment starts at the start of a paragraph: none was cut inside.
  for (const segment of segments) {
    assert.match(segment, /^\d+\. 他推開門/);
    assert.ok(segment.trimEnd().endsWith("碎成一片。"));
  }

  // Blank lines with spaces in them, and \n\n\n, are paragraph boundaries too; the cut comes after all of it.
  assert.deepEqual(segmentText("甲".repeat(8) + "\n \n\n" + "乙".repeat(8), 14), ["甲".repeat(8) + "\n \n\n", "乙".repeat(8)]);

  // No blank line in reach: a line break.
  assert.deepEqual(segmentText("第一行文字在這裡\n第二行文字在這裡\n第三行", 11), ["第一行文字在這裡\n", "第二行文字在這裡\n", "第三行"]);
  // A blank line beats a later line break.
  assert.deepEqual(segmentText("甲甲甲甲甲\n\n乙乙乙\n丙丙丙丙丙丙", 12), ["甲甲甲甲甲\n\n", "乙乙乙\n丙丙丙丙丙丙"]);
  // No line break: the end of a sentence, closing quotes included. The clause after it has no
  // sentence end within reach, so it is cut where its window ends.
  assert.deepEqual(segmentText("「你來了。」她說。然後就走了，頭也不回地走進雨裡。", 12), ["「你來了。」她說。", "然後就走了，頭也不回地走", "進雨裡。"]);
  assert.deepEqual(segmentText("He left. She stayed behind. Rain fell.", 20), ["He left. ", "She stayed behind. ", "Rain fell."]);
  // A full stop inside a number is not the end of a sentence.
  assert.deepEqual(segmentText("pi is 3.14159 and more text follows here", 16), ["pi is 3.14159 ", "and more text ", "follows here"]);
  // Nothing but spaces to go by.
  assert.deepEqual(segmentText("alpha beta gamma delta", 12), ["alpha beta ", "gamma delta"]);

  // A heading in the first quarter of the window does not become a segment of its own.
  const headed = "第一章\n\n" + "他走進雨裡，沒有回頭。".repeat(30);
  const [first] = assertSegments(headed, 100);
  assert.ok(first.startsWith("第一章\n\n他走進雨裡"));
  assert.ok(first.length > 50);
});

const TRANSLATE_LLM = { apiKey: LLM_KEY, baseUrl: "https://openrouter.ai/api/v1", model: "deepseek/deepseek-chat" };
const TRANSLATE_BODY = { text: "He walked into the rain.", llm: TRANSLATE_LLM, targetLang: "zh-TW" };

test("translateText posts one segment to /translate and returns the translation", async () => {
  const fetchImpl = fakeFetch([reply(200, { text: "他走進了雨裡。", costUsd: 0.0001 })]);

  assert.deepEqual(await translateText(`${BASE}/`, TRANSLATE_BODY, fetchImpl), { text: "他走進了雨裡。", costUsd: 0.0001 });

  assert.equal(fetchImpl.calls.length, 1);
  const { url, init } = fetchImpl.calls[0];
  assert.equal(url, `${BASE}/translate`);
  assert.equal(init.method, "POST");
  assert.equal(init.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(init.body), TRANSLATE_BODY);
  // The LLM key travels in the body to the user's own server, never in the URL or a header.
  assert.equal(url.includes(LLM_KEY), false);
  assert.equal(JSON.stringify(init.headers).includes(LLM_KEY), false);
});

test("translateText surfaces the server's error, and rejects an answer without a translation", async () => {
  await assertErrorsPropagate((base, fetchImpl) => translateText(base, TRANSLATE_BODY, fetchImpl));
  const cutOff = "LLM reply was cut off (finish_reason: length): the translation is incomplete";
  await assert.rejects(translateText(BASE, TRANSLATE_BODY, fakeFetch([reply(502, { error: cutOff })])), { message: cutOff, status: 502 });
  await assert.rejects(translateText(BASE, TRANSLATE_BODY, fakeFetch([reply(422, { error: "LLM refused to translate this text" })])), {
    message: "LLM refused to translate this text",
    status: 422,
  });
  for (const body of [{}, { text: 7 }, { text: "" }, { text: "  " }]) {
    await assert.rejects(translateText(BASE, TRANSLATE_BODY, fakeFetch([reply(200, body)])), /did not return a translation/);
  }
});

test("translateText: a server without /translate (404) → 「請更新 server」", async () => {
  // What a server from before this popup answers on a path it does not know.
  const old = fakeFetch([reply(404, { error: "not found" })]);
  await assert.rejects(translateText(BASE, TRANSLATE_BODY, old), { message: UPDATE_SERVER_MESSAGE, status: 404 });
  assert.match(UPDATE_SERVER_MESSAGE, /請更新 server/);
  // Whatever the 404 looks like.
  await assert.rejects(translateText(BASE, TRANSLATE_BODY, fakeFetch([reply(404, undefined)])), { message: UPDATE_SERVER_MESSAGE });
});

/** A fake server for `/translate`: `answer(text, call)` gives the reply for a segment. Records what it was sent. */
function translator(answer) {
  const sent = [];
  let active = 0;
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    sent.push(body);
    active += 1;
    fetchImpl.peak = Math.max(fetchImpl.peak, active);
    await new Promise((resolve) => setTimeout(resolve, 1));
    active -= 1;
    const step = answer(body.text, sent.length);
    if (step instanceof Error) {
      throw step;
    }
    return step;
  };
  fetchImpl.sent = sent;
  fetchImpl.peak = 0;
  return fetchImpl;
}

test("translateSegments translates every segment, in order, a few at a time, and reports progress", async () => {
  const segments = ["One. \n\n", "Two.\n\n", "  \n\n", "Three.", "\nFour.\n", "Five", " Six ", "Seven"];
  const fetchImpl = translator((text) => reply(200, { text: ` 譯〈${text}〉\n`, costUsd: 0.001 }));
  const updates = [];
  const results = await translateSegments(
    BASE,
    segments,
    { llm: TRANSLATE_LLM, targetLang: "ja", onUpdate: (index, result) => updates.push([index, result.status]) },
    fetchImpl,
  );

  // The whitespace around each segment is put back around its translation; the LLM never sees it.
  assert.deepEqual(
    results.map((result) => result.text),
    ["譯〈One.〉 \n\n", "譯〈Two.〉\n\n", "  \n\n", "譯〈Three.〉", "\n譯〈Four.〉\n", "譯〈Five〉", " 譯〈Six〉 ", "譯〈Seven〉"],
  );
  assert.ok(results.every((result) => result.status === "done"));
  assert.equal(joinTranslation(results), "譯〈One.〉 \n\n譯〈Two.〉\n\n  \n\n譯〈Three.〉\n譯〈Four.〉\n譯〈Five〉 譯〈Six〉 譯〈Seven〉");
  // A segment of nothing but whitespace costs no call.
  assert.deepEqual(fetchImpl.sent.map((body) => body.text).sort(), ["Five", "Four.", "One.", "Seven", "Six", "Three.", "Two."]);
  for (const body of fetchImpl.sent) {
    assert.deepEqual(body.llm, TRANSLATE_LLM);
    assert.equal(body.targetLang, "ja");
  }
  assert.ok(fetchImpl.peak > 1 && fetchImpl.peak <= 3, `peak ${fetchImpl.peak}`);
  // Each translated segment is reported running, then done; the whitespace one only done.
  assert.equal(updates.filter(([, status]) => status === "running").length, 7);
  assert.equal(updates.filter(([, status]) => status === "done").length, 8);
  assert.deepEqual(translationProgress(results), { total: 8, done: 8, failed: 0, short: 0, costUsd: 0.007 });

  const serial = translator((text) => reply(200, { text }));
  await translateSegments(BASE, segments, { llm: TRANSLATE_LLM, targetLang: "en", concurrency: 1 }, serial);
  assert.equal(serial.peak, 1);
  assert.deepEqual(serial.sent.map((body) => body.text), ["One.", "Two.", "Three.", "Four.", "Five", "Six", "Seven"]);
  assert.deepEqual(await translateSegments(BASE, [], { llm: TRANSLATE_LLM, targetLang: "en" }, serial), []);
});

test("translateSegments: a failed segment fails alone, and can be retried without redoing the rest", async () => {
  const segments = ["one\n\n", "two\n\n", "three\n\n", "four"];
  const flaky = translator((text) =>
    text === "two"
      ? reply(502, { error: "LLM request failed: HTTP 429 (slow down)" })
      : text === "three"
        ? new Error("Failed to fetch")
        : reply(200, { text: text.toUpperCase() }),
  );
  const options = { llm: TRANSLATE_LLM, targetLang: "en" };
  const first = await translateSegments(BASE, segments, options, flaky);
  assert.deepEqual(first, [
    { status: "done", text: "ONE\n\n" },
    { status: "failed", error: "LLM request failed: HTTP 429 (slow down)" },
    { status: "failed", error: "Failed to fetch" },
    { status: "done", text: "FOUR" },
  ]);
  assert.deepEqual(translationProgress(first), { total: 4, done: 2, failed: 2, short: 0 });
  assert.equal(joinTranslation(first), "ONE\n\n\n【第 2 段尚未翻譯】\n\n【第 3 段尚未翻譯】\nFOUR");

  // Retry one segment: only that one is sent; the other failure stays as it was.
  const fixed = translator((text) => reply(200, { text: text.toUpperCase() }));
  const updates = [];
  const second = await translateSegments(
    BASE,
    segments,
    { ...options, results: first, only: [1], onUpdate: (index, result) => updates.push([index, result.status]) },
    fixed,
  );
  assert.deepEqual(fixed.sent.map((body) => body.text), ["two"]);
  assert.deepEqual(updates, [[1, "running"], [1, "done"]]);
  assert.deepEqual(second[1], { status: "done", text: "TWO\n\n" });
  assert.deepEqual(second[2], { status: "failed", error: "Failed to fetch" });
  assert.equal(first[1].status, "failed"); // the earlier outcome is not written over

  // Continue: everything not done, and nothing that is.
  const rest = translator((text) => reply(200, { text: text.toUpperCase() }));
  const third = await translateSegments(BASE, segments, { ...options, results: second }, rest);
  assert.deepEqual(rest.sent.map((body) => body.text), ["three"]);
  assert.equal(joinTranslation(third), "ONE\n\nTWO\n\nTHREE\n\nFOUR");
  // `only` can redo a segment that was done, ignores what is out of range, and takes each index once.
  const again = translator((text) => reply(200, { text: `${text}!` }));
  const fourth = await translateSegments(BASE, segments, { ...options, results: third, only: [0, 0, 9, -1, 1.5] }, again);
  assert.deepEqual(again.sent.map((body) => body.text), ["one"]);
  assert.equal(fourth[0].text, "one!\n\n");
});

test("translateSegments: an old server is asked once per lane, not once per segment", async () => {
  const segments = Array.from({ length: 12 }, (_, i) => `segment ${i + 1}\n\n`);
  const old = translator(() => reply(404, { error: "not found" }));
  const results = await translateSegments(BASE, segments, { llm: TRANSLATE_LLM, targetLang: "zh-TW" }, old);
  assert.ok(old.sent.length >= 1 && old.sent.length <= 3, `${old.sent.length} calls`);
  for (const result of results) {
    assert.deepEqual(result, { status: "failed", error: UPDATE_SERVER_MESSAGE });
  }
  // Any other failure does not stop the rest from being tried.
  const failing = translator(() => reply(502, { error: "LLM request failed: HTTP 401 (bad key)" }));
  await translateSegments(BASE, segments, { llm: TRANSLATE_LLM, targetLang: "zh-TW" }, failing);
  assert.equal(failing.sent.length, 12);
});

test("a reply far too short to be the translation is flagged, not silently accepted", async () => {
  assert.equal(looksTooShort("x".repeat(2000), "I'm sorry, I can't help with that."), true);
  assert.equal(looksTooShort("x".repeat(200), "x".repeat(29)), true);
  assert.equal(looksTooShort("x".repeat(200), "x".repeat(30)), false);
  // English into Chinese shrinks to about a third: that is a translation.
  assert.equal(looksTooShort("x".repeat(2000), "字".repeat(600)), false);
  // A short source says nothing either way.
  assert.equal(looksTooShort("x".repeat(199), "no"), false);
  assert.equal(looksTooShort("", ""), false);

  const source = "The rain kept falling on the old bridge. ".repeat(20);
  const refusing = translator(() => reply(200, { text: "抱歉，我無法協助。" }));
  const [result] = await translateSegments(BASE, [source], { llm: TRANSLATE_LLM, targetLang: "zh-TW" }, refusing);
  assert.equal(result.status, "done");
  assert.equal(result.short, true);
  assert.deepEqual(translationProgress([result]), { total: 1, done: 1, failed: 0, short: 1 });
});

test("joinTranslation and translationProgress take whatever state the segments are in", () => {
  assert.equal(joinTranslation([]), "");
  assert.equal(joinTranslation(undefined), "");
  assert.deepEqual(translationProgress(undefined), { total: 0, done: 0, failed: 0, short: 0 });
  const mixed = [{ status: "done", text: "甲\n\n" }, { status: "running" }, { status: "pending" }, undefined, { status: "done", text: "乙" }];
  assert.equal(joinTranslation(mixed), "甲\n\n\n【第 2 段尚未翻譯】\n\n【第 3 段尚未翻譯】\n\n【第 4 段尚未翻譯】\n乙");
  assert.deepEqual(translationProgress(mixed), { total: 5, done: 2, failed: 0, short: 0 });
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
