import { filterDiff, matchingPathInstructions, parseReviewerYaml } from "../config/yaml.ts";
import { assembleContext } from "../graph/assemble.ts";
import { loadEnv } from "../env.ts";
import type { GitHost } from "../host.ts";
import type { OriginalAuth, OriginalClient } from "../original/client.ts";
import { getCredential, readState, updateState, openState, seal } from "../connect/store.ts";
import type { Job, JobOutcome, JobQueue, ReviewJob } from "../queue.ts";
import { descriptionIgnoresAutoReview } from "./commands.ts";
import { parseMarker } from "./marker.ts";
import { placeFindings } from "./place.ts";
import { checkJob, type Policy } from "../policy.ts";
import { reviewDiff } from "../github/host.ts";
import { publishReview, type Publication } from "./publish.ts";

export type AuthResult =
  | OriginalAuth
  | { kind: "missing-hosted" }
  | { kind: "missing-selfhost" };

export type RunDeps = {
  policy?: Policy;
  host: GitHost;
  queue: JobQueue;
  original: OriginalClient;
  originalAuthFor: (installationId: number) => Promise<AuthResult>;
  skill: string;
  slug: string;
  log: (msg: string) => void;
  readYaml: (job: ReviewJob, dir: string) => Promise<string | null>;
  getDiff: (job: ReviewJob, dir: string) => Promise<string>;
  listGuidelines: (job: ReviewJob, dir: string) => Promise<{ path: string; text: string }[]>;
  listIssueBodies: (job: ReviewJob) => Promise<string[]>;
  fetchGraph: (dir: string, baseSha?: string) => Promise<{ found: boolean }>;
  pushGraph: (dir: string, remote: string) => Promise<void>;
  runGraphifyUpdate: (dir: string) => Promise<{ ok: boolean; skippedMissing: boolean }>;
  workspace: () => Promise<string>;
  readGraph: (dir: string) => Promise<unknown>;
  commitGraph: (dir: string, baseSha?: string) => Promise<void>;
  cleanup?: ((dir: string) => Promise<void>) | undefined;
};

export async function originalAuthFor(installationId: number): Promise<AuthResult> {
  const key = process.env.ORIGINAL_API_KEY;
  if (key) return { kind: "api-key", key };
  if (process.env.ORIGINAL_CONNECT_AUTHORIZE_URL) {
    const token = await getCredential(installationId);
    if (!token) return { kind: "missing-hosted" };
    return { kind: "bearer", token };
  }
  return { kind: "missing-selfhost" };
}

export function symbolsFromDiff(diff: string, graphJson: unknown): string[] {
  if (typeof graphJson !== "object" || graphJson === null) return [];
  const { nodes } = (graphJson as { nodes?: unknown });
  if (!Array.isArray(nodes)) return [];
  const paths = new Set([...diff.matchAll(/^diff --git a\/.+ b\/(.+)$/gm)].map((m) => m[1]));
  const ids: string[] = [];
  for (const node of nodes) {
    if (typeof node === "object" && node !== null) {
      const rec = node as { id?: unknown; label?: unknown; source_file?: unknown };
      const id = typeof rec.id === "string" ? rec.id : rec.label;
      if (typeof id !== "string" || !id) continue;
      const match = typeof rec.source_file === "string" ? paths.has(rec.source_file) : diff.includes(id);
      if (match) ids.push(id);
    }
  }
  return ids;
}

export function publicError(message: string): string {
  return message
    .replace(/x-access-token:[^@\s]+/gi, "x-access-token:***")
    .replace(/\bghs_[A-Za-z0-9]+/g, "ghs_***")
    .replace(/AUTHORIZATION: basic \S+/gi, "AUTHORIZATION: basic ***")
    .replace(/Authorization: bearer \S+/gi, "Authorization: bearer ***")
    .replace(/Bearer\s+\S+/gi, "Bearer ***");
}

async function failCheck(
  host: GitHost,
  job: ReviewJob,
  conclusion: "success" | "failure" | "neutral",
  summary: string,
): Promise<void> {
  await host.setCheckRun({
    repo: job.repo,
    sha: job.sha,
    pr: job.pr,
    status: "completed",
    conclusion,
    output: { title: "original-reviewer", summary: publicError(summary) },
  });
}

async function persistGraph(
  deps: RunDeps,
  dir: string,
  remote: string,
  baseSha?: string,
): Promise<boolean> {
  try {
    await deps.commitGraph(dir, baseSha);
    if (!deps.policy) await deps.pushGraph(dir, remote);
    return true;
  } catch {
    deps.log("graph push failed");
    return false;
  }
}

export async function runJob(job: Job, deps: RunDeps): Promise<JobOutcome> {
  if (job.kind === "index") {
    if (deps.policy) return;
    deps.log(`index ${job.repo} ${job.sha.slice(0, 7)}`);
    const dir = await deps.workspace();
    try {
      await deps.host.clone({ repo: job.repo, sha: job.sha, dir, token: "" });
      await deps.fetchGraph(dir);
      await deps.runGraphifyUpdate(dir);
      await persistGraph(deps, dir, job.repo);
    } finally {
      await deps.cleanup?.(dir);
    }
    return;
  }

  return runReview(job, deps);
}

async function runReview(lease: ReviewJob, deps: RunDeps, updatedBase?: string): Promise<JobOutcome> {
  const job = updatedBase ? { ...lease, baseSha: updatedBase } : lease;
  const { policy, host, queue } = deps;
  const { repo, pr, sha, baseSha } = job;
  const history = `history:${job.installationId}:${job.repositoryId ?? "-"}:${repo}:${pr}`;
  const pending = `${history}:${sha}:${baseSha}`;
  const started = Date.now();
  const status = async () => {
    if (policy) {
      if (queue.heartbeat && !await queue.heartbeat(lease)) return "off";
      // Webhook lookups can finish out of order. GitHub is authoritative for the live head.
      return checkJob(policy, job, host);
    }
    return await queue.isCurrentReview(repo, pr, sha) ? "current" : "stale";
  };
  const guard = async () => {
    if (await status() !== "current") throw new Error("Review superseded");
  };
  const finish = async (data: Publication) => {
    for (let attempt = 1; ; attempt++) {
      try {
        await guard();
        const published = await publishReview({ ...data, host, guard });
        deps.log(`published inline=${published.accepted} summaryOnly=${published.fallback} check=${published.check}`);
        break;
      } catch (error) {
        if (!policy || !host.published || attempt >= 3 || !(error instanceof Error)
          || error.message === "Review superseded" || error.message.includes("rejected review")) throw error;
        await new Promise<void>((done) => { setTimeout(done, 1000 * attempt); });
      }
    }
    if (policy) {
      await updateState(history, sha, 30 * 86400);
      await updateState(pending, "done", 30 * 86400);
    }
    deps.log(`review complete ${repo}#${pr} ${sha.slice(0, 7)} ms=${Date.now() - started}`);
  };
  let dir: string | undefined;
  try {
    await guard();
    if (policy) {
      const raw = await readState(pending);
      if (raw === "done") return "reviewed";
      if (raw) {
        const saved = JSON.parse(openState(pending, raw)) as Publication;
        await finish({ ...saved, inline: false });
        return "reviewed";
      }
    }
    deps.log(`review ${repo}#${pr} ${sha.slice(0, 7)} queuedMs=${started - (job.receivedAt ?? started)}`);
    dir = await deps.workspace();
    await host.clone({
      repo,
      sha,
      dir,
      token: "",
      pr,
      ...(baseSha && baseSha !== "unknown" ? { baseSha } : {}),
    });
    let config;
    try {
      config = parseReviewerYaml(await deps.readYaml(job, dir));
    } catch {
      await guard();
      await failCheck(
        deps.host,
        job,
        policy ? "neutral" : "failure",
        "Invalid .original-reviewer.yaml",
      );
      return "failed";
    }

    if (!config.autoReview.enabled && !job.fromCommand) return;
    if (job.draft && !config.autoReview.drafts) return;
    if (descriptionIgnoresAutoReview(job.description ?? "", deps.slug) && !job.fromCommand) {
      return;
    }
    if (job.paused && !job.fromCommand) {
      await guard();
      await deps.host.upsertIssueComment({ repo: job.repo, pr: job.pr, body: "paused" });
      return;
    }

    await guard();
    await host.setCheckRun({ repo, pr, sha, status: "in_progress" });

    const auth = await deps.originalAuthFor(job.installationId);
    await guard();
    switch (auth.kind) {
      case "missing-hosted":
        await deps.host.upsertIssueComment({
          repo: job.repo,
          pr: job.pr,
          body: "<!-- reviewer-notice -->\nConnect Original to enable reviews.",
        });
        await guard();
        await failCheck(deps.host, job, "neutral", "Original is not connected.");
        return "failed";
      case "missing-selfhost":
        deps.log("Original credential missing");
        await deps.host.upsertIssueComment({
          repo: job.repo,
          pr: job.pr,
          body: "<!-- reviewer-notice -->\nOriginal is not configured.",
        });
        await guard();
        await failCheck(deps.host, job, policy ? "neutral" : "failure", "Original is not configured.");
        return "failed";
      case "api-key":
      case "bearer":
        break;
      default: {
        const _never: never = auth;
        return _never;
      }
    }

    const bodies = await deps.listIssueBodies(job);
    const marker = bodies.map(parseMarker).find((m) => m !== undefined);
    const previousSize = Buffer.byteLength(JSON.stringify(marker?.kept ?? []));
    const resume = !job.full && previousSize < 50000 && marker?.conversationId;
    const previous = policy && resume && marker.baseSha === baseSha && marker.sha === await readState(history)
      ? marker.sha : undefined;
    const analysis = policy ? await reviewDiff(dir, baseSha, sha, config, previous) : undefined;
    const diff = analysis?.diff ?? filterDiff(await deps.getDiff(job, dir), config);
    const mode = resume && (!policy || analysis?.incremental) ? "follow-up" : "first";
    if (!diff.trim() && !job.fromCommand) {
      await guard();
      await failCheck(host, job, "neutral", `Nothing to review. Excluded files: ${analysis?.excluded ?? 0}`);
      return;
    }
    let graphOk = false;
    let graphJson: unknown = {};
    try {
      const cache = await deps.fetchGraph(dir, baseSha).catch(() => {
        deps.log("graph cache read failed");
        return { found: false };
      });
      deps.log(cache.found ? "graph cache hit" : "graph cache miss");
      graphOk = (await deps.runGraphifyUpdate(dir)).ok;
      if (graphOk) graphJson = await deps.readGraph(dir);
    } catch {
      deps.log("graph unavailable");
    }
    const changedPaths = [...diff.matchAll(/^diff --git a\/.+ b\/(.+)$/gm)]
      .flatMap((m) => (m[1] ? [m[1]] : []));
    const guidelines = [
      ...await deps.listGuidelines(job, dir),
      ...matchingPathInstructions(config, changedPaths),
    ];
    const assembleInput = {
      skill: deps.skill,
      diff,
      graphJson,
      guidelines,
      changedSymbols: symbolsFromDiff(diff, graphJson),
      budget: loadEnv().messageBudget,
      mode,
      previousFindings: mode === "follow-up" ? marker?.kept : undefined,
    } as const;
    const assembled = assembleContext(assembleInput);

    await guard();
    if (policy) await updateState(history, "pending", 30 * 86400);
    deps.log(
      `original ${auth.kind} ${job.repo}#${job.pr} mode=${mode} msgs=${String(assembled.messages.length)} bytes=${String(assembled.messages.reduce((n, m) => n + Buffer.byteLength(m), 0))}`,
    );
    const inference = Date.now();
    const result = await deps.original.review({
      guard,
      messages: assembled.messages,
      conversationId: mode === "follow-up" ? marker?.conversationId : undefined,
      auth,
      shrink: () => {
        assembled.omitted.push(...assembled.included);
        return assembleContext({
          ...assembleInput, budget: Math.floor(assembleInput.budget / 2), graphJson: {}, guidelines: [],
        }).messages;
      },
    });
    await guard();
    deps.log(`inference complete ms=${Date.now() - inference}`);
    const placed = placeFindings({ diff, review: result.review, requestChangesWorkflow: false });
    if (!graphOk) assembled.omitted.push("graph unavailable");
    if (assembled.omitted.length) {
      placed.summary += `\n\nContext omitted: ${assembled.omitted.join(", ")}.`;
      deps.log(`context omitted ${assembled.omitted.join(", ")}`);
    }
    if (analysis?.excluded) placed.summary += `\n\nExcluded files: ${analysis.excluded}.`;
    const graphPersisted = graphOk && await persistGraph(deps, dir, repo, baseSha);
    const data: Publication = {
      repo,
      pr,
      sha,
      baseSha,
      placed,
      conversationId: result.conversationId,
      graphPersisted,
      partial: Boolean(analysis?.partial),
      inline: !policy,
    };
    if (policy) await updateState(pending, seal(pending, JSON.stringify(data)), 86400);
    await finish(data);
    return "reviewed";
  } catch (err) {
    const state = await status();
    if (state === "off") return "stale";
    // Another PR may have landed on beta. Retry once with a fresh workspace under the same lease.
    if (typeof state === "object" && !updatedBase) {
      deps.log("beta advanced, retrying against the new base");
      if (dir) await deps.cleanup?.(dir);
      dir = undefined;
      return await runReview(lease, deps, state.changedBase);
    }
    if (state !== "current") {
      await host.setCheckRun({
        repo,
        pr,
        sha,
        existingOnly: true,
        status: "completed",
        conclusion: "neutral",
        output: { title: "original-reviewer", summary: "Superseded by another revision or PR state" },
      });
      return "stale";
    }
    const reason = err instanceof Error ? err.message : "";
    const known = /^(original (?:[0-9]{3}|timeout)|GitHub rejected review \([0-9]{3}\))$/;
    const safe = known.test(reason) || reason === "Pull request reference unavailable";
    const summary = safe ? reason : "Review failed. Check service logs.";
    if (!safe) {
      const kind = err instanceof Error ? err.name : "Unknown";
      const code = err && typeof err === "object" && "status" in err ? Number(err.status) : 0;
      deps.log(`review exception kind=${kind} status=${code}`);
    }
    deps.log(`review failure ${repo}#${pr} ${summary} ms=${Date.now() - started}`);
    const reconnect = summary === "original 401" && Boolean(process.env.ORIGINAL_CONNECT_AUTHORIZE_URL);
    let detail = summary;
    if (reconnect) {
      const uri = process.env.ORIGINAL_CONNECT_REDIRECT_URI;
      const origin = uri ? new URL(uri).origin : "";
      detail += `. [Reconnect Original](${origin}/connect/original?installation_id=${job.installationId})`;
    } else if (summary === "original 403") {
      detail += ". Verify agent permissions and account access.";
    }
    try {
      await guard();
      await host.upsertIssueComment({ repo, pr, body: `<!-- reviewer-notice -->\nReview failed: ${detail}` });
    } finally {
      await guard();
      await failCheck(host, job, policy || reconnect ? "neutral" : "failure", summary);
    }
    return "failed";
  } finally {
    if (dir) await deps.cleanup?.(dir);
  }
}
