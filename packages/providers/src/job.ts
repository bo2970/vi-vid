import type { Job, VideoProvider } from "./types.ts";

export interface WaitOptions {
  /** Give up after this long. Default 10 minutes. */
  timeoutMs?: number;
  /** Delay between polls. Default 5 s. */
  intervalMs?: number;
}

/** Poll a job until it succeeds, fails, or the deadline passes. Returns the final job. */
export async function waitForVideo(provider: VideoProvider, job: Job, opts: WaitOptions = {}): Promise<Job> {
  const timeoutMs = opts.timeoutMs ?? 600_000;
  const intervalMs = opts.intervalMs ?? 5_000;
  const deadline = Date.now() + timeoutMs;
  let current = job;
  while (current.status === "queued" || current.status === "running") {
    if (Date.now() > deadline) {
      throw new Error(`job ${current.jobId} timed out after ${timeoutMs} ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
    current = await provider.poll(current);
  }
  return current;
}
