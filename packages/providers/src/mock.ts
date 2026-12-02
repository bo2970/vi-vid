import type { Job, ProviderCapabilities, VideoProvider, VideoRequest } from "./types.ts";

export interface MockOptions {
  /** Polls needed before a job succeeds. Default 2. */
  pollsToSucceed?: number;
  /** Fail the job on this poll number instead (1-based). Default: never. */
  failOnPoll?: number;
  /** Simulated cost per second of video, USD. Default 0.1. */
  costPerSecondUsd?: number;
}

/**
 * Deterministic in-memory provider for development and hermetic tests.
 * No network, no keys, no timers — job progress advances one `poll()` at a time.
 */
export class MockProvider implements VideoProvider {
  readonly id = "mock";
  readonly capabilities: ProviderCapabilities = {
    textToVideo: true,
    imageToVideo: true,
    reportsCost: true,
  };

  #n = 0;
  #jobs = new Map<string, { polls: number; req: VideoRequest }>();
  #opts: Required<MockOptions>;

  constructor(opts: MockOptions = {}) {
    this.#opts = {
      pollsToSucceed: opts.pollsToSucceed ?? 2,
      failOnPoll: opts.failOnPoll ?? 0,
      costPerSecondUsd: opts.costPerSecondUsd ?? 0.1,
    };
  }

  async submit(req: VideoRequest): Promise<Job> {
    const jobId = `mock-${++this.#n}`;
    this.#jobs.set(jobId, { polls: 0, req });
    return { provider: this.id, jobId, status: "queued", raw: { request: req } };
  }

  async poll(job: Job): Promise<Job> {
    const state = this.#jobs.get(job.jobId);
    if (!state) {
      return { ...job, status: "failed", error: `unknown job ${job.jobId}` };
    }
    state.polls += 1;
    if (this.#opts.failOnPoll !== 0 && state.polls === this.#opts.failOnPoll) {
      return { ...job, status: "failed", error: "mock failure" };
    }
    if (state.polls < this.#opts.pollsToSucceed) {
      return { ...job, status: "running" };
    }
    const durationSec = state.req.durationSec ?? 5;
    return {
      ...job,
      status: "succeeded",
      videoUrl: `mock://videos/${job.jobId}.mp4`,
      costUsd: durationSec * this.#opts.costPerSecondUsd,
    };
  }

  async fetch(job: Job): Promise<Uint8Array> {
    if (job.status !== "succeeded") {
      throw new Error(`job ${job.jobId} is not finished (status: ${job.status})`);
    }
    return new TextEncoder().encode(`MOCKVIDEO:${job.jobId}`);
  }
}
