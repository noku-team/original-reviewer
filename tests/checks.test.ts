import { afterEach, expect, it, vi } from "vitest";
import { githubHost } from "../src/github/host.ts";

const request = vi.hoisted(() => vi.fn());
const before = vi.hoisted(() => vi.fn());
vi.mock("@octokit/app", () => ({
  App: class {
    octokit = { request: async () => ({ data: { id: 11 } }) };

    client = { request, hook: { before } };

    async getInstallationOctokit() {
      return this.client;
    }
  },
}));

afterEach(() => {
  vi.unstubAllEnvs();
  request.mockReset();
  before.mockReset();
});

it("provides a fresh abort signal to Octokit for every network request", async () => {
  vi.stubEnv("GITHUB_APP_ID", "45");
  vi.stubEnv("GITHUB_PRIVATE_KEY", "fixture");
  vi.stubEnv("REVIEWER_INSTALLATION", "11");
  request.mockResolvedValueOnce({ data: { check_runs: [] } });
  await githubHost().setCheckRun({
    repo: "org/test", pr: 7, sha: "abc", existingOnly: true, status: "completed", conclusion: "neutral",
  });
  const hook = before.mock.calls[0]?.[1] as (opts: object) => void;
  const a = { request: { signal: undefined } };
  const b = { request: { signal: undefined } };
  hook(a);
  hook(b);
  expect(a.request.signal).toBeInstanceOf(AbortSignal);
  expect(a.request.signal).not.toBe(b.request.signal);
});

it("does not complete the same check twice following a lost PATCH response", async () => {
  vi.stubEnv("GITHUB_APP_ID", "45");
  vi.stubEnv("GITHUB_PRIVATE_KEY", "fixture");
  vi.stubEnv("REVIEWER_INSTALLATION", "11");
  const own = {
    id: 52, external_id: "reviewer-v2:7:abc", app: { id: 45 }, status: "completed", conclusion: "success",
  };
  request.mockResolvedValueOnce({ data: { check_runs: [own] } });
  await githubHost().setCheckRun({ repo: "org/test", pr: 7, sha: "abc", status: "completed", conclusion: "success" });
  expect(request).toHaveBeenCalledOnce();
});

it("finds the existing check by PR, SHA and App after restart, then patches its id", async () => {
  vi.stubEnv("GITHUB_APP_ID", "45");
  vi.stubEnv("GITHUB_PRIVATE_KEY", "fixture");
  vi.stubEnv("REVIEWER_INSTALLATION", "11");
  const opts = { repo: "org/test", pr: 7, sha: "abc" };
  const id = "reviewer-v2:7:abc";
  const foreign = { id: 50, external_id: id, app: { id: 99 } };
  const unrelated = { id: 51, external_id: "reviewer-v2:6:abc", app: { id: 45 } };
  const own = { id: 52, external_id: id, app: { id: 45 }, status: "in_progress" };
  request.mockResolvedValueOnce({ data: { check_runs: [foreign, unrelated] } })
    .mockResolvedValueOnce({ data: own })
    .mockResolvedValueOnce({ data: { check_runs: [foreign, unrelated, own] } })
    .mockResolvedValueOnce({ data: {} });
  await githubHost().setCheckRun({ ...opts, status: "in_progress" });
  await githubHost().setCheckRun({ ...opts, status: "completed", conclusion: "success" });
  expect(request).toHaveBeenNthCalledWith(
    2,
    "POST /repos/{owner}/{repo}/check-runs",
    expect.objectContaining({ external_id: id, head_sha: "abc" }),
  );
  expect(request).toHaveBeenNthCalledWith(
    4,
    "PATCH /repos/{owner}/{repo}/check-runs/{check_run_id}",
    expect.objectContaining({ check_run_id: 52, conclusion: "success" }),
  );
  expect(request).toHaveBeenCalledTimes(4);
});

it("never opens a check when cancelling superseded work without an existing check", async () => {
  vi.stubEnv("GITHUB_APP_ID", "45");
  vi.stubEnv("GITHUB_PRIVATE_KEY", "fixture");
  vi.stubEnv("REVIEWER_INSTALLATION", "11");
  request.mockResolvedValueOnce({ data: { check_runs: [] } });
  await githubHost().setCheckRun({
    repo: "org/test", pr: 8, sha: "old", existingOnly: true, status: "completed", conclusion: "neutral",
  });
  expect(request).toHaveBeenCalledOnce();
});

it("updates the app's notice without overwriting an unrelated author's marker", async () => {
  vi.stubEnv("GITHUB_APP_ID", "45");
  vi.stubEnv("GITHUB_PRIVATE_KEY", "fixture");
  vi.stubEnv("REVIEWER_INSTALLATION", "11");
  vi.stubEnv("GITHUB_APP_SLUG", "reviewer");
  const body = "<!-- reviewer-notice -->\nFailed";
  request.mockResolvedValueOnce({ data: [
    { id: 900, user: { login: "other" }, body },
    { id: 901, user: { login: "reviewer[bot]" }, body },
  ] }).mockResolvedValueOnce({ data: {} });
  await githubHost().upsertIssueComment({ repo: "org/test", pr: 7, body });
  expect(request).toHaveBeenLastCalledWith(
    "PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}",
    expect.objectContaining({ comment_id: 901 }),
  );
});

it("treats a PR with a deleted source repository as ineligible", async () => {
  vi.stubEnv("GITHUB_APP_ID", "45");
  vi.stubEnv("GITHUB_PRIVATE_KEY", "fixture");
  vi.stubEnv("REVIEWER_INSTALLATION", "11");
  request.mockResolvedValueOnce({
    data: {
      head: { repo: null, ref: "removed", sha: "abc" },
      base: { repo: { id: 22 }, ref: "beta", sha: "def" },
      state: "open",
      draft: false,
    },
  });
  const pr = await githubHost().getPull({ repo: "org/test", pr: 7 });
  expect(pr.headId).not.toEqual(pr.baseId);
});
