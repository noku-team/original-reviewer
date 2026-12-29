import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { App } from "@octokit/app";
import type { GitHost } from "../host.ts";
import { isIgnoredPath, type ReviewerConfig } from "../config/yaml.ts";
import { parseMarker } from "../review/marker.ts";

const exec = promisify(execFile);

const gitEnv = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  GIT_TERMINAL_PROMPT: "0",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_LFS_SKIP_SMUDGE: "1",
};

export function gitHttpExtraHeader(token: string): string {
  const basic = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");
  return `AUTHORIZATION: basic ${basic}`;
}

export async function checkoutPull(opts: {
  url: string;
  dir: string;
  sha: string;
  baseSha?: string | undefined;
  token?: string | undefined;
  pr?: number | undefined;
}): Promise<void> {
  const header = opts.token ? gitHttpExtraHeader(opts.token) : undefined;
  const env = header ? {
    ...gitEnv, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.extraHeader", GIT_CONFIG_VALUE_0: header,
  } : gitEnv;
  await exec("git", ["clone", "--no-checkout", opts.url, opts.dir], { env, timeout: 90000 });

  if (opts.pr !== undefined) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const ref = `+refs/pull/${opts.pr}/head:refs/or-job/head`;
        await exec("git", ["-C", opts.dir, "fetch", "origin", ref], { env, timeout: 30000 });
        break;
      } catch {
        if (attempt === 2) throw new Error("Pull request reference unavailable");
        await new Promise<void>((done) => { setTimeout(done, 500 * (attempt + 1)); });
      }
    }
  } else {
    await exec("git", ["-C", opts.dir, "fetch", "origin", `+${opts.sha}:refs/or-job/head`], { env, timeout: 90000 });
  }
  if (opts.baseSha && opts.baseSha !== opts.sha) {
    await exec("git", ["-C", opts.dir, "fetch", "origin", `+${opts.baseSha}:refs/or-job/base`], { env, timeout: 90000 });
  }
  await exec("git", ["-C", opts.dir, "checkout", "--force", opts.sha], { env, timeout: 90000 });
}

export async function reviewDiff(
  dir: string,
  base: string,
  sha: string,
  config?: ReviewerConfig,
  previous?: string,
): Promise<{ diff: string; incremental: boolean; excluded: number; partial: boolean }> {
  const git = (...args: string[]) => exec("git", ["-C", dir, "--literal-pathspecs", ...args], {
    timeout: 30000, maxBuffer: 8 * 1024 * 1024,
  });
  let start = (await git("merge-base", base, sha)).stdout.trim();
  let incremental = false;
  if (previous && /^[a-f0-9]{40}$/.test(previous) && previous !== sha) {
    try {
      await git("merge-base", "--is-ancestor", previous, sha);
      start = previous;
      incremental = true;
    } catch { /* rewritten history, use the merge base */ }
  }
  const names = await git("diff", "--no-renames", "--name-only", "-z", start, sha);
  const files = names.stdout.split("\0").filter(Boolean);
  const parts: string[] = [];
  let excluded = 0;
  let partial = false;
  let remaining = 4000000;
  let inspected = 0;
  for (const path of files) {
    if (config && isIgnoredPath(path, config)) {
      excluded += 1;
      continue;
    }
    if (inspected >= 500 || !remaining) {
      partial = true;
      excluded += 1;
      continue;
    }
    inspected += 1;
    try {
      const file = (await git("diff", "--no-renames", "--no-ext-diff", start, sha, "--", path)).stdout;
      const bytes = Buffer.byteLength(file);
      if (bytes <= remaining && !/^Binary files /m.test(file)) {
        parts.push(file);
        remaining -= bytes;
        continue;
      }
    } catch (e) {
      if (!(e instanceof Error && "code" in e && e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")) throw e;
    }
    excluded += 1;
    partial = true;
  }
  return { diff: parts.join(""), incremental, excluded, partial };
}

export async function pullDiff(dir: string, baseSha: string, sha: string): Promise<string> {
  return (await reviewDiff(dir, baseSha, sha)).diff;
}

function splitRepo(repo: string): { owner: string; name: string } {
  const [owner, name] = repo.split("/");
  if (!owner || !name) throw new Error(`invalid repo ${repo}`);
  return { owner, name };
}

function httpStatus(err: unknown): number | undefined {
  if (typeof err !== "object" || err === null || !("status" in err)) return undefined;
  return typeof err.status === "number" ? err.status : undefined;
}

function httpBody(err: unknown): string {
  if (typeof err !== "object" || err === null || !("message" in err)) return "";
  return typeof err.message === "string" ? err.message : String(err.message);
}

export async function installationToken(repo: string): Promise<string> {
  const octokit = await installationOctokit(repo);
  const authed = await octokit.auth({ type: "installation" }) as { token?: string };
  return authed.token ?? "";
}

async function installationOctokit(repo: string) {
  const appId = process.env.GITHUB_APP_ID;
  const privateKey = process.env.GITHUB_PRIVATE_KEY?.replaceAll("\\n", "\n");
  if (!appId || !privateKey) throw new Error("Missing GitHub App credentials");
  const app = new App({ appId, privateKey });
  const { owner, name } = splitRepo(repo);
  const { data } = await app.octokit.request("GET /repos/{owner}/{repo}/installation", {
    owner,
    repo: name,
    request: { signal: AbortSignal.timeout(8000) },
  });
  if (process.env.REVIEWER_INSTALLATION && data.id !== Number(process.env.REVIEWER_INSTALLATION)) {
    throw new Error("Unexpected GitHub installation");
  }
  const client = await app.getInstallationOctokit(data.id);
  client.hook.before("request", (options) => {
    Object.assign(options, { request: { ...options.request, signal: AbortSignal.timeout(12000) } });
  });
  return client;
}

async function pages<T>(get: (page: number) => Promise<T[]>): Promise<T[]> {
  const values: T[] = [];
  for (let page = 1; ; page++) {
    const next = await get(page);
    values.push(...next);
    if (next.length < 100) return values;
  }
}

export function githubHost(): GitHost {
  const slug = process.env.GITHUB_APP_SLUG ?? "original-reviewer";
  const bot = `${slug}[bot]`;
  const sessions = new Map<string, { client: Awaited<ReturnType<typeof installationOctokit>>; until: number }>();
  async function session(repo: string) {
    const cached = sessions.get(repo);
    if (cached && cached.until > Date.now()) return cached.client;
    const client = await installationOctokit(repo);
    sessions.set(repo, { client, until: Date.now() + 60000 });
    return client;
  }
  return {
    clone: async (opts) => {
      const token = opts.token || await installationToken(opts.repo);
      await checkoutPull({
        url: `https://github.com/${opts.repo}.git`,
        dir: opts.dir,
        sha: opts.sha,
        ...(opts.baseSha ? { baseSha: opts.baseSha } : {}),
        ...(opts.pr !== undefined ? { pr: opts.pr } : {}),
        ...(token ? { token } : {}),
      });
    },
    getPull: async (opts) => {
      const octokit = await session(opts.repo);
      const { owner, name } = splitRepo(opts.repo);
      const { data } = await octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
        owner,
        repo: name,
        pull_number: opts.pr,
      });
      // GitHub can omit the source repository after deletion.
      const source = data.head.repo as typeof data.head.repo | null;
      const headRepo = source?.full_name;
      return {
        sha: data.head.sha,
        baseSha: data.base.sha,
        ...(headRepo && headRepo !== opts.repo ? { forkRepo: headRepo } : {}),
        state: data.state,
        headId: Number(source?.id),
        baseId: Number(data.base.repo.id),
        head: data.head.ref,
        base: data.base.ref,
        draft: data.draft !== false,
        description: data.body ?? "",
      };
    },
    createReview: async (opts) => {
      const octokit = await session(opts.repo);
      const { owner, name } = splitRepo(opts.repo);

      const { comments } = opts;
      try {
        const { status, data } = await octokit.request("POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews", {
          owner,
          repo: name,
          pull_number: opts.pr,
          commit_id: opts.commitId,
          body: opts.body,
          event: "COMMENT",
          ...(comments === undefined
            ? {}
            : {
              comments: comments.map((c) => ({
                path: c.path,
                line: c.line,
                side: c.side,
                body: c.body,
              })),
            }),
        });
        return { status, body: JSON.stringify(data) };
      } catch (err) {
        if (httpStatus(err) === 422) return { status: 422, body: httpBody(err) };
        throw err;
      }
    },
    createReviewComment: async (opts) => {
      const octokit = await session(opts.repo);
      const { owner, name } = splitRepo(opts.repo);
      try {
        const { status, data } = await octokit.request("POST /repos/{owner}/{repo}/pulls/{pull_number}/comments", {
          owner,
          repo: name,
          pull_number: opts.pr,
          commit_id: opts.commitId,
          path: opts.path,
          line: opts.line,
          side: opts.side,
          subject_type: "line",
          body: opts.body,
        });
        return { status, body: JSON.stringify(data) };
      } catch (err) {
        if (httpStatus(err) === 422) return { status: 422, body: httpBody(err) };
        throw err;
      }
    },
    upsertIssueComment: async (opts) => {
      const octokit = await session(opts.repo);
      const { owner, name } = splitRepo(opts.repo);
      const comments = await pages(async (page) => (await octokit.request("GET /repos/{owner}/{repo}/issues/{issue_number}/comments", {
        owner,
        repo: name,
        issue_number: opts.pr,
        per_page: 100,
        page,
      })).data);
      const marker = parseMarker(opts.body) !== undefined;
      const existing = comments.find((c) => c.user?.login === bot && (marker
        ? parseMarker(c.body ?? "") !== undefined
        : c.body?.startsWith("<!-- reviewer-notice -->") && opts.body.startsWith("<!-- reviewer-notice -->")));
      if (existing) {
        await octokit.request("PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}", {
          owner,
          repo: name,
          comment_id: existing.id,
          body: opts.body,
        });
        return;
      }
      await octokit.request("POST /repos/{owner}/{repo}/issues/{issue_number}/comments", {
        owner,
        repo: name,
        issue_number: opts.pr,
        body: opts.body,
      });
    },
    listIssueComments: async (opts) => {
      const octokit = await session(opts.repo);
      const { owner, name } = splitRepo(opts.repo);
      const comments = await pages(async (page) => (await octokit.request("GET /repos/{owner}/{repo}/issues/{issue_number}/comments", {
        owner,
        repo: name,
        issue_number: opts.pr,
        per_page: 100,
        page,
      })).data);
      return comments.filter((c) => c.user?.login === bot).map((c) => c.body ?? "");
    },
    published: async (repo, pr, sha) => {
      const octokit = await session(repo);
      const { owner, name } = splitRepo(repo);
      const args = { owner, repo: name, pull_number: pr, per_page: 100 };
      const [reviews, comments] = await Promise.all([
        pages(async (page) => (await octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews", { ...args, page })).data),
        pages(async (page) => (await octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}/comments", { ...args, page })).data),
      ]);
      const review = reviews.some((r) => r.user?.login === bot && r.commit_id === sha
        && r.body.includes(`<!-- reviewer-result:${pr}:${sha} -->`));
      const threads = new Set(comments.filter((c) => c.user?.login === bot && c.original_commit_id === sha)
        .map((c) => c.body.split("\n")[0] ?? ""));
      return { review, threads };
    },
    setCheckRun: async (opts) => {
      const octokit = await session(opts.repo);
      const { owner, name } = splitRepo(opts.repo);
      const id = `reviewer-v2:${opts.pr ?? 0}:${opts.sha}`;
      const runs = await pages(async (page) => (await octokit.request("GET /repos/{owner}/{repo}/commits/{ref}/check-runs", {
        owner, repo: name, ref: opts.sha, check_name: "original-reviewer", filter: "all", per_page: 100, page,
      })).data.check_runs);
      const run = runs.find((r) => r.external_id === id && r.app?.id === Number(process.env.GITHUB_APP_ID));
      const payload = {
        owner,
        repo: name,
        name: "original-reviewer",
        status: opts.status,
        ...(opts.conclusion && { conclusion: opts.conclusion }),
        ...(opts.output && { output: { ...opts.output, summary: opts.output.summary.slice(0, 60000) } }),
      };
      if (run) {
        if (run.status === "completed") {
          const same = run.conclusion === opts.conclusion
            && (!payload.output || run.output.summary === payload.output.summary);
          if (opts.existingOnly || opts.status === "in_progress" || same) return;
        }
        await octokit.request("PATCH /repos/{owner}/{repo}/check-runs/{check_run_id}", {
          ...payload, check_run_id: run.id,
        });
      } else if (!opts.existingOnly) {
        await octokit.request("POST /repos/{owner}/{repo}/check-runs", {
          ...payload, head_sha: opts.sha, external_id: id,
        });
      }
    },
  };
}
