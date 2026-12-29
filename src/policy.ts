import { readState, updateState } from "./connect/store.ts";
import type { ReviewJob } from "./queue.ts";
import type { GitHost } from "./host.ts";

export type Policy = {
  installation: number;
  repository: number;
  repo: string;
  head: string;
  base: string;
  admin: string;
  inline: boolean;
};

export function policyFromEnv(env = process.env): Policy | null {
  if (env.REVIEWER_ENABLED !== "true") return null;
  const installation = Number(env.REVIEWER_INSTALLATION);
  const repository = Number(env.REVIEWER_REPOSITORY_ID);
  const repo = env.REVIEWER_REPOSITORY;
  const admin = env.REVIEWER_ADMIN_SUB;
  const head = env.REVIEWER_HEAD;
  const base = env.REVIEWER_BASE;
  if (!Number.isSafeInteger(installation) || installation < 1 || !Number.isSafeInteger(repository) || repository < 1
      || !repo || !/^[\w.-]+\/[\w.-]+$/.test(repo) || !admin?.trim() || !head || !base || head === base
      || ![head, base].every((v) => /^[\w./-]+$/.test(v) && !v.includes(".."))) return null;
  return { installation, repository, repo, admin, head, base, inline: env.REVIEWER_INLINE === "true" };
}

export async function active(policy: Policy): Promise<boolean> {
  return (await readState(`stop:${policy.installation}`)) === null;
}

type Pull = Awaited<ReturnType<GitHost["getPull"]>>;
type RawPull = {
  number?: number;
  state?: string;
  draft?: boolean;
  head?: { sha?: string; ref?: string; repo?: { id?: number } };
  base?: { sha?: string; ref?: string; repo?: { id?: number } };
};

function pin(p: Policy): string {
  return `pin:${p.installation}:${p.repository}:${p.head}:${p.base}`;
}

function allowed(p: Policy, pull: Pull): boolean {
  return pull.state === "open" && !pull.draft && !pull.forkRepo && pull.headId === p.repository
    && pull.baseId === p.repository && pull.head === p.head && pull.base === p.base;
}

export async function admit(
  p: Policy,
  body: Record<string, unknown>,
  resolve: (repo: string, pr: number) => Promise<Pull>,
): Promise<boolean> {
  const { installation, repository, pull_request: pr } = body as {
    installation?: { id?: number }; repository?: { id?: number; full_name?: string }; pull_request?: RawPull;
  };
  if (installation?.id !== p.installation || repository?.id !== p.repository || repository.full_name !== p.repo
    || !pr?.number || !Number.isSafeInteger(pr.number) || pr.number < 1 || pr.state !== "open" || pr.draft !== false
    || pr.head?.repo?.id !== p.repository || pr.base?.repo?.id !== p.repository
    || pr.head.ref !== p.head || pr.base.ref !== p.base || !await active(p)) return false;
  const n = String(pr.number);
  const saved = await readState(pin(p));
  if (saved !== n && (saved || body.action !== "opened")) return false;
  const live = await resolve(p.repo, pr.number);
  if (!allowed(p, live) || live.sha !== pr.head.sha || live.baseSha !== pr.base.sha) return false;
  if (!saved) await updateState(pin(p), n, 30 * 86400, null);
  return (await readState(pin(p))) === n;
}

export async function checkJob(p: Policy, job: ReviewJob, host: GitHost): Promise<"current" | "stale" | "off"> {
  if (job.repo !== p.repo || job.installationId !== p.installation || job.fromCommand || job.forkRepo || job.draft
    || (await readState(pin(p))) !== String(job.pr) || !await active(p)) return "off";
  const live = await host.getPull(job);
  if (!allowed(p, live) || live.sha !== job.sha || live.baseSha !== job.baseSha) return "stale";
  return "current";
}
