import assert from "node:assert/strict";
import test from "node:test";

import { MODELS, buildGenerateBody, generate, health, pollUntilDone, videoUrl } from "../api.js";

const BASE = "http://127.0.0.1:8787";
const KEY = "sk-test-not-a-real-key";
const FIELDS = { model: "pika/pika-h3-flex/text-to-video", prompt: "a cat walks in", duration: "3", resolution: "480p" };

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
  assert.throws(() => buildGenerateBody("pika", KEY, { ...FIELDS, prompt: "\n\t" }), /prompt is required/);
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
