import assert from "node:assert/strict";
import test from "node:test";

import {
  COMFY_BENCHMARK,
  COMFY_DEFAULT_BASE_URL,
  COMFY_DEFAULT_MAX_QUEUED,
  COMFY_DEFAULT_MIN_FREE_BYTES,
  COMFY_LIMITS,
  COMFY_MODEL,
  ComfyProvider,
  WAN22_TI2V_5B_WORKFLOW,
  comfyFrames,
  estimateComfySeconds,
  estimateComfyTime,
} from "../src/index.ts";
import type { ComfyOptions, ComfyWorkflow, Job, VideoRequest } from "../src/index.ts";

const BASE = "http://comfy.test:8188";
const GIB = 1024 ** 3;
const REQ: VideoRequest = { model: COMFY_MODEL, prompt: "a cat walks in" };
const MP4 = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 109, 112, 52, 50]); // "....ftypmp42"

interface Call {
  method: string;
  url: string;
  /** Path and query, without the base. */
  path: string;
  headers: Record<string, string>;
  body: any;
  redirect: unknown;
  signal: AbortSignal | undefined;
}

type Handler = (call: Call) => Response | Promise<Response>;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/**
 * An in-memory ComfyUI: `/prompt`, `/queue`, `/history/{id}`, `/system_stats` and `/view`, with
 * the shapes of ComfyUI's `server.py`. Nothing runs by itself — the test moves a prompt along
 * with `start()`, `finish()` and `fail()`. Never touches the network.
 */
function fakeComfy() {
  const calls: Call[] = [];
  const running: string[] = [];
  const pending: string[] = [];
  const history: Record<string, unknown> = {};
  const files = new Map<string, Uint8Array>();
  const prompts: { id: string; graph: any }[] = [];
  const once: { method: string; prefix: string; handler: Handler }[] = [];
  const state = { freeBytes: 100 * GIB, stats: undefined as unknown, maxInFlight: 0 };
  let n = 0;

  const queued = (id: string) => [prompts.findIndex((prompt) => prompt.id === id), id, {}, {}, []];
  const leave = (id: string) => {
    for (const list of [running, pending]) {
      const at = list.indexOf(id);
      if (at !== -1) {
        list.splice(at, 1);
      }
    }
  };

  const impl = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = String(input);
    const method = init.method ?? "GET";
    const call: Call = {
      method,
      url,
      path: url.startsWith(BASE) ? url.slice(BASE.length) : url,
      headers: Object.fromEntries(new Headers(init.headers)),
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
      redirect: init.redirect,
      signal: init.signal ?? undefined,
    };
    calls.push(call);
    if (!url.startsWith(`${BASE}/`)) {
      throw new Error(`fake ComfyUI: request left the base URL: ${method} ${url}`);
    }
    const scripted = once.findIndex((entry) => entry.method === method && call.path.startsWith(entry.prefix));
    if (scripted !== -1) {
      return once.splice(scripted, 1)[0].handler(call);
    }
    const { pathname, searchParams } = new URL(url);
    if (method === "POST" && pathname === "/prompt") {
      const id = `prompt-${++n}`;
      prompts.push({ id, graph: call.body.prompt });
      pending.push(id);
      state.maxInFlight = Math.max(state.maxInFlight, running.length + pending.length);
      return json({ prompt_id: id, number: n, node_errors: {} });
    }
    if (method === "GET" && pathname === "/queue") {
      return json({ queue_running: running.map(queued), queue_pending: pending.map(queued) });
    }
    if (method === "GET" && pathname === "/system_stats") {
      return json(state.stats ?? systemStats(state.freeBytes));
    }
    if (method === "GET" && pathname.startsWith("/history/")) {
      const id = decodeURIComponent(pathname.slice("/history/".length));
      return json(Object.hasOwn(history, id) ? { [id]: history[id] } : {});
    }
    if (method === "GET" && pathname === "/view") {
      const key = `${searchParams.get("type")}/${searchParams.get("subfolder")}/${searchParams.get("filename")}`;
      const bytes = files.get(key);
      return bytes ? new Response(bytes, { headers: { "content-type": "video/mp4" } }) : new Response(null, { status: 404 });
    }
    throw new Error(`fake ComfyUI: unscripted fetch: ${method} ${url}`);
  };

  return {
    fetch: impl as typeof fetch,
    calls,
    prompts,
    state,
    running,
    pending,
    /** What was asked since the last look, as `METHOD path` lines. */
    seen(): string[] {
      return calls.splice(0).map((call) => `${call.method} ${call.path}`);
    },
    /** Answer the next `method` request whose path starts with `prefix` with `handler` instead. */
    once(method: string, prefix: string, handler: Handler): void {
      once.push({ method, prefix, handler });
    },
    /** Someone else's prompt, as if queued from the ComfyUI web page. */
    foreign(id: string): void {
      prompts.push({ id, graph: {} });
      running.push(id);
    },
    start(id: string): void {
      leave(id);
      running.push(id);
    },
    finish(id: string, outputs?: unknown, bytes: Uint8Array = MP4): void {
      leave(id);
      const filename = `vivid_${String(Object.keys(history).length + 1).padStart(5, "0")}_.mp4`;
      files.set(`output/video/${filename}`, bytes);
      history[id] = {
        prompt: queued(id),
        outputs: outputs ?? { "58": { images: [{ filename, subfolder: "video", type: "output" }], animated: [true] } },
        status: {
          status_str: "success",
          completed: true,
          messages: [
            ["execution_start", { prompt_id: id, timestamp: 1 }],
            ["execution_success", { prompt_id: id, timestamp: 2 }],
          ],
        },
        meta: {},
      };
    },
    fail(id: string, message: unknown[]): void {
      leave(id);
      history[id] = {
        prompt: queued(id),
        outputs: {},
        status: { status_str: "error", completed: false, messages: [["execution_start", { prompt_id: id }], message] },
        meta: {},
      };
    },
  };
}

/** `GET /system_stats`, shaped like ComfyUI's: one device, figures in bytes. */
function systemStats(freeBytes: number): unknown {
  return {
    system: { os: "posix", ram_total: 121.7 * GIB, ram_free: freeBytes, comfyui_version: "0.28.2" },
    devices: [
      {
        name: "cuda:0 NVIDIA GB10 : cudaMallocAsync",
        type: "cuda",
        index: 0,
        vram_total: 121.7 * GIB,
        vram_free: freeBytes,
        torch_vram_total: 0,
        torch_vram_free: 0,
      },
    ],
  };
}

type Fake = ReturnType<typeof fakeComfy>;

/** An adapter on the fake. The queue only moves on `submit()` and `poll()` unless a test says otherwise. */
function provider(fake: Fake, opts: ComfyOptions = {}): ComfyProvider {
  return new ComfyProvider({ baseUrl: BASE, fetch: fake.fetch, pumpIntervalMs: 0, ...opts });
}

/** Submit one job and return the workflow that was sent for it. */
async function sentGraph(req: VideoRequest, opts: ComfyOptions = {}): Promise<any> {
  const fake = fakeComfy();
  await provider(fake, opts).submit(req);
  assert.equal(fake.prompts.length, 1);
  return fake.prompts[0].graph;
}

test("comfy: submit → queued → running → succeeded → fetch returns the mp4, over ComfyUI's routes", async () => {
  const fake = fakeComfy();
  const comfy = provider(fake);

  let job = await comfy.submit(REQ);
  assert.equal(job.provider, "comfy");
  assert.equal(job.status, "queued");
  assert.match(job.jobId, /^[0-9a-f-]{36}$/);
  assert.equal(job.videoUrl, undefined);
  assert.equal(job.costUsd, undefined);
  // Idle? Enough memory? Then, and only then, the prompt.
  assert.deepEqual(fake.seen(), ["GET /queue", "GET /system_stats", "POST /prompt"]);

  job = await comfy.poll(job);
  assert.equal(job.status, "queued");
  assert.deepEqual(fake.seen(), ["GET /history/prompt-1", "GET /queue"]);

  fake.start("prompt-1");
  job = await comfy.poll(job);
  assert.equal(job.status, "running");

  fake.finish("prompt-1");
  job = await comfy.poll(job);
  assert.equal(job.status, "succeeded");
  assert.equal(job.videoUrl, `${BASE}/view?filename=vivid_00001_.mp4&subfolder=video&type=output`);
  assert.equal(job.error, undefined);
  assert.equal((job.raw as any).promptId, "prompt-1");

  fake.seen();
  assert.deepEqual(await comfy.fetch(job), MP4);
  assert.deepEqual(fake.seen(), ["GET /view?filename=vivid_00001_.mp4&subfolder=video&type=output"]);

  // A finished job is not asked about again.
  assert.deepEqual(await comfy.poll(job), job);
  assert.deepEqual(fake.seen(), []);
});

test("comfy: local generation costs nothing — a finished job reports costUsd 0", async () => {
  const fake = fakeComfy();
  const comfy = provider(fake);
  assert.equal(comfy.capabilities.reportsCost, true);

  let done = await comfy.submit(REQ);
  fake.finish("prompt-1");
  done = await comfy.poll(done);
  assert.equal(done.status, "succeeded");
  assert.equal(done.costUsd, 0);

  let failed = await comfy.submit(REQ);
  fake.fail("prompt-2", ["execution_interrupted", { prompt_id: "prompt-2" }]);
  failed = await comfy.poll(failed);
  assert.equal(failed.status, "failed");
  assert.equal(failed.costUsd, 0);
});

test("comfy: there is no key — no request carries a credential, and none follows a redirect", async () => {
  const fake = fakeComfy();
  const comfy = provider(fake);
  let job = await comfy.submit(REQ);
  fake.finish("prompt-1");
  job = await comfy.poll(job);
  await comfy.fetch(job);

  assert.equal(fake.calls.length, 5);
  for (const call of fake.calls) {
    assert.equal(call.redirect, "manual", `${call.method} ${call.path}`);
    assert.ok(call.signal instanceof AbortSignal, `${call.method} ${call.path} has a deadline`);
    for (const name of ["authorization", "x-api-key", "cookie"]) {
      assert.equal(Object.hasOwn(call.headers, name), false, `${call.method} ${call.path} sends ${name}`);
    }
  }
  // The adapter takes no key at all: nothing key-like can be configured into it.
  const withKey = new ComfyProvider({ baseUrl: BASE, fetch: fake.fetch, pumpIntervalMs: 0, apiKey: "sk-SECRET" } as ComfyOptions);
  await withKey.submit(REQ);
  assert.equal(JSON.stringify(fake.calls).includes("sk-SECRET"), false);
});

test("comfy: the prompt is the built-in Wan2.2 TI2V-5B workflow — fp16 model, fp8 text encoder, 1280×704, 121 frames, 24 fps, 30 steps", async () => {
  const before = JSON.stringify(WAN22_TI2V_5B_WORKFLOW);
  const fake = fakeComfy();
  await provider(fake).submit({ ...REQ, seed: 42 });
  const sent = fake.calls.find((call) => call.method === "POST");
  assert.deepEqual(Object.keys(sent?.body), ["prompt"]);
  const graph = sent?.body.prompt;

  assert.deepEqual(graph["37"], {
    class_type: "UNETLoader",
    inputs: { unet_name: "wan2.2_ti2v_5B_fp16.safetensors", weight_dtype: "default" },
  });
  assert.deepEqual(graph["38"], {
    class_type: "CLIPLoader",
    inputs: { clip_name: "umt5_xxl_fp8_e4m3fn_scaled.safetensors", type: "wan", device: "default" },
  });
  assert.deepEqual(graph["39"], { class_type: "VAELoader", inputs: { vae_name: "wan2.2_vae.safetensors" } });
  assert.deepEqual(graph["48"], { class_type: "ModelSamplingSD3", inputs: { model: ["37", 0], shift: 8 } });
  assert.deepEqual(graph["6"], { class_type: "CLIPTextEncode", inputs: { clip: ["38", 0], text: "a cat walks in" } });
  assert.equal(graph["7"].class_type, "CLIPTextEncode");
  assert.match(graph["7"].inputs.text, /^色调艳丽，过曝，静态/);
  assert.deepEqual(graph["55"], {
    class_type: "Wan22ImageToVideoLatent",
    inputs: { vae: ["39", 0], width: 1280, height: 704, length: 121, batch_size: 1 },
  });
  assert.deepEqual(graph["3"], {
    class_type: "KSampler",
    inputs: {
      model: ["48", 0],
      seed: 42,
      steps: 30,
      cfg: 5,
      sampler_name: "uni_pc",
      scheduler: "simple",
      positive: ["6", 0],
      negative: ["7", 0],
      latent_image: ["55", 0],
      denoise: 1,
    },
  });
  assert.deepEqual(graph["8"], { class_type: "VAEDecode", inputs: { samples: ["3", 0], vae: ["39", 0] } });
  assert.deepEqual(graph["57"], { class_type: "CreateVideo", inputs: { images: ["8", 0], fps: 24 } });
  assert.deepEqual(graph["58"], {
    class_type: "SaveVideo",
    inputs: { video: ["57", 0], filename_prefix: "video/vivid", format: "auto", codec: "auto" },
  });
  assert.equal(Object.keys(graph).length, 11);
  // Every link points at a node that is there.
  for (const node of Object.values(graph) as any[]) {
    for (const value of Object.values(node.inputs)) {
      if (Array.isArray(value)) {
        assert.ok(Object.hasOwn(graph, value[0]), `link to node ${value[0]}`);
      }
    }
  }
  // The template itself is never written to: each job gets its own copy.
  assert.equal(JSON.stringify(WAN22_TI2V_5B_WORKFLOW), before);
});

test("comfy: duration, aspect ratio, seed and providerOptions map onto the workflow", async () => {
  // Seconds → 4k+1 frames at 24 fps, at most the model's 121.
  for (const [durationSec, frames] of [[5, 121], [3, 73], [2, 49], [1, 25], [10, 121], [0.1, 5]]) {
    const graph = await sentGraph({ ...REQ, durationSec });
    assert.equal(graph["55"].inputs.length, frames, `${durationSec} s`);
  }
  const portrait = await sentGraph({ ...REQ, aspectRatio: "9:16" });
  assert.deepEqual([portrait["55"].inputs.width, portrait["55"].inputs.height], [704, 1280]);
  const landscape = await sentGraph({ ...REQ, aspectRatio: "16:9" });
  assert.deepEqual([landscape["55"].inputs.width, landscape["55"].inputs.height], [1280, 704]);

  // `resolution` and `generateAudio` do not apply: the workflow fixes the frame, the model is silent.
  const ignored = await sentGraph({ ...REQ, resolution: "480p", generateAudio: true });
  assert.deepEqual([ignored["55"].inputs.width, ignored["55"].inputs.height], [1280, 704]);

  // providerOptions win over the mapped fields.
  const tuned = await sentGraph({
    ...REQ,
    durationSec: 5,
    providerOptions: { width: 832, height: 480, frames: 49, fps: 16, steps: 20, cfg: 4.5, shift: 5, negativePrompt: "blurry" },
  });
  assert.deepEqual(tuned["55"].inputs, { vae: ["39", 0], width: 832, height: 480, length: 49, batch_size: 1 });
  assert.equal(tuned["3"].inputs.steps, 20);
  assert.equal(tuned["3"].inputs.cfg, 4.5);
  assert.equal(tuned["48"].inputs.shift, 5);
  assert.equal(tuned["57"].inputs.fps, 16);
  assert.equal(tuned["7"].inputs.text, "blurry");

  // No seed → a fresh one per job, so generating a scene again gives another take.
  const seeds = new Set<number>();
  for (let i = 0; i < 4; i += 1) {
    const { seed } = (await sentGraph(REQ))["3"].inputs;
    assert.ok(Number.isSafeInteger(seed) && seed >= 0);
    seeds.add(seed);
  }
  assert.ok(seeds.size > 1);
});

test("comfy: a request the adapter cannot run is refused before anything is sent — bigger than the limits included", async () => {
  const fake = fakeComfy();
  const comfy = provider(fake);
  const bad: [Partial<VideoRequest>, RegExp][] = [
    [{ model: "wan2.2-t2v-14b" }, /unknown model/],
    [{ model: "" }, /unknown model/],
    [{ prompt: "   " }, /prompt must be a non-empty string/],
    [{ imageUrl: "https://example.test/a.png" }, /image-to-video is not supported/],
    [{ aspectRatio: "1:1" }, /aspectRatio must be "16:9" or "9:16"/],
    [{ durationSec: -1 }, /durationSec must be a positive number/],
    [{ seed: 1.5 }, /seed must be a whole number/],
    [{ providerOptions: { width: 1920, height: 1088 } }, /more than the 1280×704 frame/],
    [{ providerOptions: { width: 1281 } }, /multiples of 32/],
    [{ providerOptions: { frames: 241 } }, /frames must be a whole number from 5 to 121/],
    [{ providerOptions: { frames: 120 } }, /frames must be 4k\+1/],
    [{ providerOptions: { steps: 500 } }, /steps must be a whole number from 1 to 60/],
    [{ providerOptions: { steps: "30" } }, /steps must be a whole number/],
    [{ providerOptions: { batch_size: 8 } }, /unknown providerOptions\.batch_size/],
    [{ providerOptions: { negativePrompt: 7 } }, /negativePrompt must be a string/],
  ];
  for (const [overrides, expected] of bad) {
    await assert.rejects(comfy.submit({ ...REQ, ...overrides }), expected, JSON.stringify(overrides));
  }
  assert.deepEqual(fake.calls, [], "nothing reaches ComfyUI");
  assert.deepEqual(COMFY_LIMITS, { maxPixels: 1280 * 704, maxFrames: 121, maxSteps: 60 });
});

test("comfy: jobs are serialized — ComfyUI never holds two, and each starts only after the one before it ended", async () => {
  const fake = fakeComfy();
  const comfy = provider(fake);

  let a = await comfy.submit({ ...REQ, prompt: "scene one" });
  let b = await comfy.submit({ ...REQ, prompt: "scene two" });
  let c = await comfy.submit({ ...REQ, prompt: "scene three" });
  assert.deepEqual([a.status, b.status, c.status], ["queued", "queued", "queued"]);
  assert.equal(fake.prompts.length, 1, "only the first prompt has been sent");
  assert.equal((b.raw as any).promptId, undefined);

  // Polling the waiting ones — all at once, repeatedly — sends nothing while the first is busy.
  fake.start("prompt-1");
  for (let round = 0; round < 3; round += 1) {
    [a, b, c] = await Promise.all([comfy.poll(a), comfy.poll(b), comfy.poll(c)]);
    assert.deepEqual([a.status, b.status, c.status], ["running", "queued", "queued"]);
  }
  assert.equal(fake.prompts.length, 1);

  // The first ends: exactly one more prompt goes out, however many polls race for it.
  fake.finish("prompt-1");
  [c, b, a] = await Promise.all([comfy.poll(c), comfy.poll(b), comfy.poll(a)]);
  assert.equal(a.status, "succeeded");
  assert.deepEqual([b.status, c.status], ["queued", "queued"]);
  assert.equal(fake.prompts.length, 2);
  assert.equal((b.raw as any).promptId, "prompt-2");

  fake.start("prompt-2");
  fake.finish("prompt-2");
  // Polling the last one alone is enough to move the queue on.
  c = await comfy.poll(c);
  assert.equal(fake.prompts.length, 3);
  b = await comfy.poll(b);
  assert.equal(b.status, "succeeded");

  fake.finish("prompt-3");
  c = await comfy.poll(c);
  assert.equal(c.status, "succeeded");

  assert.deepEqual(
    fake.prompts.map((prompt) => prompt.graph["6"].inputs.text),
    ["scene one", "scene two", "scene three"],
    "first in, first out",
  );
  assert.equal(fake.state.maxInFlight, 1, "never two prompts in ComfyUI at once");
  assert.notEqual(a.videoUrl, b.videoUrl);
});

test("comfy: the next job starts by itself when the one before it ends — nobody has to poll", async () => {
  const fake = fakeComfy();
  const comfy = provider(fake, { pumpIntervalMs: 1 });
  await comfy.submit({ ...REQ, prompt: "scene one" });
  await comfy.submit({ ...REQ, prompt: "scene two" });
  assert.equal(fake.prompts.length, 1);

  fake.finish("prompt-1");
  for (let i = 0; i < 200 && fake.prompts.length < 2; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.equal(fake.prompts.length, 2);
  assert.equal(fake.prompts[1].graph["6"].inputs.text, "scene two");
  assert.equal(fake.state.maxInFlight, 1);
  fake.finish("prompt-2"); // lets the timer run out of work
});

test("comfy: while ComfyUI is busy with someone else's prompt, a job waits instead of queueing behind it", async () => {
  const fake = fakeComfy();
  fake.foreign("from-the-web-page");
  const comfy = provider(fake);

  let job = await comfy.submit(REQ);
  assert.equal(job.status, "queued");
  assert.deepEqual(fake.seen(), ["GET /queue"], "no memory check and no prompt while ComfyUI is busy");
  job = await comfy.poll(job);
  assert.equal(job.status, "queued");
  assert.equal(fake.calls.some((call) => call.method === "POST"), false);

  fake.finish("from-the-web-page");
  job = await comfy.poll(job);
  assert.equal(job.status, "queued");
  assert.deepEqual(fake.seen(), ["GET /queue", "GET /queue", "GET /system_stats", "POST /prompt"]);
});

test("comfy: too little free memory → the job is refused with the numbers, and nothing is sent", async () => {
  const fake = fakeComfy();
  fake.state.freeBytes = 12.34 * GIB;
  const comfy = provider(fake);

  const refused = await comfy.submit(REQ);
  assert.equal(refused.status, "failed");
  assert.match(refused.error ?? "", /refusing to start — only 12\.3 GiB free on cuda:0 NVIDIA GB10/);
  assert.match(refused.error ?? "", /at least 32\.0 GiB must be free/);
  assert.match(refused.error ?? "", /unified memory .* freezes/);
  assert.match(refused.error ?? "", /drop_caches/);
  assert.equal(refused.costUsd, 0);
  assert.deepEqual(fake.seen(), ["GET /queue", "GET /system_stats"]);
  assert.equal(COMFY_DEFAULT_MIN_FREE_BYTES, 32 * GIB);

  // Refused is final for that job, and it does not block the queue.
  assert.deepEqual(await comfy.poll(refused), refused);
  fake.state.freeBytes = 64 * GIB;
  const next = await comfy.submit(REQ);
  assert.equal(next.status, "queued");
  assert.equal(fake.prompts.length, 1);
});

test("comfy: the memory guard is checked again for every job, right before it is sent", async () => {
  const fake = fakeComfy();
  const comfy = provider(fake);
  let a = await comfy.submit(REQ);
  let b = await comfy.submit(REQ);

  // Something else took the memory while the first clip rendered.
  fake.state.freeBytes = 8 * GIB;
  fake.finish("prompt-1");
  a = await comfy.poll(a);
  assert.equal(a.status, "succeeded");
  b = await comfy.poll(b);
  assert.equal(b.status, "failed");
  assert.match(b.error ?? "", /only 8\.0 GiB free/);
  assert.equal(fake.prompts.length, 1, "the second prompt was never sent");
});

test("comfy: the memory threshold is configurable; 0 switches the guard off; no figure is a refusal", async () => {
  const low = fakeComfy();
  low.state.freeBytes = 20 * GIB;
  assert.equal((await provider(low, { minFreeBytes: 16 * GIB }).submit(REQ)).status, "queued");

  const strict = fakeComfy();
  const refused = await provider(strict, { minFreeBytes: 110 * GIB }).submit(REQ);
  assert.equal(refused.status, "failed");
  assert.match(refused.error ?? "", /only 100\.0 GiB free .* at least 110\.0 GiB/);

  const off = fakeComfy();
  off.state.freeBytes = 0;
  assert.equal((await provider(off, { minFreeBytes: 0 }).submit(REQ)).status, "queued");
  assert.deepEqual(off.seen(), ["GET /queue", "POST /prompt"], "the guard is not even asked");

  // No device listed: the system's RAM is the figure.
  const cpu = fakeComfy();
  cpu.state.stats = { system: { ram_total: 64 * GIB, ram_free: 6 * GIB }, devices: [] };
  const onRam = await provider(cpu).submit(REQ);
  assert.match(onRam.error ?? "", /only 6\.0 GiB free on system RAM/);

  // An answer without any figure cannot be trusted with the box.
  const blank = fakeComfy();
  blank.state.stats = { system: {}, devices: [{ name: "cuda:0" }] };
  const unknown = await provider(blank).submit(REQ);
  assert.equal(unknown.status, "failed");
  assert.match(unknown.error ?? "", /reports no free-memory figure/);
  assert.equal(blank.prompts.length, 0);

  assert.throws(() => new ComfyProvider({ minFreeBytes: -1 }), /minFreeBytes/);
  assert.throws(() => new ComfyProvider({ minFreeBytes: Number.NaN }), /minFreeBytes/);
});

test("comfy: a workflow ComfyUI rejects (HTTP 400 with an error) is a failed job that names the node", async () => {
  const fake = fakeComfy();
  fake.once("POST", "/prompt", () =>
    json(
      {
        error: {
          type: "prompt_outputs_failed_validation",
          message: "Prompt outputs failed validation",
          details: "",
          extra_info: {},
        },
        node_errors: {
          "37": {
            errors: [
              {
                type: "value_not_in_list",
                message: "Value not in list",
                details: "unet_name: 'wan2.2_ti2v_5B_fp16.safetensors' not in []",
                extra_info: { input_name: "unet_name" },
              },
            ],
            dependent_outputs: ["58"],
            class_type: "UNETLoader",
          },
        },
      },
      400,
    ),
  );
  const comfy = provider(fake);
  const rejected = await comfy.submit(REQ);
  assert.equal(rejected.status, "failed");
  assert.equal(
    rejected.error,
    "comfy: ComfyUI rejected the workflow — Prompt outputs failed validation; " +
      "node 37 (UNETLoader): Value not in list: unet_name: 'wan2.2_ti2v_5B_fp16.safetensors' not in []",
  );
  // Rejected is not stuck: the next job goes out.
  assert.equal((await comfy.submit(REQ)).status, "queued");
  assert.equal(fake.prompts.length, 1);
});

test("comfy: a run that fails in ComfyUI (history says error) is a failed job, and the queue moves on", async () => {
  const fake = fakeComfy();
  const comfy = provider(fake);
  let a = await comfy.submit(REQ);
  let b = await comfy.submit(REQ);
  let c = await comfy.submit(REQ);

  fake.fail("prompt-1", [
    "execution_error",
    {
      prompt_id: "prompt-1",
      node_id: "3",
      node_type: "KSampler",
      executed: ["37", "38"],
      exception_message: "Allocation on device \nThis error means you ran out of memory on your GPU.",
      exception_type: "torch.OutOfMemoryError",
      traceback: ["  File ..."],
      current_inputs: {},
      current_outputs: [],
    },
  ]);
  a = await comfy.poll(a);
  assert.equal(a.status, "failed");
  assert.equal(a.error, "comfy: KSampler (node 3) failed: Allocation on device");
  assert.equal(a.videoUrl, undefined);
  assert.equal(fake.prompts.length, 2, "the next job was sent once the failed one was known");

  fake.fail("prompt-2", ["execution_interrupted", { prompt_id: "prompt-2", node_id: "3", node_type: "KSampler", executed: [] }]);
  b = await comfy.poll(b);
  assert.equal(b.status, "failed");
  assert.equal(b.error, "comfy: the prompt was interrupted in ComfyUI");

  // An error with nothing to say for itself is still a failure, never a throw.
  fake.fail("prompt-3", ["execution_cached", { nodes: [] }]);
  c = await comfy.poll(c);
  assert.equal(c.status, "failed");
  assert.equal(c.error, "comfy: ComfyUI reported an error without details");
});

test("comfy: a run that finishes without a video file is a failed job", async () => {
  const outputs: unknown[] = [
    {},
    { "58": {} },
    { "9": { images: [{ filename: "ComfyUI_00001_.png", subfolder: "", type: "output" }] } },
    // A preview in the temp folder is not the clip.
    { "58": { images: [{ filename: "preview_00001_.mp4", subfolder: "", type: "temp" }], animated: [true] } },
    { "58": { images: "nope", animated: [true] } },
  ];
  for (const output of outputs) {
    const fake = fakeComfy();
    const comfy = provider(fake);
    let job = await comfy.submit(REQ);
    fake.finish("prompt-1", output);
    job = await comfy.poll(job);
    assert.equal(job.status, "failed", JSON.stringify(output));
    assert.match(job.error ?? "", /finished without a video file/);
    await assert.rejects(comfy.fetch(job), /not finished/);
  }

  // Other save nodes list the file under another key; a missing `type` and `subfolder` still resolve.
  const fake = fakeComfy();
  const comfy = provider(fake);
  let job = await comfy.submit(REQ);
  fake.finish("prompt-1", { "12": { gifs: [{ filename: "clip_00001.webm" }] } });
  job = await comfy.poll(job);
  assert.equal(job.status, "succeeded");
  assert.equal(job.videoUrl, `${BASE}/view?filename=clip_00001.webm&subfolder=&type=output`);
});

test("comfy: a prompt ComfyUI has lost (restart, cleared queue) is a failed job, not an endless wait", async () => {
  const fake = fakeComfy();
  const comfy = provider(fake);
  let job = await comfy.submit(REQ);
  fake.pending.length = 0; // gone, and no history either
  job = await comfy.poll(job);
  assert.equal(job.status, "failed");
  assert.match(job.error ?? "", /no longer has this prompt/);
  assert.deepEqual(fake.seen().slice(-3), ["GET /history/prompt-1", "GET /queue", "GET /history/prompt-1"]);

  // It finished between the history question and the queue question: the second look finds it.
  const racy = fakeComfy();
  const second = provider(racy);
  let late = await second.submit(REQ);
  racy.once("GET", "/history/", () => {
    racy.finish("prompt-1");
    return json({});
  });
  late = await second.poll(late);
  assert.equal(late.status, "succeeded");
});

test("comfy: HTTP 4xx/5xx at submit throws (transport), and the job is not kept", async () => {
  const replies: [Response, RegExp][] = [
    [new Response("Internal Server Error", { status: 500 }), /comfy: POST http:\/\/comfy\.test:8188\/prompt → HTTP 500: Internal Server Error/],
    [new Response("nope", { status: 404 }), /POST .*\/prompt → HTTP 404: nope/],
    [new Response("bad", { status: 400 }), /POST .*\/prompt → HTTP 400: bad/], // a 400 that is not ComfyUI's own
    [json({ node_errors: {} }), /unexpected submit response/],
    [new Response("<html>", { status: 200 }), /unexpected submit response/],
  ];
  for (const [reply, expected] of replies) {
    const fake = fakeComfy();
    fake.once("POST", "/prompt", () => reply);
    const comfy = provider(fake);
    await assert.rejects(comfy.submit(REQ), expected);
    // Nothing is left behind: the next job is sent straight away.
    assert.equal((await comfy.submit(REQ)).status, "queued");
    assert.equal(fake.prompts.length, 1);
  }

  // The questions asked before the prompt fail the same way.
  for (const prefix of ["/queue", "/system_stats"]) {
    const fake = fakeComfy();
    fake.once("GET", prefix, () => new Response("down", { status: 503 }));
    await assert.rejects(provider(fake).submit(REQ), new RegExp(`GET .*${prefix} → HTTP 503: down`));
    assert.equal(fake.prompts.length, 0);
  }

  // ComfyUI is not there at all.
  const fake = fakeComfy();
  fake.once("GET", "/queue", () => {
    throw new TypeError("fetch failed");
  });
  await assert.rejects(provider(fake).submit(REQ), /cannot reach ComfyUI at http:\/\/comfy\.test:8188 .*fetch failed/);
});

test("comfy: HTTP errors while polling throw, and the job survives them", async () => {
  const fake = fakeComfy();
  const comfy = provider(fake);
  const job = await comfy.submit(REQ);

  fake.once("GET", "/history/", () => new Response("Bad Gateway", { status: 502 }));
  await assert.rejects(comfy.poll(job), /GET .*\/history\/prompt-1 → HTTP 502: Bad Gateway/);
  fake.once("GET", "/history/", () => new Response("not json", { status: 200 }));
  await assert.rejects(comfy.poll(job), /GET .*\/history\/prompt-1 → HTTP 200: not json/);
  fake.once("GET", "/queue", () => new Response("", { status: 500 }));
  await assert.rejects(comfy.poll(job), /GET .*\/queue → HTTP 500/);

  fake.finish("prompt-1");
  assert.equal((await comfy.poll(job)).status, "succeeded");
});

test("comfy: a waiting job is not failed by trouble with the job ahead of it; its own dispatch trouble fails only it", async () => {
  const fake = fakeComfy();
  const comfy = provider(fake);
  let a = await comfy.submit(REQ);
  let b = await comfy.submit(REQ);
  let c = await comfy.submit(REQ);

  // ComfyUI cannot be asked about the first job: its own poll throws, the others keep waiting.
  fake.once("GET", "/history/", () => new Response("down", { status: 503 }));
  assert.equal((await comfy.poll(b)).status, "queued");
  fake.once("GET", "/history/", () => new Response("down", { status: 503 }));
  await assert.rejects(comfy.poll(a), /HTTP 503/);

  // The first ends; sending the second hits a dead ComfyUI: the second fails, the third goes out.
  fake.finish("prompt-1");
  fake.once("POST", "/prompt", () => new Response("Internal Server Error", { status: 500 }));
  a = await comfy.poll(a);
  assert.equal(a.status, "succeeded");
  b = await comfy.poll(b);
  assert.equal(b.status, "failed");
  assert.match(b.error ?? "", /POST .*\/prompt → HTTP 500/);
  c = await comfy.poll(c);
  assert.equal(c.status, "queued");
  assert.equal((c.raw as any).promptId, "prompt-2");
  assert.equal(fake.state.maxInFlight, 1);
});

test("comfy: a call that never answers times out", async () => {
  const hang = (call: Call) =>
    new Promise<Response>((_resolve, reject) => {
      call.signal?.addEventListener("abort", () => reject(call.signal?.reason));
    });

  const fake = fakeComfy();
  fake.once("GET", "/queue", hang);
  await assert.rejects(provider(fake, { timeoutMs: 5 }).submit(REQ), /comfy: GET http:\/\/comfy\.test:8188\/queue timed out after 5 ms/);

  const polling = fakeComfy();
  const comfy = provider(polling, { timeoutMs: 5, downloadTimeoutMs: 7 });
  let job = await comfy.submit(REQ);
  polling.once("GET", "/history/", hang);
  await assert.rejects(comfy.poll(job), /GET .*\/history\/prompt-1 timed out after 5 ms/);

  polling.finish("prompt-1");
  job = await comfy.poll(job);
  polling.once("GET", "/view", hang);
  await assert.rejects(comfy.fetch(job), /GET .*\/view\?.* timed out after 7 ms/);
});

test("comfy: a 3xx is an error and is never followed", async () => {
  const redirect = (status: number) => () =>
    new Response(null, { status, headers: { location: "http://elsewhere.test/steal" } });

  const fake = fakeComfy();
  fake.once("POST", "/prompt", redirect(307));
  await assert.rejects(provider(fake).submit(REQ), /POST .*\/prompt → HTTP 307: redirects are not followed/);

  const comfy = provider(fake);
  let job = await comfy.submit(REQ);
  fake.once("GET", "/history/", redirect(302));
  await assert.rejects(comfy.poll(job), /GET .*\/history\/prompt-1 → HTTP 302: redirects are not followed/);

  fake.finish("prompt-1");
  job = await comfy.poll(job);
  fake.once("GET", "/view", redirect(301));
  await assert.rejects(comfy.fetch(job), /GET .*\/view\?.* → HTTP 301: redirects are not followed/);

  // Asked with `redirect: "manual"` every time, and the Location was never requested.
  assert.ok(fake.calls.every((call) => call.redirect === "manual"));
  assert.equal(fake.calls.some((call) => call.url.includes("elsewhere.test")), false);
});

test("comfy: fetch refuses an unfinished job, a URL outside this ComfyUI, a missing file and an empty one", async () => {
  const fake = fakeComfy();
  const comfy = provider(fake);
  let job = await comfy.submit(REQ);
  await assert.rejects(comfy.fetch(job), /is not finished \(status: queued\)/);

  fake.finish("prompt-1");
  job = await comfy.poll(job);
  fake.seen();
  for (const videoUrl of ["http://elsewhere.test/view?filename=a.mp4", `${BASE}.evil.test/view?filename=a.mp4`, `${BASE}/prompt`]) {
    await assert.rejects(comfy.fetch({ ...job, videoUrl }), /points outside this ComfyUI/);
  }
  assert.deepEqual(fake.seen(), [], "nothing was requested for them");

  await assert.rejects(comfy.fetch({ ...job, videoUrl: `${BASE}/view?filename=gone.mp4&subfolder=video&type=output` }), /→ HTTP 404/);
  fake.once("GET", "/view", () => new Response(new Uint8Array(0)));
  await assert.rejects(comfy.fetch(job), /returned an empty file/);
  assert.deepEqual(await comfy.fetch(job), MP4);
});

test("comfy: baseUrl must be a plain http(s) URL; the default is ComfyUI's own port on this machine", async () => {
  for (const baseUrl of ["", "comfy.test:8188", "ftp://comfy.test", "file:///etc/passwd", "javascript:alert(1)", "http://user:pass@comfy.test:8188", "http://comfy.test:8188/?x=1", "http://comfy.test:8188/#top", 8188]) {
    assert.throws(() => new ComfyProvider({ baseUrl: baseUrl as string }), /baseUrl must be an http:\/\/ or https:\/\/ URL/, String(baseUrl));
  }
  assert.equal(COMFY_DEFAULT_BASE_URL, "http://127.0.0.1:8188");

  // No baseUrl → the default; trailing slashes are dropped; a path prefix is kept.
  const seen: string[] = [];
  const record = (async (input: string | URL | Request) => {
    seen.push(String(input));
    throw new TypeError("fetch failed");
  }) as typeof fetch;
  await assert.rejects(new ComfyProvider({ fetch: record, pumpIntervalMs: 0 }).submit(REQ), /cannot reach ComfyUI at http:\/\/127\.0\.0\.1:8188/);
  await assert.rejects(new ComfyProvider({ baseUrl: "https://spark.test/comfy///", fetch: record, pumpIntervalMs: 0 }).submit(REQ));
  assert.deepEqual(seen, ["http://127.0.0.1:8188/queue", "https://spark.test/comfy/queue"]);
});

test("comfy: a custom workflow replaces the template and keeps its own values; one the adapter cannot drive is refused", async () => {
  const custom: ComfyWorkflow = structuredClone(WAN22_TI2V_5B_WORKFLOW);
  custom["3"].inputs.steps = 20;
  custom["55"].inputs.length = 49;
  custom["37"].inputs.unet_name = "my_other_model.safetensors";
  custom["58"]._meta = { title: "Save Video" };

  const graph = await sentGraph(REQ, { workflow: custom });
  assert.equal(graph["37"].inputs.unet_name, "my_other_model.safetensors");
  assert.equal(graph["3"].inputs.steps, 20, "the workflow's own steps");
  assert.equal(graph["55"].inputs.length, 49, "the workflow's own length when the request names no duration");
  assert.equal(graph["6"].inputs.text, "a cat walks in");
  assert.equal((await sentGraph({ ...REQ, durationSec: 5 }, { workflow: custom }))["55"].inputs.length, 121);

  const broken: [(workflow: ComfyWorkflow) => void, RegExp][] = [
    [(workflow) => delete workflow["3"], /exactly one KSampler node \(found 0\)/],
    [(workflow) => (workflow["99"] = structuredClone(workflow["3"])), /exactly one KSampler node \(found 2\)/],
    [(workflow) => (workflow["3"].inputs.positive = ["404", 0]), /`positive` input must come from a node with a `text` input/],
    [(workflow) => delete workflow["6"].inputs.text, /`positive` input must come from a node with a `text` input/],
    [(workflow) => delete workflow["55"].inputs.length, /`latent_image` input must come from a node with width, height and length/],
    [(workflow) => (workflow["3"].inputs.seed = ["1", 0]), /no numeric `seed`/],
    [(workflow) => ((workflow as any)["1"] = { type: "KSampler", widgets_values: [] }), /node 1 is not \{ class_type, inputs \}/],
  ];
  for (const [damage, expected] of broken) {
    const workflow = structuredClone(WAN22_TI2V_5B_WORKFLOW);
    damage(workflow);
    assert.throws(() => new ComfyProvider({ workflow }), expected);
  }
});

test("comfy: the time estimate comes from the two frozen benchmark points and is labelled 估計", async () => {
  assert.deepEqual(COMFY_BENCHMARK.points, [
    { frames: 49, seconds: 330 },
    { frames: 121, seconds: 848 },
  ]);
  assert.deepEqual([COMFY_BENCHMARK.width, COMFY_BENCHMARK.height, COMFY_BENCHMARK.fps], [1280, 704, 24]);

  // The two points themselves, the line between them, and a scale-down below the first.
  assert.equal(estimateComfySeconds(121), 848);
  assert.equal(estimateComfySeconds(49), 330);
  assert.equal(estimateComfySeconds(73), 503);
  assert.equal(estimateComfySeconds(97), 675);
  assert.equal(estimateComfySeconds(25), 168);
  assert.equal(estimateComfySeconds(0), 0);
  assert.equal(estimateComfySeconds(Number.NaN), 0);
  for (let frames = 5; frames < 121; frames += 4) {
    assert.ok(estimateComfySeconds(frames) < estimateComfySeconds(frames + 4), `more frames take longer (${frames})`);
  }

  assert.deepEqual([comfyFrames(5), comfyFrames(3), comfyFrames(2), comfyFrames(60), comfyFrames(undefined), comfyFrames(0)], [121, 73, 49, 121, 121, 121]);

  const five = estimateComfyTime(5);
  assert.equal(five.label, "估計");
  assert.equal(five.seconds, 848); // ≈ 14 min for a 5 s clip
  assert.equal(five.frames, 121);
  assert.match(five.basis, /DGX Spark .* 1280×704, warm/);
  assert.deepEqual(estimateComfyTime(3), { ...five, seconds: 503, frames: 73 });
  assert.equal(estimateComfyTime().seconds, 848);

  // Every job carries its estimate — and none when the frame is not the benchmark's.
  const fake = fakeComfy();
  const comfy = provider(fake, { minFreeBytes: 0 });
  const job = await comfy.submit({ ...REQ, durationSec: 3 });
  assert.deepEqual((job.raw as any).estimate, { ...five, seconds: 503, frames: 73 });
  assert.deepEqual((job.raw as any).request, { width: 1280, height: 704, frames: 73, fps: 24, steps: 30, cfg: 5, seed: (job.raw as any).request.seed });
  const small = await comfy.submit({ ...REQ, providerOptions: { width: 832, height: 480 } });
  assert.equal((small.raw as any).estimate, undefined);
});

test("comfy: a job the adapter does not know is failed (the queue is memory only); a finished one is returned as it is", async () => {
  const fake = fakeComfy();
  const comfy = provider(fake);
  const stranger: Job = { provider: "comfy", jobId: "11111111-2222-3333-4444-555555555555", status: "queued" };
  const lost = await comfy.poll(stranger);
  assert.equal(lost.status, "failed");
  assert.match(lost.error ?? "", /unknown job .* does not survive a restart/);

  const done: Job = { ...stranger, status: "succeeded", videoUrl: `${BASE}/view?filename=a.mp4`, costUsd: 0 };
  assert.deepEqual(await comfy.poll(done), done);
  assert.deepEqual(fake.calls, []);
});

test("comfy: the queue is capped — a submit beyond it is refused, and room comes back as jobs finish", async () => {
  const fake = fakeComfy();
  const comfy = provider(fake, { maxQueued: 2 });
  const first = await comfy.submit({ ...REQ, prompt: "one" }); // sent: not waiting
  await comfy.submit({ ...REQ, prompt: "two" });
  await comfy.submit({ ...REQ, prompt: "three" });
  await assert.rejects(comfy.submit({ ...REQ, prompt: "four" }), /the local queue is full \(2 clips waiting\)/);
  await assert.rejects(comfy.submit({ ...REQ, prompt: "five" }), /queue is full/);
  assert.equal(fake.prompts.length, 1);

  fake.finish("prompt-1");
  await comfy.poll(first); // "two" goes out: one place is free again
  assert.equal((await comfy.submit({ ...REQ, prompt: "six" })).status, "queued");
  await assert.rejects(comfy.submit({ ...REQ, prompt: "seven" }), /queue is full/);
  assert.deepEqual(fake.prompts.map((prompt) => prompt.graph["6"].inputs.text), ["one", "two"]);

  assert.equal(COMFY_DEFAULT_MAX_QUEUED, 40);
  for (const maxQueued of [0, -1, 1.5, Number.NaN]) {
    assert.throws(() => new ComfyProvider({ maxQueued }), /maxQueued must be a whole number, 1 or more/);
  }
});

test("comfy: cancel drops a job that is still waiting — it is never sent; one ComfyUI already has runs on", async () => {
  const fake = fakeComfy();
  const comfy = provider(fake);
  let a = await comfy.submit({ ...REQ, prompt: "one" });
  let b = await comfy.submit({ ...REQ, prompt: "two" });
  let c = await comfy.submit({ ...REQ, prompt: "three" });
  fake.seen();

  assert.equal(await comfy.cancel(b), true);
  assert.deepEqual(fake.seen(), [], "dropping a waiting job asks ComfyUI nothing");
  b = await comfy.poll(b);
  assert.equal(b.status, "failed");
  assert.equal(b.error, "comfy: cancelled before it was sent to ComfyUI");
  assert.equal(b.costUsd, 0);
  assert.equal(await comfy.cancel(b), false, "only once");

  // The one ComfyUI is working on is not interrupted, and stays in the way until it ends.
  assert.equal(await comfy.cancel(a), false);
  a = await comfy.poll(a);
  assert.equal(a.status, "queued");
  assert.equal(fake.prompts.length, 1);
  assert.equal(await comfy.cancel({ provider: "comfy", jobId: "no-such-job", status: "queued" }), false);

  // The queue skips the dropped job: after "one" comes "three".
  fake.finish("prompt-1");
  a = await comfy.poll(a);
  c = await comfy.poll(c);
  assert.deepEqual(fake.prompts.map((prompt) => prompt.graph["6"].inputs.text), ["one", "three"]);

  // Racing a cancel against the queue moving on never sends a dropped job, and never two at once.
  const d = await comfy.submit({ ...REQ, prompt: "four" });
  fake.finish("prompt-2");
  const [, dropped] = await Promise.all([comfy.poll(c), comfy.cancel(d)]);
  const sent = fake.prompts.map((prompt) => prompt.graph["6"].inputs.text);
  assert.equal(sent.includes("four"), !dropped, "dropped, or sent — never both");
  assert.equal(fake.state.maxInFlight, 1);
});
