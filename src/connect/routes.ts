import { createHash, randomBytes } from "node:crypto";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import type { Hono } from "hono";
import { parseGrant, saveCredential, savePkce, takePkce } from "./store.ts";

export type ConnectOpts = {
  admin?: ((id: number) => Promise<string | undefined>) | undefined;
  fetch?: typeof fetch | undefined;
};

function selfHost(): boolean {
  return Boolean(process.env.ORIGINAL_API_KEY);
}

function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export function connectScope(): string {
  const bot = process.env.ORIGINAL_BOT_ID ?? "";
  const explicit = process.env.ORIGINAL_CONNECT_SCOPE;
  const base = !explicit || explicit.trim() === "openid" ? "openid agent.chat:" : explicit.trim();
  // Original authorize 400s on trailing `agent.chat:` with no bot id.
  if (bot && /(^|\s)agent\.chat:$/.test(base)) return `${base}${bot}`;
  return base;
}

export function mountConnect(app: Hono, opts: ConnectOpts = {}): void {
  const doFetch = opts.fetch ?? fetch;

  app.get("/", (c) => c.text("Original Reviewer — advisory reviews"));

  app.get("/connect/original", async (c) => {
    if (selfHost()) return c.body("not found", 404);
    const authorize = process.env.ORIGINAL_CONNECT_AUTHORIZE_URL;
    const clientId = process.env.ORIGINAL_CONNECT_CLIENT_ID;
    const redirectUri = process.env.ORIGINAL_CONNECT_REDIRECT_URI;
    if (!authorize || !clientId || !redirectUri) {
      return c.body("connect is not configured", 501);
    }
    const installationRaw = c.req.query("installation_id") ?? "";
    const installationId = Number(installationRaw);
    if (!installationRaw || !Number.isInteger(installationId)) return c.body("bad request", 400);
    if (!await opts.admin?.(installationId)) return c.body("installation unavailable", 403);
    const { verifier, challenge } = pkcePair();
    const state = randomBytes(16).toString("base64url");
    setCookie(c, "__Host-reviewer", state, {
      httpOnly: true, secure: true, sameSite: "Lax", maxAge: 600, path: "/",
    });
    await savePkce(state, { installationId, verifier });
    const url = new URL(authorize);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", clientId);
    url.searchParams.set("redirect_uri", redirectUri);
    const scope = connectScope();
    url.searchParams.set("scope", scope);
    url.searchParams.set("state", state);
    console.log(`connect authorize scope ${scope}`);
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("code_challenge_method", "S256");
    return c.redirect(url.toString(), 302);
  });

  app.get("/connect/callback", async (c) => {
    if (selfHost()) return c.body("not found", 404);
    const tokenUrl = process.env.ORIGINAL_CONNECT_TOKEN_URL;
    const clientId = process.env.ORIGINAL_CONNECT_CLIENT_ID;
    const redirectUri = process.env.ORIGINAL_CONNECT_REDIRECT_URI;
    if (!tokenUrl || !clientId || !redirectUri) {
      return c.body("connect is not configured", 501);
    }
    const state = c.req.query("state");
    const code = c.req.query("code");
    if (!code || !state) return c.body("bad request", 400);
    if (getCookie(c, "__Host-reviewer") !== state) return c.body("invalid session", 403);
    deleteCookie(c, "__Host-reviewer", { path: "/", secure: true });
    const pkce = await takePkce(state);
    if (!pkce) return c.body("pkce verifier missing", 400);
    const { installationId, verifier } = pkce;
    const admin = await opts.admin?.(installationId);
    if (!admin) return c.body("installation unavailable", 403);
    const response = await doFetch(tokenUrl, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(12000),
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: verifier,
      }).toString(),
    });
    if (!response.ok) return c.body("token exchange failed", 502);
    try {
      const grant = parseGrant(await response.json(), admin);
      if (await opts.admin?.(installationId) !== admin) return c.body("installation unavailable", 403);
      await saveCredential(installationId, grant);
    } catch {
      return c.body("Check the installation administrator, OAuth scope and refresh setting", 403);
    }
    console.log(`connect saved installation ${installationId}`);
    return c.text("Original connected. You can close this tab.");
  });
}
