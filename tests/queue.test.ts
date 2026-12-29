import { describe, expect, it } from "vitest";
import { memoryQueue, redisQueue, type ReviewJob } from "../src/queue.ts";

function review(sha: string): ReviewJob {
  return {
    kind: "review",
    installationId: 1,
    repo: "acme/app",
    pr: 1,
    sha,
    baseSha: "base",
    defaultBranch: "main",
  };
}

async function cancelLeavesCurrentSha(queue: ReturnType<typeof memoryQueue>): Promise<void> {
  await queue.enqueue(review("aaa"));
  await queue.enqueue(review("bbb"));
  await queue.cancelReview("acme/app", 1, "bbb");
  const selected = await queue.take();
  expect(selected).toEqual(review("bbb"));
  if (selected) await queue.ack?.(selected);
  expect(await queue.take()).toBeUndefined();
}

describe("memoryQueue", () => {
  it("drops superseded review jobs and yields only the current sha", async () => {
    await cancelLeavesCurrentSha(memoryQueue());
  });
});

describe("redisQueue", () => {
  it.skipIf(!process.env.REDIS_URL)("admits the same SHA after a draft cancellation until a review completes", async () => {
    const queue = redisQueue(process.env.REDIS_URL ?? "", crypto.randomUUID());
    await queue.enqueue(review("aaa"));
    const stale = await queue.take();
    if (!stale) throw new Error("Missing first job");
    await queue.ack?.(stale, "stale");
    await queue.enqueue(review("aaa"));
    const ready = await queue.take();
    expect(ready).toEqual(review("aaa"));
    if (ready) await queue.ack?.(ready);
    await queue.enqueue(review("aaa"));
    expect(await queue.take()).toBeUndefined();
  });
  it.skipIf(!process.env.REDIS_URL)(
    "drops superseded review jobs and yields only the current sha",
    async () => {
      const queue = redisQueue(process.env.REDIS_URL ?? "", crypto.randomUUID());

      await cancelLeavesCurrentSha(queue);
    },
  );
});
