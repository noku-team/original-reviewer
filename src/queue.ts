import { randomUUID } from "node:crypto";
import Redis from "ioredis";

export type ReviewJob = {
  kind: "review";
  receivedAt?: number;
  installationId: number;
  repo: string;
  forkRepo?: string;
  pr: number;
  sha: string;
  baseSha: string;
  defaultBranch: string;
  fromCommand?: boolean;
  full?: boolean;
  paused?: boolean;
  draft?: boolean;
  description?: string;
};

export type IndexJob = {
  kind: "index";
  installationId: number;
  repo: string;
  sha: string;
};

export type Job = ReviewJob | IndexJob;
export type JobOutcome = "reviewed" | "stale" | "failed" | undefined;

export type JobQueue = {
  ack?(job: Job, outcome?: JobOutcome): Promise<void>;
  heartbeat?(job: Job): Promise<boolean>;
  enqueue(job: Job): Promise<void>;
  take(): Promise<Job | undefined>;
  cancelReview(repo: string, pr: number, exceptSha: string): Promise<number>;
  isCurrentReview(repo: string, pr: number, sha: string): Promise<boolean>;
};

function reviewKey(repo: string, pr: number): string {
  return `${repo}#${pr}`;
}

function isSupersededReview(job: Job, repo: string, pr: number, exceptSha: string): boolean {
  return job.kind === "review" && job.repo === repo && job.pr === pr && job.sha !== exceptSha;
}

export function memoryQueue(): JobQueue {
  const jobs: Job[] = [];
  const currentSha = new Map<string, string>();
  return {
    enqueue(job) {
      if (!jobs.some((item) => identity(item) === identity(job))) jobs.push(job);
      if (job.kind === "review") currentSha.set(reviewKey(job.repo, job.pr), job.sha);
      return Promise.resolve();
    },
    take() {
      return Promise.resolve(jobs.shift());
    },
    cancelReview(repo, pr, exceptSha) {
      currentSha.set(reviewKey(repo, pr), exceptSha);
      const before = jobs.length;
      for (let i = jobs.length - 1; i >= 0; i--) {
        const job = jobs[i];
        if (job && isSupersededReview(job, repo, pr, exceptSha)) jobs.splice(i, 1);
      }
      return Promise.resolve(before - jobs.length);
    },
    isCurrentReview(repo, pr, sha) {
      const current = currentSha.get(reviewKey(repo, pr));
      return Promise.resolve(current === undefined || current === sha);
    },
  };
}

function parseJob(raw: string): Job {
  const value: unknown = JSON.parse(raw);
  if (typeof value !== "object" || value === null || !("kind" in value)) {
    throw new Error("invalid job json");
  }
  const { kind } = (value);
  if (kind !== "review" && kind !== "index") throw new Error("invalid job kind");
  return value as Job;
}

function identity(job: Job): string {
  return [job.kind, job.installationId, job.repo, job.kind === "review" ? job.pr : "-", job.sha].join(":");
}

// One lease for the single serial worker. A crash leaves the job at the front
// until another worker can claim it. Every mutation checks the owner's nonce.
export function redisQueue(url: string, scope = "live"): JobQueue {
  const redis = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 1 });
  const ns = `original-reviewer:v2:{queue}:${scope}:`;
  const list = `${ns}ready`;
  const data = `${ns}jobs`;
  const lease = `${ns}lease`;
  const nonce = new WeakMap<Job, string>();
  const current = (repo: string, pr: number) => ns + reviewKey(repo, pr);
  return {
    async enqueue(job) {
      const key = identity(job);
      const script = `
        if redis.call('EXISTS', KEYS[3]) == 1 then return 0 end
        if redis.call('HSETNX', KEYS[1], ARGV[1], ARGV[2]) == 1 then
          redis.call('RPUSH',KEYS[2],ARGV[1])
        end
        if ARGV[3] ~= '' then redis.call('SET',KEYS[4],ARGV[3],'EX',2592000) end
        return 1`;
      const shaKey = job.kind === "review" ? current(job.repo, job.pr) : `${ns}index`;
      await redis.eval(
        script,
        4,
        data,
        list,
        `${ns}done:${key}`,
        shaKey,
        key,
        JSON.stringify(job),
        job.kind === "review" ? job.sha : "",
      );
    },
    async take() {
      const token = randomUUID();
      const raw = await redis.eval(`
        local id = redis.call('LINDEX',KEYS[1],0)
        if not id or not redis.call('SET',KEYS[3],ARGV[1],'NX','EX',60) then return nil end
        return redis.call('HGET',KEYS[2],id)`, 3, list, data, lease, token);
      if (typeof raw !== "string") return undefined;
      const job = parseJob(raw);
      nonce.set(job, token);
      return job;
    },
    async heartbeat(job) {
      return (await redis.eval(`
        if redis.call('GET',KEYS[1]) ~= ARGV[1] then return 0 end
        return redis.call('EXPIRE',KEYS[1],60)`, 1, lease, nonce.get(job) ?? "")) === 1;
    },
    async ack(job, outcome) {
      const key = identity(job);
      await redis.eval(`
        if redis.call('GET',KEYS[1]) ~= ARGV[1] then return 0 end
        redis.call('LPOP',KEYS[2])
        redis.call('HDEL',KEYS[3],ARGV[2])
        if ARGV[3] ~= 'stale' then redis.call('SET',KEYS[4],'1','EX',2592000) end
        return redis.call('DEL',KEYS[1])`, 4, lease, list, data, `${ns}done:${key}`, nonce.get(job) ?? "", key, outcome ?? "");
    },
    async cancelReview(repo, pr, exceptSha) {
      let dropped = 0;
      const entries = await redis.hgetall(data);
      for (const [id, raw] of Object.entries(entries)) {
        if (!isSupersededReview(parseJob(raw), repo, pr, exceptSha)) continue;
        const removed = await redis.eval(`
          if redis.call('GET',KEYS[3]) and redis.call('LINDEX',KEYS[1],0)==ARGV[1] then return 0 end
          redis.call('LREM',KEYS[1],1,ARGV[1])
          return redis.call('HDEL',KEYS[2],ARGV[1])`, 3, list, data, lease, id);
        dropped += Number(removed);
      }
      return dropped;
    },
    async isCurrentReview(repo, pr, sha) {
      const value = await redis.get(current(repo, pr));
      return value === null || value === sha;
    },
  };
}
