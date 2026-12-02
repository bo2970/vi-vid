import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { promisify } from "node:util";

import { FFMPEG_MISSING_MESSAGE, FfmpegError, FfmpegMissingError, runFfmpeg, stitchClips } from "../src/stitch.ts";
import type { FfmpegRunner } from "../src/stitch.ts";

const run = promisify(execFile);

/** The real-ffmpeg cases need both tools; without them they are skipped, not failed. */
const HAS_FFMPEG = ["ffmpeg", "ffprobe"].every((tool) => spawnSync(tool, ["-version"]).status === 0);

async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "vivid-stitch-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A 1 s solid-colour mp4 from ffmpeg's own test source: no input files, no network. */
async function colorClip(dir: string, color: string): Promise<Uint8Array> {
  const file = path.join(dir, `${color}.mp4`);
  await run("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", `color=c=${color}:s=160x120:r=10:d=1`,
    "-pix_fmt", "yuv420p", file,
  ]);
  return readFile(file);
}

async function durationSec(file: string): Promise<number> {
  const { stdout } = await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file]);
  return Number(stdout.trim());
}

/** Stands in for ffmpeg: "stitches" by gluing the listed files together, byte for byte. */
const glue: FfmpegRunner = async (args) => {
  const listPath = args[args.indexOf("-i") + 1];
  const list = await readFile(listPath, "utf8");
  const names = [...list.matchAll(/^file '(.+)'$/gm)].map((match) => match[1]);
  const parts = await Promise.all(names.map((name) => readFile(path.join(path.dirname(listPath), name))));
  await writeFile(args[args.length - 1], Buffer.concat(parts));
};

const bytes = (text: string) => new TextEncoder().encode(text);

test("real ffmpeg: two 1 s clips → one clip of about 2 s", async (t) => {
  if (!HAS_FFMPEG) {
    return t.skip("ffmpeg/ffprobe not installed");
  }
  const dir = await tempDir(t);
  const clips = [await colorClip(dir, "red"), await colorClip(dir, "blue")];
  const workDir = path.join(dir, "work");

  const stitched = await stitchClips(clips, workDir);
  assert.ok(stitched.byteLength > 0);
  const out = path.join(dir, "stitched.mp4");
  await writeFile(out, stitched);
  const seconds = await durationSec(out);
  assert.ok(Math.abs(seconds - 2) < 0.25, `duration ${seconds}`);

  // The work directory was created on demand and holds nothing afterwards.
  assert.deepEqual(await readdir(workDir), []);
});

test("real ffmpeg: clips that are not video → FfmpegError with the tail of stderr", async (t) => {
  if (!HAS_FFMPEG) {
    return t.skip("ffmpeg/ffprobe not installed");
  }
  const workDir = await tempDir(t);
  await assert.rejects(stitchClips([bytes("not an mp4"), bytes("neither")], workDir), (err: Error) => {
    assert.ok(err instanceof FfmpegError);
    assert.match(err.message, /^ffmpeg exited with code \d+: \S/);
    assert.ok(err.message.length < 700);
    return true;
  });
  assert.deepEqual(await readdir(workDir), []);
});

test("the default runner without ffmpeg on PATH → FfmpegMissingError", async (t) => {
  const savedPath = process.env.PATH;
  t.after(() => {
    process.env.PATH = savedPath;
  });
  process.env.PATH = await tempDir(t); // an empty directory: no ffmpeg here
  await assert.rejects(runFfmpeg(["-version"]), (err: Error) => {
    assert.ok(err instanceof FfmpegMissingError);
    assert.equal(err.message, FFMPEG_MISSING_MESSAGE);
    assert.equal(err.message, "ffmpeg is required for stitching — install it (e.g. brew install ffmpeg)");
    return true;
  });
});

test("clips are written in order and concatenated with a stream copy", async (t) => {
  const workDir = await tempDir(t);
  const calls: string[][] = [];
  const runner: FfmpegRunner = async (args) => {
    calls.push(args);
    assert.equal(await readFile(path.join(workDir, "list.txt"), "utf8"), "file 'clip-000.mp4'\nfile 'clip-001.mp4'\nfile 'clip-002.mp4'\n");
    await glue(args);
  };
  const stitched = await stitchClips([bytes("AAA"), bytes("BB"), bytes("C")], workDir, runner);
  assert.equal(Buffer.from(stitched).toString(), "AAABBC");

  const listPath = path.join(workDir, "list.txt");
  const outPath = path.join(workDir, "stitched.mp4");
  assert.deepEqual(calls, [["-y", "-f", "concat", "-safe", "0", "-i", listPath, "-c", "copy", outPath]]);
  assert.deepEqual(await readdir(workDir), []);
});

test("a failed stream copy is retried as a re-encode", async (t) => {
  const workDir = await tempDir(t);
  const calls: string[][] = [];
  const runner: FfmpegRunner = async (args) => {
    calls.push(args);
    if (args.includes("copy")) {
      throw new FfmpegError("ffmpeg exited with code 1: non-monotonic DTS");
    }
    await glue(args);
  };
  const stitched = await stitchClips([bytes("one"), bytes("two")], workDir, runner);
  assert.equal(Buffer.from(stitched).toString(), "onetwo");
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].slice(-3), ["-c", "copy", path.join(workDir, "stitched.mp4")]);
  assert.deepEqual(calls[1].slice(-5), ["-c:v", "libx264", "-c:a", "aac", path.join(workDir, "stitched.mp4")]);
  assert.deepEqual(calls[1].slice(0, 7), calls[0].slice(0, 7));
});

test("a runner that keeps throwing → the error of the re-encode, and no files left behind", async (t) => {
  const workDir = await tempDir(t);
  let attempts = 0;
  const runner: FfmpegRunner = async () => {
    attempts += 1;
    throw new FfmpegError(`ffmpeg exited with code 1: attempt ${attempts}`);
  };
  await assert.rejects(stitchClips([bytes("a"), bytes("b")], workDir, runner), {
    name: "FfmpegError",
    message: "ffmpeg exited with code 1: attempt 2",
  });
  assert.equal(attempts, 2);
  assert.deepEqual(await readdir(workDir), []);
});

test("a missing ffmpeg is not retried", async (t) => {
  const workDir = await tempDir(t);
  let attempts = 0;
  const runner: FfmpegRunner = async () => {
    attempts += 1;
    throw new FfmpegMissingError();
  };
  await assert.rejects(stitchClips([bytes("a")], workDir, runner), FfmpegMissingError);
  assert.equal(attempts, 1);
  assert.deepEqual(await readdir(workDir), []);
});

test("a runner that produces no output → error; no clips → error", async (t) => {
  const workDir = await tempDir(t);
  await assert.rejects(stitchClips([bytes("a")], workDir, async () => {}), /ENOENT/);
  let called = false;
  await assert.rejects(
    stitchClips([], workDir, async () => {
      called = true;
    }),
    /nothing to stitch/,
  );
  assert.equal(called, false);
});
