import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { openState, readState, seal, updateState } from "../connect/store.ts";
import type { ReviewJob } from "../queue.ts";

const ttl = 86400;
const limit = 12 * 1024 * 1024;

export function graphCache(job: ReviewJob, baseSha = job.baseSha) {
  const name = `graph:${job.installationId}:${job.repositoryId ?? "-"}:${job.repo}:${job.pr}:${baseSha}`;
  async function graphFile(dir: string): Promise<string> {
    const folder = join(dir, "graphify-out");
    await mkdir(folder, { recursive: true });
    if (!(await lstat(folder)).isDirectory()) throw new Error("Invalid graph folder");
    const file = join(folder, "graph.json");
    const stat = await lstat(file).catch(() => undefined);
    if (stat && (!stat.isFile() || stat.size > limit)) throw new Error("Invalid graph file");
    return file;
  }
  return {
    async restore(dir: string): Promise<{ found: boolean }> {
      const key = await readState(name);
      if (!key?.startsWith(`${name}:`)) return { found: false };
      const raw = await readState(key);
      if (!raw) return { found: false };
      const graph = openState(key, raw);
      JSON.parse(graph);
      await writeFile(await graphFile(dir), graph);
      return { found: true };
    },
    async save(dir: string): Promise<void> {
      const raw = await readFile(await graphFile(dir), "utf8");
      const graph = JSON.parse(raw) as { nodes?: unknown[] };
      if (!Array.isArray(graph.nodes)) throw new Error("Invalid graph");
      const key = `${name}:${job.sha}`;
      const sealed = seal(key, raw);
      await updateState(key, sealed, ttl);
      if (await readState(key) !== sealed) throw new Error("Graph write not confirmed");
      await updateState(name, key, ttl);
    },
  };
}
