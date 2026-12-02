/**
 * The contract every video-generation provider adapter implements.
 *
 * A generation is an asynchronous job: `submit()` hands work to the provider and returns a
 * `Job` handle; `poll()` refreshes that handle; `fetch()` downloads the finished clip.
 * Everything is expressed in the vocabulary of the product (a shot, a clip), not any one
 * vendor's API.
 */

export type JobStatus = "queued" | "running" | "succeeded" | "failed";

/** A single video clip to generate. */
export interface VideoRequest {
  /** Provider-specific model/endpoint id, e.g. "fal-ai/kling-video/v3/pro/text-to-video". */
  model: string;
  /** What should happen on screen. */
  prompt: string;
  /** Start frame for image-to-video; a remote URL the provider can fetch itself. */
  imageUrl?: string;
  /** Clip length in seconds. */
  durationSec?: number;
  /** "480p" | "720p" | "1080p" | ... — pass through, providers differ. */
  resolution?: string;
  /** "9:16" | "16:9" | "1:1". */
  aspectRatio?: string;
  /** Ask for native audio when the model supports it. */
  generateAudio?: boolean;
  seed?: number;
  /** Provider-specific escape hatch, merged into the provider's input last (wins over mapped fields). */
  providerOptions?: Record<string, unknown>;
}

/** A handle to one generation job. `poll()` returns the updated handle; treat jobs as values. */
export interface Job {
  /** Adapter id, e.g. "fal". */
  provider: string;
  /** Provider-side job id. */
  jobId: string;
  status: JobStatus;
  /** Set when status is "succeeded". */
  videoUrl?: string;
  /** Set when status is "failed". */
  error?: string;
  /** Actual charged cost in USD, when the provider reports it. */
  costUsd?: number;
  /** Provider-specific payload. Adapters keep operational handles here (fal: the status/result URLs), so anything that persists a Job must keep it. */
  raw?: unknown;
}

export interface ProviderCapabilities {
  textToVideo: boolean;
  imageToVideo: boolean;
  /** Reports actual cost per job as `costUsd`. */
  reportsCost: boolean;
}

export interface VideoProvider {
  readonly id: string;
  readonly capabilities: ProviderCapabilities;
  submit(req: VideoRequest): Promise<Job>;
  /** Refresh a job's status. Safe to call repeatedly. */
  poll(job: Job): Promise<Job>;
  /** Download the finished clip. Only valid when status is "succeeded". */
  fetch(job: Job): Promise<Uint8Array>;
}
