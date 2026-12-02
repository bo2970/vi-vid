/**
 * Clip stitching: plain concatenation with ffmpeg's concat demuxer. Stream copy first (fast,
 * lossless — works when the clips share codec and parameters), a re-encode when that fails.
 */
import { execFile } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

/** Runs ffmpeg with `args` to completion; rejects when it cannot be started or exits non-zero. */
export type FfmpegRunner = (args: string[]) => Promise<void>;

export const FFMPEG_MISSING_MESSAGE = "ffmpeg is required for stitching — install it (e.g. brew install ffmpeg)";
export const FFMPEG_TIMEOUT_MS = 180_000;

const STDERR_TAIL_CHARS = 600;

/** There is no `ffmpeg` on PATH. */
export class FfmpegMissingError extends Error {
  constructor() {
    super(FFMPEG_MISSING_MESSAGE);
    this.name = "FfmpegMissingError";
  }
}

/** ffmpeg ran and failed; the message ends with the tail of its stderr. */
export class FfmpegError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FfmpegError";
  }
}

/** The default runner: `ffmpeg` from PATH, killed after 180 s. */
export const runFfmpeg: FfmpegRunner = (args) =>
  new Promise((resolve, reject) => {
    execFile(
      "ffmpeg",
      ["-hide_banner", "-loglevel", "error", "-nostdin", ...args],
      { timeout: FFMPEG_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
      (err, _stdout, stderr) => {
        if (!err) {
          return resolve();
        }
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          return reject(new FfmpegMissingError());
        }
        const tail = String(stderr).trim().slice(-STDERR_TAIL_CHARS);
        const what = err.killed
          ? `ffmpeg timed out after ${FFMPEG_TIMEOUT_MS / 1000} s`
          : `ffmpeg exited with ${typeof err.code === "number" ? `code ${err.code}` : `signal ${err.signal}`}`;
        reject(new FfmpegError(tail === "" ? what : `${what}: ${tail}`));
      },
    );
  });

/**
 * Concatenate `clips` (mp4 files, in order) into one mp4 and return its bytes.
 *
 * `workDir` holds the temporary files; it is created when missing, and the files written
 * here are deleted again (best effort) — the directory itself belongs to the caller.
 * Rejects with what the runner threw: `FfmpegMissingError` straight away, otherwise the
 * error of the re-encode attempt.
 */
export async function stitchClips(
  clips: Uint8Array[],
  workDir: string,
  runner: FfmpegRunner = runFfmpeg,
): Promise<Uint8Array> {
  if (clips.length === 0) {
    throw new Error("nothing to stitch");
  }
  await mkdir(workDir, { recursive: true });
  const names = clips.map((_, i) => `clip-${String(i).padStart(3, "0")}.mp4`);
  const listPath = path.join(workDir, "list.txt");
  const outPath = path.join(workDir, "stitched.mp4");
  try {
    await Promise.all(clips.map((clip, i) => writeFile(path.join(workDir, names[i]), clip)));
    // Entries are relative to the list file, so no path from outside ends up quoted in it.
    await writeFile(listPath, names.map((name) => `file '${name}'\n`).join(""));
    const input = ["-y", "-f", "concat", "-safe", "0", "-i", listPath];
    try {
      await runner([...input, "-c", "copy", outPath]);
    } catch (err) {
      if (err instanceof FfmpegMissingError) {
        throw err;
      }
      // Clips that differ in codec or parameters cannot be stream-copied: re-encode.
      await runner([...input, "-c:v", "libx264", "-c:a", "aac", outPath]);
    }
    return await readFile(outPath);
  } finally {
    await Promise.all(
      [...names.map((name) => path.join(workDir, name)), listPath, outPath].map((file) =>
        rm(file, { force: true }).catch(() => {}),
      ),
    );
  }
}
