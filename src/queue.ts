import { randomUUID } from "node:crypto";
import Redis from "ioredis";

export type ReviewJob = {
  kind: "review";
  receivedAt?: number;
  installationId: number;
  repositoryId?: number;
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
  const running = new Map<string, Job>();
  const done = new Set<string>();
  return {
    enqueue(job) {
      const key = identity(job);
      if (done.has(key) || jobs.some((item) => identity(item) === key)) return Promise.resolve();
      jobs.push({ ...job });
      if (job.kind === "review") currentSha.set(reviewKey(job.repo, job.pr), job.sha);
      return Promise.resolve();
    },
    take() {
      const job = jobs.find((item) => !running.has(group(item)));
      if (job) running.set(group(job), job);
      return Promise.resolve(job);
    },
    ack(job, outcome) {
      if (running.get(group(job)) === job) {
        running.delete(group(job));
        jobs.splice(jobs.indexOf(job), 1);
        if (outcome !== "stale") done.add(identity(job));
      }
      return Promise.resolve();
    },
    cancelReview(repo, pr, exceptSha) {
      currentSha.set(reviewKey(repo, pr), exceptSha);
      const before = jobs.length;
      for (let i = jobs.length - 1; i >= 0; i--) {
        const job = jobs[i];
        if (job && running.get(group(job)) !== job && isSupersededReview(job, repo, pr, exceptSha)) jobs.splice(i, 1);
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

function group(job: Job): string {
  return job.kind === "review" ? reviewKey(job.repo, job.pr) : `index:${job.repo}`;
}

function identity(job: Job): string {
  const repositoryId = job.kind === "review" ? job.repositoryId : undefined;
  return [job.kind, job.installationId, repositoryId, group(job), job.sha].join(":");
}

// One scope per installation. The sorted set contains one entry per PR, scored
// by its ready time or lease deadline. The head remains available for crash
// recovery. Only that PR's backlog waits while its head is being processed.
const clock = `
  local t = redis.call('TIME')
  local now = t[1] * 1000 + math.floor(t[2] / 1000)`;
const verifyOwner = `${clock}
  local deadline = redis.call('ZSCORE', KEYS[1], ARGV[1])
  if not deadline or tonumber(deadline) <= now
    or redis.call('HGET', KEYS[2], ARGV[1]) ~= ARGV[2] then return 0 end`;

export function redisQueue(url: string, scope = "live"): JobQueue {
  const redis = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 1 });
  const ns = `original-reviewer:v2:{queue}:${scope}:`;
  const due = `${ns}due`;
  const owners = `${ns}owners`;
  const heads = `${ns}heads`;
  const data = `${ns}jobs`;
  const pending = (id: string) => `${ns}pending:${id}`;
  const nonce = new WeakMap<Job, string>();
  const current = (repo: string, pr: number) => ns + reviewKey(repo, pr);
  return {
    async enqueue(job) {
      const key = identity(job);
      const id = group(job);
      const shaKey = job.kind === "review" ? current(job.repo, job.pr) : `${ns}index`;
      await redis.eval(
        `${clock}
        if redis.call('EXISTS', KEYS[5]) == 1
          or redis.call('HSETNX', KEYS[3], ARGV[2], ARGV[3]) == 0 then return 0 end
        if redis.call('HSETNX', KEYS[2], ARGV[1], ARGV[2]) == 1 then
          redis.call('ZADD', KEYS[1], now, ARGV[1])
        else
          redis.call('RPUSH', KEYS[4], ARGV[2])
        end
        if ARGV[4] ~= '' then redis.call('SET', KEYS[6], ARGV[4], 'EX', 2592000) end
        return 1`,
        6,
        due,
        heads,
        data,
        pending(id),
        `${ns}done:${key}`,
        shaKey,
        id,
        key,
        JSON.stringify(job),
        job.kind === "review" ? job.sha : "",
      );
    },
    async take() {
      const token = randomUUID();
      const raw = await redis.eval(`${clock}
        local id = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', now, 'LIMIT', 0, 1)[1]
        if not id then return nil end
        local key = redis.call('HGET', KEYS[3], id)
        redis.call('HSET', KEYS[2], id, ARGV[1])
        redis.call('ZADD', KEYS[1], now + 60000, id)
        return redis.call('HGET', KEYS[4], key)`, 4, due, owners, heads, data, token);
      if (typeof raw !== "string") return undefined;
      const job = parseJob(raw);
      nonce.set(job, token);
      return job;
    },
    async heartbeat(job) {
      return (await redis.eval(`${verifyOwner}
        redis.call('ZADD', KEYS[1], now + 60000, ARGV[1])
        return 1`, 2, due, owners, group(job), nonce.get(job) ?? "")) === 1;
    },
    async ack(job, outcome) {
      const key = identity(job);
      const id = group(job);
      await redis.eval(
        `${verifyOwner}
        if redis.call('HGET', KEYS[3], ARGV[1]) ~= ARGV[3] then return 0 end
        redis.call('HDEL', KEYS[2], ARGV[1])
        redis.call('HDEL', KEYS[4], ARGV[3])
        if ARGV[4] ~= 'stale' then redis.call('SET', KEYS[6], '1', 'EX', 2592000) end
        local nextKey = redis.call('LPOP', KEYS[5])
        if nextKey then
          redis.call('HSET', KEYS[3], ARGV[1], nextKey)
          redis.call('ZADD', KEYS[1], now, ARGV[1])
        else
          redis.call('HDEL', KEYS[3], ARGV[1])
          redis.call('ZREM', KEYS[1], ARGV[1])
        end
        return 1`,
        6,
        due,
        owners,
        heads,
        data,
        pending(id),
        `${ns}done:${key}`,
        id,
        nonce.get(job) ?? "",
        key,
        outcome ?? "",
      );
    },
    async cancelReview(repo, pr, exceptSha) {
      const id = reviewKey(repo, pr);
      const removed = await redis.eval(`
        redis.call('SET', KEYS[6], ARGV[2], 'EX', 2592000)
        local head = redis.call('HGET', KEYS[3], ARGV[1])
        if not head then return 0 end
        local dropped = 0
        local function keep(key)
          local raw = redis.call('HGET', KEYS[4], key)
          if cjson.decode(raw).sha == ARGV[2] then return true end
          dropped = dropped + redis.call('HDEL', KEYS[4], key)
          return false
        end
        for i = 1, redis.call('LLEN', KEYS[5]) do
          local key = redis.call('LPOP', KEYS[5])
          if keep(key) then redis.call('RPUSH', KEYS[5], key) end
        end
        if redis.call('HEXISTS', KEYS[2], ARGV[1]) == 0 and not keep(head) then
          local nextKey = redis.call('LPOP', KEYS[5])
          if nextKey then
            redis.call('HSET', KEYS[3], ARGV[1], nextKey)
          else
            redis.call('HDEL', KEYS[3], ARGV[1])
            redis.call('ZREM', KEYS[1], ARGV[1])
          end
        end
        return dropped`, 6, due, owners, heads, data, pending(id), current(repo, pr), id, exceptSha);
      return Number(removed);
    },
    async isCurrentReview(repo, pr, sha) {
      const value = await redis.get(current(repo, pr));
      return value === null || value === sha;
    },
  };
}
