import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Hono } from "hono";
import { connectScope, mountConnect } from "./connect/routes.ts";
import { getCredential, initCredentialStore, isPaused, setPaused } from "./connect/store.ts";
import { loadEnv } from "./env.ts";
import { graphCache } from "./graph/cache.ts";
import { active, admit, policyFromEnv, type Policy } from "./policy.ts";
import type { GitHost } from "./host.ts";
import { runGraphifyUpdate } from "./graph/run.ts";
import { githubHost, pullDiff } from "./github/host.ts";
import { originalClient } from "./original/client.ts";
import { verifyGitHubSignature } from "./github/verify-webhook.ts";
import { commandAllowed, HELP_TEXT, parseCommand } from "./review/commands.ts";
import { loadGuidelines } from "./review/guidelines.ts";
import { runJob } from "./review/run.ts";
import { memoryQueue, redisQueue, type Job, type JobOutcome, type JobQueue, type ReviewJob } from "./queue.ts";

export type PullRef = { sha: string; baseSha: string; forkRepo?: string | undefined };

export type AppDeps = {
  policy?: Policy | null;
  signal?: AbortSignal;
  livePull?: GitHost["getPull"];
  localEvents?: boolean;
  queue: JobQueue;
  webhookSecret: string;
  slug: string;
  runJob?: ((job: Job) => Promise<JobOutcome>) | undefined;
  fetch?: typeof fetch | undefined;
  resolvePull?: ((repo: string, pr: number) => Promise<PullRef>) | undefined;
  postComment?: ((repo: string, pr: number, body: string) => Promise<void>) | undefined;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined;
}

function bool(value: unknown): boolean {
  return value === true;
}

const REVIEW_ACTIONS = new Set(["opened", "synchronize", "reopened", "ready_for_review"]);

function reviewEvent(body: Record<string, unknown>): boolean {
  const { action, changes } = body;
  if (action === "edited") {
    return isRecord(changes) && isRecord(changes.base) && isRecord(changes.base.ref);
  }
  return typeof action === "string" && REVIEW_ACTIONS.has(action);
}

export function createApp(deps: AppDeps): Hono {
  const app = new Hono();
  const { policy } = deps;
  mountConnect(app, {
    fetch: deps.fetch,
    admin: async (id) => (id === policy?.installation && await active(policy) ? policy.admin : undefined),
  });
  if (deps.runJob && policy) startWorkers(deps.queue, deps.runJob, policy.concurrency, deps.signal);

  app.post("/github/webhooks", async (c) => {
    const payload = await c.req.text();
    const ok = verifyGitHubSignature({
      secret: deps.webhookSecret,
      payload,
      signatureHeader: c.req.header("x-hub-signature-256"),
    });
    if (!ok) {
      console.log("webhook rejected: bad signature");
      return c.body("unauthorized", 401);
    }

    const event = c.req.header("x-github-event") ?? "";
    let body: unknown;
    try {
      body = JSON.parse(payload) as unknown;
    } catch {
      console.log(`webhook ${event} invalid json`);
      return c.body("accepted", 202);
    }
    if (!isRecord(body)) return c.body("accepted", 202);

    const action = str(body.action);
    const repo = repoName(body);
    console.log(`webhook ${event}${action ? ` ${action}` : ""}${repo ? ` ${repo}` : ""}`);
    try {
      if (policy) {
        const { livePull } = deps;
        if (event !== "pull_request" || !livePull || !reviewEvent(body)
          || !await admit(policy, body, (name, pr) => livePull({ repo: name, pr }))) {
          return c.body("ignored", 202);
        }
      } else if (!deps.localEvents) return c.body("disabled", 202);
      await handleEvent(event, body, deps);
    } catch {
      console.error("webhook handler failed");
      return c.body("handler failed", 500);
    }
    return c.body("accepted", 202);
  });

  return app;
}

export function listen(app: Hono, port = 3000): void {
  Bun.serve({ fetch: app.fetch, hostname: "0.0.0.0", port });
  console.log(`listening on http://0.0.0.0:${port}`);
}

async function handleEvent(
  event: string,
  body: Record<string, unknown>,
  deps: AppDeps,
): Promise<void> {
  switch (event) {
    case "installation":
    case "installation_repositories":
      return;
    case "pull_request":
      await enqueuePullRequest(body, deps);
      return;
    case "push":
      await enqueuePush(body, deps);
      return;
    case "issue_comment":
    case "pull_request_review_comment":
      await handleComment(body, deps);
      return;
    case "check_run":
      await enqueueRerequest(body, deps);
      break;
    default:
      break;
  }
}

function pauseKey(repo: string, pr: number): string {
  return `${repo}#${pr}`;
}

function installationId(body: Record<string, unknown>): number | undefined {
  const inst = isRecord(body.installation) ? num(body.installation.id) : undefined;
  return inst;
}

function repoName(body: Record<string, unknown>): string | undefined {
  return isRecord(body.repository) ? str(body.repository.full_name) : undefined;
}

async function enqueuePullRequest(
  body: Record<string, unknown>,
  deps: AppDeps,
): Promise<void> {
  if (!reviewEvent(body)) return;
  const pr = isRecord(body.pull_request) ? body.pull_request : undefined;
  const repo = repoName(body);
  const inst = installationId(body);
  if (!pr || !repo || inst === undefined) return;
  const number = num(pr.number);
  const head = isRecord(pr.head) ? pr.head : undefined;
  const base = isRecord(pr.base) ? pr.base : undefined;
  const sha = head ? str(head.sha) : undefined;
  const baseSha = base ? str(base.sha) : undefined;
  if (number === undefined || !sha || !baseSha) return;
  const headRepo = head && isRecord(head.repo) ? str(head.repo.full_name) : undefined;
  const defaultBranch = (isRecord(body.repository) ? str(body.repository.default_branch) : undefined) ?? "main";
  const job: ReviewJob = {
    kind: "review",
    installationId: inst,
    repo,
    pr: number,
    sha,
    baseSha,
    defaultBranch,
    draft: bool(pr.draft),
    description: str(pr.body) ?? "",
    receivedAt: Date.now(),
    paused: await isPaused(pauseKey(repo, number)),
  };
  if (deps.policy) {
    const repositoryId = deps.policy.repositories.get(repo);
    if (!repositoryId) return;
    job.repositoryId = repositoryId;
  }
  if (headRepo && headRepo !== repo) job.forkRepo = headRepo;
  if (!deps.policy) await deps.queue.cancelReview(repo, number, sha);
  await deps.queue.enqueue(job);
}

async function enqueuePush(body: Record<string, unknown>, deps: AppDeps): Promise<void> {
  const repo = isRecord(body.repository) ? body.repository : undefined;
  const defaultBranch = repo ? str(repo.default_branch) : undefined;
  const fullName = repo ? str(repo.full_name) : undefined;
  const ref = str(body.ref);
  const sha = str(body.after);
  const inst = installationId(body);
  if (!defaultBranch || !fullName || !ref || !sha || inst === undefined) return;
  if (ref !== `refs/heads/${defaultBranch}`) return;
  await deps.queue.enqueue({ kind: "index", installationId: inst, repo: fullName, sha });
}

function commentTarget(body: Record<string, unknown>): {
  pr: number;
  description: string;
  authorLogin: string | undefined;
} | undefined {
  const issue = isRecord(body.issue) ? body.issue : undefined;
  if (issue && isRecord(issue.pull_request)) {
    const pr = num(issue.number);
    if (pr === undefined) return undefined;
    const user = isRecord(issue.user) ? issue.user : undefined;
    return { pr, description: str(issue.body) ?? "", authorLogin: str(user?.login) };
  }
  const pull = isRecord(body.pull_request) ? body.pull_request : undefined;
  if (!pull) return undefined;
  const pr = num(pull.number);
  if (pr === undefined) return undefined;
  const user = isRecord(pull.user) ? pull.user : undefined;
  return { pr, description: str(pull.body) ?? "", authorLogin: str(user?.login) };
}

async function handleComment(
  body: Record<string, unknown>,
  deps: AppDeps,
): Promise<void> {
  if (str(body.action) !== "created") return;
  const target = commentTarget(body);
  const comment = isRecord(body.comment) ? body.comment : undefined;
  const text = comment ? str(comment.body) : undefined;
  const repo = repoName(body);
  if (!target || !text || !repo) return;
  const { pr, description, authorLogin } = target;
  const sender = isRecord(comment?.user) ? comment.user : undefined;
  if (!commandAllowed({
    senderLogin: str(sender?.login),
    senderType: str(sender?.type),
    authorAssociation: str(comment?.author_association),
    issueAuthorLogin: authorLogin,
    slug: deps.slug,
  })) {
    console.log(`comment ignored sender ${str(sender?.login) ?? "?"}`);
    return;
  }
  const command = parseCommand(text, deps.slug);
  console.log(`comment ${command.type} ${repo}#${pr}`);
  switch (command.type) {
    case "none":
      return;
    case "help":
      if (deps.postComment) await deps.postComment(repo, pr, HELP_TEXT);
      return;
    case "pause":
      await setPaused(pauseKey(repo, pr), true);
      if (deps.postComment) await deps.postComment(repo, pr, "paused");
      return;
    case "resume":
      await setPaused(pauseKey(repo, pr), false);
      return;
    case "review": {
      const inst = installationId(body);
      if (inst === undefined || !deps.resolvePull) return;
      const resolved = await deps.resolvePull(repo, pr);
      const job: ReviewJob = {
        kind: "review",
        installationId: inst,
        repo,
        pr,
        sha: resolved.sha,
        baseSha: resolved.baseSha,
        defaultBranch: "main",
        fromCommand: true,
        full: command.full,
        paused: false,
        description,
      };
      if (resolved.forkRepo) job.forkRepo = resolved.forkRepo;
      await deps.queue.cancelReview(repo, pr, job.sha);
      await deps.queue.enqueue(job);
      return;
    }
    default: {
      const _never: never = command;
      return _never;
    }
  }
}

function firstCheckPull(
  body: Record<string, unknown>,
  check: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const fromCheck = Array.isArray(check.pull_requests) ? check.pull_requests.find(isRecord) : undefined;
  if (fromCheck) return fromCheck;
  const suite = isRecord(body.check_suite) ? body.check_suite : undefined;
  const fromSuite = suite && Array.isArray(suite.pull_requests)
    ? suite.pull_requests.find(isRecord)
    : undefined;
  return fromSuite;
}

async function enqueueRerequest(
  body: Record<string, unknown>,
  deps: AppDeps,
): Promise<void> {
  if (str(body.action) !== "rerequested") return;
  const check = isRecord(body.check_run) ? body.check_run : undefined;
  if (!check || str(check.name) !== "original-reviewer") return;
  const first = firstCheckPull(body, check);
  const repo = repoName(body);
  const inst = installationId(body);
  const pr = first ? num(first.number) : undefined;
  if (!first || !repo || inst === undefined || pr === undefined) return;

  const payloadFork = isRecord(first.head) && isRecord(first.head.repo)
    ? str(first.head.repo.full_name)
    : undefined;
  const resolved = deps.resolvePull ? await deps.resolvePull(repo, pr) : undefined;
  const sha = resolved?.sha ?? str(check.head_sha);
  const baseSha = resolved?.baseSha ?? (isRecord(first.base) ? str(first.base.sha) : undefined);
  if (!sha || !baseSha) return;

  const job: ReviewJob = {
    kind: "review",
    installationId: inst,
    repo,
    pr,
    sha,
    baseSha,
    defaultBranch: "main",
    fromCommand: true,
    full: true,
  };
  const fork = resolved?.forkRepo ?? (payloadFork && payloadFork !== repo ? payloadFork : undefined);
  if (fork) job.forkRepo = fork;
  await deps.queue.cancelReview(repo, pr, sha);
  await deps.queue.enqueue(job);
}

export async function openQueue(redisUrl?: string, scope?: string): Promise<JobQueue> {
  const ok = await initCredentialStore(redisUrl);
  if (redisUrl && !ok) throw new Error("REDIS_URL is set but Redis is unreachable");
  return ok && redisUrl ? redisQueue(redisUrl, scope) : memoryQueue();
}

function startWorkers(
  queue: JobQueue,
  run: (job: Job) => Promise<JobOutcome>,
  concurrency: number,
  signal?: AbortSignal,
): void {
  let failures = 0;
  const record = (outcome: JobOutcome) => {
    if (outcome === "reviewed") failures = 0;
    if (outcome !== "failed") return;
    failures += 1;
    if (failures >= 3) console.error(`reviewer alert consecutive failures=${failures}`);
  };
  for (let i = 0; i < concurrency; i++) void consume(queue, run, record, signal);
}

async function consume(
  queue: JobQueue,
  run: (job: Job) => Promise<JobOutcome>,
  record: (outcome: JobOutcome) => void,
  signal?: AbortSignal,
): Promise<void> {
  while (!signal?.aborted) {
    try {
      const job = await queue.take();
      if (!job) {
        await new Promise<void>((done) => { setTimeout(done, 500); });
        continue;
      }
      const beat = setInterval(() => {
        void queue.heartbeat?.(job).catch(() => { console.error("lease renewal failed"); });
      }, 15000);
      const alarm = setTimeout(() => { console.error("review running longer than five minutes"); }, 300000);
      try {
        const outcome = await run(job);
        await queue.ack?.(job, outcome);
        record(outcome);
      } finally {
        clearInterval(beat);
        clearTimeout(alarm);
      }
    } catch {
      record("failed");
      console.error("worker failed, unconfirmed work will be reclaimed");
      await new Promise<void>((done) => { setTimeout(done, 2000); });
    }
  }
}

// Allow an isolated run to supply its own Git transport and bind only to loopback.
export async function createService(host: GitHost = githubHost()): Promise<Hono> {
  const env = loadEnv();
  if (!env.webhookSecret) throw new Error("GITHUB_WEBHOOK_SECRET is required");
  const policy = policyFromEnv();
  const common = { webhookSecret: env.webhookSecret, slug: env.githubAppSlug };
  if (!policy) {
    console.log("reviewer disabled, no active scope");
    return createApp({ ...common, policy, queue: memoryQueue() });
  }
  if (!process.env.REDIS_URL || !process.env.GITHUB_PRIVATE_KEY || !process.env.GITHUB_APP_ID) {
    throw new Error("Redis and GitHub App credentials required");
  }
  if (process.env.ORIGINAL_API_KEY || !env.originalBotId || !env.originalApiBase.startsWith("https://")
    || !process.env.ORIGINAL_CONNECT_CLIENT_ID || !process.env.ORIGINAL_CONNECT_TOKEN_URL?.startsWith("https://")
    || !process.env.ORIGINAL_CONNECT_REDIRECT_URI?.startsWith("https://")
    || !process.env.ORIGINAL_CONNECT_AUTHORIZE_URL?.startsWith("https://")) {
    throw new Error("Configure installation-scoped Original Connect over HTTPS");
  }
  const scope = `beta:${policy.installation}`;
  const queue = await openQueue(process.env.REDIS_URL, scope);
  const original = originalClient({ baseUrl: env.originalApiBase, botId: env.originalBotId });
  const skill = await readFile(new URL("../docs/reviewer/SKILL.md", import.meta.url), "utf8");
  const maintain = async () => {
    if (await active(policy)) await getCredential(policy.installation, { maintenance: true, subject: policy.admin });
  };
  const refresh = () => { void maintain().catch(() => { console.error("maintenance failed"); }); };
  refresh();
  setInterval(refresh, 3600000);
  const app = createApp({
    ...common,
    queue,
    policy,
    livePull: (opts) => host.getPull(opts),
    runJob: async (job) => {
      if (job.kind !== "review") return;
      return runJob(job, {
        policy,
        host,
        queue,
        original,
        skill,
        originalAuthFor: async (id) => {
          const token = await getCredential(id, { subject: policy.admin });
          return token ? { kind: "bearer", token } : { kind: "missing-hosted" };
        },
        slug: env.githubAppSlug,
        log: (msg) => { console.log(`${msg} [${job.repo}#${job.pr} ${job.sha.slice(0, 7)}]`); },
        workspace: () => mkdtemp(join(tmpdir(), "or-")),
        cleanup: async (used) => { await rm(used, { recursive: true, force: true }); },
        readYaml: async (_job, used) => {
          try {
            return await readFile(join(used, ".original-reviewer.yaml"), "utf8");
          } catch {
            return null;
          }
        },
        getDiff: async (review, used) => pullDiff(used, review.baseSha, review.sha),
        listGuidelines: async (_job, used) => loadGuidelines(used),
        listIssueBodies: async (review) => host.listIssueComments(review),
        fetchGraph: (used, base) => graphCache(job, base).restore(used),
        pushGraph: () => Promise.reject(new Error("Remote graph writes disabled")),
        runGraphifyUpdate,
        readGraph: async (used) => JSON.parse(await readFile(join(used, "graphify-out/graph.json"), "utf8")) as unknown,
        commitGraph: (used, base) => graphCache(job, base).save(used),
      });
    },
  });
  console.log(`reviewer scoped, base=beta repositories=${policy.repositories.size} concurrency=${policy.concurrency} connect scope ${connectScope()}`);
  return app;
}

export async function start(): Promise<void> {
  listen(await createService(), Number(process.env.PORT ?? 3000));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  void start();
}
