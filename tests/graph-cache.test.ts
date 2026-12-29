import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { clearCredentials } from "../src/connect/store.ts";
import { graphCache } from "../src/graph/cache.ts";
import type { ReviewJob } from "../src/queue.ts";

it("reuses encrypted graphs only within one installation, repository, PR and base revision", async () => {
  const root = await mkdtemp(join(tmpdir(), "reviewer-cache-"));
  vi.stubEnv("REVIEWER_STORAGE_KEY", randomUUID());
  try {
    const job: ReviewJob = {
      kind: "review",
      installationId: 1,
      repo: "org/app",
      repositoryId: 11,
      pr: 1,
      sha: "head",
      baseSha: "base",
      defaultBranch: "main",
    };
    const graph = JSON.stringify({ nodes: [{ id: "local" }] });
    const file = join(root, "graphify-out", "graph.json");
    await mkdir(join(root, "graphify-out"));
    await writeFile(file, graph);
    await graphCache(job).save(root);
    await writeFile(file, "empty");
    for (const change of [
      { installationId: 2 }, { repo: "org/another" }, { repositoryId: 12 }, { pr: 2 }, { baseSha: "new-base" },
    ]) expect(await graphCache({ ...job, ...change }).restore(root)).toEqual({ found: false });
    expect(await graphCache(job, "retry-base").restore(root)).toEqual({ found: false });
    expect(await readFile(file, "utf8")).toBe("empty");
    expect(await graphCache({ ...job, sha: "next" }).restore(root)).toEqual({ found: true });
    expect(await readFile(file, "utf8")).toBe(graph);
  } finally {
    vi.unstubAllEnvs();
    clearCredentials();
    await rm(root, { recursive: true, force: true });
  }
});
