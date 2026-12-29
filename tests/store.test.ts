import { afterEach, describe, expect, it } from "vitest";
import {
  clearCredentials,
  getCredential,
  initCredentialStore,
  saveCredential,
} from "../src/connect/store.ts";

function credential(token: string) {
  return { token, refresh: "r", expires: Date.now() + 3600000, refreshExpires: Date.now() + 1e8, subject: "" };
}

afterEach(async () => {
  clearCredentials();
  await initCredentialStore();
});

describe("credential store", () => {
  it("keeps a token in memory", async () => {
    await saveCredential(1, credential("tok"));
    expect(await getCredential(1)).toBe("tok");
    clearCredentials();
    expect(await getCredential(1)).toBeUndefined();
  });

  it.skipIf(!process.env.REDIS_URL)("reloads a token from redis after memory clear", async () => {
    process.env.REVIEWER_STORAGE_KEY = "test-key";
    const ok = await initCredentialStore(process.env.REDIS_URL);
    expect(ok).toBe(true);
    await saveCredential(424242, credential("persist-me"));
    clearCredentials();
    expect(await getCredential(424242)).toBe("persist-me");
  });
});
