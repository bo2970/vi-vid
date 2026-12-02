import assert from "node:assert/strict";
import test from "node:test";

import { MockProvider, waitForVideo } from "../src/index.ts";

test("submit → poll → succeeded, with reported cost", async () => {
  const provider = new MockProvider({ pollsToSucceed: 2, costPerSecondUsd: 0.25 });
  let job = await provider.submit({ model: "mock/t2v", prompt: "a cat walks in", durationSec: 4 });
  assert.equal(job.status, "queued");
  job = await provider.poll(job);
  assert.equal(job.status, "running");
  job = await provider.poll(job);
  assert.equal(job.status, "succeeded");
  assert.equal(job.costUsd, 1);
  assert.match(job.videoUrl ?? "", /^mock:\/\/videos\//);
});

test("a failing job ends as failed with an error, not an exception", async () => {
  const provider = new MockProvider({ failOnPoll: 1 });
  let job = await provider.submit({ model: "mock/t2v", prompt: "x" });
  job = await provider.poll(job);
  assert.equal(job.status, "failed");
  assert.ok(job.error);
});

test("waitForVideo polls until success", async () => {
  const provider = new MockProvider({ pollsToSucceed: 3 });
  const job = await waitForVideo(provider, await provider.submit({ model: "m", prompt: "p" }), {
    intervalMs: 1,
    timeoutMs: 1_000,
  });
  assert.equal(job.status, "succeeded");
});

test("waitForVideo gives up at the deadline", async () => {
  const provider = new MockProvider({ pollsToSucceed: 10_000 });
  await assert.rejects(
    waitForVideo(provider, await provider.submit({ model: "m", prompt: "p" }), {
      intervalMs: 2,
      timeoutMs: 20,
    }),
    /timed out/,
  );
});

test("fetch returns the finished clip's bytes", async () => {
  const provider = new MockProvider({ pollsToSucceed: 1 });
  const job = await provider.poll(await provider.submit({ model: "m", prompt: "p" }));
  const bytes = await provider.fetch(job);
  assert.ok(bytes.length > 0);
});

test("fetch refuses an unfinished job", async () => {
  const provider = new MockProvider();
  const job = await provider.submit({ model: "m", prompt: "p" });
  await assert.rejects(provider.fetch(job), /not finished/);
});
