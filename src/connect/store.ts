import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import Redis from "ioredis";

export const prefix = "original-reviewer:v2:";
const local = new Map<string, { value: string; until: number }>();
let redis: Redis | undefined;
export type PkceRecord = { installationId: number; verifier: string };
export type Credential = {
  token: string;
  refresh: string;
  expires: number;
  refreshExpires: number;
  subject: string;
};

export async function initCredentialStore(url?: string): Promise<boolean> {
  redis?.disconnect();
  redis = undefined;
  if (!url) return false;
  const client = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 1, connectTimeout: 2000 });
  client.on("error", () => { console.error("Credential store unavailable"); });
  try {
    await client.ping();
    redis = client;
    return true;
  } catch {
    client.disconnect();
    return false;
  }
}

export function clearCredentials(): void {
  local.clear();
}

export async function readState(name: string): Promise<string | null> {
  if (redis) return redis.get(prefix + name);
  const rec = local.get(name);
  return rec && rec.until > Date.now() ? rec.value : null;
}

// A rotating token may be consumed only once, including across worker crashes.
export async function updateState(
  name: string,
  value: string,
  ttl: number,
  expected?: string | null,
): Promise<boolean> {
  if (redis) {
    const script = `
      local old = redis.call('GET',KEYS[1])
      if ARGV[1]=='match' and old~=ARGV[2] then return 0 end
      if ARGV[1]=='absent' and old then return 0 end
      redis.call('SET',KEYS[1],ARGV[3],'EX',ARGV[4])
      return 1`;
    let mode = "any";
    if (expected !== undefined) mode = expected === null ? "absent" : "match";
    return (await redis.eval(script, 1, prefix + name, mode, expected ?? "", value, ttl)) === 1;
  }
  const rec = local.get(name);
  const current = rec && rec.until > Date.now() ? rec.value : null;
  if (expected !== undefined && expected !== current) return false;
  local.set(name, { value, until: Date.now() + ttl * 1000 });
  return true;
}

function secretKey(name: string): Buffer {
  const key = process.env.REVIEWER_STORAGE_KEY ?? process.env.GITHUB_PRIVATE_KEY;
  if (!key) throw new Error("Missing storage key");
  return Buffer.from(hkdfSync("sha256", key, prefix, name, 32));
}

export function seal(name: string, data: string): string {
  if (!redis && !process.env.REVIEWER_STORAGE_KEY) return data;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", secretKey(name), iv);
  const contents = Buffer.concat([cipher.update(data, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), contents]).toString("base64");
}

export function openState(name: string, value: string): string {
  if (!redis && !process.env.REVIEWER_STORAGE_KEY) return value;
  const raw = Buffer.from(value, "base64");
  const cipher = createDecipheriv("aes-256-gcm", secretKey(name), raw.subarray(0, 12));
  cipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([cipher.update(raw.subarray(28)), cipher.final()]).toString("utf8");
}

const week = 7 * 86400;
export function parseGrant(input: unknown, subject?: string): Credential {
  const g = input as Record<string, unknown> | null;
  if (!g || typeof g.access_token !== "string" || !g.access_token
    || typeof g.refresh_token !== "string" || !g.refresh_token
    || typeof g.expires_in !== "number" || !Number.isFinite(g.expires_in) || g.expires_in <= 0) {
    throw new Error("Original Connect requires refresh tokens and a valid expiry");
  }
  // Only process a direct response from our configured HTTPS token endpoint.
  if (subject) {
    const payload = g.access_token.split(".")[1] ?? "";
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString()) as Record<string, unknown>;
    if (claims.sub !== subject || claims.client_id !== process.env.ORIGINAL_CONNECT_CLIENT_ID
      || typeof g.scope !== "string" || !g.scope.split(" ").includes(`agent.chat:${process.env.ORIGINAL_BOT_ID ?? ""}`)) {
      throw new Error("Unauthorized installation administrator or scope");
    }
  }
  return {
    token: g.access_token,
    refresh: g.refresh_token,
    subject: subject ?? "",
    expires: Date.now() + g.expires_in * 1000,
    refreshExpires: Date.now() + week * 1000,
  };
}

export async function saveCredential(id: number, grant: Credential): Promise<void> {
  const name = `credentials:${id}`;
  await updateState(name, seal(name, JSON.stringify(grant)), week);
}

export async function getCredential(
  id: number,
  opts: { fetch?: typeof fetch; maintenance?: boolean; subject?: string } = {},
): Promise<string | undefined> {
  const name = `credentials:${id}`;
  for (let attempt = 0; attempt < 160; attempt++) {
    const raw = await readState(name);
    if (!raw || raw === "revoked") return undefined;
    if (raw.startsWith("rotating:")) {
      await delay(100);
      continue;
    }
    const grant = JSON.parse(openState(name, raw)) as Credential;
    if (opts.subject && grant.subject !== opts.subject) return undefined;
    if (grant.refreshExpires <= Date.now()) return undefined;
    const deadline = opts.maintenance ? grant.refreshExpires - 86400000 : grant.expires - 120000;
    if (Date.now() < deadline) return opts.maintenance ? undefined : grant.token;
    const url = process.env.ORIGINAL_CONNECT_TOKEN_URL;
    const clientId = process.env.ORIGINAL_CONNECT_CLIENT_ID;
    if (!url || !clientId) throw new Error("Original Connect is not configured");
    const lock = `rotating:${randomUUID()}`;
    if (!(await updateState(name, lock, 30, raw))) continue;
    try {
      const result = await (opts.fetch ?? fetch)(url, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(12000),
        body: new URLSearchParams({ client_id: clientId, grant_type: "refresh_token", refresh_token: grant.refresh }),
      });
      if (!result.ok) throw new Error("Refresh refused");
      const next = parseGrant(await result.json(), grant.subject);
      if (next.refresh === grant.refresh) throw new Error("Refresh was not rotated");
      if (await updateState(name, seal(name, JSON.stringify(next)), week, lock)) {
        console.log(`connect renewed installation ${id}`);
        return next.token;
      }
    } catch {
      // A network timeout may follow successful rotation. Never replay that token.
      if (await updateState(name, "revoked", week, lock)) {
        console.error(`connect reauthorization required installation ${id}`);
        return undefined;
      }
    }
  }
  throw new Error("Original Connect renewal busy");
}

export async function savePkce(state: string, record: PkceRecord): Promise<void> {
  const name = `pkce:${state}`;
  await updateState(name, seal(name, JSON.stringify(record)), 600);
}

export async function takePkce(state: string): Promise<PkceRecord | undefined> {
  const name = `pkce:${state}`;
  const raw = await readState(name);
  if (!raw || raw === "used" || !(await updateState(name, "used", 600, raw))) return undefined;
  return JSON.parse(openState(name, raw)) as PkceRecord;
}

export async function setPaused(key: string, on: boolean): Promise<void> {
  await updateState(`pause:${key}`, on ? "1" : "0", 365 * 86400);
}

export async function isPaused(key: string): Promise<boolean> {
  return (await readState(`pause:${key}`)) === "1";
}
