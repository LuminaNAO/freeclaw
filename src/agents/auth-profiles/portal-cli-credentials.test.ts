import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  readMiniMaxCliCredentialsCached,
  readQwenCliCredentialsCached,
  resetPortalCliCredentialCachesForTest,
} from "./portal-cli-credentials.js";

async function writeCreds(homeDir: string, relDir: string, body: unknown) {
  await fs.mkdir(path.join(homeDir, relDir), { recursive: true });
  await fs.writeFile(path.join(homeDir, relDir, "oauth_creds.json"), JSON.stringify(body), "utf8");
}

describe("portal CLI credentials", () => {
  afterEach(() => {
    resetPortalCliCredentialCachesForTest();
  });

  it("reads Qwen and MiniMax portal OAuth files", async () => {
    const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-portal-creds-"));
    const creds = { access_token: "a", refresh_token: "r", expiry_date: 1_900_000_000_000 };
    await writeCreds(homeDir, ".qwen", creds);
    await writeCreds(homeDir, ".minimax", creds);

    expect(readQwenCliCredentialsCached({ homeDir })).toEqual({
      type: "oauth",
      provider: "qwen-portal",
      access: "a",
      refresh: "r",
      expires: 1_900_000_000_000,
    });
    expect(readMiniMaxCliCredentialsCached({ homeDir })?.provider).toBe("minimax-portal");
  });

  it("returns null for missing or incomplete files and caches within the TTL", async () => {
    const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-portal-creds-"));
    expect(readQwenCliCredentialsCached({ homeDir })).toBeNull();

    await writeCreds(homeDir, ".qwen", { access_token: "a", expiry_date: 1 });
    expect(readQwenCliCredentialsCached({ homeDir })).toBeNull();

    await writeCreds(homeDir, ".qwen", { access_token: "a", refresh_token: "r", expiry_date: 1 });
    expect(readQwenCliCredentialsCached({ homeDir, ttlMs: 60_000 })?.access).toBe("a");
    await writeCreds(homeDir, ".qwen", { access_token: "b", refresh_token: "r", expiry_date: 1 });
    expect(readQwenCliCredentialsCached({ homeDir, ttlMs: 60_000 })?.access).toBe("a");
    expect(readQwenCliCredentialsCached({ homeDir })?.access).toBe("b");
  });
});
