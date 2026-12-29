import { createHmac, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server.ts";
import { active, checkJob, policyFromEnv } from "../src/policy.ts";
import { memoryQueue, redisQueue, type ReviewJob } from "../src/queue.ts";
import {
  clearCredentials, getCredential, initCredentialStore, parseGrant, readState, saveCredential,
  savePkce, takePkce, updateState,
} from "../src/connect/store.ts";
import { publishReview } from "../src/review/publish.ts";
import type { GitHost, ReviewComment } from "../src/host.ts";

const config = {
  REVIEWER_ENABLED: "true",
  REVIEWER_INSTALLATION: "15",
  REVIEWER_ADMIN_SUB: "operator",
  REVIEWER_REPOSITORIES: "org/test:22, org/second:23",
};
const policy = {
  admin: "operator",
  installation: 15,
  repositories: new Map([["org/test", 22], ["org/second", 23]]),
  concurrency: 2,
};
const repo = "org/test";
const secret = "secret";
const live = {
  sha: "abc",
  baseSha: "def",
  head: "feature",
  base: "beta",
  headId: 22,
  baseId: 22,
  description: "",
  draft: false,
  state: "open",
};
const pull = {
  state: "open",
  number: 2,
  draft: false,
  head: { ref: "feature", sha: "abc", repo: { id: 22, full_name: repo } },
  base: { ref: "beta", sha: "def", repo: { id: 22, full_name: repo } },
};
function harness(disabled = false) {
  const queue = memoryQueue();
  const livePull = vi.fn(async () => live);
  const app = createApp({ policy: disabled ? null : policy, queue, webhookSecret: secret, slug: "bot", livePull });
  const send = async (change: object = {}, event = "pull_request") => {
    const body = JSON.stringify({
      action: "opened",
      installation: { id: 15 },
      repository: { full_name: repo, id: 22 },
      pull_request: pull,
      ...change,
    });
    const res = await app.request("/github/webhooks", {
      method: "POST",
      body,
      headers: {
        "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
        "x-github-event": event,
      },
    });
    expect(res.status).toBe(202);
    return res.text();
  };
  return { send, queue, app, livePull };
}
afterEach(async () => {
  await initCredentialStore();
  clearCredentials();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("beta policy", () => {
  it("requires a complete unambiguous allowlist and bounded worker count", () => {
    expect(policyFromEnv(config)).toEqual(policy);
    expect(policyFromEnv({ ...config, REVIEWER_CONCURRENCY: "4" })?.concurrency).toBe(4);
    for (const list of [
      "", "*", "org/*:12", "org/test", "org/test:0", "org/test:1.5", "org/test:9007199254740992",
      "org/test:22,other", "org/test:22,org/app:22", "org/test:22,ORG/Test:23", "org/test:22,",
    ]) expect(policyFromEnv({ ...config, REVIEWER_REPOSITORIES: list })).toBeNull();
    for (const change of [
      { REVIEWER_ENABLED: "false" }, { REVIEWER_ADMIN_SUB: "  " }, { REVIEWER_INSTALLATION: "0" },
      { REVIEWER_REPOSITORY: repo }, { REVIEWER_BASE: "main" }, { REVIEWER_HEAD: "feature" },
      ...["0", "-1", "2.5", "5", "abc", ""].map((n) => ({ REVIEWER_CONCURRENCY: n })),
    ]) expect(policyFromEnv({ ...config, ...change })).toBeNull();
  });
  it("defaults to disabled and denies Connect without scope", async () => {
    expect(policyFromEnv({})).toBeNull();
    expect(policyFromEnv({ REVIEWER_ENABLED: "true" })).toBeNull();
    const { send, queue, app } = harness(true);
    await send();
    expect(await queue.take()).toBeUndefined();
    vi.stubEnv("ORIGINAL_CONNECT_CLIENT_ID", "client");
    vi.stubEnv("ORIGINAL_CONNECT_AUTHORIZE_URL", "https://example.com");
    vi.stubEnv("ORIGINAL_CONNECT_REDIRECT_URI", "https://example.com/connect");
    expect((await app.request("/connect/original?installation_id=15")).status).toBe(403);
  });
  it("drops unknown repos, mismatched IDs, other targets, forks and drafts before any GitHub reads", async () => {
    const { send, queue, livePull } = harness();
    for (const change of [
      { installation: { id: 88 } }, { repository: { id: 23, full_name: repo } },
      { repository: { id: 22, full_name: "org/third" } }, { action: "edited" }, { action: "closed" },
      ...[
        { head: { ...pull.head, repo: { id: 7 } } }, { base: { ...pull.base, repo: { id: 7 } } },
        { head: { ...pull.head, repo: { id: 22, full_name: "fork/test" } } },
        { head: { ...pull.head, ref: "beta" } }, { head: { ...pull.head, repo: null } },
        ...["main", "Beta", "beta/test", "reviewer-pilot/base"].map((ref) => ({ base: { ...pull.base, ref } })),
        { draft: true }, { state: "closed" }, { number: 0 },
      ].map((over) => ({ pull_request: { ...pull, ...over } })),
    ]) expect(await send(change)).toBe("ignored");
    for (const kind of ["issue_comment", "push", "pull_request_review_comment", "check_run"]) await send({}, kind);
    expect(livePull).not.toHaveBeenCalled();
    expect(await queue.take()).toBeUndefined();
  });

  it.each(["opened", "ready_for_review", "reopened", "synchronize", "edited"])(
    "can discover a PR via %s and deduplicates the same SHA",
    async (action) => {
      const { send, queue } = harness();
      const change = { action, changes: { base: { ref: { from: "main" } } } };
      expect(await send(change)).toBe("accepted");
      await send(change);
      const job = await queue.take();
      expect(job).toMatchObject({ repo, repositoryId: 22, pr: 2 });
      if (job) await queue.ack?.(job, "reviewed");
      expect(await queue.take()).toBeUndefined();
    },
  );

  it("accepts multiple PRs and rechecks the live target, repository and stop switch", async () => {
    const { send, queue, livePull } = harness();
    await send();
    await send({ pull_request: { ...pull, number: 3 } });
    const job = await queue.take() as ReviewJob;
    expect(job.pr).toBe(2);
    expect(await queue.take()).toMatchObject({ pr: 3 });
    const host = { getPull: livePull } as unknown as GitHost;
    expect(await checkJob(policy, job, host)).toBe("current");
    for (const change of [
      { base: "main" }, { sha: "new" }, { draft: true },
      { headId: 23 }, { baseId: 23 }, { state: "closed" }, { forkRepo: "fork/test" },
    ]) {
      livePull.mockResolvedValueOnce({ ...live, ...change });
      expect(await checkJob(policy, job, host)).toBe("stale");
      livePull.mockResolvedValueOnce({ ...live, ...change });
      expect(await send()).toBe("ignored");
    }
    livePull.mockResolvedValueOnce({ ...live, baseSha: "changed" });
    expect(await checkJob(policy, job, host)).toEqual({ changedBase: "changed" });
    livePull.mockResolvedValueOnce({ ...live, baseSha: "changed" });
    expect(await send()).toBe("ignored");
    for (const change of [
      { repo: "org/third" }, { repositoryId: 23 }, { fromCommand: true }, { installationId: 88 },
    ]) expect(await checkJob(policy, { ...job, ...change }, host)).toBe("off");
    await updateState("stop:15", "1", 500);
    expect(await active(policy)).toBe(false);
    expect(await checkJob(policy, job, host)).toBe("off");
    expect(await send()).toBe("ignored");
    expect(await queue.take()).toBeUndefined();
  });
});

describe("rotating credentials", () => {
  function prepare() {
    vi.stubEnv("ORIGINAL_CONNECT_CLIENT_ID", "example");
    vi.stubEnv("ORIGINAL_CONNECT_TOKEN_URL", "https://example.org/token");
    return parseGrant({ access_token: "one", refresh_token: "r1", expires_in: 3600 });
  }
  it("does not grant access without rotation, or for another administrator", () => {
    expect(() => parseGrant({ access_token: "token", expires_in: 3600 })).toThrow();
    const sub = Buffer.from(JSON.stringify({ sub: "stranger", client_id: "example" })).toString("base64url");
    expect(() => parseGrant({
      access_token: `a.${sub}.c`, refresh_token: "r", expires_in: 3600, scope: "agent.chat:bot",
    }, "operator")).toThrow(/Unauthorized/);
  });
  it("invalidates expired PKCE state and prevents replay", async () => {
    const record = { installationId: 15, verifier: "verifier" };
    await savePkce("valid", record);
    const results = await Promise.all([takePkce("valid"), takePkce("valid")]);
    expect(results.filter(Boolean)).toEqual([record]);
    await savePkce("expired", record);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 601000);
    expect(await takePkce("expired")).toBeUndefined();
  });
  it.skipIf(!process.env.REDIS_URL)("refreshes once after 61 min, redis restart of the client and a race", async () => {
    vi.stubEnv("REVIEWER_STORAGE_KEY", randomUUID());
    expect(await initCredentialStore(process.env.REDIS_URL)).toBe(true);
    const id = Math.floor(Math.random() * 1e9);
    await saveCredential(id, prepare());
    expect(await readState(`credentials:${id}`)).not.toContain('"token"');
    expect(await initCredentialStore(process.env.REDIS_URL)).toBe(true);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3660000);
    const post = vi.fn(async () => Response.json({ access_token: "two", refresh_token: "r2", expires_in: 3600 }));
    const refresh = () => getCredential(id, { fetch: post as unknown as typeof fetch });
    expect(await Promise.all([refresh(), refresh(), refresh()])).toEqual(["two", "two", "two"]);
    expect(post).toHaveBeenCalledOnce();
    await initCredentialStore(process.env.REDIS_URL);
    expect(await getCredential(id)).toBe("two");
  });
  it.each(["timeout", "revoked"])("never replays an uncertain grant on %s", async (reason) => {
    await saveCredential(15, { ...prepare(), expires: 0 });
    const post = vi.fn(async () => {
      if (reason === "timeout") throw new Error("timeout");
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    });
    const opts = { fetch: post as unknown as typeof fetch };
    expect(await getCredential(15, opts)).toBeUndefined();
    expect(await getCredential(15, opts)).toBeUndefined();
    expect(post).toHaveBeenCalledOnce();
  });
  it("rotates before inactivity expiry and refuses expired grants", async () => {
    const now = Date.now();
    const grant = prepare();
    await saveCredential(15, grant);
    await saveCredential(16, grant);
    const time = vi.spyOn(Date, "now").mockReturnValue(now + 6.5 * 86400000);
    const post = vi.fn(async () => Response.json({ access_token: "two", refresh_token: "r2", expires_in: 3600 }));
    const opts = { fetch: post as unknown as typeof fetch };
    expect(await getCredential(15, { ...opts, maintenance: true })).toBe("two");
    time.mockReturnValue(now + 8 * 86400000);
    expect(await getCredential(16, opts)).toBeUndefined();
    expect(post).toHaveBeenCalledOnce();
  });
});

it.skipIf(!process.env.REDIS_URL)("claims work once and only consumes it after ack", async () => {
  const url = process.env.REDIS_URL ?? "";
  const key = randomUUID();
  const q = redisQueue(url, key);
  const other = redisQueue(url, key);
  const job: ReviewJob = {
    kind: "review", installationId: 15, repo, pr: 1, sha: "abc", baseSha: "def", defaultBranch: "main",
  };
  await Promise.all([q.enqueue(job), other.enqueue(job)]);
  const taken = await q.take();
  if (!taken) throw new Error("missing job");
  expect(await q.heartbeat?.(taken)).toBe(true);
  expect(await other.take()).toBeUndefined();
  await q.ack?.(taken);
  await other.enqueue(job);
  expect(await other.take()).toBeUndefined();
});

it("reconciles an interrupted publication, counts accepted threads and preserves rejected findings", async () => {
  const sent = new Set<string>();
  const comment = vi.fn(async (c: ReviewComment) => {
    if (c.line === 5) return { status: 422, body: "" };
    sent.add(c.body.split("\n")[0] ?? "");
    return { status: 201, body: "" };
  });
  const review = vi.fn(async (_payload: { body: string }) => ({ status: 200, body: "{}" }));
  const marker = vi.fn().mockRejectedValueOnce(new Error("worker interrupted")).mockResolvedValue(undefined);
  const host = {
    published: async () => ({ review: review.mock.calls.length > 0, threads: sent }),
    createReviewComment: comment,
    createReview: review,
    upsertIssueComment: marker,
    setCheckRun: async () => undefined,
  } as unknown as GitHost;
  const input = {
    repo: "org/test",
    pr: 2,
    sha: "abc",
    host,
    graphPersisted: true,
    placed: {
      event: "COMMENT" as const,
      summary: "ok",
      kept: [],
      comments: [4, 5].map((line) => ({ body: "issue", path: "A.kt", line, side: "RIGHT" as const })),
    },
  };
  await expect(publishReview(input)).rejects.toThrow("interrupted");
  await publishReview(input);
  expect(review).toHaveBeenCalledOnce();
  expect(comment).toHaveBeenCalledTimes(2);
  expect(review.mock.calls[0]?.[0].body).toMatch(/A.kt:5[\s\S]+Actionable comments posted: 1/);
});
