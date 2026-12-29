import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import type { TestContext } from "node:test";

import {
  HIGGSFIELD_DEFAULTS,
  HIGGSFIELD_DEFAULT_BASE_URL,
  HIGGSFIELD_LIMITS,
  HIGGSFIELD_MODEL,
  HiggsfieldProvider,
  parseHiggsfieldCredential,
} from "../src/index.ts";
import type { HiggsfieldOptions, Job, VideoRequest } from "../src/index.ts";

// Not real: made up for these tests, and long enough that finding one in a string is no accident.
const KEY_ID = "hf-test-key-id-0001";
const KEY_SECRET = "hf-test-SECRET-not-a-real-one-9f3c";
const CREDENTIAL = `${KEY_ID}:${KEY_SECRET}`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SUBMIT_PATH = "/alibaba/wan-3.0/text-to-video";
const STATUS_PATH = "/requests/req-1/status";
const REQUEST: VideoRequest = { model: HIGGSFIELD_MODEL, prompt: "a cat walks in" };

interface Seen {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: unknown;
}

/** What the mock answers with: a status and a JSON body, raw bytes, or `"drop"` — read the request, then cut the line. */
type Step = "drop" | { status?: number; json?: unknown; bytes?: Uint8Array; location?: string } | ((base: string) => Step);

interface Mock {
  base: string;
  requests: Seen[];
}

/**
 * A stand-in for an HTTP host on loopback: records every request as it arrived on the wire and
 * answers from a script, in order. An unscripted request is a 599, which no test expects.
 */
async function mockHost(t: TestContext, ...script: Step[]): Promise<Mock> {
  const requests: Seen[] = [];
  let base = "";
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      requests.push({ method: req.method ?? "", path: req.url ?? "", headers: req.headers, body: text === "" ? undefined : JSON.parse(text) });
      let step = script.shift() ?? { status: 599, json: { detail: `unscripted ${req.method} ${req.url}` } };
      while (typeof step === "function") {
        step = step(base);
      }
      if (step === "drop") {
        req.socket.destroy(); // the request arrived, and no answer ever leaves: the caller cannot know which
        return;
      }
      if (step.location !== undefined) {
        res.writeHead(step.status ?? 302, step.location === "" ? {} : { Location: step.location }).end();
        return;
      }
      if (step.bytes) {
        res.writeHead(step.status ?? 200, { "Content-Type": "video/mp4" }).end(step.bytes);
        return;
      }
      res.writeHead(step.status ?? 200, { "Content-Type": "application/json" }).end(JSON.stringify(step.json ?? {}));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, requests };
}

/** The submit response, as the API documents it: the status and cancel URLs are on the API's own host. */
const accepted: Step = (base) => ({
  json: {
    status: "queued",
    request_id: "req-1",
    status_url: `${base}${STATUS_PATH}`,
    cancel_url: `${base}/requests/req-1/cancel`,
  },
});

function statusBody(status: string, extra: Record<string, unknown> = {}): Step {
  return { json: { status, request_id: "req-1", ...extra } };
}

function provider(mock: Mock, overrides: HiggsfieldOptions = {}): HiggsfieldProvider {
  return new HiggsfieldProvider({ apiKey: CREDENTIAL, baseUrl: mock.base, retryDelayMs: 0, ...overrides });
}

/** Submit one job, poll it once against `status`, and return the polled job. */
async function polled(t: TestContext, status: Step): Promise<Job> {
  const mock = await mockHost(t, accepted, status);
  const higgsfield = provider(mock);
  return higgsfield.poll(await higgsfield.submit(REQUEST));
}

/** Submit one job and return the body the API received. */
async function sentBody(t: TestContext, req: VideoRequest): Promise<unknown> {
  const mock = await mockHost(t, accepted);
  await provider(mock).submit(req);
  return mock.requests[0].body;
}

async function rejection(promise: Promise<unknown>): Promise<Error & { idempotencyKey?: string }> {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof Error);
    return err;
  }
  return assert.fail("expected a rejection");
}

function assertNoSecret(text: string, what: string): void {
  assert.equal(text.includes(KEY_SECRET), false, `${what} carries the key secret`);
  assert.equal(text.includes(KEY_ID), false, `${what} carries the key id`);
}

test("higgsfield: one provider, one endpoint, no reported cost", () => {
  const higgsfield = new HiggsfieldProvider({ apiKey: CREDENTIAL });
  assert.equal(higgsfield.id, "higgsfield");
  assert.deepEqual(higgsfield.capabilities, { textToVideo: true, imageToVideo: false, reportsCost: false });
  assert.equal(HIGGSFIELD_MODEL, "alibaba/wan-3.0/text-to-video");
  assert.equal(HIGGSFIELD_DEFAULT_BASE_URL, "https://api.higgsfield.ai");
  assert.deepEqual(HIGGSFIELD_LIMITS, { minDurationSec: 2, maxDurationSec: 30, resolutions: ["480p", "720p", "1080p"] });
  assert.equal(HIGGSFIELD_DEFAULTS.durationSec, 5);
});

test("higgsfield: submit → queued → running → succeeded, with `Authorization: Key id:secret` on every API call", async (t) => {
  const videoUrl = "https://cdn.example.test/clip.mp4";
  const mock = await mockHost(
    t,
    accepted,
    statusBody("queued"),
    statusBody("in_progress"),
    statusBody("completed", { video: { url: videoUrl } }),
  );
  const higgsfield = provider(mock);

  let job = await higgsfield.submit({ ...REQUEST, durationSec: 8, resolution: "720p" });
  assert.equal(job.provider, "higgsfield");
  assert.equal(job.jobId, "req-1");
  assert.equal(job.status, "queued");
  const raw = job.raw as Record<string, unknown>;
  assert.equal(raw.status_url, `${mock.base}${STATUS_PATH}`);
  assert.equal(raw.cancel_url, `${mock.base}/requests/req-1/cancel`);
  assert.match(raw.idempotency_key as string, UUID);

  job = await higgsfield.poll(job);
  assert.equal(job.status, "queued");
  job = await higgsfield.poll(job);
  assert.equal(job.status, "running");
  assert.equal(mock.requests.length, 3, "one status GET per poll");
  job = await higgsfield.poll(job);
  assert.equal(job.status, "succeeded");
  assert.equal(job.videoUrl, videoUrl);
  assert.equal(job.error, undefined);
  // No cost is reported, and none is invented.
  assert.equal(job.costUsd, undefined);
  // The handles survive every poll: the job can always be asked about again.
  assert.equal((job.raw as Record<string, unknown>).status_url, raw.status_url);
  assert.equal((job.raw as Record<string, unknown>).idempotency_key, raw.idempotency_key);

  assert.deepEqual(
    mock.requests.map((request) => `${request.method} ${request.path}`),
    [`POST ${SUBMIT_PATH}`, `GET ${STATUS_PATH}`, `GET ${STATUS_PATH}`, `GET ${STATUS_PATH}`],
  );
  for (const request of mock.requests) {
    // The word Key, a space, the id, a colon, the secret — exactly, as it arrived on the wire.
    assert.equal(request.headers.authorization, `Key ${KEY_ID}:${KEY_SECRET}`);
    assert.equal(request.headers.authorization, "Key hf-test-key-id-0001:hf-test-SECRET-not-a-real-one-9f3c");
    assert.equal(request.headers["x-api-key"], undefined);
  }
  assert.equal(mock.requests[0].headers["content-type"], "application/json");
  // Only the submit carries an idempotency key.
  assert.equal(mock.requests[0].headers["idempotency-key"], raw.idempotency_key);
  for (const request of mock.requests.slice(1)) {
    assert.equal(request.headers["idempotency-key"], undefined);
    assert.equal(request.body, undefined);
  }
  // The credential is in the header and nowhere else: not in the body, not in the job.
  assertNoSecret(JSON.stringify(mock.requests.map((request) => [request.path, request.body])), "a URL or body");
  assertNoSecret(JSON.stringify(job), "the job");
});

test("higgsfield: the request body is exactly { prompt, duration, resolution, aspect_ratio, generate_audio, seed? }", async (t) => {
  // Nothing but a prompt: every field is still sent, with the adapter's defaults; no seed.
  assert.deepEqual(await sentBody(t, REQUEST), {
    prompt: "a cat walks in",
    duration: 5,
    resolution: "480p",
    aspect_ratio: "16:9",
    generate_audio: false,
  });
  // Everything given: mapped one to one.
  const full: VideoRequest = {
    ...REQUEST,
    durationSec: 30,
    resolution: "1080p",
    aspectRatio: "9:16",
    generateAudio: true,
    seed: 1234,
  };
  assert.deepEqual(await sentBody(t, full), {
    prompt: "a cat walks in",
    duration: 30,
    resolution: "1080p",
    aspect_ratio: "9:16",
    generate_audio: true,
    seed: 1234,
  });
  // seed 0 means "no seed": the field is left out, not sent as 0.
  const zero = (await sentBody(t, { ...full, seed: 0 })) as Record<string, unknown>;
  assert.equal(Object.hasOwn(zero, "seed"), false);
  assert.deepEqual(Object.keys(zero), ["prompt", "duration", "resolution", "aspect_ratio", "generate_audio"]);
  // The limits themselves are accepted.
  assert.equal(((await sentBody(t, { ...REQUEST, durationSec: 2 })) as Record<string, unknown>).duration, 2);
  // providerOptions goes in last and wins (the contract's escape hatch); the idempotency key is a header, never a field.
  const options = { generate_audio: true, aspect_ratio: undefined, idempotencyKey: "retry-key-1" };
  assert.deepEqual(await sentBody(t, { ...REQUEST, providerOptions: options }), {
    prompt: "a cat walks in",
    duration: 5,
    resolution: "480p",
    generate_audio: true,
  });
});

test("higgsfield: what the endpoint cannot take is refused before anything is sent", async (t) => {
  const mock = await mockHost(t);
  const higgsfield = provider(mock);
  const cases: [Partial<VideoRequest>, RegExp][] = [
    [{ durationSec: 1 }, /duration must be 2 to 30 seconds \(got 1\)/],
    [{ durationSec: 31 }, /duration must be 2 to 30 seconds \(got 31\)/],
    [{ durationSec: Number.NaN }, /duration must be 2 to 30 seconds/],
    [{ durationSec: "5" as unknown as number }, /duration must be 2 to 30 seconds/],
    [{ resolution: "4k" }, /resolution must be one of 480p, 720p, 1080p \(got "4k"\)/],
    [{ model: "alibaba/happy-wan/text-to-video" }, /unsupported model "alibaba\/happy-wan\/text-to-video" — this adapter drives alibaba\/wan-3\.0\/text-to-video only/],
    [{ imageUrl: "https://example.test/start.png" }, /text-to-video only/],
    [{ prompt: "  " }, /prompt must be a non-empty string/],
    [{ providerOptions: { idempotencyKey: "has a space" } }, /idempotencyKey must be 1 to 255 visible ASCII characters/],
    [{ providerOptions: { idempotencyKey: "" } }, /idempotencyKey must be 1 to 255 visible ASCII characters/],
  ];
  for (const [override, expected] of cases) {
    await assert.rejects(higgsfield.submit({ ...REQUEST, ...override }), expected);
  }
  assert.equal(mock.requests.length, 0, "no request, so no spend");
});

test("higgsfield: every submit gets its own Idempotency-Key, made before the POST and kept in job.raw", async (t) => {
  const mock = await mockHost(t, accepted, accepted);
  const higgsfield = provider(mock);
  const first = await higgsfield.submit(REQUEST);
  const second = await higgsfield.submit(REQUEST);
  const keys = mock.requests.map((request) => request.headers["idempotency-key"]);
  assert.match(keys[0] as string, UUID);
  assert.match(keys[1] as string, UUID);
  // Two submits are two intended generations — even with the same input.
  assert.notEqual(keys[0], keys[1]);
  assert.equal((first.raw as Record<string, unknown>).idempotency_key, keys[0]);
  assert.equal((second.raw as Record<string, unknown>).idempotency_key, keys[1]);
});

test("higgsfield: a POST that got no answer is retried with the same Idempotency-Key and the same body", async (t) => {
  // The request reaches the API and the line is cut before any answer: accepted or not? Nobody knows.
  const mock = await mockHost(t, "drop", "drop", accepted);
  const job = await provider(mock).submit({ ...REQUEST, seed: 7 });
  assert.equal(job.status, "queued");
  assert.equal(job.jobId, "req-1");

  assert.equal(mock.requests.length, 3);
  const keys = mock.requests.map((request) => request.headers["idempotency-key"]);
  assert.match(keys[0] as string, UUID);
  assert.deepEqual(keys, [keys[0], keys[0], keys[0]], "one generation, one key — however many attempts");
  assert.deepEqual(mock.requests[1].body, mock.requests[0].body);
  assert.deepEqual(mock.requests[2].body, mock.requests[0].body);
  assert.equal((job.raw as Record<string, unknown>).idempotency_key, keys[0]);
  for (const request of mock.requests) {
    assert.equal(request.method, "POST");
    assert.equal(request.headers.authorization, `Key ${CREDENTIAL}`);
  }
});

test("higgsfield: when no attempt gets through, the error carries the key — and retrying with it is the same generation", async (t) => {
  const mock = await mockHost(t, "drop", "drop", "drop", accepted);
  const higgsfield = provider(mock);
  const failure = await rejection(higgsfield.submit(REQUEST));
  assert.equal(mock.requests.length, 3, "the first attempt and two more (submitRetries: 2), then it gives up");
  const key = mock.requests[0].headers["idempotency-key"] as string;
  assert.equal(failure.idempotencyKey, key);
  assert.match(failure.message, /^higgsfield: POST http:\/\/127\.0\.0\.1:\d+\/alibaba\/wan-3\.0\/text-to-video got no answer/);
  assert.match(failure.message, /3 attempts, all with Idempotency-Key/);
  assert.ok(failure.message.includes(key));
  assertNoSecret(failure.message + String(failure.stack), "the error");

  // The caller retries that generation: the same key goes out again, not a new one.
  const job = await higgsfield.submit({ ...REQUEST, providerOptions: { idempotencyKey: failure.idempotencyKey } });
  assert.equal(mock.requests.length, 4);
  assert.equal(mock.requests[3].headers["idempotency-key"], key);
  assert.deepEqual(mock.requests[3].body, mock.requests[0].body);
  assert.equal((job.raw as Record<string, unknown>).idempotency_key, key);

  // submitRetries: 0 — one attempt, no repeat.
  const once = await mockHost(t, "drop", accepted);
  await assert.rejects(provider(once, { submitRetries: 0 }).submit(REQUEST), /1 attempt, all with Idempotency-Key/);
  assert.equal(once.requests.length, 1);
});

test("higgsfield: an HTTP answer ends the attempts — and a 422 for a used key never makes a new key", async (t) => {
  const conflict: Step = { status: 422, json: { detail: "Idempotency-Key was already used with different request parameters" } };
  const mock = await mockHost(t, conflict, accepted);
  const failure = await rejection(provider(mock).submit({ ...REQUEST, providerOptions: { idempotencyKey: "used-key-1" } }));
  // Exactly one POST: it was not sent again, with that key or with a fresh one.
  assert.equal(mock.requests.length, 1);
  assert.equal(mock.requests[0].headers["idempotency-key"], "used-key-1");
  assert.match(failure.message, /Idempotency-Key used-key-1 was already used with different parameters \(HTTP 422: Idempotency-Key was already used with different request parameters\)/);
  assert.match(failure.message, /no new key was made/);
  assert.equal(failure.idempotencyKey, "used-key-1");

  // Any other HTTP error is final as well: the API answered, so nothing is ambiguous.
  for (const [status, json, expected] of [
    [401, { detail: "Invalid credentials" }, /→ HTTP 401: Invalid credentials$/],
    [403, { detail: "Insufficient balance" }, /→ HTTP 403: Insufficient balance$/],
    [422, { detail: [{ loc: ["body", "duration"], msg: "Input should be less than or equal to 30" }] }, /→ HTTP 422: Input should be less than or equal to 30$/],
    [429, { detail: "account_queue_full" }, /→ HTTP 429: account_queue_full$/],
    [503, undefined, /→ HTTP 503: \{\}$/],
  ] as [number, unknown, RegExp][]) {
    const host = await mockHost(t, { status, json }, accepted);
    await assert.rejects(provider(host).submit(REQUEST), expected);
    assert.equal(host.requests.length, 1, `HTTP ${status} is not retried`);
  }
});

test("higgsfield: every status maps onto the job contract — a generation that ended badly is a failed job, not a throw", async (t) => {
  assert.equal((await polled(t, statusBody("queued"))).status, "queued");
  assert.equal((await polled(t, statusBody("in_progress"))).status, "running");

  const done = await polled(t, statusBody("completed", { video: { url: "https://cdn.example.test/a.mp4" } }));
  assert.equal(done.status, "succeeded");
  assert.equal(done.videoUrl, "https://cdn.example.test/a.mp4");

  const failed = await polled(t, statusBody("failed", { error: "Generation failed" }));
  assert.equal(failed.status, "failed");
  assert.equal(failed.error, "Generation failed");
  assert.equal(failed.videoUrl, undefined);
  // The API may leave the reason out: the job still says something.
  for (const extra of [{}, { error: null }, { error: "  " }]) {
    const silent = await polled(t, statusBody("failed", extra));
    assert.equal(silent.status, "failed");
    assert.equal(silent.error, "generation failed (Higgsfield gave no reason)");
  }

  // nsfw: moderation rejected it, and it is not billed.
  const nsfw = await polled(t, statusBody("nsfw"));
  assert.equal(nsfw.status, "failed");
  assert.equal(nsfw.error, "rejected by Higgsfield's content moderation (nsfw) — not billed");
  assert.equal(nsfw.videoUrl, undefined);
  assert.equal(nsfw.costUsd, undefined);
  const nsfwWhy = await polled(t, statusBody("nsfw", { error: "input rejected" }));
  assert.equal(nsfwWhy.error, "rejected by Higgsfield's content moderation (nsfw) — not billed: input rejected");

  const canceled = await polled(t, statusBody("canceled"));
  assert.equal(canceled.status, "failed");
  assert.equal(canceled.error, "canceled before it started");

  // Completed, but nothing to download: that is a failure, said plainly.
  for (const extra of [{}, { video: null }, { video: {} }, { video: { url: "" } }]) {
    const empty = await polled(t, statusBody("completed", extra));
    assert.equal(empty.status, "failed");
    assert.equal(empty.error, "completed without a video URL");
  }

  // Every one of those kept the job pollable: same id, same handles, the last status body in raw.
  for (const job of [failed, nsfw, canceled, done]) {
    assert.equal(job.jobId, "req-1");
    assert.equal(job.provider, "higgsfield");
    assert.match((job.raw as Record<string, unknown>).idempotency_key as string, UUID);
  }
  assert.deepEqual((nsfw.raw as Record<string, unknown>).status, { status: "nsfw", request_id: "req-1" });
});

test("higgsfield: poll throws only when the API cannot be asked — a transport problem, not a job result", async (t) => {
  await assert.rejects(polled(t, { status: 500, json: { detail: "Internal Server Error" } }), /GET http:\/\/127\.0\.0\.1:\d+\/requests\/req-1\/status → HTTP 500: Internal Server Error$/);
  await assert.rejects(polled(t, { status: 404, json: { detail: "Request not found" } }), /→ HTTP 404: Request not found$/);
  // (`assert.rejects` matches a RegExp against "Error: <message>", so the message itself is read here.)
  assert.match((await rejection(polled(t, "drop"))).message, /^higgsfield: GET http:\/\/127\.0\.0\.1:\d+\/requests\/req-1\/status got no answer/);
  await assert.rejects(polled(t, statusBody("paused")), /unexpected status "paused" for job req-1/);
  await assert.rejects(polled(t, { json: {} }), /unexpected status undefined for job req-1/);
  await assert.rejects(polled(t, { json: [1] }), /→ HTTP 200/);

  // A poll is one GET and is never repeated on its own: the caller polls again.
  const mock = await mockHost(t, accepted, "drop", statusBody("queued"));
  const higgsfield = provider(mock);
  const job = await higgsfield.submit(REQUEST);
  await assert.rejects(higgsfield.poll(job));
  assert.equal(mock.requests.length, 2);
  assert.equal((await higgsfield.poll(job)).status, "queued");

  // A job that is not this adapter's cannot be polled, and says so.
  await assert.rejects(higgsfield.poll({ provider: "higgsfield", jobId: "x", status: "queued" }), /job x has no usable raw\.status_url/);
  await assert.rejects(higgsfield.poll({ provider: "higgsfield", jobId: "x", status: "queued", raw: { statusUrl: "https://queue.fal.run/x" } }), /job x has no usable raw\.status_url/);
});

test("higgsfield: fetch downloads the clip without sending the credential to the media host", async (t) => {
  const clip = new Uint8Array([0, 1, 2, 3, 250, 251, 252]);
  const media = await mockHost(t, { bytes: clip }, { status: 403, json: {} });
  const api = await mockHost(t, accepted, (): Step => statusBody("completed", { video: { url: `${media.base}/files/clip.mp4?sig=abc` } }));
  const higgsfield = provider(api);
  const job = await higgsfield.poll(await higgsfield.submit(REQUEST));
  assert.equal(job.status, "succeeded");

  assert.deepEqual(await higgsfield.fetch(job), clip);
  assert.equal(media.requests.length, 1);
  const [download] = media.requests;
  assert.equal(download.method, "GET");
  assert.equal(download.path, "/files/clip.mp4?sig=abc");
  // The media host saw the request as it arrived: no Authorization, no key header, the credential nowhere.
  assert.equal(download.headers.authorization, undefined);
  assert.equal(download.headers["x-api-key"], undefined);
  assert.equal(download.headers["idempotency-key"], undefined);
  assertNoSecret(JSON.stringify(download), "the download request");
  // …while the API calls of the same provider did carry it.
  assert.equal(api.requests[1].headers.authorization, `Key ${CREDENTIAL}`);

  // A download that fails is a transport error, and still names no credential.
  const refused = await rejection(higgsfield.fetch(job));
  assert.match(refused.message, /^higgsfield: GET http:\/\/127\.0\.0\.1:\d+\/files\/clip\.mp4\?sig=abc → HTTP 403$/);
  assert.equal(media.requests[1].headers.authorization, undefined);

  // Only a finished job has a clip.
  await assert.rejects(higgsfield.fetch({ ...job, status: "running" }), /job req-1 is not finished \(status: running\)/);
  await assert.rejects(higgsfield.fetch({ ...job, videoUrl: undefined }), /is not finished/);
  assert.equal(media.requests.length, 2);
});

test("higgsfield: the credential only ever goes to the API — a status_url on another host is refused", async (t) => {
  const elsewhere = await mockHost(t);
  const api = await mockHost(t, { json: { status: "queued", request_id: "req-1", status_url: `${elsewhere.base}${STATUS_PATH}` } }, accepted);
  const higgsfield = provider(api);
  const failure = await rejection(higgsfield.submit(REQUEST));
  assert.match(failure.message, /unexpected submit response .*status_url that is not on the API's host/);

  // A job whose handle was pointed somewhere else is not polled either.
  const job = await higgsfield.submit(REQUEST);
  const raw = job.raw as Record<string, unknown>;
  for (const statusUrl of [
    `${elsewhere.base}${STATUS_PATH}`,
    "http://api.higgsfield.ai/requests/req-1/status", // not https
    "https://api.higgsfield.ai.evil.example/requests/req-1/status",
    "https://evil-higgsfield.ai/requests/req-1/status",
    "https://user:pass@api.higgsfield.ai/requests/req-1/status",
    "not a url",
    42,
  ]) {
    await assert.rejects(higgsfield.poll({ ...job, raw: { ...raw, status_url: statusUrl } }), /has no usable raw\.status_url/);
  }
  assert.equal(elsewhere.requests.length, 0, "nothing was sent to the other host — with or without the credential");
  assert.equal(api.requests.length, 2, "and nothing more to the API than the two submits");

  // The real API's own URLs are accepted from a provider that points at the real API (nothing is fetched here).
  const calls: string[] = [];
  const offline = (async (input: string | URL | Request) => {
    calls.push(String(input));
    return new Response(JSON.stringify({ status: "queued", request_id: "req-1" }), { status: 200 });
  }) as typeof fetch;
  const real = new HiggsfieldProvider({ apiKey: CREDENTIAL, fetch: offline });
  const handle = { status_url: "https://api.higgsfield.ai/requests/req-1/status", idempotency_key: "k" };
  assert.equal((await real.poll({ provider: "higgsfield", jobId: "req-1", status: "queued", raw: handle })).status, "queued");
  assert.deepEqual(calls, ["https://api.higgsfield.ai/requests/req-1/status"]);
});

test("higgsfield: a malformed keyId:secret is a clear error that quotes none of it", () => {
  assert.deepEqual(parseHiggsfieldCredential(CREDENTIAL), { keyId: KEY_ID, keySecret: KEY_SECRET });
  assert.deepEqual(parseHiggsfieldCredential(`  ${CREDENTIAL}\n`), { keyId: KEY_ID, keySecret: KEY_SECRET });
  // Split at the first colon: whatever follows is the secret.
  assert.deepEqual(parseHiggsfieldCredential("id:sec:ret"), { keyId: "id", keySecret: "sec:ret" });

  const cases: [unknown, RegExp][] = [
    [undefined, /the credential is missing/],
    ["", /the credential is missing/],
    ["   ", /the credential is missing/],
    [42, /the credential is missing/],
    [KEY_SECRET, /the credential has no colon/],
    [`:${KEY_SECRET}`, /no key id before the colon/],
    [`${KEY_ID}:`, /no key secret after the colon/],
    [`${KEY_ID}: ${KEY_SECRET}`, /contains a space or a character that is not plain ASCII/],
    [`${KEY_ID}:${KEY_SECRET}\r\nX-Injected: 1`, /contains a space or a character that is not plain ASCII/],
    [`${KEY_ID}:${KEY_SECRET}金鑰`, /contains a space or a character that is not plain ASCII/],
  ];
  for (const [credential, expected] of cases) {
    for (const make of [() => parseHiggsfieldCredential(credential), () => new HiggsfieldProvider({ apiKey: credential as string })]) {
      assert.throws(make, (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, expected);
        assert.match(err.message, /^higgsfield: .* — expected KEY_ID:KEY_SECRET \(the key id, a colon, the key secret\)$/);
        assertNoSecret(err.message, `the error for ${JSON.stringify(credential)}`);
        return true;
      });
    }
  }
});

test("higgsfield: the secret is never logged and never part of an error — even when the API echoes it back", async (t) => {
  const logged: string[] = [];
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    t.mock.method(console, method, (...args: unknown[]) => void logged.push(args.map(String).join(" ")));
  }
  const echo = `bad key ${CREDENTIAL} (secret ${KEY_SECRET}, id ${KEY_ID})`;
  const messages: string[] = [];
  const collect = async (promise: Promise<unknown>): Promise<void> => {
    const failure = await rejection(promise);
    messages.push(failure.message, String(failure.stack), JSON.stringify(failure, Object.getOwnPropertyNames(failure)));
  };

  // A whole life, good and bad: submit errors, a retried submit, polls, a failed job, downloads.
  await collect(provider(await mockHost(t, { status: 401, json: { detail: echo } })).submit(REQUEST));
  await collect(provider(await mockHost(t, { status: 422, json: { detail: `Idempotency-Key conflict for ${echo}` } })).submit(REQUEST));
  await collect(provider(await mockHost(t, { status: 500, json: { oops: echo } })).submit(REQUEST));
  await collect(provider(await mockHost(t, { json: { nothing: echo } })).submit(REQUEST));
  await collect(provider(await mockHost(t, "drop", "drop", "drop")).submit(REQUEST));
  await collect(polled(t, { status: 500, json: { detail: echo } }));
  await collect(polled(t, statusBody(echo)));
  await collect(polled(t, "drop"));
  assert.equal(messages.length, 8 * 3);

  const failed = await polled(t, statusBody("failed", { error: echo }));
  assert.equal(failed.status, "failed");
  assert.equal(failed.error, "bad key [redacted] (secret [redacted], id [redacted])");
  const nsfw = await polled(t, statusBody("nsfw", { error: echo }));
  messages.push(String(failed.error), String(nsfw.error));

  const media = await mockHost(t, { status: 404, json: {} });
  const api = await mockHost(t, "drop", accepted, (): Step => statusBody("completed", { video: { url: `${media.base}/clip.mp4?token=${KEY_SECRET}` } }));
  const higgsfield = provider(api);
  const job = await higgsfield.poll(await higgsfield.submit(REQUEST));
  await collect(higgsfield.fetch(job));

  for (const message of messages) {
    assertNoSecret(message, "an error");
  }
  assert.ok(messages.some((message) => message.includes("[redacted]")), "what was cut out is marked");
  assert.deepEqual(logged, [], "the adapter logs nothing at all");
});

// ---- Found by the security hook after the first commits ----------------------------------------------

test("higgsfield: a clip URL is only downloaded over https (or from the API's own host) — a completed job pointing elsewhere is failed, and nothing is fetched", async (t) => {
  // Another machine's plain-http address, as far as the adapter can tell: same port space, different host name.
  const internal = await mockHost(t, { bytes: new Uint8Array([1, 2, 3]) });
  const internalUrl = `${internal.base.replace("127.0.0.1", "localhost")}/latest/meta-data`;

  for (const url of [internalUrl, "http://169.254.169.254/latest/meta-data", "file:///etc/passwd", "ftp://cdn.example.test/clip.mp4", "//cdn.example.test/clip.mp4", "clip.mp4"]) {
    const job = await polled(t, statusBody("completed", { video: { url } }));
    assert.equal(job.status, "failed", url);
    assert.equal(job.error, "completed, but its video URL is not one that may be downloaded (https only)", url);
    assert.equal(job.videoUrl, undefined, url);
  }

  // A job that claims such a URL anyway (not from poll) is not downloaded either.
  const higgsfield = new HiggsfieldProvider({ apiKey: CREDENTIAL, baseUrl: "http://127.0.0.1:1" });
  const forged: Job = { provider: "higgsfield", jobId: "req-1", status: "succeeded", videoUrl: internalUrl };
  await assert.rejects(higgsfield.fetch(forged), /job req-1 has a video URL that may not be downloaded \(https only\)/);
  assert.equal(internal.requests.length, 0, "nothing was requested from the other host");

  // https anywhere is fine (the CDN is not ours to name), and so is the API's own host — which is what the tests' media host is.
  const ok = await polled(t, statusBody("completed", { video: { url: "https://cdn.example.test/clip.mp4" } }));
  assert.equal(ok.status, "succeeded");
  assert.equal(ok.videoUrl, "https://cdn.example.test/clip.mp4");
});

test("higgsfield: a redirect of the clip download is followed only to a URL that may itself be downloaded — and only a few times", async (t) => {
  const clip = new Uint8Array([9, 8, 7]);
  const internal = await mockHost(t, { bytes: new Uint8Array([1, 2, 3]) });
  const internalUrl = `${internal.base.replace("127.0.0.1", "localhost")}/latest/meta-data`;
  const hop: Step = (base) => ({ location: `${base}/again.mp4` });
  const media = await mockHost(
    t,
    { location: internalUrl }, // 1: an allowed URL that points at another machine
    { status: 307, location: "/moved/clip.mp4" }, // 2: a harmless move on the same host…
    { bytes: clip }, //    …is followed
    { location: "" }, // 3: a redirect to nowhere
    hop, hop, hop, hop, // 4: one hop too many
  );
  const api = await mockHost(t, accepted, (): Step => statusBody("completed", { video: { url: `${media.base}/clip.mp4` } }));
  const higgsfield = provider(api);
  const job = await higgsfield.poll(await higgsfield.submit(REQUEST));
  assert.equal(job.status, "succeeded");

  const refused = await rejection(higgsfield.fetch(job));
  assert.match(refused.message, /^higgsfield: GET http:\/\/127\.0\.0\.1:\d+\/clip\.mp4 → HTTP 302: a redirect that is not followed \(https only, at most 3\)$/);
  assert.equal(internal.requests.length, 0, "the redirect to the other host was not followed");

  assert.deepEqual(await higgsfield.fetch(job), clip);
  assert.deepEqual(media.requests.slice(1).map((request) => request.path), ["/clip.mp4", "/moved/clip.mp4"]);

  await assert.rejects(higgsfield.fetch(job), /→ HTTP 302: a redirect that is not followed/);
  const before = media.requests.length;
  await assert.rejects(higgsfield.fetch(job), /\/again\.mp4 → HTTP 302: a redirect that is not followed \(https only, at most 3\)/);
  assert.equal(media.requests.length - before, 4, "the first request and three redirects, then it stops");

  // No hop carried the credential.
  for (const request of media.requests) {
    assert.equal(request.headers.authorization, undefined);
  }
  assertNoSecret(JSON.stringify(media.requests), "a download request");
  assert.equal(internal.requests.length, 0);
});
