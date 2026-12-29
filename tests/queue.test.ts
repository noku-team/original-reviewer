import Redis from "ioredis";
import { describe, expect, it } from "vitest";
import { memoryQueue, redisQueue, type JobQueue, type ReviewJob } from "../src/queue.ts";

function review(sha: string): ReviewJob {
  return {
    kind: "review",
    installationId: 1,
    repositoryId: 11,
    repo: "acme/app",
    pr: 1,
    sha,
    baseSha: "base",
    defaultBranch: "main",
  };
}

async function claim(queue: JobQueue) {
  const job = await queue.take();
  if (!job) throw new Error("Missing job");
  return job;
}

const url = process.env.REDIS_URL ?? "";

for (const backend of ["memory", "redis"]) {
  describe.skipIf(backend === "redis" && !url)(`${backend}Queue`, () => {
    function newQueue() {
      return backend === "redis" ? redisQueue(url, crypto.randomUUID()) : memoryQueue();
    }

    it("drops superseded review jobs and yields only the current sha", async () => {
      const queue = newQueue();
      await queue.enqueue(review("aaa"));
      await queue.enqueue(review("bbb"));
      expect(await queue.cancelReview("acme/app", 1, "bbb")).toBe(1);
      const selected = await claim(queue);
      expect(selected).toEqual(review("bbb"));
      await queue.ack?.(selected);
      expect(await queue.take()).toBeUndefined();
    });

    it("admits a stale SHA again but deduplicates completed work by repository ID", async () => {
      const queue = newQueue();
      await queue.enqueue(review("aaa"));
      await queue.ack?.(await claim(queue), "stale");
      await queue.enqueue(review("aaa"));
      const ready = await claim(queue);
      expect(ready).toEqual(review("aaa"));
      await queue.ack?.(ready, "reviewed");
      await queue.enqueue(review("aaa"));
      expect(await queue.take()).toBeUndefined();
      const recreated = { ...review("aaa"), repositoryId: 22 };
      await queue.enqueue(recreated);
      const selected = await claim(queue);
      expect(selected).toEqual(recreated);
      await queue.ack?.(selected);
    });

    it("runs separate PRs in parallel, even with repeated numbers and identical SHAs", async () => {
      const queue = newQueue();
      const first = review("abc");
      const second = { ...first, pr: 2 };
      const third = { ...first, repo: "acme/web", repositoryId: 22 };
      await queue.enqueue(first);
      const running = await claim(queue);
      await queue.enqueue(review("def"));
      await queue.enqueue(review("ghi"));
      await queue.enqueue(first); // Delayed duplicate cannot replace the latest SHA.
      await queue.enqueue(second);
      await queue.enqueue(third);
      const others = await Promise.all([claim(queue), claim(queue)]);
      expect(others).toEqual(expect.arrayContaining([second, third]));
      expect(await queue.isCurrentReview(first.repo, first.pr, "ghi")).toBe(true);
      expect(await queue.isCurrentReview(second.repo, second.pr, "abc")).toBe(true);
      expect(await queue.isCurrentReview(third.repo, third.pr, "abc")).toBe(true);
      for (const job of others) await queue.ack?.(job);
      expect(await queue.take()).toBeUndefined();
      await queue.ack?.(running, "stale");
      for (const sha of ["def", "ghi"]) {
        const job = await claim(queue);
        expect(job).toEqual(review(sha));
        expect(await queue.take()).toBeUndefined();
        await queue.ack?.(job);
      }
      expect(await queue.take()).toBeUndefined();
    });

    it("preserves a leased head and unrelated PRs when cancelling only pending revisions", async () => {
      const queue = newQueue();
      await queue.enqueue(review("first"));
      const active = await claim(queue);
      await queue.enqueue(review("old"));
      await queue.enqueue(review("new"));
      await queue.enqueue({ ...review("old"), pr: 2 });
      expect(await queue.cancelReview("acme/app", 1, "new")).toBe(1);
      const other = await claim(queue);
      expect(other).toMatchObject({ sha: "old", pr: 2 });
      expect(await queue.take()).toBeUndefined();
      await queue.ack?.(active, "stale");
      const last = await claim(queue);
      expect(last).toEqual(review("new"));
      await queue.ack?.(other);
      await queue.ack?.(last);
      expect(await queue.take()).toBeUndefined();
    });
  });
}

it.skipIf(!url)("claims each PR exactly once when Redis consumers race across independent connections", async () => {
  const scope = crypto.randomUUID();
  const workers = [redisQueue(url, scope), redisQueue(url, scope)];
  const jobs = Array.from({ length: 10 }, (_, n) => ({ ...review("same"), pr: n + 1 }));
  await Promise.all(workers.flatMap((worker) => jobs.map((job) => worker.enqueue(job))));
  const claims = await Promise.all(workers.flatMap((worker) => jobs.map(async () => ({
    worker, job: await worker.take(),
  }))));
  const taken = claims.flatMap(({ job }) => (job ? [job] : []));
  expect(taken).toHaveLength(jobs.length);
  expect(taken).toEqual(expect.arrayContaining(jobs));
  for (const { worker, job } of claims) if (job) await worker.ack?.(job);
  for (const worker of workers) expect(await worker.take()).toBeUndefined();
});

it.skipIf(!url)("reclaims an expired lease without letting the old worker acknowledge or renew it", async () => {
  const scope = crypto.randomUUID();
  const first = redisQueue(url, scope);
  const second = redisQueue(url, scope);
  const redis = new Redis(url);
  const ns = `original-reviewer:v2:{queue}:${scope}:`;
  try {
    await first.enqueue(review("old"));
    const old = await claim(first);
    await second.enqueue(review("new"));
    await second.enqueue({ ...review("old"), pr: 2 });
    const independent = await claim(second);
    expect(independent).toMatchObject({ pr: 2 });
    expect(await first.heartbeat?.(old)).toBe(true);
    // Expire just the first PR using Redis's own schedule, without waiting a minute.
    await redis.zadd(`${ns}due`, "XX", 0, "acme/app#1");
    expect(await first.heartbeat?.(old)).toBe(false);
    await first.ack?.(old);
    const recovered = await claim(second);
    expect(recovered).toEqual(old);
    expect(await first.heartbeat?.(old)).toBe(false);
    await first.ack?.(old);
    expect(await first.take()).toBeUndefined();
    expect(await second.heartbeat?.(recovered)).toBe(true);
    expect(await second.heartbeat?.(independent)).toBe(true);
    await second.ack?.(recovered, "stale");
    const latest = await claim(first);
    expect(latest).toEqual(review("new"));
    await first.ack?.(latest);
    await second.ack?.(independent);
    expect(await redis.exists(...["due", "owners", "heads", "jobs", "pending:acme/app#1"].map((k) => ns + k))).toBe(0);
  } finally {
    redis.disconnect();
  }
});
