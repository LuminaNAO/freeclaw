import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions.js";
import { withStateDirEnv } from "../../test-helpers/state-dir-env.js";
import { resolveSessionAuthProfileOverride } from "./session-override.js";

async function writeAuthStore(agentDir: string) {
  const authPath = path.join(agentDir, "auth-profiles.json");
  const payload = {
    version: 1,
    profiles: {
      "zai:work": { type: "api_key", provider: "zai", key: "sk-test" },
    },
    order: {
      zai: ["zai:work"],
    },
  };
  await fs.writeFile(authPath, JSON.stringify(payload), "utf-8");
}

describe("resolveSessionAuthProfileOverride", () => {
  it("keeps user override when provider alias differs", async () => {
    await withStateDirEnv("openclaw-auth-", async ({ stateDir }) => {
      const agentDir = path.join(stateDir, "agent");
      await fs.mkdir(agentDir, { recursive: true });
      await writeAuthStore(agentDir);

      const sessionEntry: SessionEntry = {
        sessionId: "s1",
        updatedAt: Date.now(),
        authProfileOverride: "zai:work",
        authProfileOverrideSource: "user",
      };
      const sessionStore = { "agent:main:main": sessionEntry };

      const resolved = await resolveSessionAuthProfileOverride({
        cfg: {} as OpenClawConfig,
        provider: "z.ai",
        agentDir,
        sessionEntry,
        sessionStore,
        sessionKey: "agent:main:main",
        storePath: undefined,
        isNewSession: false,
      });

      expect(resolved).toBe("zai:work");
      expect(sessionEntry.authProfileOverride).toBe("zai:work");
    });
  });

  it("keeps a user-picked api_key profile when config sets the provider apiKey", async () => {
    await withStateDirEnv("openclaw-auth-", async ({ stateDir }) => {
      const agentDir = path.join(stateDir, "agent");
      await fs.mkdir(agentDir, { recursive: true });
      await fs.writeFile(
        path.join(agentDir, "auth-profiles.json"),
        JSON.stringify({
          version: 1,
          profiles: {
            "custom:default": { type: "api_key", provider: "custom", key: "sk-stored" }, // pragma: allowlist secret
          },
        }),
        "utf-8",
      );
      const cfg = {
        models: {
          providers: {
            custom: { baseUrl: "https://config.example/v1", apiKey: "sk-config", models: [] }, // pragma: allowlist secret
          },
        },
      } as OpenClawConfig;
      const pinned: SessionEntry = {
        sessionId: "s1",
        updatedAt: Date.now(),
        authProfileOverride: "custom:default",
        authProfileOverrideSource: "user",
      };
      const auto: SessionEntry = {
        sessionId: "s2",
        updatedAt: Date.now(),
        authProfileOverride: "custom:default",
        authProfileOverrideSource: "auto",
        authProfileOverrideCompactionCount: 0,
      };
      const sessionStore = { "agent:main:a": pinned, "agent:main:b": auto };
      const common = { cfg, provider: "custom", agentDir, sessionStore, isNewSession: false };

      expect(
        await resolveSessionAuthProfileOverride({
          ...common,
          sessionEntry: pinned,
          sessionKey: "agent:main:a",
        }),
      ).toBe("custom:default");
      // An automatic pick of the stale api_key profile is dropped so the config key is used.
      expect(
        await resolveSessionAuthProfileOverride({
          ...common,
          sessionEntry: auto,
          sessionKey: "agent:main:b",
        }),
      ).toBeUndefined();
    });
  });
});
