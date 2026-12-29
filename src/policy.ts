import { readState } from "./connect/store.ts";
import type { ReviewJob } from "./queue.ts";
import type { GitHost } from "./host.ts";

export type Policy = {
  installation: number;
  repositories: ReadonlyMap<string, number>;
  admin: string;
  concurrency: number;
};

const target = "beta";

function validId(id: unknown): id is number {
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0;
}

export function policyFromEnv(env = process.env): Policy | null {
  if (env.REVIEWER_ENABLED !== "true") return null;
  const admin = env.REVIEWER_ADMIN_SUB?.trim();
  const installation = env.REVIEWER_INSTALLATION ?? "";
  const concurrency = env.REVIEWER_CONCURRENCY ?? "2";
  if (!admin || !/^[1-9]\d*$/.test(installation) || !validId(Number(installation))
    || !/^[1-4]$/.test(concurrency)) return null;

  // Refuse ambiguous upgrades from the single-PR pilot. The target is never configurable.
  if (env.REVIEWER_HEAD || env.REVIEWER_REPOSITORY || env.REVIEWER_REPOSITORY_ID
    || (env.REVIEWER_BASE && env.REVIEWER_BASE !== target)) return null;

  const repositories = new Map<string, number>();
  const names = new Set<string>();
  const ids = new Set<number>();
  for (const pair of (env.REVIEWER_REPOSITORIES ?? "").split(",")) {
    const match = /^([\w-]+\/[\w.-]+):([1-9]\d*)$/.exec(pair.trim());
    const name = match?.[1];
    const id = Number(match?.[2]);
    if (!name || /\/\.{1,2}$/.test(name) || !validId(id) || ids.has(id) || names.has(name.toLowerCase())) return null;
    ids.add(id);
    names.add(name.toLowerCase());
    repositories.set(name, id);
  }
  return { installation: Number(installation), repositories, admin, concurrency: Number(concurrency) };
}

export async function active(policy: Policy): Promise<boolean> {
  return (await readState(`stop:${policy.installation}`)) === null;
}

type Pull = Awaited<ReturnType<GitHost["getPull"]>>;
type Ref = { sha?: string; ref?: string; repo?: { id?: number; full_name?: string } };
type RawPull = {
  number?: number;
  state?: string;
  draft?: boolean;
  head?: Ref;
  base?: Ref;
};

function matches(pull: Pull, id: number, sha: string): boolean {
  return pull.state === "open" && !pull.draft && !pull.forkRepo && pull.headId === id
    && pull.baseId === id && Boolean(pull.head) && pull.head !== target && pull.base === target
    && pull.sha === sha && Boolean(pull.baseSha);
}

export async function admit(
  p: Policy,
  body: Record<string, unknown>,
  resolve: (repo: string, pr: number) => Promise<Pull>,
): Promise<boolean> {
  const { installation, repository, pull_request: pr } = body as {
    installation?: { id?: number }; repository?: { id?: number; full_name?: string }; pull_request?: RawPull;
  };
  const repo = repository?.full_name;
  const id = repository?.id;
  if (installation?.id !== p.installation || !repo || !validId(id) || p.repositories.get(repo) !== id
    || !validId(pr?.number) || pr.state !== "open" || pr.draft !== false
    || pr.head?.repo?.id !== id || pr.base?.repo?.id !== id
    || pr.head.repo.full_name !== repo || pr.base.repo.full_name !== repo
    || !pr.head.ref || pr.head.ref === target || pr.base.ref !== target
    || !pr.head.sha || !pr.base.sha || !await active(p)) return false;
  const live = await resolve(repo, pr.number);
  return live.head === pr.head.ref && live.baseSha === pr.base.sha && matches(live, id, pr.head.sha);
}

type Status = "current" | "stale" | "off" | { changedBase: string };

export async function checkJob(p: Policy, job: ReviewJob, host: GitHost): Promise<Status> {
  const id = p.repositories.get(job.repo);
  if (!id || job.repositoryId !== id || job.installationId !== p.installation || !validId(job.pr)
    || job.fromCommand || job.forkRepo || job.draft || !await active(p)) return "off";
  const live = await host.getPull(job);
  if (!matches(live, id, job.sha)) return "stale";
  return live.baseSha === job.baseSha ? "current" : { changedBase: live.baseSha };
}
