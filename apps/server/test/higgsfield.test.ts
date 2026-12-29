import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";

import { HIGGSFIELD_MODEL } from "../../../packages/providers/src/index.ts";
import { createServer } from "../src/server.ts";
import type { ServerOptions } from "../src/server.ts";
import type { FfmpegRunner } from "../src/stitch.ts";

// Not real: made up for these tests, and long enough that finding one in a string is no accident.
const KEY_ID = "hf-test-key-id-0001";
const KEY_SECRET = "hf-test-SECRET-not-a-real-one-9f3c";
const CREDENTIAL = `${KEY_ID}:${KEY_SECRET}`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface Reply {
  status: number;
  headers: Headers;
  text: string;
  json: any;
}

interface Harness {
  call(method: string, path: string, body?: unknown): Promise<Reply>;
  /** Every response seen so far (status line aside): headers and body, as text. */
  seen: string[];
  logs: string[];
}

/** Boot a ViVid server on an ephemeral loopback port; it is torn down when the test ends. */
async function start(t: TestContext, opts: ServerOptions = {}): Promise<Harness> {
  const logs: string[] = [];
  const seen: string[] = [];
  const server = createServer({ log: (line) => logs.push(line), ...opts });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  async function call(method: string, path: string, body?: unknown): Promise<Reply> {
    const init: RequestInit = { method };
    if (body !== undefined) {
      init.headers = { "Content-Type": "application/json" };
      init.body = JSON.stringify(body);
    }
    const res = await fetch(base + path, init);
    const text = await res.text();
    seen.push(JSON.stringify([...res.headers]) + text);
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { status: res.status, headers: res.headers, text, json };
  }

  return { call, seen, logs };
}

interface Seen {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: any;
}

async function listen(t: TestContext, handler: (seen: Seen, res: http.ServerResponse) => void): Promise<{ base: string; requests: Seen[] }> {
  const requests: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const seen: Seen = { method: req.method ?? "", path: req.url ?? "", headers: req.headers, body: text === "" ? undefined : JSON.parse(text) };
      requests.push(seen);
      handler(seen, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
}

/**
 * Stands in for Higgsfield on loopback — two hosts, as in real life: the API (submit, status)
 * and a media host the finished clips are served from. Requests are `req-1`, `req-2`, … in the
 * order they were accepted; a test moves each one along with `set()`. Nothing leaves this machine.
 */
async function fakeHiggsfield(t: TestContext, opts: { submitStatus?: number; submitBody?: unknown } = {}) {
  const states = new Map<string, Record<string, unknown>>();
  const media = await listen(t, (seen, res) => {
    res.writeHead(200, { "Content-Type": "video/mp4" }).end(`CLIP:${seen.path};`);
  });
  const api = await listen(t, (seen, res) => {
    if (seen.method === "POST" && seen.path === `/${HIGGSFIELD_MODEL}`) {
      if (opts.submitStatus !== undefined) {
        return sendJson(res, opts.submitStatus, opts.submitBody);
      }
      const id = `req-${states.size + 1}`;
      states.set(id, { status: "queued" });
      return sendJson(res, 200, {
        status: "queued",
        request_id: id,
        status_url: `${api.base}/requests/${id}/status`,
        cancel_url: `${api.base}/requests/${id}/cancel`,
      });
    }
    const match = /^\/requests\/([^/]+)\/status$/.exec(seen.path);
    const state = match ? states.get(match[1]) : undefined;
    if (seen.method === "GET" && match && state) {
      return sendJson(res, 200, { request_id: match[1], ...state });
    }
    sendJson(res, 404, { detail: "Not found" });
  });
  return {
    api,
    media,
    /** Move request `id` to `status`; `completed` gets its clip on the media host. */
    set(id: string, status: string, extra: Record<string, unknown> = {}): void {
      states.set(id, { status, ...(status === "completed" ? { video: { url: `${media.base}/clips/${id}.mp4` } } : {}), ...extra });
    },
    submits: () => api.requests.filter((request) => request.method === "POST"),
    polls: () => api.requests.filter((request) => request.method === "GET"),
  };
}

/** A server whose `higgsfield` provider is the real adapter, talking to the fake API. */
async function startWith(t: TestContext, fake: Awaited<ReturnType<typeof fakeHiggsfield>>, opts: ServerOptions = {}): Promise<Harness> {
  return start(t, { higgsfield: { baseUrl: fake.api.base, retryDelayMs: 0 }, ...opts });
}

/** Stands in for ffmpeg: "stitches" by gluing the listed files together, byte for byte. */
const glueClips: FfmpegRunner = async (args) => {
  const listPath = args[args.indexOf("-i") + 1];
  const list = await readFile(listPath, "utf8");
  const names = [...list.matchAll(/^file '(.+)'$/gm)].map((match) => match[1]);
  const parts = await Promise.all(names.map((name) => readFile(path.join(path.dirname(listPath), name))));
  await writeFile(args[args.length - 1], Buffer.concat(parts));
};

function assertNoSecret(texts: string[], what: string): void {
  for (const text of texts) {
    assert.equal(text.includes(KEY_SECRET), false, `${what} carries the key secret`);
    assert.equal(text.includes(KEY_ID), false, `${what} carries the key id`);
  }
}

test("higgsfield is a provider of the server once it is turned on — and main.ts turns it on", async (t) => {
  const on = await start(t, { higgsfield: {} });
  assert.deepEqual((await on.call("GET", "/health")).json, { ok: true, providers: ["fal", "pika", "comfy", "higgsfield"] });
  // Off unless asked for: a server built without the option does not know the provider.
  const off = await start(t);
  const refused = await off.call("POST", "/generate", { provider: "higgsfield", apiKey: CREDENTIAL, request: { model: HIGGSFIELD_MODEL, prompt: "x" } });
  assert.equal(refused.status, 400);
  assert.match(refused.json.error, /unknown provider \(expected one of: fal, pika, comfy\)/);
  assertNoSecret([...off.seen, ...off.logs], "the refusal");
  // The entry point always asks for it, with nothing to configure: the real API, no key of the server's own.
  const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
  assert.match(main, /\n    higgsfield: \{\},\n/);
  assert.equal(/HIGGSFIELD|HF_KEY|HF_API/.test(main), false, "no credential, and no base URL, is read from the environment");
});

test("higgsfield: /generate → /jobs → /video end to end, with the caller's keyId:secret and no cost", async (t) => {
  const fake = await fakeHiggsfield(t);
  const { call, seen, logs } = await startWith(t, fake);

  const request = { model: HIGGSFIELD_MODEL, prompt: "a cat walks in", durationSec: 5, resolution: "720p" };
  const created = await call("POST", "/generate", { provider: "higgsfield", apiKey: ` ${CREDENTIAL} `, request });
  assert.equal(created.status, 201);
  const { id } = created.json;
  assert.match(id, UUID);
  assert.deepEqual(created.json, { id, provider: "higgsfield", status: "queued" });

  // What Higgsfield got: the one endpoint, the mapped body, the credential as `Key id:secret`, an idempotency key.
  assert.equal(fake.api.requests.length, 1);
  const [submit] = fake.api.requests;
  assert.equal(`${submit.method} ${submit.path}`, "POST /alibaba/wan-3.0/text-to-video");
  assert.deepEqual(submit.body, { prompt: "a cat walks in", duration: 5, resolution: "720p", aspect_ratio: "16:9", generate_audio: false });
  assert.equal(submit.headers.authorization, `Key ${KEY_ID}:${KEY_SECRET}`);
  assert.match(submit.headers["idempotency-key"] as string, UUID);
  assert.notEqual(submit.headers["idempotency-key"], id, "the idempotency key is the adapter's own, not the job id shown to the browser");

  assert.deepEqual((await call("GET", `/jobs/${id}`)).json, { id, provider: "higgsfield", status: "queued" });
  fake.set("req-1", "in_progress");
  assert.deepEqual((await call("GET", `/jobs/${id}`)).json, { id, provider: "higgsfield", status: "running" });
  assert.equal((await call("GET", `/jobs/${id}/video`)).status, 409);

  fake.set("req-1", "completed");
  const done = await call("GET", `/jobs/${id}`);
  // Succeeded, with the clip's URL — and no costUsd: the API reports none, and none is invented.
  assert.deepEqual(done.json, { id, provider: "higgsfield", status: "succeeded", videoUrl: `${fake.media.base}/clips/req-1.mp4` });
  for (const poll of fake.polls()) {
    assert.equal(poll.path, "/requests/req-1/status");
    assert.equal(poll.headers.authorization, `Key ${CREDENTIAL}`);
  }

  const video = await call("GET", `/jobs/${id}/video`);
  assert.equal(video.status, 200);
  assert.equal(video.headers.get("content-type"), "video/mp4");
  assert.equal(video.text, "CLIP:/clips/req-1.mp4;");
  // The media host was asked for the clip without the credential.
  assert.equal(fake.media.requests.length, 1);
  assert.equal(fake.media.requests[0].headers.authorization, undefined);
  assertNoSecret([JSON.stringify(fake.media.requests)], "the download request");

  // Nothing the server answered or logged carries the credential, or the adapter's handles.
  assertNoSecret([...seen, ...logs], "a response or a log line");
  for (const text of [...seen, ...logs]) {
    assert.equal(/status_url|cancel_url|idempotency|req-1\/status/.test(text), false);
  }
  assert.deepEqual(logs.map((line) => line.replace(/ \d+ms$/, "").replace(id, "<id>")), [
    "POST /generate 201",
    "GET /jobs/<id> 200",
    "GET /jobs/<id> 200",
    "GET /jobs/<id>/video 409",
    "GET /jobs/<id> 200",
    "GET /jobs/<id>/video 200",
  ]);
});

test("higgsfield: a rejected generation is a failed job with its reason — nsfw included — never a 5xx", async (t) => {
  const fake = await fakeHiggsfield(t);
  const { call, seen, logs } = await startWith(t, fake);
  const body = { provider: "higgsfield", apiKey: CREDENTIAL, request: { model: HIGGSFIELD_MODEL, prompt: "a cat walks in" } };

  const cases: [string, Record<string, unknown>, string][] = [
    ["nsfw", {}, "rejected by Higgsfield's content moderation (nsfw) — not billed"],
    ["failed", { error: `Generation failed for ${CREDENTIAL}` }, "Generation failed for [redacted]"],
    ["canceled", {}, "canceled before it started"],
  ];
  for (const [index, [status, extra, error]] of cases.entries()) {
    const { id } = (await call("POST", "/generate", body)).json;
    fake.set(`req-${index + 1}`, status, extra);
    const res = await call("GET", `/jobs/${id}`);
    assert.equal(res.status, 200, status);
    assert.deepEqual(res.json, { id, provider: "higgsfield", status: "failed", error });
    assert.equal((await call("GET", `/jobs/${id}/video`)).status, 409);
  }
  assert.equal(fake.media.requests.length, 0);
  assertNoSecret([...seen, ...logs], "a response or a log line");
});

test("higgsfield: a malformed keyId:secret is a 400 that says what is wrong — nothing is submitted, nothing is echoed", async (t) => {
  const fake = await fakeHiggsfield(t);
  const { call, seen, logs } = await startWith(t, fake);
  const request = { model: HIGGSFIELD_MODEL, prompt: "a cat walks in" };

  const cases: [unknown, RegExp][] = [
    [KEY_SECRET, /^higgsfield: the credential has no colon — expected KEY_ID:KEY_SECRET/],
    [`:${KEY_SECRET}`, /^higgsfield: the credential has no key id before the colon — expected KEY_ID:KEY_SECRET/],
    [`${KEY_ID}:`, /^higgsfield: the credential has no key secret after the colon — expected KEY_ID:KEY_SECRET/],
    [`${KEY_ID}: ${KEY_SECRET}`, /^higgsfield: the credential contains a space or a character that is not plain ASCII/],
    ["", /^apiKey must be a non-empty string$/],
    [undefined, /^apiKey must be a non-empty string$/],
  ];
  for (const [apiKey, expected] of cases) {
    const single = await call("POST", "/generate", { provider: "higgsfield", apiKey, request });
    assert.equal(single.status, 400, JSON.stringify(apiKey));
    assert.match(single.json.error, expected);
    const batch = await call("POST", "/batches", { provider: "higgsfield", apiKey, scenes: [{ prompt: "one" }] });
    assert.equal(batch.status, 400, JSON.stringify(apiKey));
    assert.match(batch.json.error, expected);
  }
  assert.equal(fake.api.requests.length, 0, "nothing reached Higgsfield");
  assertNoSecret([...seen, ...logs], "a response or a log line");
});

test("higgsfield: an API error is a 502 with the API's own words, the credential cut out; a request outside the limits never leaves", async (t) => {
  const echo = `Invalid credentials for ${CREDENTIAL} (secret ${KEY_SECRET})`;
  const fake = await fakeHiggsfield(t, { submitStatus: 401, submitBody: { detail: echo } });
  const { call, seen, logs } = await startWith(t, fake);
  const request = { model: HIGGSFIELD_MODEL, prompt: "a cat walks in" };

  const refused = await call("POST", "/generate", { provider: "higgsfield", apiKey: CREDENTIAL, request });
  assert.equal(refused.status, 502);
  assert.equal(refused.json.error, `higgsfield: POST ${fake.api.base}/alibaba/wan-3.0/text-to-video → HTTP 401: Invalid credentials for [redacted] (secret [redacted])`);
  assert.equal(fake.submits().length, 1, "an HTTP answer is final: not retried");

  // In a batch the same failure costs each scene, not the request: the batch exists, its scenes failed.
  const batch = await call("POST", "/batches", { provider: "higgsfield", apiKey: CREDENTIAL, scenes: [{ prompt: "one" }, { prompt: "two" }] });
  assert.equal(batch.status, 201);
  for (const scene of batch.json.scenes) {
    assert.equal(scene.status, "failed");
    assert.match(scene.error, /→ HTTP 401: Invalid credentials for \[redacted\] \(secret \[redacted\]\)$/);
  }
  const status = await call("GET", `/batches/${batch.json.id}`);
  assert.equal(status.status, 200);
  assert.equal(status.json.status, "failed");
  assert.equal(fake.submits().length, 3);

  // Outside Wan 3.0's limits, or another model: refused by the adapter before any request.
  for (const [override, expected] of [
    [{ durationSec: 31 }, /higgsfield: duration must be 2 to 30 seconds \(got 31\)/],
    [{ durationSec: 1 }, /higgsfield: duration must be 2 to 30 seconds \(got 1\)/],
    [{ resolution: "4k" }, /higgsfield: resolution must be one of 480p, 720p, 1080p/],
    [{ model: "alibaba/happy-wan/text-to-video" }, /higgsfield: unsupported model/],
  ] as [Record<string, unknown>, RegExp][]) {
    const res = await call("POST", "/generate", { provider: "higgsfield", apiKey: CREDENTIAL, request: { ...request, ...override } });
    assert.equal(res.status, 502);
    assert.match(res.json.error, expected);
  }
  assert.equal(fake.submits().length, 3, "none of those was sent");
  assertNoSecret([...seen, ...logs], "a response or a log line");
});

test("higgsfield: /batches → poll → stitch: one generation per scene, each with its own idempotency key; regenerating is a new one", async (t) => {
  const fake = await fakeHiggsfield(t);
  const { call, seen, logs } = await startWith(t, fake, { ffmpeg: glueClips });

  // No `model`: the provider's default applies — the one endpoint.
  const created = await call("POST", "/batches", {
    provider: "higgsfield",
    apiKey: CREDENTIAL,
    scenes: [
      { prompt: "scene one", durationSec: 5, resolution: "480p" },
      { prompt: "scene two", durationSec: 8, resolution: "1080p" },
      { prompt: "scene three" },
    ],
  });
  assert.equal(created.status, 201);
  const { id } = created.json;
  const sceneIds: string[] = created.json.scenes.map((scene: { id: string }) => scene.id);
  assert.deepEqual(created.json.scenes.map((scene: { status: string }) => scene.status), ["queued", "queued", "queued"]);

  assert.deepEqual(fake.submits().map((submit) => submit.body), [
    { prompt: "scene one", duration: 5, resolution: "480p", aspect_ratio: "16:9", generate_audio: false },
    { prompt: "scene two", duration: 8, resolution: "1080p", aspect_ratio: "16:9", generate_audio: false },
    { prompt: "scene three", duration: 5, resolution: "480p", aspect_ratio: "16:9", generate_audio: false },
  ]);
  const keys = fake.submits().map((submit) => submit.headers["idempotency-key"] as string);
  for (const key of keys) {
    assert.match(key, UUID);
  }
  assert.equal(new Set(keys).size, 3, "three scenes are three intended generations");
  for (const submit of fake.submits()) {
    assert.equal(submit.headers.authorization, `Key ${CREDENTIAL}`);
  }

  // One finishes, one is rejected by moderation, one is still running: the batch is still running.
  fake.set("req-1", "completed");
  fake.set("req-2", "nsfw");
  fake.set("req-3", "in_progress");
  const running = await call("GET", `/batches/${id}`);
  assert.equal(running.json.status, "running");
  assert.deepEqual(running.json.scenes, [
    { id: sceneIds[0], status: "succeeded", videoUrl: `${fake.media.base}/clips/req-1.mp4` },
    { id: sceneIds[1], status: "failed", error: "rejected by Higgsfield's content moderation (nsfw) — not billed" },
    { id: sceneIds[2], status: "running" },
  ]);
  assert.equal((await call("POST", `/batches/${id}/stitch`)).status, 409);

  fake.set("req-3", "completed");
  const done = await call("GET", `/batches/${id}`);
  assert.equal(done.json.status, "done");
  assert.equal(done.json.stitched, false);
  // No scene has a cost, and a finished scene is not asked about again for one (reportsCost is false).
  for (const scene of done.json.scenes) {
    assert.equal(Object.hasOwn(scene, "costUsd"), false);
  }
  const pollsSoFar = fake.polls().length;
  await call("GET", `/batches/${id}`);
  await call("GET", `/batches/${id}`);
  assert.equal(fake.polls().length, pollsSoFar, "every scene is terminal: Higgsfield is not polled any more");

  // Stitch what succeeded: both clips come from the media host, without the credential.
  const stitched = await call("POST", `/batches/${id}/stitch`);
  assert.equal(stitched.status, 200);
  assert.equal(stitched.json.scenes, 2);
  const cut = await call("GET", `/batches/${id}/video`);
  assert.equal(cut.status, 200);
  assert.equal(cut.text, "CLIP:/clips/req-1.mp4;CLIP:/clips/req-3.mp4;");
  assert.deepEqual(fake.media.requests.map((request) => request.path), ["/clips/req-1.mp4", "/clips/req-3.mp4"]);
  for (const download of fake.media.requests) {
    assert.equal(download.headers.authorization, undefined);
  }
  assertNoSecret([JSON.stringify(fake.media.requests)], "a download request");

  // 重生 for the rejected scene, with a new prompt: a fourth generation, under a key of its own.
  const again = await call("POST", `/batches/${id}/scenes/${sceneIds[1]}`, { prompt: "scene two, gentler" });
  assert.equal(again.status, 200);
  assert.deepEqual(again.json, { id: sceneIds[1], status: "queued" });
  assert.equal(fake.submits().length, 4);
  const retry = fake.submits()[3];
  assert.deepEqual(retry.body, { prompt: "scene two, gentler", duration: 8, resolution: "1080p", aspect_ratio: "16:9", generate_audio: false });
  assert.match(retry.headers["idempotency-key"] as string, UUID);
  assert.equal(keys.includes(retry.headers["idempotency-key"] as string), false);
  fake.set("req-4", "completed");
  const final = await call("GET", `/batches/${id}`);
  assert.equal(final.json.status, "done");
  assert.equal(final.json.stitched, false, "the old cut went with the scene it no longer matches");
  assert.equal((await call("POST", `/batches/${id}/stitch`)).json.scenes, 3);
  assert.equal((await call("GET", `/batches/${id}/video`)).text, "CLIP:/clips/req-1.mp4;CLIP:/clips/req-4.mp4;CLIP:/clips/req-3.mp4;");

  assertNoSecret([...seen, ...logs], "a response or a log line");
});
