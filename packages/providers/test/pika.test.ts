import assert from "node:assert/strict";
import test from "node:test";

import { PikaProvider } from "../src/index.ts";
import type { Job } from "../src/index.ts";

const BASE = "https://pika.test";
const T2V = "pika/pika-2.5/text-to-video";
const I2V = "pika/pika-2.5/image-to-video";
const H3_T2V = "pika/pika-h3-flex/text-to-video";
const H3_I2V = "pika/pika-h3-flex/image-to-video";
const SEEDANCE_T2V = "bytedance/seedance-2.5/text-to-video";
const JOB_URL = `${BASE}/v1/media/jobs/job-1`;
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
  return json({ id: "job-1", status: "queued", ...overrides });
}

/** A job object as the status endpoint returns it. */
function jobBody(status: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: "job-1", status, output: null, error: null, billing: null, usage: null, ...overrides };
}

function completed(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return jobBody("completed", {
    output: { media_type: "video", video: { url: VIDEO_URL, content_type: "video/mp4" } },
    ...overrides,
  });
}

function provider(fake: { fetch: typeof fetch }): PikaProvider {
  return new PikaProvider({ apiKey: "test-key", fetch: fake.fetch, baseUrl: BASE });
}

/** Submit one job and return what the provider sent as the model input. */
async function sentInput(req: Parameters<PikaProvider["submit"]>[0]): Promise<Record<string, unknown>> {
  const fake = fakeFetch(submitted());
  await provider(fake).submit(req);
  return fake.calls[0].body as Record<string, unknown>;
}

/** Submit one job, poll it once against `body`, and return the polled job. */
async function polled(body: unknown): Promise<Job> {
  const fake = fakeFetch(submitted(), json(body));
  const pika = provider(fake);
  return pika.poll(await pika.submit({ model: T2V, prompt: "x" }));
}

test("pika: submit → queued → running → succeeded with cost, over the documented URLs", async () => {
  const fake = fakeFetch(
    submitted(),
    json(jobBody("queued")),
    json(jobBody("running")),
    json(completed({ billing: { state: "settled", charge_micro_usd: 372189 } })),
  );
  const pika = provider(fake);

  let job = await pika.submit({ model: T2V, prompt: "a cat walks in", aspectRatio: "9:16" });
  assert.equal(job.provider, "pika");
  assert.equal(job.jobId, "job-1");
  assert.equal(job.status, "queued");
  assert.deepEqual(job.raw, { submit: { prompt: "a cat walks in", aspect_ratio: "9:16" } });

  job = await pika.poll(job);
  assert.equal(job.status, "queued");
  job = await pika.poll(job);
  assert.equal(job.status, "running");
  assert.equal(job.costUsd, undefined);
  assert.equal(fake.calls.length, 3, "one status GET per poll");

  job = await pika.poll(job);
  assert.equal(job.status, "succeeded");
  assert.equal(job.videoUrl, VIDEO_URL);
  assert.equal(job.costUsd, 372189 / 1_000_000);
  assert.equal(job.error, undefined);
  assert.equal(fake.calls.length, 4, "a finished job costs one GET too — no separate result call");

  assert.deepEqual(
    fake.calls.map((call) => `${call.method} ${call.url}`),
    [`POST ${BASE}/v1/media/${T2V}`, `GET ${JOB_URL}`, `GET ${JOB_URL}`, `GET ${JOB_URL}`],
  );
  for (const call of fake.calls) {
    assert.equal(call.headers["x-api-key"], "test-key");
    assert.equal(call.headers.authorization, undefined);
  }
  assert.deepEqual(fake.calls[0].body, { prompt: "a cat walks in", aspect_ratio: "9:16" });
  assert.equal(fake.calls[0].headers["content-type"], "application/json");
});

test("pika: poll keeps raw updated with the last job body", async () => {
  const body = completed({ usage: { seconds: 5 }, billing: { state: "settled", charge_micro_usd: 200000 } });
  const job = await polled(body);
  assert.deepEqual(job.raw, { submit: { prompt: "x" }, status: body });
});

test("pika: unsettled billing leaves costUsd unset; polling the finished job again picks it up", async () => {
  const fake = fakeFetch(
    submitted(),
    json(completed({ billing: { state: "pending", charge_micro_usd: 372189 } })),
    json(completed({ billing: { state: "settled", charge_micro_usd: 372189 } })),
  );
  const pika = provider(fake);
  let job = await pika.poll(await pika.submit({ model: T2V, prompt: "x" }));
  assert.equal(job.status, "succeeded");
  assert.equal(job.videoUrl, VIDEO_URL);
  assert.equal(job.costUsd, undefined);
  assert.equal("costUsd" in job, false);

  job = await pika.poll(job);
  assert.equal(job.status, "succeeded");
  assert.equal(job.costUsd, 372189 / 1_000_000);

  for (const billing of [{ state: "unavailable", charge_micro_usd: 372189 }, null, { state: "settled" }]) {
    assert.equal((await polled(completed({ billing }))).costUsd, undefined);
  }
});

test("pika: a failed job maps to failed with `<code>: <message>`, not an exception", async () => {
  const job = await polled(
    jobBody("failed", { error: { code: "content_moderation", message: "prompt was flagged" } }),
  );
  assert.equal(job.status, "failed");
  assert.equal(job.error, "content_moderation: prompt was flagged");
  assert.equal(job.videoUrl, undefined);

  assert.equal((await polled(jobBody("failed", { error: { code: "provider_timeout" } }))).error, "provider_timeout");
  assert.equal((await polled(jobBody("failed", { error: { message: "it broke" } }))).error, "it broke");
  const bare = await polled(jobBody("failed"));
  assert.equal(bare.status, "failed");
  assert.equal(bare.error, "failed without an error");
});

test("pika: a cancelled job is a failed job", async () => {
  const job = await polled(jobBody("cancelled"));
  assert.equal(job.status, "failed");
  assert.equal(job.error, "cancelled");
});

test("pika: completed without a video URL is a failed job that keeps the raw body", async () => {
  for (const output of [null, { media_type: "video" }, { media_type: "video", video: { url: "" } }]) {
    const body = jobBody("completed", { output });
    const job = await polled(body);
    assert.equal(job.status, "failed");
    assert.equal(job.error, "completed without a video URL");
    assert.equal(job.videoUrl, undefined);
    assert.deepEqual((job.raw as { status: unknown }).status, body);
  }
});

test("pika: a settled charge is reported on a job that ended without a clip too", async () => {
  const billing = { state: "settled", charge_micro_usd: 40000 };
  const failed = await polled(jobBody("failed", { error: { code: "provider_error", message: "x" }, billing }));
  assert.equal(failed.status, "failed");
  assert.equal(failed.costUsd, 40000 / 1_000_000);
  assert.equal((await polled(jobBody("cancelled", { billing }))).costUsd, 40000 / 1_000_000);
});

test("pika: a submit that comes back failed is a failed job, not an exception", async () => {
  const rejection = {
    id: "job-9",
    status: "failed",
    error: { code: "insufficient_balance", message: "balance too low for this request" },
    billing: null,
  };
  const fake = fakeFetch(json(rejection));
  const job = await provider(fake).submit({ model: T2V, prompt: "x" });
  assert.equal(job.provider, "pika");
  assert.equal(job.jobId, "job-9");
  assert.equal(job.status, "failed");
  assert.equal(job.error, "insufficient_balance: balance too low for this request");
  assert.equal(job.costUsd, undefined);
  assert.deepEqual(job.raw, { submit: { prompt: "x" }, status: rejection });
  assert.equal(fake.calls.length, 1);

  // An error on the job object counts even when the status does not say failed, or the id is missing.
  const odd = fakeFetch(json({ status: "queued", error: { code: "rate_limited", message: "slow down" } }));
  const oddJob = await provider(odd).submit({ model: T2V, prompt: "x" });
  assert.equal(oddJob.status, "failed");
  assert.equal(oddJob.error, "rate_limited: slow down");
});

test("pika: submit maps a running job, and throws on a response it cannot use", async () => {
  const running = await provider(fakeFetch(submitted({ status: "running" }))).submit({ model: T2V, prompt: "x" });
  assert.equal(running.status, "running");

  const noId = fakeFetch(json({ status: "queued" }));
  await assert.rejects(provider(noId).submit({ model: T2V, prompt: "x" }), /unexpected submit response/);
  const oddStatus = fakeFetch(submitted({ status: "completed" }));
  await assert.rejects(provider(oddStatus).submit({ model: T2V, prompt: "x" }), /unexpected submit status "completed"/);
  const notJson = fakeFetch(new Response("<html>ok</html>", { status: 200 }));
  await assert.rejects(provider(notJson).submit({ model: T2V, prompt: "x" }), /unexpected submit response/);
});

test("pika: transport errors throw (submit non-2xx, status non-2xx, unknown status)", async () => {
  const down = fakeFetch(new Response("upstream down", { status: 500 }));
  await assert.rejects(provider(down).submit({ model: T2V, prompt: "x" }), /HTTP 500/);
  const denied = fakeFetch(json({ error: { code: "unauthorized", message: "bad key" } }, 401));
  await assert.rejects(provider(denied).submit({ model: T2V, prompt: "x" }), /HTTP 401/);

  const flaky = fakeFetch(submitted(), new Response("bad gateway", { status: 502 }));
  const pika = provider(flaky);
  await assert.rejects(pika.poll(await pika.submit({ model: T2V, prompt: "x" })), /HTTP 502/);

  await assert.rejects(polled(jobBody("paused")), /unexpected status "paused"/);
});

test("pika: errors never leak the API key", async () => {
  const fake = fakeFetch(new Response("nope", { status: 401 }), submitted(), new Response("nope", { status: 403 }));
  const pika = provider(fake);
  const keyFree = (error: Error) => {
    assert.doesNotMatch(error.message, /test-key/);
    return true;
  };
  await assert.rejects(pika.submit({ model: T2V, prompt: "x" }), keyFree);
  await assert.rejects(pika.poll(await pika.submit({ model: T2V, prompt: "x" })), keyFree);
});

test("pika: maps the generic request onto Pika input and omits what is unset", async () => {
  const input = await sentInput({
    model: T2V,
    prompt: "a storm",
    durationSec: 5,
    resolution: "720p",
    aspectRatio: "16:9",
    generateAudio: false,
    seed: 42,
  });
  assert.deepEqual(input, {
    prompt: "a storm",
    duration_s: 5,
    resolution: "720p",
    aspect_ratio: "16:9",
    generate_audio: false,
    seed: 42,
  });
  assert.deepEqual(await sentInput({ model: T2V, prompt: "bare" }), { prompt: "bare" });
});

test("pika: durationSec goes to the model's own duration key", async () => {
  assert.deepEqual(await sentInput({ model: T2V, prompt: "p", durationSec: 5 }), { prompt: "p", duration_s: 5 });
  assert.deepEqual(await sentInput({ model: "vendor/unlisted/text-to-video", prompt: "p", durationSec: 5 }), {
    prompt: "p",
    duration_s: 5,
  });
  for (const model of [H3_T2V, H3_I2V, SEEDANCE_T2V]) {
    assert.deepEqual(await sentInput({ model, prompt: "p", durationSec: 8 }), { prompt: "p", duration: 8 });
  }
});

test("pika: imageUrl is sent as `image`", async () => {
  const image = "https://img.test/start.png";
  for (const model of [I2V, H3_I2V]) {
    assert.deepEqual(await sentInput({ model, prompt: "p", imageUrl: image }), { prompt: "p", image });
  }
});

test("pika: providerOptions is merged last and wins; a key set to undefined drops the field", async () => {
  const input = await sentInput({
    model: T2V,
    prompt: "p",
    durationSec: 5,
    aspectRatio: "9:16",
    generateAudio: true,
    providerOptions: { duration_s: 10, negative_prompt: "blur", generate_audio: undefined },
  });
  assert.deepEqual(input, { prompt: "p", duration_s: 10, aspect_ratio: "9:16", negative_prompt: "blur" });
  assert.equal("generate_audio" in input, false);
});

test("pika: constructor needs a key — option or PIKA_API_KEY", () => {
  const saved = process.env.PIKA_API_KEY;
  try {
    delete process.env.PIKA_API_KEY;
    assert.throws(() => new PikaProvider(), /^Error: PIKA_API_KEY is not set$/);
    process.env.PIKA_API_KEY = "";
    assert.throws(() => new PikaProvider(), /^Error: PIKA_API_KEY is not set$/);
    process.env.PIKA_API_KEY = "env-key";
    assert.equal(new PikaProvider().id, "pika");
  } finally {
    if (saved === undefined) {
      delete process.env.PIKA_API_KEY;
    } else {
      process.env.PIKA_API_KEY = saved;
    }
  }
});

test("pika: the key from PIKA_API_KEY is the one sent, and a trailing slash on baseUrl is trimmed", async () => {
  const saved = process.env.PIKA_API_KEY;
  try {
    process.env.PIKA_API_KEY = "env-key";
    const fake = fakeFetch(submitted());
    await new PikaProvider({ fetch: fake.fetch, baseUrl: `${BASE}//` }).submit({ model: T2V, prompt: "p" });
    assert.equal(fake.calls[0].headers["x-api-key"], "env-key");
    assert.equal(fake.calls[0].url, `${BASE}/v1/media/${T2V}`);
  } finally {
    if (saved === undefined) {
      delete process.env.PIKA_API_KEY;
    } else {
      process.env.PIKA_API_KEY = saved;
    }
  }
});

test("pika: the default base URL is the documented one", async () => {
  const fake = fakeFetch(submitted(), json(jobBody("running")));
  const pika = new PikaProvider({ apiKey: "test-key", fetch: fake.fetch });
  await pika.poll(await pika.submit({ model: T2V, prompt: "p" }));
  assert.deepEqual(
    fake.calls.map((call) => `${call.method} ${call.url}`),
    [`POST https://api.dev.pika.art/v1/media/${T2V}`, "GET https://api.dev.pika.art/v1/media/jobs/job-1"],
  );
});

test("pika: poll needs only the job id, and refuses a job that has none", async () => {
  const fake = fakeFetch(json(jobBody("running")));
  const job = await provider(fake).poll({ provider: "pika", jobId: "job-1", status: "queued" });
  assert.equal(job.status, "running");
  assert.equal(fake.calls[0].url, JOB_URL);
  assert.deepEqual(job.raw, { status: jobBody("running") });

  const idle = fakeFetch();
  await assert.rejects(provider(idle).poll({ provider: "pika", jobId: "", status: "failed" }), /no jobId/);
  assert.equal(idle.calls.length, 0);
});

test("pika: fetch returns the clip's bytes, without sending the key to the media host", async () => {
  const bytes = new Uint8Array([0, 1, 2, 250, 255]);
  const fake = fakeFetch(new Response(bytes));
  const job: Job = { provider: "pika", jobId: "job-1", status: "succeeded", videoUrl: VIDEO_URL };
  const got = await provider(fake).fetch(job);
  assert.ok(got instanceof Uint8Array);
  assert.deepEqual([...got], [...bytes]);
  assert.deepEqual(
    fake.calls.map((call) => `${call.method} ${call.url}`),
    [`GET ${VIDEO_URL}`],
  );
  assert.equal(fake.calls[0].headers["x-api-key"], undefined);
  assert.equal(fake.calls[0].headers.authorization, undefined);
});

test("pika: fetch refuses a job that has not succeeded and throws on a failed download", async () => {
  const idle = fakeFetch();
  const pika = provider(idle);
  await assert.rejects(pika.fetch({ provider: "pika", jobId: "job-1", status: "running" }), /not finished/);
  await assert.rejects(pika.fetch({ provider: "pika", jobId: "job-1", status: "failed", error: "x" }), /not finished/);
  assert.equal(idle.calls.length, 0);

  const missing = fakeFetch(new Response("gone", { status: 404 }));
  const job: Job = { provider: "pika", jobId: "job-1", status: "succeeded", videoUrl: VIDEO_URL };
  await assert.rejects(provider(missing).fetch(job), /HTTP 404/);
});

test("pika: identifies itself and claims cost reporting", () => {
  const pika = provider(fakeFetch());
  assert.equal(pika.id, "pika");
  assert.deepEqual(pika.capabilities, { textToVideo: true, imageToVideo: true, reportsCost: true });
});
