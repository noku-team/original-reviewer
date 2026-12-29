import { createHmac, randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { GitHost } from "../src/host.ts";
import { policyFromEnv } from "../src/policy.ts";
import { redisQueue } from "../src/queue.ts";
import { createApp } from "../src/server.ts";

type Resume = () => void;

it.skipIf(!process.env.REDIS_URL)("bounds parallel beta reviews and supersedes only the matching PR", async () => {
  const policy = policyFromEnv({
    REVIEWER_ENABLED: "true",
    REVIEWER_INSTALLATION: "15",
    REVIEWER_ADMIN_SUB: "operator",
    REVIEWER_REPOSITORIES: "org/one:101,org/two:102",
    REVIEWER_CONCURRENCY: "2",
  });
  if (!policy) throw new Error("Missing beta policy");
  const queue = redisQueue(process.env.REDIS_URL ?? "", randomUUID());
  const webhookSecret = randomUUID();
  const live = new Map<string, Awaited<ReturnType<GitHost["getPull"]>>>();
  const livePull: GitHost["getPull"] = async ({ repo, pr }) => {
    const pull = live.get(`${repo}#${pr}`);
    if (!pull) throw new Error("Unexpected PR");
    return pull;
  };
  const deps = { policy, queue, webhookSecret, slug: "original-reviewer", livePull };
  const app = createApp(deps);
  const send = async (repo: string, pr: number, update = false) => {
    const id = repo === "org/one" ? 101 : 102;
    const repository = { id, full_name: repo };
    const sha = (update ? "b" : "a").repeat(40);
    const baseSha = "c".repeat(40);
    const head = `feature/${pr}`;
    live.set(`${repo}#${pr}`, {
      head, base: "beta", headId: id, baseId: id, sha, baseSha, description: "", draft: false, state: "open",
    });
    const body = JSON.stringify({
      action: update ? "synchronize" : "opened",
      installation: { id: 15 },
      repository,
      pull_request: {
        number: pr,
        state: "open",
        draft: false,
        head: { ref: head, sha, repo: repository },
        base: { ref: "beta", sha: baseSha, repo: repository },
      },
    });
    const response = await app.request("/github/webhooks", {
      method: "POST",
      body,
      headers: {
        "x-hub-signature-256": `sha256=${createHmac("sha256", webhookSecret).update(body).digest("hex")}`,
        "x-github-event": "pull_request",
      },
    });
    expect(response.status).toBe(202);
    expect(await response.text()).toBe("accepted");
  };

  // Fill the queue before starting the consumers so all three PRs are immediately eligible.
  await send("org/one", 1);
  await send("org/one", 2);
  await send("org/two", 1);
  const controller = new AbortController();
  const running = new Map<string, Resume>();
  const outcomes = new Map<string, string>();
  const waitForPair = async (first: string, second: string) => {
    await vi.waitFor(() => {
      expect([...running.keys()].sort()).toEqual([first, second].sort());
    }, { timeout: 2000 });
  };
  createApp({
    ...deps,
    signal: controller.signal,
    runJob: async (job) => {
      if (job.kind !== "review") throw new Error("Unexpected index job");
      const key = `${job.repo}#${job.pr}:${job.sha.slice(0, 1)}`;
      await new Promise<void>((resume) => { running.set(key, resume); });
      running.delete(key);
      const current = await queue.isCurrentReview(job.repo, job.pr, job.sha);
      const outcome = current ? "reviewed" : "stale";
      outcomes.set(key, outcome);
      return outcome;
    },
  });
  try {
    await waitForPair("org/one#1:a", "org/one#2:a");
    await send("org/one", 1, true);
    running.get("org/one#2:a")?.();
    await waitForPair("org/one#1:a", "org/two#1:a");
    // Even an extra consumer cannot take the new revision until the previous lease is released.
    expect(await queue.take()).toBeUndefined();
    running.get("org/one#1:a")?.();
    await waitForPair("org/one#1:b", "org/two#1:a");
    for (const resume of running.values()) resume();
    await vi.waitFor(() => {
      expect(Object.fromEntries(outcomes)).toEqual({
        "org/one#1:a": "stale",
        "org/one#1:b": "reviewed",
        "org/one#2:a": "reviewed",
        "org/two#1:a": "reviewed",
      });
    });
  } finally {
    controller.abort();
    for (const resume of running.values()) resume();
  }
});
