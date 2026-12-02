import assert from "node:assert/strict";
import test from "node:test";

import { FalProvider } from "../src/index.ts";
import type { Job } from "../src/index.ts";

const BASE = "https://queue.test";
const T2V = "fal-ai/kling-video/v3/pro/text-to-video";
const I2V = "fal-ai/kling-video/v3/pro/image-to-video";
const STATUS_URL = `${BASE}/fal-ai/kling-video/requests/req-1/status`;
const RESPONSE_URL = `${BASE}/fal-ai/kling-video/requests/req-1`;
const VIDEO_URL = "https://media.test/files/clip.mp4";

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

/** A fetch that records every call and answers from a script, in order. Never touches the network. */
function fakeFetch(...script: Response[]) {
  const calls: Call[] = [];
  const impl = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    calls.push({
      method: init.method ?? "GET",
      url: String(input),
      headers: Object.fromEntries(new Headers(init.headers)),
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
    });
    const next = script.shift();
    if (!next) {
      throw new Error(`unscripted fetch: ${init.method ?? "GET"} ${String(input)}`);
    }
    return next;
  };
  return { fetch: impl as typeof fetch, calls };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function submitted(overrides: Record<string, unknown> = {}): Response {
  return json({
    request_id: "req-1",
    response_url: RESPONSE_URL,
    status_url: STATUS_URL,
    cancel_url: `${RESPONSE_URL}/cancel`,
    queue_position: 0,
    ...overrides,
  });
}

function provider(fake: { fetch: typeof fetch }): FalProvider {
  return new FalProvider({ apiKey: "test-key", fetch: fake.fetch, baseUrl: BASE });
}

/** Submit one text-to-video job and return what the provider sent as the model input. */
async function sentInput(req: Parameters<FalProvider["submit"]>[0]): Promise<Record<string, unknown>> {
  const fake = fakeFetch(submitted());
  await provider(fake).submit(req);
  return fake.calls[0].body as Record<string, unknown>;
}

test("fal: submit → queued → running → succeeded, over the documented URLs", async () => {
  const fake = fakeFetch(
    submitted(),
    json({ status: "IN_QUEUE", queue_position: 2 }, 202),
    json({ status: "IN_PROGRESS" }, 202),
    json({ status: "COMPLETED" }, 200),
    json({ video: { url: VIDEO_URL, content_type: "video/mp4" } }),
  );
  const fal = provider(fake);

  let job = await fal.submit({ model: T2V, prompt: "a cat walks in", aspectRatio: "9:16" });
  assert.equal(job.provider, "fal");
  assert.equal(job.jobId, "req-1");
  assert.equal(job.status, "queued");
  assert.deepEqual(job.raw, {
    statusUrl: STATUS_URL,
    responseUrl: RESPONSE_URL,
    submit: { prompt: "a cat walks in", aspect_ratio: "9:16" },
  });

  job = await fal.poll(job);
  assert.equal(job.status, "queued");
  job = await fal.poll(job);
  assert.equal(job.status, "running");
  assert.equal(fake.calls.length, 3, "one status GET per poll while the job is in flight");

  job = await fal.poll(job);
  assert.equal(job.status, "succeeded");
  assert.equal(job.videoUrl, VIDEO_URL);
  assert.equal(job.costUsd, undefined);
  assert.equal(job.error, undefined);

  assert.deepEqual(
    fake.calls.map((call) => `${call.method} ${call.url}`),
    [
      `POST ${BASE}/${T2V}`,
      `GET ${STATUS_URL}`,
      `GET ${STATUS_URL}`,
      `GET ${STATUS_URL}`,
      `GET ${RESPONSE_URL}`,
    ],
  );
  for (const call of fake.calls) {
    assert.equal(call.headers.authorization, "Key test-key");
  }
  assert.deepEqual(fake.calls[0].body, { prompt: "a cat walks in", aspect_ratio: "9:16" });
  assert.equal(fake.calls[0].headers["content-type"], "application/json");
});

test("fal: poll keeps raw updated with the last status and the result", async () => {
  const result = { video: { url: VIDEO_URL } };
  const fake = fakeFetch(submitted(), json({ status: "COMPLETED", metrics: { inference_time: 41 } }), json(result));
  const fal = provider(fake);
  const job = await fal.poll(await fal.submit({ model: T2V, prompt: "p" }));
  assert.deepEqual(job.raw, {
    statusUrl: STATUS_URL,
    responseUrl: RESPONSE_URL,
    submit: { prompt: "p" },
    status: { status: "COMPLETED", metrics: { inference_time: 41 } },
    result,
  });
});

test("fal: COMPLETED with an error is a failed job, not an exception", async () => {
  const fake = fakeFetch(
    submitted(),
    json({ status: "COMPLETED", error: "content policy violation", error_type: "content_policy_violation" }),
  );
  const fal = provider(fake);
  const job = await fal.poll(await fal.submit({ model: T2V, prompt: "x" }));
  assert.equal(job.status, "failed");
  assert.equal(job.error, "content policy violation");
  assert.equal(job.videoUrl, undefined);
  assert.equal(fake.calls.length, 2, "the result is not fetched for a failed request");
});

test("fal: a result that answers with an error status and `detail` is a failed job, not an exception", async () => {
  const detail = [{ loc: ["body", "duration"], msg: "unexpected value", type: "value_error" }];
  const fake = fakeFetch(submitted(), json({ status: "COMPLETED" }), json({ detail }, 422));
  const fal = provider(fake);
  const job = await fal.poll(await fal.submit({ model: T2V, prompt: "x" }));
  assert.equal(job.status, "failed");
  assert.equal(job.error, "unexpected value");
  assert.deepEqual((job.raw as { result: unknown }).result, { detail });
});

test("fal: falls back to the first url anywhere in the result", async () => {
  const fake = fakeFetch(submitted(), json({ status: "COMPLETED" }), json({ seed: 7, videos: [{ url: VIDEO_URL }] }));
  const fal = provider(fake);
  const job = await fal.poll(await fal.submit({ model: "fal-ai/other/model", prompt: "x" }));
  assert.equal(job.status, "succeeded");
  assert.equal(job.videoUrl, VIDEO_URL);
});

test("fal: a result with no url at all is a failed job that keeps the raw result", async () => {
  const fake = fakeFetch(submitted(), json({ status: "COMPLETED" }), json({ seed: 7 }));
  const fal = provider(fake);
  const job = await fal.poll(await fal.submit({ model: T2V, prompt: "x" }));
  assert.equal(job.status, "failed");
  assert.match(job.error ?? "", /no video URL/);
  assert.deepEqual((job.raw as { result: unknown }).result, { seed: 7 });
});

test("fal: transport errors throw (submit 500, status 500, undecodable result error)", async () => {
  const down = fakeFetch(new Response("upstream down", { status: 500 }));
  await assert.rejects(provider(down).submit({ model: T2V, prompt: "x" }), /HTTP 500/);

  const flaky = fakeFetch(submitted(), new Response("bad gateway", { status: 502 }));
  const fal = provider(flaky);
  await assert.rejects(fal.poll(await fal.submit({ model: T2V, prompt: "x" })), /HTTP 502/);

  const gone = fakeFetch(submitted(), json({ status: "COMPLETED" }), new Response("bad gateway", { status: 502 }));
  const fal2 = provider(gone);
  await assert.rejects(fal2.poll(await fal2.submit({ model: T2V, prompt: "x" })), /HTTP 502/);
});

test("fal: errors never leak the API key", async () => {
  const fake = fakeFetch(new Response("nope", { status: 401 }));
  await assert.rejects(provider(fake).submit({ model: T2V, prompt: "x" }), (error: Error) => {
    assert.doesNotMatch(error.message, /test-key/);
    return true;
  });
});

test("fal: maps the generic request onto fal input and omits what is unset", async () => {
  const input = await sentInput({
    model: "fal-ai/other/model",
    prompt: "a storm",
    durationSec: 5,
    resolution: "720p",
    aspectRatio: "16:9",
    generateAudio: false,
    seed: 42,
  });
  assert.deepEqual(input, {
    prompt: "a storm",
    duration: 5,
    resolution: "720p",
    aspect_ratio: "16:9",
    generate_audio: false,
    seed: 42,
  });
  assert.deepEqual(await sentInput({ model: "fal-ai/other/model", prompt: "bare" }), { prompt: "bare" });
});

test("fal: imageUrl goes to the model's own image key", async () => {
  const image = "https://img.test/start.png";
  assert.deepEqual(await sentInput({ model: I2V, prompt: "p", imageUrl: image }), {
    prompt: "p",
    start_image_url: image,
  });
  assert.deepEqual(await sentInput({ model: "fal-ai/other/image-to-video", prompt: "p", imageUrl: image }), {
    prompt: "p",
    image_url: image,
  });
});

test("fal: Kling v3 gets duration as a string, as its schema declares", async () => {
  assert.equal((await sentInput({ model: T2V, prompt: "p", durationSec: 5 })).duration, "5");
  assert.equal((await sentInput({ model: I2V, prompt: "p", durationSec: 10 })).duration, "10");
});

test("fal: providerOptions is merged last and wins over mapped fields", async () => {
  const input = await sentInput({
    model: "fal-ai/other/model",
    prompt: "p",
    durationSec: 5,
    providerOptions: { duration: "8s", negative_prompt: "blur" },
  });
  assert.deepEqual(input, { prompt: "p", duration: "8s", negative_prompt: "blur" });
});

test("fal: constructor needs a key — option or FAL_KEY", () => {
  const saved = process.env.FAL_KEY;
  try {
    delete process.env.FAL_KEY;
    assert.throws(() => new FalProvider(), /^Error: FAL_KEY is not set$/);
    process.env.FAL_KEY = "";
    assert.throws(() => new FalProvider(), /^Error: FAL_KEY is not set$/);
    process.env.FAL_KEY = "env-key";
    assert.equal(new FalProvider().id, "fal");
  } finally {
    if (saved === undefined) {
      delete process.env.FAL_KEY;
    } else {
      process.env.FAL_KEY = saved;
    }
  }
});

test("fal: the key from FAL_KEY is the one sent", async () => {
  const saved = process.env.FAL_KEY;
  try {
    process.env.FAL_KEY = "env-key";
    const fake = fakeFetch(submitted());
    await new FalProvider({ fetch: fake.fetch, baseUrl: BASE }).submit({ model: T2V, prompt: "p" });
    assert.equal(fake.calls[0].headers.authorization, "Key env-key");
  } finally {
    if (saved === undefined) {
      delete process.env.FAL_KEY;
    } else {
      process.env.FAL_KEY = saved;
    }
  }
});

test("fal: fetch returns the clip's bytes, without sending the key to the media host", async () => {
  const bytes = new Uint8Array([0, 1, 2, 250, 255]);
  const fake = fakeFetch(new Response(bytes));
  const job: Job = { provider: "fal", jobId: "req-1", status: "succeeded", videoUrl: VIDEO_URL };
  const got = await provider(fake).fetch(job);
  assert.ok(got instanceof Uint8Array);
  assert.deepEqual([...got], [...bytes]);
  assert.deepEqual(
    fake.calls.map((call) => `${call.method} ${call.url}`),
    [`GET ${VIDEO_URL}`],
  );
  assert.equal(fake.calls[0].headers.authorization, undefined);
});

test("fal: fetch refuses an unfinished job and throws on a failed download", async () => {
  const idle = fakeFetch();
  const fal = provider(idle);
  await assert.rejects(fal.fetch({ provider: "fal", jobId: "req-1", status: "running" }), /not finished/);
  await assert.rejects(fal.fetch({ provider: "fal", jobId: "req-1", status: "failed", error: "x" }), /not finished/);
  assert.equal(idle.calls.length, 0);

  const missing = fakeFetch(new Response("gone", { status: 404 }));
  const job: Job = { provider: "fal", jobId: "req-1", status: "succeeded", videoUrl: VIDEO_URL };
  await assert.rejects(provider(missing).fetch(job), /HTTP 404/);
});

test("fal: scheme-less queue URLs are used with https://", async () => {
  const fake = fakeFetch(
    submitted({
      status_url: "queue.fal.run/fal-ai/kling-video/requests/req-1/status",
      response_url: "queue.fal.run/fal-ai/kling-video/requests/req-1",
    }),
    json({ status: "COMPLETED" }),
    json({ video: { url: VIDEO_URL } }),
  );
  const fal = new FalProvider({ apiKey: "test-key", fetch: fake.fetch });
  const job = await fal.poll(await fal.submit({ model: T2V, prompt: "p" }));
  assert.equal(job.status, "succeeded");
  assert.deepEqual(
    fake.calls.map((call) => `${call.method} ${call.url}`),
    [
      `POST https://queue.fal.run/${T2V}`,
      "GET https://queue.fal.run/fal-ai/kling-video/requests/req-1/status",
      "GET https://queue.fal.run/fal-ai/kling-video/requests/req-1",
    ],
  );
});

test("fal: poll needs the handle submit() stored on the job", async () => {
  const fake = fakeFetch();
  await assert.rejects(provider(fake).poll({ provider: "fal", jobId: "req-1", status: "queued" }), /statusUrl/);
  assert.equal(fake.calls.length, 0);
});

test("fal: identifies itself and does not claim cost reporting", () => {
  const fal = provider(fakeFetch());
  assert.equal(fal.id, "fal");
  assert.deepEqual(fal.capabilities, { textToVideo: true, imageToVideo: true, reportsCost: false });
});
