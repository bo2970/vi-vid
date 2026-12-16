// Brief 014 — model bootstrap by Hugging Face link. Hermetic: "Hugging Face" is a fake fetch
// that streams a few hundred bytes, the models directory is a temp folder, nothing is downloaded.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";

import { COMFY_MODEL, MockProvider, WAN22_TI2V_5B_WORKFLOW } from "../../../packages/providers/src/index.ts";
import { HF_ENDPOINT, MODEL_FAMILIES, ModelLoader, ModelLoaderError, familyFor, parseHfLink } from "../src/model-loader.ts";
import type { DownloadSnapshot, ModelFamily, ModelLoaderOptions } from "../src/model-loader.ts";
import { createServer } from "../src/server.ts";
import type { ServerOptions } from "../src/server.ts";

const WAN_LINK = "https://huggingface.co/Wan-AI/Wan2.2-TI2V-5B";

/** A small family shaped like the real one: three files, two repositories, three folders. */
const TINY: ModelFamily = {
  id: "tiny-video",
  label: "Tiny test model",
  repos: ["Test-Org/Tiny-Video", "Test-Org/Tiny_Video_Repackaged"],
  files: [
    { repo: "Test-Org/Tiny-Repack", path: "split_files/diffusion_models/tiny_fp16.safetensors", dest: "diffusion_models/tiny_fp16.safetensors", bytes: 300 },
    { repo: "Test-Org/Tiny-Repack", path: "split_files/vae/tiny vae.safetensors", dest: "vae/tiny_vae.safetensors", bytes: 120 },
    { repo: "Test-Org/Tiny-Encoders", path: "split_files/text_encoders/tiny_te.safetensors", dest: "text_encoders/tiny_te.safetensors", bytes: 200 },
  ],
};
const TINY_LINK = "https://huggingface.co/Test-Org/Tiny-Video";

/** The bytes the fake hub serves for a file: recognisable, and as long as the whitelist says. */
function contentOf(file: { path: string; bytes: number }): Uint8Array {
  const bytes = new Uint8Array(file.bytes);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = (file.path.length * 7 + i) % 251;
  }
  return bytes;
}

interface HubRequest {
  url: string;
  range: string | null;
  headers: Headers;
  redirect: unknown;
}

/**
 * A fake Hugging Face: serves the files of `family` from `{HF_ENDPOINT}/{repo}/resolve/main/{path}`
 * in chunks of `chunk` bytes, honours `Range`, and can pause mid-file (`gate`) or misbehave.
 */
function fakeHub(family: ModelFamily, options: { chunk?: number; ranges?: boolean; lengths?: boolean } = {}) {
  const requests: HubRequest[] = [];
  const state: {
    /** Called before every chunk; awaiting it holds the stream. `signal` is the request's: it fires when the download is cancelled. */
    gate?: (url: string, sent: number, signal: AbortSignal | undefined) => Promise<unknown> | void;
    status?: number;
    truncateAt?: number;
    down?: boolean;
  } = {};
  const chunk = options.chunk ?? 50;
  /** Lets every held stream go on (`stop()`): a test that fails mid-download must not leave one waiting forever. */
  let stop: () => void = () => {};
  const stopped = new Promise<void>((resolve) => (stop = resolve));
  const impl = (async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = String(input);
    const headers = new Headers(init.headers);
    requests.push({ url, range: headers.get("range"), headers, redirect: init.redirect });
    if (state.down) {
      throw new TypeError("fetch failed");
    }
    const file = family.files.find(
      (candidate) => url === `${HF_ENDPOINT}/${candidate.repo}/resolve/main/${candidate.path.split("/").map(encodeURIComponent).join("/")}`,
    );
    if (!file) {
      throw new Error(`fake hub: a URL that is not on the whitelist was requested: ${url}`);
    }
    if (state.status !== undefined) {
      return new Response("nope", { status: state.status });
    }
    const whole = contentOf(file);
    const range = /^bytes=(\d+)-$/.exec(headers.get("range") ?? "");
    let from = 0;
    let status = 200;
    const replyHeaders: Record<string, string> = {};
    if (range && options.ranges !== false) {
      from = Number(range[1]);
      if (from >= whole.length) {
        return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${whole.length}` } });
      }
      status = 206;
      replyHeaders["Content-Range"] = `bytes ${from}-${whole.length - 1}/${whole.length}`;
    }
    if (options.lengths !== false) {
      replyHeaders["Content-Length"] = String(whole.length - from);
    }
    const end = state.truncateAt ?? whole.length;
    const signal = init.signal ?? undefined;
    let sent = from;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          await Promise.race([state.gate?.(url, sent, signal), stopped]);
        } catch (err) {
          controller.error(err);
          return;
        }
        // A body that has arrived in full ends normally, whatever happens to the request afterwards.
        if (sent >= end) {
          controller.close();
          return;
        }
        if (signal?.aborted) {
          controller.error(signal.reason ?? new DOMException("aborted", "AbortError"));
          return;
        }
        const next = whole.subarray(sent, Math.min(sent + chunk, end));
        sent += next.length;
        controller.enqueue(next);
      },
    });
    return new Response(body, { status, headers: replyHeaders });
  }) as typeof fetch;
  return { fetch: impl, requests, state, stop };
}

/**
 * A temp `ComfyUI/models` directory, removed when the test ends — after `beforeRemoval`, which
 * is where a download still writing into it is stopped first (a test that failed half-way).
 */
async function tempModelsDir(t: TestContext, beforeRemoval?: () => Promise<unknown>): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "vivid-models-"));
  t.after(async () => {
    await beforeRemoval?.();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const models = path.join(root, "ComfyUI", "models");
  await mkdir(models, { recursive: true });
  return models;
}

/** A loader over the tiny family and a fake hub, collecting every progress event. */
async function tinyLoader(t: TestContext, extra: Partial<ModelLoaderOptions> = {}, hubOptions: Parameters<typeof fakeHub>[1] = {}) {
  let stopDownload: () => Promise<unknown> = async () => {};
  const modelsDir = await tempModelsDir(t, () => stopDownload());
  const hub = fakeHub(TINY, hubOptions);
  const events: DownloadSnapshot[] = [];
  let clock = 1_000_000;
  const loader = new ModelLoader({
    modelsDir,
    fetch: hub.fetch,
    families: [TINY],
    onProgress: (snapshot) => events.push(snapshot),
    progressIntervalMs: 0,
    freeBytes: async () => 10 * 1024 ** 3,
    // Every look at the clock is a second later: speeds and ETAs come out the same on any machine.
    now: () => (clock += 1000),
    ...extra,
  });
  stopDownload = async () => {
    hub.stop();
    await loader.cancel();
  };
  return { loader, hub, events, modelsDir };
}

/** Every file under `dir`, as sorted relative paths. */
async function tree(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) {
      found.push(path.relative(dir, path.join(entry.parentPath, entry.name)));
    }
  }
  return found.sort();
}

// ---- Parsing the link ------------------------------------------------------------------------------

test("parseHfLink: the ways a Hugging Face model link is written all give the repository id", () => {
  const repo = "Wan-AI/Wan2.2-TI2V-5B";
  for (const link of [
    "https://huggingface.co/Wan-AI/Wan2.2-TI2V-5B",
    "  https://huggingface.co/Wan-AI/Wan2.2-TI2V-5B/  ",
    "https://huggingface.co/Wan-AI/Wan2.2-TI2V-5B?library=diffusers",
    "https://huggingface.co/Wan-AI/Wan2.2-TI2V-5B#model-download",
    "https://huggingface.co/Wan-AI/Wan2.2-TI2V-5B/tree/main",
    "https://huggingface.co/Wan-AI/Wan2.2-TI2V-5B/tree/main/google/umt5-xxl",
    "https://www.huggingface.co/Wan-AI/Wan2.2-TI2V-5B",
    "https://hf.co/Wan-AI/Wan2.2-TI2V-5B",
    "huggingface.co/Wan-AI/Wan2.2-TI2V-5B",
    "hf.co/Wan-AI/Wan2.2-TI2V-5B",
    "Wan-AI/Wan2.2-TI2V-5B",
  ]) {
    assert.deepEqual(parseHfLink(link), { repo }, link);
  }
  // A link to one file keeps the file: a repository can hold many models.
  assert.deepEqual(parseHfLink("https://huggingface.co/Comfy-Org/Wan-2.2/blob/main/split_files/vae/wan2.2_vae.safetensors"), {
    repo: "Comfy-Org/Wan-2.2",
    file: "split_files/vae/wan2.2_vae.safetensors",
  });
  assert.deepEqual(parseHfLink("https://huggingface.co/Comfy-Org/Wan-2.2/resolve/main/split_files/vae/wan2.2_vae.safetensors?download=true"), {
    repo: "Comfy-Org/Wan-2.2",
    file: "split_files/vae/wan2.2_vae.safetensors",
  });
  assert.deepEqual(parseHfLink("https://huggingface.co/Test-Org/Tiny-Repack/blob/main/split_files/vae/tiny%20vae.safetensors"), {
    repo: "Test-Org/Tiny-Repack",
    file: "split_files/vae/tiny vae.safetensors",
  });
});

test("parseHfLink: anything that is not a model repository on Hugging Face is refused (400)", () => {
  for (const bad of [
    "",
    "   ",
    undefined,
    null,
    42,
    { url: WAN_LINK },
    "Wan2.2-TI2V-5B", // no owner
    "https://huggingface.co/",
    "https://huggingface.co/Wan-AI",
    "https://huggingface.co/datasets/Wan-AI/some-dataset",
    "https://huggingface.co/spaces/Wan-AI/Wan-2.2-5B",
    "https://huggingface.co/models?search=wan",
    "https://huggingface.co/api/models/Wan-AI/Wan2.2-TI2V-5B",
    "https://huggingface.co/docs/hub/index",
    "https://huggingface.co/Wan-AI/Wan2.2-TI2V-5B/discussions/3",
    "http://huggingface.co/Wan-AI/Wan2.2-TI2V-5B", // not https
    "https://huggingface.co.evil.example/Wan-AI/Wan2.2-TI2V-5B",
    "https://evil.example/huggingface.co/Wan-AI/Wan2.2-TI2V-5B",
    "https://huggingface.co@evil.example/Wan-AI/Wan2.2-TI2V-5B",
    "https://user:pw@huggingface.co/Wan-AI/Wan2.2-TI2V-5B",
    "https://huggingface.co:8443/Wan-AI/Wan2.2-TI2V-5B",
    "https://github.com/Wan-Video/Wan2.2",
    "https://huggingface.co/Wan-AI/..",
    "https://huggingface.co/Wan-AI/Wan2.2%2F..%2F..",
    "https://huggingface.co/Wan-AI/-leading-dash",
    "https://huggingface.co/Wan-AI/double--dash",
    "https://huggingface.co/Wan-AI/dot..dot",
    "Wan-AI/Wan2.2-TI2V-5B/../../x",
    "../Wan-AI/Wan2.2",
    "Wan-AI/Wan 2.2",
    "file:///etc/passwd",
    "javascript:alert(1)",
    `https://huggingface.co/Wan-AI/${"x".repeat(200)}`,
  ]) {
    assert.throws(
      () => parseHfLink(bad),
      (err: unknown) => err instanceof ModelLoaderError && err.status === 400 && err.message !== "",
      String(bad),
    );
  }
  // Dot segments are resolved by the URL parser before anything is read from the path: what is
  // left is an ordinary (and unsupported) repository id, never a path.
  assert.deepEqual(parseHfLink("https://huggingface.co/../etc/passwd"), { repo: "etc/passwd" });
  assert.throws(() => familyFor(parseHfLink("https://huggingface.co/../etc/passwd")), { status: 422 });
});

// ---- The whitelist ---------------------------------------------------------------------------------

test("the whitelist: Wan2.2 TI2V-5B fp16 is the one supported family, under its three repository names", () => {
  assert.equal(MODEL_FAMILIES.length, 1);
  const [wan] = MODEL_FAMILIES;
  // Its id is the model id the comfy provider accepts: installed means selectable.
  assert.equal(wan.id, COMFY_MODEL);
  for (const link of [
    WAN_LINK,
    "https://huggingface.co/wan-ai/wan2.2-ti2v-5b", // ids are compared without regard to case
    "https://huggingface.co/Comfy-Org/Wan-2.2",
    "https://huggingface.co/Comfy-Org/Wan_2.2_ComfyUI_Repackaged/tree/main/split_files/diffusion_models",
    "https://huggingface.co/Comfy-Org/Wan-2.2/blob/main/split_files/diffusion_models/wan2.2_ti2v_5B_fp16.safetensors",
    "Wan-AI/Wan2.2-TI2V-5B",
  ]) {
    assert.equal(familyFor(parseHfLink(link)), wan, link);
  }

  // The files are exactly the ones the built-in workflow loads, in the folders ComfyUI looks in.
  const loaded = (type: string, input: string) =>
    Object.values(WAN22_TI2V_5B_WORKFLOW).find((node) => node.class_type === type)?.inputs[input];
  assert.deepEqual(
    wan.files.map((file) => file.dest),
    [
      `diffusion_models/${loaded("UNETLoader", "unet_name")}`,
      `vae/${loaded("VAELoader", "vae_name")}`,
      `text_encoders/${loaded("CLIPLoader", "clip_name")}`,
    ],
  );
  for (const file of wan.files) {
    assert.equal(file.path, `split_files/${file.dest}`);
    assert.match(file.repo, /^Comfy-Org\/Wan-2\.[12]$/);
    assert.ok(Number.isInteger(file.bytes) && file.bytes > 1e9, file.dest);
  }
  // The fp8 text encoder, not an int8 one (black frames), and the fp16 model.
  assert.match(wan.files[2].dest, /fp8_e4m3fn_scaled/);
  assert.match(wan.files[0].dest, /fp16/);
  // The estimate is the three files — about 18 GB — not the repository (hundreds of GB of other models).
  const total = wan.files.reduce((sum, file) => sum + file.bytes, 0);
  assert.equal(total, 18_144_966_705);
});

test("the whitelist: a model that is not on it is refused (422) and told what is supported — nothing is fetched", async (t) => {
  for (const link of [
    "https://huggingface.co/Wan-AI/Wan2.2-T2V-A14B",
    "https://huggingface.co/black-forest-labs/FLUX.1-dev",
    "https://huggingface.co/Wan-AI/Wan2.2-TI2V-5B-Diffusers",
    "someone/Wan2.2-TI2V-5B-uncensored",
    // The right repository, but a file of another model in it.
    "https://huggingface.co/Comfy-Org/Wan-2.2/blob/main/split_files/diffusion_models/wan2.2_t2v_high_noise_14B_fp16.safetensors",
    // A file of this family, named in the wrong repository.
    "https://huggingface.co/Wan-AI/Wan2.2-TI2V-5B/blob/main/split_files/vae/wan2.2_vae.safetensors",
  ]) {
    assert.throws(
      () => familyFor(parseHfLink(link)),
      (err: unknown) =>
        err instanceof ModelLoaderError && err.status === 422 && /not a (supported model|file of a supported model)\. Supported: Wan2\.2 TI2V-5B/.test(err.message),
      link,
    );
  }

  const { loader, hub, modelsDir } = await tinyLoader(t);
  await assert.rejects(loader.start(WAN_LINK), { status: 422 }); // not on *this* loader's list
  await assert.rejects(loader.start("https://huggingface.co/datasets/Test-Org/Tiny-Video"), { status: 400 });
  assert.equal(hub.requests.length, 0);
  assert.deepEqual(await tree(modelsDir), []);
  assert.equal(loader.snapshot(), undefined);
});

// ---- Downloading -----------------------------------------------------------------------------------

test("download: the family's files land in the configured models directory, byte for byte, with progress events along the way", async (t) => {
  const { loader, hub, events, modelsDir } = await tinyLoader(t);

  const started = await loader.start(TINY_LINK);
  assert.equal(started.status, "downloading");
  assert.equal(started.model, "tiny-video");
  assert.equal(started.repo, "Test-Org/Tiny-Video");
  assert.equal(started.totalBytes, 620); // known from the whitelist before a single byte has arrived
  assert.equal(started.receivedBytes, 0);
  await loader.settled();

  // Three files, where ComfyUI looks for them — and nothing else in the directory, no leftovers.
  assert.deepEqual(await tree(modelsDir), TINY.files.map((file) => file.dest).sort());
  for (const file of TINY.files) {
    assert.deepEqual(new Uint8Array(await readFile(path.join(modelsDir, file.dest))), contentOf(file), file.dest);
  }

  // One request per file, each to the URL the whitelist gives — never one made from the pasted link.
  assert.deepEqual(
    hub.requests.map((request) => request.url),
    [
      "https://huggingface.co/Test-Org/Tiny-Repack/resolve/main/split_files/diffusion_models/tiny_fp16.safetensors",
      "https://huggingface.co/Test-Org/Tiny-Repack/resolve/main/split_files/vae/tiny%20vae.safetensors",
      "https://huggingface.co/Test-Org/Tiny-Encoders/resolve/main/split_files/text_encoders/tiny_te.safetensors",
    ],
  );
  for (const request of hub.requests) {
    assert.equal(request.range, null);
    // Zero keys: no credential of any kind goes to the hub.
    assert.equal(request.headers.has("authorization"), false);
    assert.equal([...request.headers.keys()].some((name) => /auth|token|key|cookie/i.test(name)), false);
  }

  // Progress: it starts at 0, only ever grows, and ends complete.
  assert.ok(events.length >= 12, `${events.length} events`);
  assert.equal(events[0].status, "downloading");
  assert.equal(events[0].receivedBytes, 0);
  for (let i = 1; i < events.length; i += 1) {
    assert.ok(events[i].receivedBytes >= events[i - 1].receivedBytes, `event ${i} went backwards`);
    assert.equal(events[i].totalBytes, 620);
    assert.equal(events[i].id, started.id);
  }
  const last = events.at(-1) as DownloadSnapshot;
  assert.equal(last.status, "done");
  assert.equal(last.receivedBytes, 620);
  assert.equal(last.etaSec, undefined);
  assert.deepEqual(last.files, [
    { dest: "diffusion_models/tiny_fp16.safetensors", status: "done", receivedBytes: 300, totalBytes: 300 },
    { dest: "vae/tiny_vae.safetensors", status: "done", receivedBytes: 120, totalBytes: 120 },
    { dest: "text_encoders/tiny_te.safetensors", status: "done", receivedBytes: 200, totalBytes: 200 },
  ]);
  assert.deepEqual(loader.snapshot(), last);

  // Mid-way events carry a speed and an ETA that follows from it.
  const midway = events.filter((event) => event.status === "downloading" && event.receivedBytes > 0 && event.receivedBytes < 620);
  assert.ok(midway.length >= 8);
  for (const event of midway) {
    assert.ok(typeof event.bytesPerSec === "number" && event.bytesPerSec > 0);
    assert.equal(event.etaSec, Math.ceil((620 - event.receivedBytes) / (event.bytesPerSec as number)));
  }
  // Files go one after another: never two downloading at once.
  for (const event of events) {
    assert.ok(event.files.filter((file) => file.status === "downloading").length <= 1);
  }

  // What the server reports afterwards: installed — i.e. selectable.
  const [family] = await loader.status();
  assert.equal(family.id, "tiny-video");
  assert.equal(family.installed, true);
  assert.equal(family.totalBytes, 620);
  assert.deepEqual(family.files.map((file) => [file.dest, file.present, file.partialBytes]), TINY.files.map((file) => [file.dest, true, 0]));
});

test("download: progress reports are throttled to the configured interval, but a file finishing is always reported", async (t) => {
  // The clock moves 1 s per look; with a 1-hour interval only the forced reports get through.
  const { loader, events } = await tinyLoader(t, { progressIntervalMs: 3_600_000 });
  await loader.start(TINY_LINK);
  await loader.settled();
  const chunky = await tinyLoader(t, { progressIntervalMs: 0 });
  await chunky.loader.start(TINY_LINK);
  await chunky.loader.settled();
  assert.ok(events.length < chunky.events.length / 2, `${events.length} throttled vs ${chunky.events.length}`);
  // Start, each file starting and finishing, and the end are all still there.
  assert.equal(events[0].receivedBytes, 0);
  assert.deepEqual(events.at(-1)?.files.map((file) => file.status), ["done", "done", "done"]);
  assert.equal(events.at(-1)?.status, "done");
  for (const count of [1, 2, 3]) {
    assert.ok(events.some((event) => event.files.filter((file) => file.status === "done").length === count), `${count} done`);
  }
});

test("never downloaded twice: a model that is already there is not requested again — by a repeated link, or by anything else", async (t) => {
  const { loader, hub, events, modelsDir } = await tinyLoader(t);
  await loader.start(TINY_LINK);
  await loader.settled();
  assert.equal(hub.requests.length, 3);
  const firstEvents = events.length;

  // The same link again, and the same model under its other names.
  for (const link of [TINY_LINK, "Test-Org/Tiny_Video_Repackaged", "https://huggingface.co/test-org/tiny-video/tree/main"]) {
    const again = await loader.start(link);
    assert.equal(again.status, "done");
    assert.equal(again.totalBytes, 0, "nothing to fetch");
    assert.deepEqual(again.files.map((file) => file.status), ["present", "present", "present"]);
    await loader.settled();
  }
  assert.equal(hub.requests.length, 3, "not one more request went to the hub");
  assert.equal(events.length, firstEvents + 3);

  // Files put there by hand (brief 013's instructions) count too: only what is missing is fetched.
  const other = await tinyLoader(t);
  await mkdir(path.join(other.modelsDir, "vae"), { recursive: true });
  await writeFile(path.join(other.modelsDir, "vae", "tiny_vae.safetensors"), "placed by hand");
  const partial = await other.loader.start(TINY_LINK);
  assert.equal(partial.totalBytes, 500);
  assert.deepEqual(partial.files.map((file) => file.status), ["downloading", "present", "pending"]);
  await other.loader.settled();
  assert.equal(other.hub.requests.length, 2);
  assert.equal(other.hub.requests.some((request) => request.url.includes("vae")), false);
  // …and it was left exactly as it was, not overwritten.
  assert.equal(await readFile(path.join(other.modelsDir, "vae", "tiny_vae.safetensors"), "utf8"), "placed by hand");
  assert.equal((await other.loader.status())[0].installed, true);
  assert.deepEqual(await tree(modelsDir), TINY.files.map((file) => file.dest).sort());
});

test("never downloaded twice: asking for the model that is downloading returns that download; another model has to wait (409)", async (t) => {
  const second: ModelFamily = { ...TINY, id: "other-video", repos: ["Test-Org/Other-Video"] };
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let reached: () => void = () => {};
  const midFile = new Promise<void>((resolve) => (reached = resolve));
  const { loader, hub } = await tinyLoader(t, { families: [TINY, second] });
  hub.state.gate = (_url, sent) => {
    if (sent >= 100) {
      reached();
      return held;
    }
    return undefined;
  };

  const first = await loader.start(TINY_LINK);
  await midFile;
  const same = await loader.start("Test-Org/Tiny_Video_Repackaged");
  assert.equal(same.id, first.id);
  assert.equal(same.status, "downloading");
  await assert.rejects(loader.start("Test-Org/Other-Video"), (err: unknown) => {
    return err instanceof ModelLoaderError && err.status === 409 && /tiny-video is still downloading/.test(err.message);
  });
  assert.equal(hub.requests.length, 1, "one download, one request so far");

  release();
  await loader.settled();
  assert.equal(loader.snapshot()?.status, "done");
  assert.equal(hub.requests.length, 3);
});

test("cancel: the download stops, nothing half-written is left under a final name, and the next attempt continues where it stopped", async (t) => {
  const { loader, hub, events, modelsDir } = await tinyLoader(t);
  let reached: () => void = () => {};
  const midFile = new Promise<void>((resolve) => (reached = resolve));
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  // Hold the second file after its first 50 bytes.
  hub.state.gate = (url, sent) => {
    if (url.includes("/vae/") && sent >= 50) {
      reached();
      return held;
    }
    return undefined;
  };

  await loader.start(TINY_LINK);
  await midFile;
  assert.equal(loader.snapshot()?.status, "downloading");
  const cancelling = loader.cancel();
  release();
  assert.equal(await cancelling, true);

  const stopped = loader.snapshot() as DownloadSnapshot;
  assert.equal(stopped.status, "cancelled");
  assert.equal(stopped.error, undefined);
  assert.equal(stopped.etaSec, undefined);
  assert.deepEqual(stopped.files.map((file) => file.status), ["done", "downloading", "pending"]);
  assert.equal(events.at(-1)?.status, "cancelled");
  // The first file is whole; the second exists only as a .part; the third was never asked for.
  assert.deepEqual(await tree(modelsDir), ["diffusion_models/tiny_fp16.safetensors", "vae/tiny_vae.safetensors.part"]);
  assert.equal(hub.requests.length, 2);
  const [family] = await loader.status();
  assert.equal(family.installed, false, "a cancelled model is not selectable");
  assert.deepEqual(family.files.map((file) => [file.present, file.partialBytes]), [[true, 0], [false, 50], [false, 0]]);
  // Cancelling again is a no-op.
  assert.equal(await loader.cancel(), false);

  // Again: the finished file is not fetched, the interrupted one is asked for from byte 50 on.
  hub.state.gate = undefined;
  const resumed = await loader.start(TINY_LINK);
  assert.equal(resumed.status, "downloading");
  assert.equal(resumed.totalBytes, 320);
  assert.equal(resumed.receivedBytes, 50, "what was on disk counts as received");
  await loader.settled();
  assert.equal(loader.snapshot()?.status, "done");
  assert.deepEqual(
    hub.requests.slice(2).map((request) => [request.url.split("/").at(-1), request.range]),
    [
      ["tiny%20vae.safetensors", "bytes=50-"],
      ["tiny_te.safetensors", null],
    ],
  );
  assert.deepEqual(await tree(modelsDir), TINY.files.map((file) => file.dest).sort());
  for (const file of TINY.files) {
    assert.deepEqual(new Uint8Array(await readFile(path.join(modelsDir, file.dest))), contentOf(file), file.dest);
  }
});

test("cancel: a file whose last byte had already arrived is kept, and the next file is not started", async (t) => {
  const { loader, hub, modelsDir } = await tinyLoader(t);
  let reached: () => void = () => {};
  const atEnd = new Promise<void>((resolve) => (reached = resolve));
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  // Hold the first file's stream when all 300 bytes have been handed over, just before it ends.
  hub.state.gate = (url, sent) => {
    if (url.includes("/diffusion_models/") && sent >= 300) {
      reached();
      return held;
    }
    return undefined;
  };
  await loader.start(TINY_LINK);
  await atEnd;
  const cancelling = loader.cancel();
  release();
  assert.equal(await cancelling, true);

  const stopped = loader.snapshot() as DownloadSnapshot;
  assert.equal(stopped.status, "cancelled");
  assert.deepEqual(stopped.files.map((file) => file.status), ["done", "pending", "pending"]);
  // 10 GB that arrived are not thrown away for the sake of a click: the file is in place, whole.
  assert.deepEqual(await tree(modelsDir), ["diffusion_models/tiny_fp16.safetensors"]);
  assert.deepEqual(new Uint8Array(await readFile(path.join(modelsDir, TINY.files[0].dest))), contentOf(TINY.files[0]));
  assert.equal(hub.requests.length, 1, "the second file was never asked for");
});

test("cancel: a stream that ends short while being cancelled never puts a partial file under its final name", async (t) => {
  const { loader, hub, modelsDir } = await tinyLoader(t);
  let reached: () => void = () => {};
  const atCut = new Promise<void>((resolve) => (reached = resolve));
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  // The connection gives out after 120 of 300 bytes — and ends quietly, as a closed stream, not as an error.
  hub.state.truncateAt = 120;
  hub.state.gate = (_url, sent) => {
    if (sent >= 120) {
      reached();
      return held;
    }
    return undefined;
  };
  await loader.start(TINY_LINK);
  await atCut;
  const cancelling = loader.cancel();
  release();
  assert.equal(await cancelling, true);
  assert.equal(loader.snapshot()?.status, "cancelled");
  assert.equal(loader.snapshot()?.error, undefined);
  assert.deepEqual(await tree(modelsDir), ["diffusion_models/tiny_fp16.safetensors.part"]);
  assert.equal((await loader.status())[0].installed, false);
});

test("resume: a .part that is already the whole file is moved into place, not fetched again", async (t) => {
  // The server stopped between the last byte and the move (a crash, a kill): the .part is complete.
  const { loader, hub, modelsDir } = await tinyLoader(t);
  await mkdir(path.join(modelsDir, "diffusion_models"), { recursive: true });
  await writeFile(path.join(modelsDir, "diffusion_models", "tiny_fp16.safetensors.part"), contentOf(TINY.files[0]));
  const started = await loader.start(TINY_LINK);
  assert.equal(started.receivedBytes, 300);
  await loader.settled();
  assert.equal(loader.snapshot()?.status, "done");
  // One question for that file — "anything after byte 300?" — answered 416, and no second request for it.
  assert.deepEqual(
    hub.requests.map((request) => [request.url.split("/").at(-1), request.range]),
    [
      ["tiny_fp16.safetensors", "bytes=300-"],
      ["tiny%20vae.safetensors", null],
      ["tiny_te.safetensors", null],
    ],
  );
  assert.deepEqual(await tree(modelsDir), TINY.files.map((file) => file.dest).sort());
  assert.deepEqual(new Uint8Array(await readFile(path.join(modelsDir, TINY.files[0].dest))), contentOf(TINY.files[0]));
});

test("resume: a hub that ignores Range sends the whole file again, and a stale .part is started over — the result is the file either way", async (t) => {
  const plain = await tinyLoader(t, {}, { ranges: false });
  await mkdir(path.join(plain.modelsDir, "diffusion_models"), { recursive: true });
  await writeFile(path.join(plain.modelsDir, "diffusion_models", "tiny_fp16.safetensors.part"), contentOf(TINY.files[0]).subarray(0, 100));
  await plain.loader.start(TINY_LINK);
  await plain.loader.settled();
  assert.equal(plain.loader.snapshot()?.status, "done");
  assert.equal(plain.hub.requests[0].range, "bytes=100-");
  assert.deepEqual(new Uint8Array(await readFile(path.join(plain.modelsDir, TINY.files[0].dest))), contentOf(TINY.files[0]));

  // A .part longer than the file (another file, another version): 416 → dropped, fetched from the start.
  const stale = await tinyLoader(t);
  await mkdir(path.join(stale.modelsDir, "vae"), { recursive: true });
  await writeFile(path.join(stale.modelsDir, "vae", "tiny_vae.safetensors.part"), new Uint8Array(5000));
  await stale.loader.start(TINY_LINK);
  await stale.loader.settled();
  assert.equal(stale.loader.snapshot()?.status, "done");
  assert.deepEqual(
    stale.hub.requests.filter((request) => request.url.includes("/vae/")).map((request) => request.range),
    ["bytes=5000-", null],
  );
  assert.deepEqual(new Uint8Array(await readFile(path.join(stale.modelsDir, TINY.files[1].dest))), contentOf(TINY.files[1]));
  assert.deepEqual(await tree(stale.modelsDir), TINY.files.map((file) => file.dest).sort());
});

test("a download that goes wrong is `failed` with the reason, and leaves no incomplete file under a final name", async (t) => {
  // The hub answers 404 (a file renamed upstream).
  const missing = await tinyLoader(t);
  missing.hub.state.status = 404;
  await missing.loader.start(TINY_LINK);
  await missing.loader.settled();
  const notFound = missing.loader.snapshot() as DownloadSnapshot;
  assert.equal(notFound.status, "failed");
  assert.match(notFound.error ?? "", /^diffusion_models\/tiny_fp16\.safetensors: GET https:\/\/huggingface\.co\/.* → HTTP 404$/);
  assert.deepEqual(await tree(missing.modelsDir), []);

  // The connection drops mid-file: what arrived is kept as .part, the file is not declared done.
  const cut = await tinyLoader(t);
  cut.hub.state.truncateAt = 120;
  await cut.loader.start(TINY_LINK);
  await cut.loader.settled();
  const short = cut.loader.snapshot() as DownloadSnapshot;
  assert.equal(short.status, "failed");
  assert.match(short.error ?? "", /the download ended at 120 of 300 bytes — start it again to continue/);
  assert.deepEqual(await tree(cut.modelsDir), ["diffusion_models/tiny_fp16.safetensors.part"]);
  assert.equal((await cut.loader.status())[0].installed, false);

  // The hub cannot be reached at all.
  const offline = await tinyLoader(t);
  offline.hub.state.down = true;
  await offline.loader.start(TINY_LINK);
  await offline.loader.settled();
  assert.equal(offline.loader.snapshot()?.status, "failed");
  assert.match(offline.loader.snapshot()?.error ?? "", /^cannot reach Hugging Face \(GET https:\/\/huggingface\.co\/.*\): fetch failed$/);

  // After a failure the same link simply tries again — and picks the .part up.
  cut.hub.state.truncateAt = undefined;
  await cut.loader.start(TINY_LINK);
  await cut.loader.settled();
  assert.equal(cut.loader.snapshot()?.status, "done");
  assert.equal(cut.hub.requests.at(-3)?.range, "bytes=120-");
});

test("path escape: a destination outside the models directory is refused before anything is fetched or written", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vivid-escape-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const modelsDir = path.join(root, "ComfyUI", "models");
  await mkdir(modelsDir, { recursive: true });

  for (const dest of [
    "../outside.safetensors",
    "../../outside.safetensors",
    "vae/../../outside.safetensors",
    "vae/../../../outside.safetensors",
    path.join(root, "outside.safetensors"), // absolute
    "/etc/vivid-outside.safetensors",
    "..",
    ".",
    "",
    "vae\\..\\..\\outside.safetensors",
    "vae/evil\0.safetensors",
  ]) {
    const evil: ModelFamily = {
      id: "evil",
      label: "Evil",
      repos: ["Test-Org/Evil"],
      files: [
        { repo: "Test-Org/Evil", path: "ok.safetensors", dest: "vae/ok.safetensors", bytes: 10 },
        { repo: "Test-Org/Evil", path: "x.safetensors", dest, bytes: 10 },
      ],
    };
    const hub = fakeHub(evil);
    const loader = new ModelLoader({ modelsDir, fetch: hub.fetch, families: [evil], freeBytes: async () => 1e12 });
    await assert.rejects(
      loader.start("Test-Org/Evil"),
      (err: unknown) => err instanceof ModelLoaderError && err.status === 500 && /refusing to write outside the models directory/.test(err.message),
      JSON.stringify(dest),
    );
    // Not even the harmless first file was fetched: the whole family is checked first.
    assert.equal(hub.requests.length, 0, JSON.stringify(dest));
    await assert.rejects(loader.status(), /refusing to write outside the models directory/, JSON.stringify(dest));
  }
  assert.deepEqual(await tree(root), []);
  assert.equal(existsSync("/etc/vivid-outside.safetensors"), false);

  // A path that stays inside, however it is written, is fine.
  const inside: ModelFamily = {
    id: "inside",
    label: "Inside",
    repos: ["Test-Org/Inside"],
    files: [{ repo: "Test-Org/Inside", path: "a.safetensors", dest: "vae/sub/../a.safetensors", bytes: 10 }],
  };
  const loader = new ModelLoader({ modelsDir, fetch: fakeHub(inside).fetch, families: [inside], freeBytes: async () => 1e12 });
  await loader.start("Test-Org/Inside");
  await loader.settled();
  assert.deepEqual(await tree(root), [path.join("ComfyUI", "models", "vae", "a.safetensors")]);

  // The directory itself must be an absolute path that exists.
  assert.throws(() => new ModelLoader({ modelsDir: "ComfyUI/models" }), /absolute path/);
  assert.throws(() => new ModelLoader({ modelsDir: "" }), /absolute path/);
  const nowhere = new ModelLoader({ modelsDir: path.join(root, "no-such-dir"), fetch: fakeHub(TINY).fetch, families: [TINY] });
  await assert.rejects(nowhere.start(TINY_LINK), (err: unknown) => err instanceof ModelLoaderError && err.status === 500 && /does not exist/.test(err.message));
  assert.equal(existsSync(path.join(root, "no-such-dir")), false, "it is not created either");
});

test("disk space: a download that would not fit is refused up front (507), counting only what is still missing", async (t) => {
  const GB = 1024 ** 3;
  const tight = await tinyLoader(t, { freeBytes: async () => GB + 619 });
  await assert.rejects(tight.loader.start(TINY_LINK), (err: unknown) => {
    return err instanceof ModelLoaderError && err.status === 507 && /not enough disk space/.test(err.message);
  });
  assert.equal(tight.hub.requests.length, 0);
  assert.deepEqual(await tree(tight.modelsDir), []);

  const enough = await tinyLoader(t, { freeBytes: async () => GB + 620 });
  await enough.loader.start(TINY_LINK);
  await enough.loader.settled();
  assert.equal(enough.loader.snapshot()?.status, "done");

  // With 300 of 620 bytes already there, 320 more is all that is asked of the disk.
  const half = await tinyLoader(t, { freeBytes: async () => GB + 320 });
  await mkdir(path.join(half.modelsDir, "diffusion_models"), { recursive: true });
  await writeFile(path.join(half.modelsDir, TINY.files[0].dest), contentOf(TINY.files[0]));
  await half.loader.start(TINY_LINK);
  await half.loader.settled();
  assert.equal(half.loader.snapshot()?.status, "done");
});

// ---- The server routes -----------------------------------------------------------------------------

interface Reply {
  status: number;
  headers: Headers;
  json: any;
}

async function startServer(t: TestContext, opts: ServerOptions = {}) {
  const server = createServer({ log: () => {}, ...opts });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return async function call(method: string, route: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
    const init: RequestInit = { method, headers: { ...headers } };
    if (body !== undefined) {
      (init.headers as Record<string, string>)["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const res = await fetch(base + route, init);
    const text = await res.text();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { status: res.status, headers: res.headers, json };
  };
}

test("GET /models + POST /models/download: paste a link, watch it download, and the model becomes selectable", async (t) => {
  const { loader, hub, modelsDir } = await tinyLoader(t);
  const call = await startServer(t, { models: loader });
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  hub.state.gate = (url, sent) => (url.includes("/text_encoders/") && sent >= 100 ? held : undefined);

  const before = await call("GET", "/models");
  assert.equal(before.status, 200);
  assert.equal(before.json.configured, true);
  assert.equal(before.json.modelsDir, modelsDir);
  assert.equal(before.json.download, null);
  assert.equal(before.json.families.length, 1);
  assert.equal(before.json.families[0].id, "tiny-video");
  assert.equal(before.json.families[0].installed, false);
  assert.equal(before.json.families[0].totalBytes, 620);

  const started = await call("POST", "/models/download", { url: TINY_LINK });
  assert.equal(started.status, 202);
  assert.equal(started.json.download.status, "downloading");
  assert.equal(started.json.download.model, "tiny-video");
  assert.equal(started.json.download.totalBytes, 620);

  // Polling GET /models shows the progress while it runs.
  let during = await call("GET", "/models");
  for (let i = 0; i < 200 && during.json.download.receivedBytes < 520; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1));
    during = await call("GET", "/models");
  }
  assert.equal(during.json.download.status, "downloading");
  assert.equal(during.json.download.receivedBytes, 520);
  assert.equal(during.json.download.totalBytes, 620);
  assert.ok(during.json.download.bytesPerSec > 0);
  assert.ok(during.json.download.etaSec > 0);
  assert.equal(during.json.families[0].installed, false);

  release();
  await loader.settled();
  const after = await call("GET", "/models");
  assert.equal(after.json.download.status, "done");
  assert.equal(after.json.families[0].installed, true);
  assert.equal(hub.requests.length, 3);

  // The same link again: 200, already there, and the hub is not asked for anything.
  const again = await call("POST", "/models/download", { url: TINY_LINK });
  assert.equal(again.status, 200);
  assert.equal(again.json.download.status, "done");
  assert.deepEqual(again.json.download.files.map((file: { status: string }) => file.status), ["present", "present", "present"]);
  assert.equal(hub.requests.length, 3);
});

test("POST /models/download answers each refusal with its own status and a message; DELETE cancels", async (t) => {
  const { loader, hub, modelsDir } = await tinyLoader(t);
  const call = await startServer(t, { models: loader });

  for (const [body, status, expected] of [
    [{}, 400, /paste a Hugging Face model link/],
    [{ url: "" }, 400, /paste a Hugging Face model link/],
    [{ url: 42 }, 400, /paste a Hugging Face model link/],
    [{ url: "https://example.com/Test-Org/Tiny-Video" }, 400, /only https:\/\/huggingface\.co/],
    [{ url: "https://huggingface.co/datasets/Test-Org/Tiny-Video" }, 400, /not to a model repository/],
    [{ url: "https://huggingface.co/Someone/Unsupported-Model" }, 422, /Someone\/Unsupported-Model is not a supported model\. Supported: Tiny test model — Test-Org\/Tiny-Video/],
  ] as [unknown, number, RegExp][]) {
    const res = await call("POST", "/models/download", body);
    assert.equal(res.status, status, JSON.stringify(body));
    assert.match(res.json.error, expected);
  }
  assert.equal(hub.requests.length, 0);

  // Nothing to cancel yet.
  assert.deepEqual((await call("DELETE", "/models/download")).json, { ok: true, cancelled: false, download: null });

  // Start, hold mid-file, cancel through the API.
  let reached: () => void = () => {};
  const midFile = new Promise<void>((resolve) => (reached = resolve));
  // The stream stands still after 100 bytes until the cancel reaches it.
  hub.state.gate = (_url, sent, signal) => {
    if (sent >= 100) {
      reached();
      return new Promise((resolve) => signal?.addEventListener("abort", resolve));
    }
    return undefined;
  };
  assert.equal((await call("POST", "/models/download", { url: TINY_LINK })).status, 202);
  await midFile;
  const cancelled = await call("DELETE", "/models/download");
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.json.cancelled, true);
  assert.equal(cancelled.json.download.status, "cancelled");
  assert.deepEqual(await tree(modelsDir), ["diffusion_models/tiny_fp16.safetensors.part"]);
  const listed = await call("GET", "/models");
  assert.equal(listed.json.download.status, "cancelled");
  assert.equal(listed.json.families[0].installed, false);
  assert.equal(listed.json.families[0].files[0].partialBytes, 100);

  // Methods: /models is GET-only, /models/download is POST and DELETE.
  const wrong = await call("POST", "/models", {});
  assert.equal(wrong.status, 405);
  assert.equal(wrong.headers.get("allow"), "GET,OPTIONS");
  const get = await call("GET", "/models/download");
  assert.equal(get.status, 405);
  assert.equal(get.headers.get("allow"), "POST,DELETE,OPTIONS");
});

test("a page on another site cannot start a download: /models follows the same origin rule as the rest of the API", async (t) => {
  const { loader, hub } = await tinyLoader(t);
  const call = await startServer(t, { models: loader });
  const foreign = await call("POST", "/models/download", { url: TINY_LINK }, { Origin: "https://evil.example" });
  assert.equal(foreign.status, 403);
  assert.equal((await call("DELETE", "/models/download", undefined, { Origin: "https://evil.example" })).status, 403);
  assert.equal((await call("GET", "/models", undefined, { Origin: "https://evil.example" })).status, 403);
  assert.equal(hub.requests.length, 0);
  assert.equal(loader.snapshot(), undefined);
  // The extension may.
  const extension = await call("GET", "/models", undefined, { Origin: "chrome-extension://abcdefghijklmnop" });
  assert.equal(extension.status, 200);
});

test("without a models directory the server still lists what is supported, and says how to switch downloads on (501)", async (t) => {
  const call = await startServer(t);
  const listed = await call("GET", "/models");
  assert.equal(listed.status, 200);
  assert.equal(listed.json.configured, false);
  assert.equal(listed.json.download, null);
  assert.deepEqual(listed.json.families, [
    { id: COMFY_MODEL, label: MODEL_FAMILIES[0].label, repos: [...MODEL_FAMILIES[0].repos], totalBytes: 18_144_966_705 },
  ]);
  const refused = await call("POST", "/models/download", { url: WAN_LINK });
  assert.equal(refused.status, 501);
  assert.match(refused.json.error, /COMFY_MODELS_DIR/);
  assert.deepEqual((await call("DELETE", "/models/download")).json, { ok: true, cancelled: false, download: null });
});

test("repeated batches never download anything: generating is not what fetches a model", async (t) => {
  const { loader, hub } = await tinyLoader(t);
  const local = new MockProvider({ pollsToSucceed: 1 });
  const call = await startServer(t, { models: loader, providers: { comfy: () => local } });

  await call("POST", "/models/download", { url: TINY_LINK });
  await loader.settled();
  assert.equal(hub.requests.length, 3);

  for (let round = 0; round < 3; round += 1) {
    const batch = await call("POST", "/batches", { provider: "comfy", scenes: [{ prompt: "one" }, { prompt: "two" }] });
    assert.equal(batch.status, 201);
    const done = await call("GET", `/batches/${batch.json.id}`);
    assert.equal(done.json.status, "done");
    assert.equal((await call("POST", "/generate", { provider: "comfy", request: { model: COMFY_MODEL, prompt: "p" } })).status, 201);
    // Pressing the download button again between batches changes nothing either.
    assert.equal((await call("POST", "/models/download", { url: TINY_LINK })).status, 200);
  }
  assert.equal(hub.requests.length, 3, "three files, fetched once");

  // And a batch on a server whose model is NOT there does not quietly fetch it.
  const empty = await tinyLoader(t);
  const other = await startServer(t, { models: empty.loader, providers: { comfy: () => new MockProvider() } });
  assert.equal((await other("POST", "/batches", { provider: "comfy", scenes: [{ prompt: "one" }] })).status, 201);
  assert.equal(empty.hub.requests.length, 0);
  assert.equal(empty.loader.snapshot(), undefined);
});

// ---- Found in review before the first commit -------------------------------------------------------

test("never downloaded twice: two requests arriving together start one download, not two writing into the same file", async (t) => {
  const { loader, hub, modelsDir } = await tinyLoader(t);
  const [first, second] = await Promise.all([loader.start(TINY_LINK), loader.start("Test-Org/Tiny_Video_Repackaged")]);
  assert.equal(first.id, second.id, "the second request got the download the first one started");
  assert.equal(first.status, "downloading");
  await loader.settled();
  assert.equal(loader.snapshot()?.status, "done");
  assert.equal(hub.requests.length, TINY.files.length, "each file was requested once");
  for (const file of TINY.files) {
    assert.deepEqual(new Uint8Array(await readFile(path.join(modelsDir, file.dest))), contentOf(file), file.dest);
  }

  // The same through the server: two POSTs in the same instant.
  const other = await tinyLoader(t);
  const server = createServer({ log: () => {}, models: other.loader });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/models/download`;
  const post = async () => {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ url: TINY_LINK }) });
    return (await res.json()) as { download: DownloadSnapshot };
  };
  const answers = await Promise.all([post(), post(), post()]);
  assert.equal(new Set(answers.map((answer) => answer.download.id)).size, 1);
  await other.loader.settled();
  assert.equal(other.hub.requests.length, TINY.files.length);

  // A refused start does not jam the ones after it.
  await assert.rejects(other.loader.start("https://huggingface.co/black-forest-labs/FLUX.1-dev"), { status: 422 });
  assert.equal((await other.loader.start(TINY_LINK)).status, "done");
});

test("the whitelist: a link to one of the family's own files is accepted under either spelling of its repository", () => {
  const [wan] = MODEL_FAMILIES;
  for (const link of [
    "https://huggingface.co/Comfy-Org/Wan_2.2_ComfyUI_Repackaged/blob/main/split_files/diffusion_models/wan2.2_ti2v_5B_fp16.safetensors",
    "https://huggingface.co/Comfy-Org/Wan_2.2_ComfyUI_Repackaged/resolve/main/split_files/vae/wan2.2_vae.safetensors",
    // The text encoder lives in the Wan 2.1 repository: a link to that very file means this family…
    "https://huggingface.co/Comfy-Org/Wan-2.1/blob/main/split_files/text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors",
    "https://huggingface.co/Comfy-Org/Wan_2.1_ComfyUI_repackaged/blob/main/split_files/text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors",
  ]) {
    assert.equal(familyFor(parseHfLink(link)), wan, link);
  }
  for (const link of [
    // …but that repository as a whole does not (it is Wan 2.1), nor does any other file in it,
    "https://huggingface.co/Comfy-Org/Wan-2.1",
    "https://huggingface.co/Comfy-Org/Wan_2.1_ComfyUI_repackaged/tree/main/split_files/text_encoders",
    "https://huggingface.co/Comfy-Org/Wan-2.1/blob/main/split_files/text_encoders/umt5_xxl_fp16.safetensors",
    // nor a family file named in a repository that does not hold it.
    "https://huggingface.co/Comfy-Org/Wan-2.1/blob/main/split_files/vae/wan2.2_vae.safetensors",
    "https://huggingface.co/Comfy-Org/Wan-2.2/blob/main/split_files/text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors",
  ]) {
    assert.throws(() => familyFor(parseHfLink(link)), { status: 422 }, link);
  }
});

test("a body without a length that ends short is not taken for the file: the whitelist size decides", async (t) => {
  const { loader, hub, modelsDir } = await tinyLoader(t, {}, { lengths: false });
  hub.state.truncateAt = 120;
  await loader.start(TINY_LINK);
  await loader.settled();
  const short = loader.snapshot() as DownloadSnapshot;
  assert.equal(short.status, "failed");
  assert.match(short.error ?? "", /the download ended at 120 of 300 bytes/);
  assert.deepEqual(await tree(modelsDir), ["diffusion_models/tiny_fp16.safetensors.part"]);
  assert.equal((await loader.status())[0].installed, false);

  // Sent in full, still without a length: that is the file.
  hub.state.truncateAt = undefined;
  await loader.start(TINY_LINK);
  await loader.settled();
  assert.equal(loader.snapshot()?.status, "done");
  assert.deepEqual(await tree(modelsDir), TINY.files.map((file) => file.dest).sort());
});
