import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import { resolveOpenClawAgentDir } from "./agent-paths.js";
import {
  installModelsConfigTestHooks,
  withModelsTempHome as withTempHome,
} from "./models-config.e2e-harness.js";
import { ensureOpenClawModelsJson } from "./models-config.js";
import { isLocalProviderBaseUrl } from "./models-config.merge.js";
import { readGeneratedModelsJson } from "./models-config.test-utils.js";

installModelsConfigTestHooks();

type ModelsJson = {
  providers: Record<string, { baseUrl?: string }>;
  openclaw?: { configProviders?: string[] };
};

function localProvider(port: number) {
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    apiKey: "LOCAL_KEY", // pragma: allowlist secret
    api: "openai-completions" as const,
    models: [
      {
        id: `model-${port}`,
        name: `Model ${port}`,
        reasoning: false,
        input: ["text"] as Array<"text" | "image">,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 32000,
        maxTokens: 2048,
      },
    ],
  };
}

function config(providers: Record<string, ReturnType<typeof localProvider>>): OpenClawConfig {
  return { models: { mode: "merge", providers } };
}

async function writeModelsJson(content: unknown) {
  const agentDir = resolveOpenClawAgentDir();
  await fs.mkdir(agentDir, { recursive: true });
  await fs.writeFile(path.join(agentDir, "models.json"), JSON.stringify(content, null, 2));
}

describe("models.json merge after a provider is removed from config", () => {
  it("drops a provider removed from config and adds the new one, with no restart", async () => {
    await withTempHome(async () => {
      await ensureOpenClawModelsJson(config({ "local-a": localProvider(40001) }));
      expect(Object.keys((await readGeneratedModelsJson<ModelsJson>()).providers)).toEqual([
        "local-a",
      ]);

      // Same process: provider A removed, provider B added (a config hot reload).
      await ensureOpenClawModelsJson(config({ "local-b": localProvider(40002) }));
      const parsed = await readGeneratedModelsJson<ModelsJson>();
      expect(Object.keys(parsed.providers)).toEqual(["local-b"]);
      expect(parsed.openclaw?.configProviders).toEqual(["local-b"]);
    });
  });

  it("drops the last configured provider when config removes it", async () => {
    await withTempHome(async () => {
      await ensureOpenClawModelsJson(config({ "local-a": localProvider(40001) }));
      await ensureOpenClawModelsJson({ models: { mode: "merge", providers: {} } });
      const parsed = await readGeneratedModelsJson<ModelsJson>();
      expect(parsed.providers).toEqual({});
      expect(parsed.openclaw?.configProviders).toEqual([]);
    });
  });

  it("drops a removed remote provider too once models.json recorded it as from config", async () => {
    await withTempHome(async () => {
      const remote = { ...localProvider(1), baseUrl: "https://remote.example/v1" };
      await ensureOpenClawModelsJson(config({ remote, "local-b": localProvider(40002) }));
      await ensureOpenClawModelsJson(config({ "local-b": localProvider(40002) }));
      expect(Object.keys((await readGeneratedModelsJson<ModelsJson>()).providers)).toEqual([
        "local-b",
      ]);
    });
  });

  it("keeps a hand-added provider that config never defined", async () => {
    await withTempHome(async () => {
      await ensureOpenClawModelsJson(config({ "local-a": localProvider(40001) }));
      const current = await readGeneratedModelsJson<ModelsJson>();
      await writeModelsJson({
        ...current,
        providers: { ...current.providers, "hand-added": localProvider(40009) },
      });
      await ensureOpenClawModelsJson(config({ "local-a": localProvider(40001) }));
      expect(
        Object.keys((await readGeneratedModelsJson<ModelsJson>()).providers).toSorted(),
      ).toEqual(["hand-added", "local-a"]);
    });
  });

  it("cleans a models.json written before the record: drops local providers on unused ports only", async () => {
    await withTempHome(async () => {
      await writeModelsJson({
        providers: {
          "old-port": localProvider(40011),
          "same-port-alias": localProvider(40012),
          remote: { ...localProvider(1), baseUrl: "https://remote.example/v1" },
        },
      });
      await ensureOpenClawModelsJson(config({ current: localProvider(40012) }));
      const parsed = await readGeneratedModelsJson<ModelsJson>();
      // old-port points at a local port no configured provider uses: a removed provider.
      // same-port-alias shares the configured endpoint and the remote one may be hand-added: kept.
      expect(Object.keys(parsed.providers).toSorted()).toEqual([
        "current",
        "remote",
        "same-port-alias",
      ]);
    });
  });

  it("keeps a provider that has an auth profile even when config no longer defines it", async () => {
    await withTempHome(async () => {
      await ensureOpenClawModelsJson(
        config({ "local-a": localProvider(40001), "local-b": localProvider(40002) }),
      );
      await fs.writeFile(
        path.join(resolveOpenClawAgentDir(), "auth-profiles.json"),
        JSON.stringify({
          version: 1,
          profiles: {
            "local-a:default": { type: "api_key", provider: "local-a", key: "PROFILE_KEY" }, // pragma: allowlist secret
          },
        }),
      );
      await ensureOpenClawModelsJson(config({ "local-b": localProvider(40002) }));
      expect(
        Object.keys((await readGeneratedModelsJson<ModelsJson>()).providers).toSorted(),
      ).toEqual(["local-a", "local-b"]);
    });
  });

  it("replace mode is unchanged: only config providers", async () => {
    await withTempHome(async () => {
      await writeModelsJson({ providers: { remote: localProvider(1) } });
      await ensureOpenClawModelsJson({
        models: { mode: "replace", providers: { "local-b": localProvider(40002) } },
      });
      expect(Object.keys((await readGeneratedModelsJson<ModelsJson>()).providers)).toEqual([
        "local-b",
      ]);
    });
  });
});

describe("isLocalProviderBaseUrl", () => {
  it.each([
    ["http://127.0.0.1:40911/v1", true],
    ["http://localhost:4000/v1", true],
    ["http://[::1]:8080", true],
    ["http://10.0.0.5:8000/v1", true],
    ["http://192.168.1.20:11434", true],
    ["https://api.example.com/v1", false],
    ["not a url", false],
    ["", false],
  ])("%s -> %s", (url, expected) => {
    expect(isLocalProviderBaseUrl(url)).toBe(expected);
  });
});
