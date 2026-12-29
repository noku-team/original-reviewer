import { afterEach, describe, expect, it, vi } from "vitest";
import { clearCredentials, getCredential } from "../src/connect/store.ts";
import { memoryQueue } from "../src/queue.ts";
import { createApp } from "../src/server.ts";

afterEach(() => {
  clearCredentials();
  delete process.env.ORIGINAL_API_KEY;
  delete process.env.ORIGINAL_CONNECT_AUTHORIZE_URL;
  delete process.env.ORIGINAL_CONNECT_TOKEN_URL;
  delete process.env.ORIGINAL_CONNECT_CLIENT_ID;
  delete process.env.ORIGINAL_CONNECT_REDIRECT_URI;
  delete process.env.ORIGINAL_CONNECT_SCOPE;
  delete process.env.ORIGINAL_BOT_ID;
});

const policy = {
  admin: "operator", installation: 1, repo: "org/test", repository: 10, head: "feature", base: "base", inline: true,
};

function hostedEnv(): void {
  process.env.ORIGINAL_BOT_ID = "bot-abc";
  delete process.env.ORIGINAL_API_KEY;
  process.env.ORIGINAL_CONNECT_AUTHORIZE_URL = "https://ai.original.land/oauth/authorize";
  process.env.ORIGINAL_CONNECT_TOKEN_URL = "https://ai.original.land/oauth/token";
  process.env.ORIGINAL_CONNECT_CLIENT_ID = "oc_test";
  process.env.ORIGINAL_CONNECT_REDIRECT_URI = "https://reviewer.example/connect/callback";
}

describe("connect routes", () => {
  it("returns 404 for connect routes when ORIGINAL_API_KEY is set", async () => {
    process.env.ORIGINAL_API_KEY = "self-host";
    const app = createApp({
      queue: memoryQueue(),
      policy,
      webhookSecret: "s",
      slug: "original-reviewer",
    });
    const res = await app.request("/connect/original");
    expect(res.status).toBe(404);
  });

  it("redirects to Original authorize with PKCE", async () => {
    hostedEnv();
    process.env.ORIGINAL_BOT_ID = "bot-abc";
    process.env.ORIGINAL_CONNECT_SCOPE = "openid agent.chat:";
    const app = createApp({
      queue: memoryQueue(),
      policy,
      webhookSecret: "s",
      slug: "original-reviewer",
    });
    const res = await app.request("/connect/original?installation_id=1");
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get("location") ?? "");
    expect(loc.origin + loc.pathname).toBe("https://ai.original.land/oauth/authorize");
    expect(loc.searchParams.get("client_id")).toBe("oc_test");
    expect(loc.searchParams.get("response_type")).toBe("code");
    expect(loc.searchParams.get("state")).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(loc.searchParams.get("code_challenge_method")).toBe("S256");
    expect(loc.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(loc.searchParams.get("scope")).toBe("openid agent.chat:bot-abc");
  });

  it("stores the bearer from the OAuth callback", async () => {
    hostedEnv();
    const claims = { sub: "operator", client_id: "oc_test" };
    const token = `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
    const fetchMock = vi.fn(async () => Response.json({
      access_token: token, refresh_token: "refresh", scope: "openid agent.chat:bot-abc", expires_in: 3600,
    }));
    const app = createApp({
      queue: memoryQueue(),
      policy,
      webhookSecret: "s",
      slug: "original-reviewer",
      fetch: fetchMock as unknown as typeof fetch,
    });
    const start = await app.request("/connect/original?installation_id=1");
    const state = new URL(start.headers.get("location") ?? "").searchParams.get("state");
    const url = `/connect/callback?state=${state ?? ""}&code=x`;
    expect((await app.request(url)).status).toBe(403);
    const cookie = start.headers.get("set-cookie")?.split(";")[0] ?? "";
    const res = await app.request(url, { headers: { cookie } });
    expect(res.status).toBe(200);
    expect(await getCredential(1)).toBe(token);
    expect(fetchMock).toHaveBeenCalledOnce();
    const posted = JSON.stringify(fetchMock.mock.calls);
    expect(posted).toContain("grant_type=authorization_code");
    expect(posted).toContain("code=x");
    expect(posted).toContain("code_verifier=");
  });
});
