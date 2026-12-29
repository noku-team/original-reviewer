import { createHash } from "node:crypto";
import { formatMarker } from "./marker.ts";
import type { GitHost } from "../host.ts";
import type { Placed } from "./place.ts";

export type Publication = {
  repo: string;
  pr: number;
  sha: string;
  baseSha?: string;
  placed: Placed;
  conversationId?: string | undefined;
  graphPersisted: boolean;
  inline?: boolean;
  partial?: boolean;
};

function ensurePublished(status: number): void {
  if (status < 200 || status >= 300) throw new Error(`GitHub rejected review (${status})`);
}

export async function publishReview(opts: Publication & {
  host: GitHost;
  guard?: () => Promise<void>;
}): Promise<{ check: "success" | "neutral"; accepted: number; fallback: number }> {
  const { host, repo, pr, sha, guard, placed } = opts;
  const previous = await host.published?.(repo, pr, sha);
  const fallback = [...(placed.unplaced ?? [])];
  let accepted = 0;
  const seen = new Set<string>();
  for (const comment of placed.comments) {
    const key = createHash("sha256").update(JSON.stringify(comment)).digest("hex");
    if (seen.has(key)) continue;
    seen.add(key);
    const tag = `<!-- reviewer-thread:${pr}:${sha}:${key} -->`;
    let posted = previous?.threads.has(tag) ?? false;
    if (!posted && opts.inline !== false && !previous?.review) {
      await guard?.();
      const body = previous ? `${tag}\n${comment.body}` : comment.body;
      const response = await host.createReviewComment({ repo, pr, commitId: sha, ...comment, body });
      if (response.status !== 422) {
        ensurePublished(response.status);
        posted = true;
      }
    }
    if (posted) accepted += 1;
    else {
      const file = comment.path.split("/").map(encodeURIComponent).join("/");
      const ref = comment.side === "LEFT" ? opts.baseSha ?? sha : sha;
      const href = `https://github.com/${repo}/blob/${ref}/${file}#L${comment.line}`;
      fallback.push(`[${comment.path}:${comment.line}](${href}) — ${comment.body}`);
    }
  }
  const summary = [
    placed.summary.replace(/\n\nActionable comments posted: \d+(?=\n\n|$)/, ""),
    ...fallback, `Actionable comments posted: ${accepted}`,
    opts.graphPersisted ? "" : "Graph was not persisted.",
    opts.partial ? "Partial coverage. See excluded files above." : "",
  ].filter(Boolean).join("\n\n");
  if (!previous?.review) {
    await guard?.();
    const res = await host.createReview({
      repo,
      pr,
      commitId: sha,
      event: "COMMENT",
      body: `<!-- reviewer-result:${pr}:${sha} -->\n${summary}`,
    });
    ensurePublished(res.status);
  }
  await guard?.();
  const kept = Buffer.byteLength(JSON.stringify(placed.kept)) < 50000 ? placed.kept : [];
  await host.upsertIssueComment({
    repo,
    pr,
    body: formatMarker({
      conversationId: opts.conversationId,
      sha,
      baseSha: opts.baseSha,
      summary: `Reviewed ${sha.slice(0, 7)}. Inline comments: ${accepted}.`,
      kept,
    }),
  });
  const check = opts.partial ? "neutral" : "success";
  await guard?.();
  await host.setCheckRun({
    repo,
    pr,
    sha,
    status: "completed",
    conclusion: check,
    output: { title: "original-reviewer", summary },
  });
  return { check, accepted, fallback: fallback.length };
}
