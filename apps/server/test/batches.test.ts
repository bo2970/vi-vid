import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { promisify } from "node:util";

import { MockProvider } from "../../../packages/providers/src/index.ts";
import type { Job, VideoProvider, VideoRequest } from "../../../packages/providers/src/index.ts";
import { createServer } from "../src/server.ts";
import type { ServerOptions } from "../src/server.ts";
import { FfmpegError, FfmpegMissingError } from "../src/stitch.ts";
import type { FfmpegRunner } from "../src/stitch.ts";

const run = promisify(execFile);
const HAS_FFMPEG = ["ffmpeg", "ffprobe"].every((tool) => spawnSync(tool, ["-version"]).status === 0);

const KEY = "sk-batch-SECRET-0123456789";
const PIKA_MODEL = "pika/pika-h3-flex/text-to-video";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface Reply {
  status: number;
  headers: Headers;
  bytes: Uint8Array;
  text: string;
  json: any;
}

interface Harness {
  call(method: string, path: string, body?: unknown): Promise<Reply>;
  /** Every response seen so far (status line aside): headers and body, as text. */
  seen: string[];
  logs: string[];
}

/** Boot a server on an ephemeral loopback port; it is torn down when the test ends. */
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
      init.body = typeof body === "string" ? body : JSON.stringify(body);
    }
    const res = await fetch(base + path, init);
    const bytes = new Uint8Array(await res.arrayBuffer());
    const text = Buffer.from(bytes).toString("utf8");
    seen.push(JSON.stringify([...res.headers]) + text);
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { status: res.status, headers: res.headers, bytes, text, json };
  }

  return { call, seen, logs };
}

/** What a provider was asked to do, in order. */
interface Recorded {
  requests: VideoRequest[];
  polls: string[];
  fetches: string[];
}

/**
 * A provider that records every call and otherwise behaves like `inner` (default: a mock that
 * succeeds on the first poll); each method can be overridden.
 */
function provider(
  overrides: Partial<VideoProvider> = {},
  inner: VideoProvider = new MockProvider({ pollsToSucceed: 1 }),
): { factory: () => VideoProvider; recorded: Recorded } {
  const recorded: Recorded = { requests: [], polls: [], fetches: [] };
  const wrapped: VideoProvider = {
    id: inner.id,
    capabilities: overrides.capabilities ?? inner.capabilities,
    submit: async (req) => {
      recorded.requests.push(req);
      return (overrides.submit ?? inner.submit.bind(inner))(req);
    },
    poll: async (job) => {
      recorded.polls.push(job.jobId);
      return (overrides.poll ?? inner.poll.bind(inner))(job);
    },
    fetch: async (job) => {
      recorded.fetches.push(job.jobId);
      return (overrides.fetch ?? inner.fetch.bind(inner))(job);
    },
  };
  return { factory: () => wrapped, recorded };
}

function batchBody(prompts: string[], overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { provider: "pika", apiKey: KEY, scenes: prompts.map((prompt) => ({ prompt })), ...overrides };
}

/** Create a batch and poll it once; with the default provider every scene has succeeded then. */
async function finishedBatch(call: Harness["call"], prompts: string[]): Promise<{ id: string; sceneIds: string[] }> {
  const created = await call("POST", "/batches", batchBody(prompts));
  assert.equal(created.status, 201);
  const polled = await call("GET", `/batches/${created.json.id}`);
  assert.equal(polled.json.status, "done");
  return { id: created.json.id, sceneIds: created.json.scenes.map((scene: { id: string }) => scene.id) };
}

/** Stands in for ffmpeg: "stitches" by gluing the listed files together, byte for byte. */
const glue: FfmpegRunner = async (args) => {
  const listPath = args[args.indexOf("-i") + 1];
  const list = await readFile(listPath, "utf8");
  const names = [...list.matchAll(/^file '(.+)'$/gm)].map((match) => match[1]);
  const parts = await Promise.all(names.map((name) => readFile(path.join(path.dirname(listPath), name))));
  await writeFile(args[args.length - 1], Buffer.concat(parts));
};

test("create → poll → done", async (t) => {
  const { factory, recorded } = provider({}, new MockProvider({ pollsToSucceed: 2, costPerSecondUsd: 0.25 }));
  const { call } = await start(t, { providers: { pika: factory } });

  const created = await call("POST", "/batches", {
    provider: "pika",
    apiKey: KEY,
    scenes: [{ prompt: "a cat walks in", durationSec: 4, resolution: "480p" }, { prompt: "the cat sits" }],
  });
  assert.equal(created.status, 201);
  const { id } = created.json;
  const [first, second] = created.json.scenes.map((scene: { id: string }) => scene.id);
  for (const uuid of [id, first, second]) {
    assert.match(uuid, UUID);
  }
  assert.equal(new Set([id, first, second]).size, 3);
  assert.deepEqual(created.json, {
    id,
    scenes: [
      { id: first, status: "queued" },
      { id: second, status: "queued" },
    ],
  });
  // One job per scene, in order, on the provider's default model; unset options stay unset.
  assert.deepEqual(recorded.requests, [
    { model: PIKA_MODEL, prompt: "a cat walks in", durationSec: 4, resolution: "480p" },
    { model: PIKA_MODEL, prompt: "the cat sits" },
  ]);

  const running = await call("GET", `/batches/${id}`);
  assert.equal(running.status, 200);
  assert.deepEqual(running.json, {
    id,
    status: "running",
    scenes: [
      { id: first, status: "running" },
      { id: second, status: "running" },
    ],
    stitched: false,
  });

  const done = await call("GET", `/batches/${id}`);
  assert.deepEqual(done.json, {
    id,
    status: "done",
    scenes: [
      { id: first, status: "succeeded", videoUrl: "mock://videos/mock-1.mp4", costUsd: 1 },
      { id: second, status: "succeeded", videoUrl: "mock://videos/mock-2.mp4", costUsd: 1.25 },
    ],
    stitched: false,
  });

  // Finished scenes are not polled again.
  assert.deepEqual((await call("GET", `/batches/${id}`)).json, done.json);
  assert.deepEqual(recorded.polls, ["mock-1", "mock-2", "mock-1", "mock-2"]);

  // Each scene is a job in the job store too, so its clip can be watched on its own.
  const job = await call("GET", `/jobs/${second}`);
  assert.equal(job.status, 200);
  assert.equal(job.json.status, "succeeded");
  assert.equal((await call("GET", `/jobs/${second}/video`)).text, "MOCKVIDEO:mock-2");
});

test("the batch's model: the provider's default, or the one the request names", async (t) => {
  const pika = provider();
  const fal = provider();
  const other = provider();
  const { call } = await start(t, { providers: { pika: pika.factory, fal: fal.factory, other: other.factory } });

  await call("POST", "/batches", batchBody(["a"], { provider: "fal" }));
  assert.equal(fal.recorded.requests[0].model, "fal-ai/kling-video/v3/pro/text-to-video");

  await call("POST", "/batches", batchBody(["a", "b"], { model: " pika/pika-2.5/text-to-video " }));
  assert.deepEqual(
    pika.recorded.requests.map((request) => request.model),
    ["pika/pika-2.5/text-to-video", "pika/pika-2.5/text-to-video"],
  );

  // A provider without a known default needs the model spelled out.
  const missing = await call("POST", "/batches", batchBody(["a"], { provider: "other" }));
  assert.equal(missing.status, 400);
  assert.match(missing.json.error, /model/);
  assert.equal((await call("POST", "/batches", batchBody(["a"], { provider: "other", model: "x/y" }))).status, 201);
  for (const model of ["", "  ", 7, null]) {
    assert.equal((await call("POST", "/batches", batchBody(["a"], { model }))).status, 400, JSON.stringify(model));
  }
});

test("POST /batches validates its input → 400, without submitting anything", async (t) => {
  const { factory, recorded } = provider();
  const { call } = await start(t, { providers: { pika: factory } });
  const scene = { prompt: "p" };
  const cases: [Record<string, unknown>, RegExp][] = [
    [{ provider: "nope" }, /unknown provider/],
    [{ provider: undefined }, /unknown provider/],
    [{ apiKey: "" }, /apiKey/],
    [{ apiKey: 42 }, /apiKey/],
    [{ scenes: undefined }, /scenes must be an array of 1 to 20/],
    [{ scenes: "a cat" }, /scenes must be an array of 1 to 20/],
    [{ scenes: [] }, /scenes must be an array of 1 to 20/],
    [{ scenes: Array.from({ length: 21 }, () => scene) }, /scenes must be an array of 1 to 20/],
    [{ scenes: [scene, "a string"] }, /scenes\[1\]\.prompt/],
    [{ scenes: [scene, {}] }, /scenes\[1\]\.prompt/],
    [{ scenes: [{ prompt: "  " }] }, /scenes\[0\]\.prompt/],
    [{ scenes: [{ prompt: "p", durationSec: "4" }] }, /scenes\[0\]\.durationSec/],
    [{ scenes: [{ prompt: "p", durationSec: 0 }] }, /scenes\[0\]\.durationSec/],
    [{ scenes: [{ prompt: "p", durationSec: -1 }] }, /scenes\[0\]\.durationSec/],
    [{ scenes: [{ prompt: "p", resolution: 720 }] }, /scenes\[0\]\.resolution/],
    [{ scenes: [scene, { prompt: "p", resolution: "" }] }, /scenes\[1\]\.resolution/],
  ];
  for (const [overrides, expected] of cases) {
    const res = await call("POST", "/batches", batchBody(["p"], overrides));
    assert.equal(res.status, 400, JSON.stringify(overrides).slice(0, 60));
    assert.match(res.json.error, expected);
  }
  assert.equal((await call("POST", "/batches", "{not json")).status, 400);
  assert.equal((await call("POST", "/batches", "[]")).status, 400);
  assert.deepEqual(recorded.requests, []);

  // 20 scenes is still fine.
  const full = await call("POST", "/batches", batchBody(Array.from({ length: 20 }, (_, i) => `scene ${i}`)));
  assert.equal(full.status, 201);
  assert.equal(full.json.scenes.length, 20);
});

test("one scene fails → the others are fine", async (t) => {
  const mock = new MockProvider({ pollsToSucceed: 1 });
  const { factory, recorded } = provider(
    {
      submit: async (req) => {
        if (req.prompt === "boom") {
          throw new Error("stub: POST https://api.example → HTTP 503");
        }
        if (req.prompt === "rejected") {
          return { provider: "stub", jobId: "", status: "failed", error: "content_policy: refused", raw: { internal: 1 } };
        }
        return mock.submit(req);
      },
    },
    mock,
  );
  const { call } = await start(t, { providers: { pika: factory } });

  const created = await call("POST", "/batches", batchBody(["one", "boom", "rejected", "four"]));
  assert.equal(created.status, 201);
  const ids: string[] = created.json.scenes.map((scene: { id: string }) => scene.id);
  assert.deepEqual(created.json.scenes, [
    { id: ids[0], status: "queued" },
    { id: ids[1], status: "failed", error: "stub: POST https://api.example → HTTP 503" },
    { id: ids[2], status: "failed", error: "content_policy: refused" },
    { id: ids[3], status: "queued" },
  ]);
  // A transport throw does not stop the scenes after it from being submitted.
  assert.deepEqual(
    recorded.requests.map((request) => request.prompt),
    ["one", "boom", "rejected", "four"],
  );

  const done = await call("GET", `/batches/${created.json.id}`);
  assert.equal(done.status, 200);
  assert.equal(done.json.status, "done");
  assert.deepEqual(
    done.json.scenes.map((scene: { status: string }) => scene.status),
    ["succeeded", "failed", "failed", "succeeded"],
  );
  assert.equal(done.json.scenes[1].error, "stub: POST https://api.example → HTTP 503");
  assert.equal(done.json.scenes[2].error, "content_policy: refused");
  // Scenes that never got a provider job are not polled.
  assert.deepEqual(recorded.polls, ["mock-1", "mock-2"]);
});

test("a scene that fails while generating; every scene failed → the batch is failed", async (t) => {
  const mock = new MockProvider({ pollsToSucceed: 1 });
  const { factory } = provider(
    { poll: async (job) => (job.jobId === "mock-2" ? { ...job, status: "failed", error: "mock failure" } : mock.poll(job)) },
    mock,
  );
  const allFail = provider({}, new MockProvider({ failOnPoll: 1 }));
  const { call } = await start(t, { providers: { pika: factory, fal: allFail.factory } });

  const mixed = await call("POST", "/batches", batchBody(["a", "b"]));
  const polled = await call("GET", `/batches/${mixed.json.id}`);
  assert.equal(polled.json.status, "done");
  assert.deepEqual(polled.json.scenes[1], { id: mixed.json.scenes[1].id, status: "failed", error: "mock failure" });

  const doomed = await call("POST", "/batches", batchBody(["a", "b"], { provider: "fal" }));
  const failed = await call("GET", `/batches/${doomed.json.id}`);
  assert.equal(failed.status, 200);
  assert.equal(failed.json.status, "failed");
  assert.equal(failed.json.stitched, false);

  const stitch = await call("POST", `/batches/${doomed.json.id}/stitch`);
  assert.equal(stitch.status, 409);
  assert.match(stitch.json.error, /no scene succeeded/);
});

test("a poll transport error → 502; the batch survives and the other scenes still advance", async (t) => {
  const mock = new MockProvider({ pollsToSucceed: 1 });
  let down = true;
  const { factory } = provider(
    {
      poll: async (job) => {
        if (down && job.jobId === "mock-1") {
          throw new Error("stub: GET status → HTTP 503");
        }
        return mock.poll(job);
      },
    },
    mock,
  );
  const { call } = await start(t, { providers: { pika: factory } });
  const created = await call("POST", "/batches", batchBody(["a", "b"]));

  const failed = await call("GET", `/batches/${created.json.id}`);
  assert.equal(failed.status, 502);
  assert.match(failed.json.error, /HTTP 503/);

  down = false;
  const ok = await call("GET", `/batches/${created.json.id}`);
  assert.equal(ok.status, 200);
  assert.equal(ok.json.status, "done");
});

test("a cost that settles after the clip is picked up, within a bounded number of polls", async (t) => {
  const polls = new Map<string, number>();
  const settling = (settleAt: number, reportsCost: boolean) =>
    provider({
      capabilities: { textToVideo: true, imageToVideo: false, reportsCost },
      poll: async (job) => {
        const n = (polls.get(job.jobId) ?? 0) + 1;
        polls.set(job.jobId, n);
        const done: Job = { ...job, status: "succeeded", videoUrl: "https://media.example/clip.mp4" };
        return n >= settleAt ? { ...done, costUsd: 0.42 } : done;
      },
    });
  const late = settling(3, true);
  const never = settling(Infinity, true);
  const silent = settling(Infinity, false);
  const { call } = await start(t, { providers: { pika: late.factory, fal: never.factory, other: silent.factory } });

  const a = (await call("POST", "/batches", batchBody(["a"]))).json.id;
  assert.equal("costUsd" in (await call("GET", `/batches/${a}`)).json.scenes[0], false);
  assert.equal("costUsd" in (await call("GET", `/batches/${a}`)).json.scenes[0], false);
  const settled = await call("GET", `/batches/${a}`);
  assert.equal(settled.json.scenes[0].costUsd, 0.42);
  assert.equal(settled.json.status, "done");
  await call("GET", `/batches/${a}`);
  assert.equal(late.recorded.polls.length, 3, "a settled scene is left alone");

  // A cost that never settles: the first poll plus 10 more, then no further provider calls.
  const b = (await call("POST", "/batches", batchBody(["b"], { provider: "fal" }))).json.id;
  for (let i = 0; i < 15; i += 1) {
    assert.equal((await call("GET", `/batches/${b}`)).json.status, "done");
  }
  assert.equal(never.recorded.polls.length, 11);

  // A provider that does not report cost is never asked twice.
  const c = (await call("POST", "/batches", batchBody(["c"], { provider: "other", model: "x/y" }))).json.id;
  await call("GET", `/batches/${c}`);
  await call("GET", `/batches/${c}`);
  assert.equal(silent.recorded.polls.length, 1);
});

test("stitch and video before the batch is ready → 409; unknown batch → 404", async (t) => {
  const { factory, recorded } = provider({}, new MockProvider({ pollsToSucceed: 2 }));
  const { call } = await start(t, { providers: { pika: factory }, ffmpeg: glue });
  const { id } = (await call("POST", "/batches", batchBody(["a", "b"]))).json;

  for (let i = 0; i < 2; i += 1) {
    const early = await call("POST", `/batches/${id}/stitch`);
    assert.equal(early.status, 409);
    assert.match(early.json.error, /still generating/);
    const video = await call("GET", `/batches/${id}/video`);
    assert.equal(video.status, 409);
    assert.deepEqual(video.json, { error: "not stitched" });
    assert.equal((await call("GET", `/batches/${id}`)).json.status, i === 0 ? "running" : "done");
  }
  assert.deepEqual(recorded.fetches, []);

  // Done but not stitched: the video is still a 409, and ?download=1 does not change that.
  const unstitched = await call("GET", `/batches/${id}/video?download=1`);
  assert.equal(unstitched.status, 409);
  assert.equal(unstitched.headers.has("content-disposition"), false);
  assert.equal((await call("POST", `/batches/${id}/stitch`)).status, 200);

  const unknown: [string, string][] = [
    ["GET", "/batches/nope"],
    ["POST", "/batches/nope/stitch"],
    ["GET", "/batches/nope/video"],
    ["POST", "/batches/nope/scenes/x"],
    ["DELETE", "/batches/nope/scenes/x"],
  ];
  for (const [method, path] of unknown) {
    const res = await call(method, path);
    assert.equal(res.status, 404, `${method} ${path}`);
    assert.deepEqual(res.json, { error: "unknown batch" });
  }
});

test("stitch → the succeeded clips in scene order; the video streams, and downloads with ?download=1", async (t) => {
  const mock = new MockProvider({ pollsToSucceed: 1 });
  const { factory, recorded } = provider(
    { poll: async (job) => (job.jobId === "mock-2" ? { ...job, status: "failed", error: "mock failure" } : mock.poll(job)) },
    mock,
  );
  let workDir = "";
  const ffmpeg: FfmpegRunner = async (args) => {
    workDir = path.dirname(args[args.length - 1]);
    await glue(args);
  };
  const { call, logs } = await start(t, { providers: { pika: factory }, ffmpeg });
  const { id } = (await call("POST", "/batches", batchBody(["a", "b", "c"]))).json;
  assert.equal((await call("GET", `/batches/${id}`)).json.status, "done");

  const expected = "MOCKVIDEO:mock-1MOCKVIDEO:mock-3";
  const stitched = await call("POST", `/batches/${id}/stitch`);
  assert.equal(stitched.status, 200);
  assert.deepEqual(stitched.json, { ok: true, scenes: 2, bytes: expected.length });
  assert.deepEqual(recorded.fetches, ["mock-1", "mock-3"]);
  // The clips went through a private directory under the system temp dir, removed afterwards.
  assert.ok(workDir.startsWith(path.join(os.tmpdir(), "vivid-stitch-")));
  assert.equal(existsSync(workDir), false);

  assert.equal((await call("GET", `/batches/${id}`)).json.stitched, true);

  const inline = await call("GET", `/batches/${id}/video`);
  assert.equal(inline.status, 200);
  assert.equal(inline.headers.get("content-type"), "video/mp4");
  assert.equal(inline.headers.get("content-length"), String(expected.length));
  assert.equal(inline.headers.has("content-disposition"), false);
  assert.equal(inline.text, expected);

  const download = await call("GET", `/batches/${id}/video?download=1`);
  assert.equal(download.status, 200);
  assert.equal(download.headers.get("content-disposition"), `attachment; filename="vivid-batch-${id}.mp4"`);
  assert.equal(download.headers.get("content-type"), "video/mp4");
  assert.equal(download.text, expected);
  assert.equal((await call("GET", `/batches/${id}/video?download=0`)).headers.has("content-disposition"), false);

  // Stitching again replaces the result.
  assert.deepEqual((await call("POST", `/batches/${id}/stitch`)).json, { ok: true, scenes: 2, bytes: expected.length });
  assert.equal((await call("GET", `/batches/${id}/video`)).text, expected);
  for (const line of logs) {
    assert.equal(line.includes("?"), false, line);
  }
});

test("stitch with real ffmpeg: two lavfi clips → a playable mp4 of about 2 s", async (t) => {
  if (!HAS_FFMPEG) {
    return t.skip("ffmpeg/ffprobe not installed");
  }
  const dir = await mkdtemp(path.join(os.tmpdir(), "vivid-batch-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const clips = new Map<string, Uint8Array>();
  for (const [jobId, color] of [["mock-1", "red"], ["mock-2", "blue"]]) {
    const file = path.join(dir, `${color}.mp4`);
    await run("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", `color=c=${color}:s=160x120:r=10:d=1`,
      "-pix_fmt", "yuv420p", file,
    ]);
    clips.set(jobId, await readFile(file));
  }
  const { factory } = provider({ fetch: async (job) => clips.get(job.jobId) ?? new Uint8Array() });
  const { call } = await start(t, { providers: { pika: factory } });
  const { id } = await finishedBatch(call, ["a red room", "a blue room"]);

  const stitched = await call("POST", `/batches/${id}/stitch`);
  assert.equal(stitched.status, 200, stitched.text);
  assert.equal(stitched.json.ok, true);
  assert.equal(stitched.json.scenes, 2);
  assert.ok(stitched.json.bytes > 0);

  const video = await call("GET", `/batches/${id}/video`);
  assert.equal(video.status, 200);
  assert.equal(video.headers.get("content-type"), "video/mp4");
  assert.equal(video.bytes.byteLength, stitched.json.bytes);
  const download = await call("GET", `/batches/${id}/video?download=1`);
  assert.equal(download.headers.get("content-disposition"), `attachment; filename="vivid-batch-${id}.mp4"`);
  assert.deepEqual(download.bytes, video.bytes);

  const out = path.join(dir, "stitched.mp4");
  await writeFile(out, video.bytes);
  const probe = await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", out]);
  const seconds = Number(probe.stdout.trim());
  assert.ok(Math.abs(seconds - 2) < 0.25, `duration ${seconds}`);
});

test("stitch failures: no ffmpeg → 501, ffmpeg error → 502, clip download error → 502", async (t) => {
  let failure: Error = new FfmpegMissingError();
  let fetchDown = false;
  const { factory } = provider({
    fetch: async (job) => {
      if (fetchDown) {
        throw new Error("stub: GET clip → HTTP 404");
      }
      return new TextEncoder().encode(job.jobId);
    },
  });
  const ffmpeg: FfmpegRunner = async () => {
    throw failure;
  };
  const { call } = await start(t, { providers: { pika: factory }, ffmpeg });
  const { id } = await finishedBatch(call, ["a", "b"]);

  const missing = await call("POST", `/batches/${id}/stitch`);
  assert.equal(missing.status, 501);
  assert.deepEqual(missing.json, { error: "ffmpeg is required for stitching — install it (e.g. brew install ffmpeg)" });

  failure = new FfmpegError("ffmpeg exited with code 1: [concat @ 0x1] Impossible to open 'clip-000.mp4'");
  const broken = await call("POST", `/batches/${id}/stitch`);
  assert.equal(broken.status, 502);
  assert.match(broken.json.error, /exited with code 1: .*Impossible to open/);

  fetchDown = true;
  const unreachable = await call("POST", `/batches/${id}/stitch`);
  assert.equal(unreachable.status, 502);
  assert.match(unreachable.json.error, /HTTP 404/);

  assert.equal((await call("GET", `/batches/${id}`)).json.stitched, false);
  assert.equal((await call("GET", `/batches/${id}/video`)).status, 409);
});

test("regenerate a scene: new job, same settings; the stitched video is invalidated", async (t) => {
  const { factory, recorded } = provider();
  const { call } = await start(t, { providers: { pika: factory }, ffmpeg: glue });
  const created = await call("POST", "/batches", {
    provider: "pika",
    apiKey: KEY,
    model: "pika/pika-2.5/text-to-video",
    scenes: [{ prompt: "first", durationSec: 4, resolution: "720p" }, { prompt: "second" }],
  });
  const { id } = created.json;
  const [first, second] = created.json.scenes.map((scene: { id: string }) => scene.id);
  await call("GET", `/batches/${id}`);
  assert.equal((await call("POST", `/batches/${id}/stitch`)).status, 200);
  assert.equal((await call("GET", `/batches/${id}/video`)).text, "MOCKVIDEO:mock-1MOCKVIDEO:mock-2");

  const again = await call("POST", `/batches/${id}/scenes/${first}`, { prompt: "first, but at night" });
  assert.equal(again.status, 200);
  assert.deepEqual(again.json, { id: first, status: "queued" });
  assert.deepEqual(recorded.requests[2], {
    model: "pika/pika-2.5/text-to-video",
    prompt: "first, but at night",
    durationSec: 4,
    resolution: "720p",
  });

  // The stitched video is gone until the batch is stitched again.
  assert.equal((await call("GET", `/batches/${id}/video`)).status, 409);
  const early = await call("POST", `/batches/${id}/stitch`);
  assert.equal(early.status, 409);

  const polled = await call("GET", `/batches/${id}`);
  assert.deepEqual(polled.json, {
    id,
    status: "done",
    scenes: [
      { id: first, status: "succeeded", videoUrl: "mock://videos/mock-3.mp4", costUsd: 0.4 },
      { id: second, status: "succeeded", videoUrl: "mock://videos/mock-2.mp4", costUsd: 0.5 },
    ],
    stitched: false,
  });
  // The scene keeps its place and its id; the job behind it is the new one.
  assert.equal((await call("GET", `/jobs/${first}/video`)).text, "MOCKVIDEO:mock-3");
  assert.equal((await call("POST", `/batches/${id}/stitch`)).status, 200);
  assert.equal((await call("GET", `/batches/${id}/video`)).text, "MOCKVIDEO:mock-3MOCKVIDEO:mock-2");

  // Without a prompt (empty object, or no body at all) the scene's current prompt is reused.
  assert.equal((await call("POST", `/batches/${id}/scenes/${first}`, {})).status, 200);
  assert.equal((await call("POST", `/batches/${id}/scenes/${second}`)).status, 200);
  assert.deepEqual(
    recorded.requests.slice(3).map((request) => request.prompt),
    ["first, but at night", "second"],
  );
  assert.equal((await call("GET", `/batches/${id}`)).json.stitched, false);
});

test("regenerate: bad input → 400, unknown scene → 404, transport error → 502 and nothing changes", async (t) => {
  const mock = new MockProvider({ pollsToSucceed: 1 });
  let down = false;
  const { factory, recorded } = provider(
    {
      submit: async (req) => {
        if (down) {
          throw new Error(`stub: POST → HTTP 500 (sent X-API-Key: ${KEY})`);
        }
        return mock.submit(req);
      },
    },
    mock,
  );
  const { call } = await start(t, { providers: { pika: factory }, ffmpeg: glue });
  const { id, sceneIds } = await finishedBatch(call, ["a", "b"]);
  assert.equal((await call("POST", `/batches/${id}/stitch`)).status, 200);

  for (const prompt of ["", "   ", 7, null, ["x"]]) {
    const res = await call("POST", `/batches/${id}/scenes/${sceneIds[0]}`, { prompt });
    assert.equal(res.status, 400, JSON.stringify(prompt));
    assert.match(res.json.error, /prompt/);
  }
  assert.equal((await call("POST", `/batches/${id}/scenes/${sceneIds[0]}`, "{bad")).status, 400);
  const unknown = await call("POST", `/batches/${id}/scenes/nope`, { prompt: "x" });
  assert.equal(unknown.status, 404);
  assert.deepEqual(unknown.json, { error: "unknown scene" });
  assert.equal(recorded.requests.length, 2);

  down = true;
  const failed = await call("POST", `/batches/${id}/scenes/${sceneIds[0]}`, { prompt: "new" });
  assert.equal(failed.status, 502);
  assert.match(failed.json.error, /HTTP 500/);
  assert.equal(failed.text.includes(KEY), false);

  // The scene still has its finished job, and the stitched video is still there.
  const after = await call("GET", `/batches/${id}`);
  assert.equal(after.json.status, "done");
  assert.equal(after.json.stitched, true);
  assert.equal(after.json.scenes[0].videoUrl, "mock://videos/mock-1.mp4");
  assert.equal((await call("GET", `/batches/${id}/video`)).text, "MOCKVIDEO:mock-1MOCKVIDEO:mock-2");
});

test("delete a scene: it is gone, and the stitched video is invalidated", async (t) => {
  const { factory } = provider();
  const { call } = await start(t, { providers: { pika: factory }, ffmpeg: glue });
  const { id, sceneIds } = await finishedBatch(call, ["a", "b", "c"]);
  assert.equal((await call("POST", `/batches/${id}/stitch`)).status, 200);

  const removed = await call("DELETE", `/batches/${id}/scenes/${sceneIds[1]}`);
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.json, { ok: true });

  const after = await call("GET", `/batches/${id}`);
  assert.equal(after.json.status, "done");
  assert.equal(after.json.stitched, false);
  assert.deepEqual(
    after.json.scenes.map((scene: { id: string }) => scene.id),
    [sceneIds[0], sceneIds[2]],
  );
  assert.equal((await call("GET", `/batches/${id}/video`)).status, 409);
  assert.equal((await call("GET", `/jobs/${sceneIds[1]}`)).status, 404);

  const again = await call("DELETE", `/batches/${id}/scenes/${sceneIds[1]}`);
  assert.equal(again.status, 404);
  assert.deepEqual(again.json, { error: "unknown scene" });
  assert.equal((await call("POST", `/batches/${id}/scenes/${sceneIds[1]}`, {})).status, 404);

  assert.deepEqual((await call("POST", `/batches/${id}/stitch`)).json, { ok: true, scenes: 2, bytes: 32 });
  assert.equal((await call("GET", `/batches/${id}/video`)).text, "MOCKVIDEO:mock-1MOCKVIDEO:mock-3");

  // A batch left without scenes has nothing to show: failed, and not stitchable.
  await call("DELETE", `/batches/${id}/scenes/${sceneIds[0]}`);
  await call("DELETE", `/batches/${id}/scenes/${sceneIds[2]}`);
  const empty = await call("GET", `/batches/${id}`);
  assert.deepEqual(empty.json, { id, status: "failed", scenes: [], stitched: false });
  assert.equal((await call("POST", `/batches/${id}/stitch`)).status, 409);
});

test("a scene changed while stitching → 409, and the stale cut is not kept", async (t) => {
  const { factory } = provider();
  let entered!: () => void;
  let release!: () => void;
  const inFfmpeg = new Promise<void>((resolve) => (entered = resolve));
  const gate = new Promise<void>((resolve) => (release = resolve));
  const ffmpeg: FfmpegRunner = async (args) => {
    entered();
    await gate;
    await glue(args);
  };
  const { call } = await start(t, { providers: { pika: factory }, ffmpeg });
  const { id, sceneIds } = await finishedBatch(call, ["a", "b"]);

  const stitching = call("POST", `/batches/${id}/stitch`);
  await inFfmpeg;
  assert.equal((await call("DELETE", `/batches/${id}/scenes/${sceneIds[1]}`)).status, 200);
  release();
  const stale = await stitching;
  assert.equal(stale.status, 409);
  assert.match(stale.json.error, /changed while stitching/);
  assert.equal((await call("GET", `/batches/${id}`)).json.stitched, false);
});

test("eviction: the oldest batch goes, with its scenes, keys and stitched video", async (t) => {
  const { factory } = provider();
  const { call } = await start(t, { maxBatches: 1, providers: { pika: factory }, ffmpeg: glue });
  const first = await finishedBatch(call, ["a", "b"]);
  assert.equal((await call("POST", `/batches/${first.id}/stitch`)).status, 200);
  const second = await finishedBatch(call, ["c"]);
  assert.notEqual(first.id, second.id);

  const gone: [string, string][] = [
    ["GET", `/batches/${first.id}`],
    ["POST", `/batches/${first.id}/stitch`],
    ["GET", `/batches/${first.id}/video`],
    ["POST", `/batches/${first.id}/scenes/${first.sceneIds[0]}`],
    ["DELETE", `/batches/${first.id}/scenes/${first.sceneIds[0]}`],
    ["GET", `/jobs/${first.sceneIds[0]}`],
    ["GET", `/jobs/${first.sceneIds[1]}/video`],
  ];
  for (const [method, path] of gone) {
    assert.equal((await call(method, path)).status, 404, `${method} ${path}`);
  }
  assert.equal((await call("GET", `/batches/${second.id}`)).status, 200);
  assert.equal((await call("GET", `/jobs/${second.sceneIds[0]}`)).status, 200);
});

test("eviction: 20 batches are kept by default", async (t) => {
  const { factory } = provider();
  const { call } = await start(t, { providers: { pika: factory } });
  const ids: string[] = [];
  for (let i = 0; i < 21; i += 1) {
    ids.push((await call("POST", "/batches", batchBody([`scene ${i}`]))).json.id);
  }
  assert.equal((await call("GET", `/batches/${ids[0]}`)).status, 404);
  assert.equal((await call("GET", `/batches/${ids[1]}`)).status, 200);
  assert.equal((await call("GET", `/batches/${ids[20]}`)).status, 200);
});

test("a batch outlives the job store's own eviction", async (t) => {
  const { factory } = provider();
  const { call } = await start(t, { maxJobs: 1, providers: { pika: factory }, ffmpeg: glue });
  const { id, sceneIds } = await finishedBatch(call, ["a", "b", "c"]);
  assert.equal((await call("GET", `/jobs/${sceneIds[0]}`)).status, 404); // pushed out of the job store
  assert.deepEqual((await call("POST", `/batches/${id}/stitch`)).json, { ok: true, scenes: 3, bytes: 48 });
});

test("wrong method on a batch path → 405 with Allow; unknown batch paths → 404", async (t) => {
  const { factory } = provider();
  const { call } = await start(t, { providers: { pika: factory } });
  const wrong: [string, string, string][] = [
    ["GET", "/batches", "POST,OPTIONS"],
    ["DELETE", "/batches", "POST,OPTIONS"],
    ["POST", "/batches/abc", "GET,OPTIONS"],
    ["DELETE", "/batches/abc", "GET,OPTIONS"],
    ["GET", "/batches/abc/stitch", "POST,OPTIONS"],
    ["POST", "/batches/abc/video", "GET,OPTIONS"],
    ["GET", "/batches/abc/scenes/def", "POST,DELETE,OPTIONS"],
    ["PUT", "/batches/abc/scenes/def", "POST,DELETE,OPTIONS"],
  ];
  for (const [method, path, allow] of wrong) {
    const res = await call(method, path);
    assert.equal(res.status, 405, `${method} ${path}`);
    assert.equal(res.headers.get("allow"), allow, `${method} ${path}`);
    assert.ok(res.json.error);
  }
  for (const path of ["/batches/", "/batches/abc/nope", "/batches/abc/scenes", "/batches/abc/scenes/def/x", "/batches/abc/video/x"]) {
    const res = await call("GET", path);
    assert.equal(res.status, 404, path);
    assert.deepEqual(res.json, { error: "not found" });
  }
  const preflight = await call("OPTIONS", "/batches/abc/scenes/def");
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
});

test("no key appears in any batch response text or log line; `raw` is never sent", async (t) => {
  const mock = new MockProvider({ pollsToSucceed: 1 });
  let leakOnPoll = false;
  let leakOnFetch = false;
  // A provider that quotes the key wherever it can: job errors, thrown errors, every method.
  const leaky = provider(
    {
      submit: async (req) => {
        if (req.prompt === "refused") {
          return { provider: "stub", jobId: "", status: "failed", error: `key ${KEY} was refused`, raw: { key: KEY } };
        }
        if (req.prompt === "throws") {
          throw new Error(`stub: bad header value "Key ${KEY}"`);
        }
        return mock.submit(req);
      },
      poll: async (job) => {
        if (leakOnPoll) {
          throw new Error(`stub: GET status failed (Authorization: Key ${KEY})`);
        }
        const polled = await mock.poll(job);
        return job.jobId === "mock-2" ? { ...polled, status: "failed", error: `denied for ${KEY}`, videoUrl: undefined } : polled;
      },
      fetch: async (job) => {
        if (leakOnFetch) {
          throw new Error(`stub: GET clip failed with key ${KEY}`);
        }
        return mock.fetch(job);
      },
    },
    mock,
  );
  let ffmpegFailure: Error | undefined = new FfmpegError(`ffmpeg exited with code 1: ${KEY}`);
  const ffmpeg: FfmpegRunner = async (args) => {
    if (ffmpegFailure) {
      throw ffmpegFailure;
    }
    await glue(args);
  };
  const { call, seen, logs } = await start(t, { providers: { pika: leaky.factory }, ffmpeg });

  const created = await call("POST", "/batches", batchBody(["ok", "fails later", "refused", "throws", "ok too"]));
  assert.equal(created.status, 201);
  assert.equal(created.json.scenes[2].error, "key [redacted] was refused");
  assert.equal(created.json.scenes[3].error, 'stub: bad header value "Key [redacted]"');
  const { id } = created.json;
  const ids: string[] = created.json.scenes.map((scene: { id: string }) => scene.id);

  leakOnPoll = true;
  assert.equal((await call("GET", `/batches/${id}`)).status, 502);
  leakOnPoll = false;
  const polled = await call("GET", `/batches/${id}`);
  assert.equal(polled.json.status, "done");
  assert.equal(polled.json.scenes[1].error, "denied for [redacted]");

  assert.equal((await call("POST", `/batches/${id}/stitch`)).status, 502); // ffmpeg error quoting the key
  ffmpegFailure = undefined;
  leakOnFetch = true;
  assert.equal((await call("POST", `/batches/${id}/stitch`)).status, 502);
  leakOnFetch = false;
  assert.equal((await call("POST", `/batches/${id}/stitch`)).status, 200);
  assert.equal((await call("GET", `/batches/${id}/video`)).status, 200);
  assert.equal((await call("GET", `/batches/${id}/video?download=1`)).status, 200);
  assert.equal((await call("GET", `/batches/${id}`)).status, 200);

  assert.equal((await call("POST", `/batches/${id}/scenes/${ids[0]}`, { prompt: "throws" })).status, 502);
  assert.equal((await call("POST", `/batches/${id}/scenes/${ids[0]}`, { prompt: "refused" })).json.error, "key [redacted] was refused");
  assert.equal((await call("POST", `/batches/${id}/scenes/${ids[1]}`, {})).status, 200);
  assert.equal((await call("DELETE", `/batches/${id}/scenes/${ids[2]}`)).status, 200);
  assert.equal((await call("GET", `/batches/${id}`)).status, 200);
  assert.equal((await call("GET", `/jobs/${ids[3]}`)).status, 200);
  await call("POST", "/batches", batchBody(["p"], { provider: "nope" }));
  await call("POST", "/batches", batchBody([""]));
  await call("POST", "/batches", JSON.stringify(batchBody(["p"])).slice(0, -1)); // malformed, key inside
  await call("GET", "/batches/nope");

  assert.equal(seen.length, 19);
  for (const text of seen) {
    assert.equal(text.includes(KEY), false, text.slice(0, 200));
    assert.equal(text.includes('"raw"'), false);
    assert.equal(text.includes("apiKey"), false);
  }
  assert.equal(logs.length, seen.length);
  for (const line of logs) {
    assert.match(line, /^(GET|POST|DELETE) \/\S* \d{3} \d+ms$/);
    assert.equal(line.includes(KEY), false);
  }
});
