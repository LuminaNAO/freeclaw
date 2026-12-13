import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import chokidar from "chokidar";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearRuntimeAuthProfileStoreSnapshots } from "../agents/auth-profiles/store.js";
import { loadModelCatalog, resetModelCatalogCacheForTest } from "../agents/model-catalog.js";
import { resetRemovedModelProvidersForTest } from "../agents/removed-model-providers.js";
import { resolveModelsCommandReply } from "../auto-reply/reply/commands-models.js";
import { createModelSelectionState } from "../auto-reply/reply/model-selection.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
  type ConfigFileSnapshot,
  type OpenClawConfig,
} from "../config/config.js";
import { clearSessionStoreCacheForTest, loadSessionStore } from "../config/sessions/store.js";
import { startGatewayConfigReloader } from "./config-reload.js";

// Operator report: after removing a provider and adding another in the config file (hot reload,
// valid config), /models kept listing the removed provider and not the new one, and models.json kept
// the removed provider, until a gateway restart. Here the whole path runs for real: the reloader,
// the catalog cache, models.json regeneration and the /models reply, with no restart.

vi.mock("../infra/provider-usage.js", () => ({
  resolveUsageProviderId: () => undefined,
  loadProviderUsageSummary: async () => ({ updatedAt: 0, providers: [] }),
  formatUsageWindowSummary: () => "",
}));

function localProvider(port: number, modelId: string) {
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    apiKey: "LOCAL_KEY", // pragma: allowlist secret
    api: "openai-completions" as const,
    models: [
      {
        id: modelId,
        name: modelId,
        reasoning: false,
        input: ["text"] as Array<"text" | "image">,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 32000,
        maxTokens: 2048,
      },
    ],
  };
}

let dir = "";
let agentDir = "";
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "models-hot-reload-"));
  agentDir = path.join(dir, "agent");
  fs.mkdirSync(agentDir, { recursive: true });
  for (const key of ["OPENCLAW_STATE_DIR", "OPENCLAW_AGENT_DIR", "PI_CODING_AGENT_DIR"]) {
    savedEnv[key] = process.env[key];
  }
  process.env.OPENCLAW_STATE_DIR = path.join(dir, "state");
  process.env.OPENCLAW_AGENT_DIR = agentDir;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  clearRuntimeConfigSnapshot();
  clearRuntimeAuthProfileStoreSnapshots();
  resetModelCatalogCacheForTest();
  resetRemovedModelProvidersForTest();
});

afterEach(() => {
  clearRuntimeConfigSnapshot();
  clearRuntimeAuthProfileStoreSnapshots();
  resetModelCatalogCacheForTest();
  resetRemovedModelProvidersForTest();
  clearSessionStoreCacheForTest();
  vi.restoreAllMocks();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

function readModelsJsonProviders(): string[] {
  const parsed = JSON.parse(fs.readFileSync(path.join(agentDir, "models.json"), "utf8")) as {
    providers: Record<string, unknown>;
  };
  return Object.keys(parsed.providers).toSorted();
}

async function modelsReply(cfg: OpenClawConfig, body = "/models"): Promise<string> {
  const reply = await resolveModelsCommandReply({ cfg, commandBodyNormalized: body });
  return reply?.text ?? "";
}

/** A gateway config reloader over a config "file" the test edits, with no restart allowed. */
function startReloader(initial: OpenClawConfig) {
  let file = initial;
  const handlers = new Map<string, () => void>();
  const watcher = {
    on(event: string, handler: () => void) {
      handlers.set(event, handler);
      return this;
    },
    close: vi.fn(async () => {}),
  };
  vi.spyOn(chokidar, "watch").mockReturnValue(watcher as never);
  const onHotReload = vi.fn(async (_plan: unknown, next: OpenClawConfig) => {
    // What the gateway does on a hot reload: activate the new runtime snapshot.
    setRuntimeConfigSnapshot(next, next);
  });
  const onRestart = vi.fn();
  const reloader = startGatewayConfigReloader({
    initialConfig: initial,
    readSnapshot: async () => ({ exists: true, valid: true, config: file }) as ConfigFileSnapshot,
    onHotReload,
    onRestart,
    watchPath: path.join(dir, "openclaw.json"),
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  });
  return {
    async edit(next: OpenClawConfig) {
      file = next;
      const calls = onHotReload.mock.calls.length;
      handlers.get("change")!();
      await vi.waitFor(() => expect(onHotReload.mock.calls.length).toBe(calls + 1));
      expect(onRestart).not.toHaveBeenCalled();
    },
    stop: () => reloader.stop(),
  };
}

function baseConfig(providers: Record<string, ReturnType<typeof localProvider>>): OpenClawConfig {
  return {
    gateway: { reload: { mode: "hot", debounceMs: 0 } },
    agents: {
      defaults: {
        workspace: path.join(dir, "workspace"),
        model: { primary: "local-keep/keep-model" },
      },
    },
    session: { store: path.join(dir, "sessions.json") },
    models: { mode: "merge", providers },
  };
}

describe("models.providers hot reload", () => {
  it("/models and models.json follow a provider swap with no restart", async () => {
    const before = baseConfig({
      "local-keep": localProvider(41001, "keep-model"),
      "local-old": localProvider(41002, "old-model"),
    });
    const after = baseConfig({
      "local-keep": localProvider(41001, "keep-model"),
      "local-new": localProvider(41003, "new-model"),
    });
    setRuntimeConfigSnapshot(before, before);
    const reloader = startReloader(before);
    try {
      const first = await modelsReply(before);
      expect(first).toContain("local-old");
      expect(first).not.toContain("local-new");
      expect(readModelsJsonProviders()).toEqual(["local-keep", "local-old"]);

      await reloader.edit(after);

      // A caller that still holds the pre-reload config (a channel monitor) sees the new providers.
      const second = await modelsReply(before);
      expect(second).toContain("local-new");
      expect(second).not.toContain("local-old");
      expect(await modelsReply(before, "/models local-new")).toContain("new-model");
      expect(readModelsJsonProviders()).toEqual(["local-keep", "local-new"]);
      const catalog = await loadModelCatalog({ config: before });
      expect(catalog.some((entry) => entry.provider === "local-old")).toBe(false);
      expect(catalog.some((entry) => entry.provider === "local-new")).toBe(true);
    } finally {
      await reloader.stop();
    }
  });

  it("a session pinned to a removed provider's model goes back to the default with a plain line", async () => {
    const before = baseConfig({
      "local-keep": localProvider(41001, "keep-model"),
      "local-old": localProvider(41002, "old-model"),
    });
    const after = baseConfig({ "local-keep": localProvider(41001, "keep-model") });
    const storePath = path.join(dir, "sessions.json");
    const sessionKey = "agent:main:signal:group:example";
    fs.writeFileSync(
      storePath,
      JSON.stringify({
        [sessionKey]: {
          sessionId: "pinned-session",
          updatedAt: 1,
          providerOverride: "local-old",
          modelOverride: "old-model",
        },
      }),
    );
    setRuntimeConfigSnapshot(before, before);
    const reloader = startReloader(before);
    const select = async (cfg: OpenClawConfig) => {
      const store = loadSessionStore(storePath, { skipCache: true });
      return await createModelSelectionState({
        cfg,
        agentCfg: cfg.agents?.defaults,
        agentId: "main",
        sessionEntry: store[sessionKey],
        sessionStore: store,
        sessionKey,
        storePath,
        defaultProvider: "local-keep",
        defaultModel: "keep-model",
        provider: "local-keep",
        model: "keep-model",
        hasModelDirective: false,
      });
    };
    try {
      expect(await select(before)).toMatchObject({ provider: "local-old", model: "old-model" });

      await reloader.edit(after);

      const state = await select(before);
      expect(state).toMatchObject({
        provider: "local-keep",
        model: "keep-model",
        resetModelOverride: true,
      });
      expect(state.removedModelNotice).toBe(
        "The model this chat was set to (local-old/old-model) is no longer configured, so it is back on the default model (local-keep/keep-model).",
      );
      const saved = loadSessionStore(storePath, { skipCache: true })[sessionKey];
      expect(saved.modelOverride).toBeUndefined();
      expect(saved.providerOverride).toBeUndefined();
      // The next turn has nothing left to reset and says nothing more.
      const next = await select(after);
      expect(next.removedModelNotice).toBeUndefined();
      expect(next).toMatchObject({ provider: "local-keep", model: "keep-model" });
    } finally {
      await reloader.stop();
    }
  });

  it("does not reset a pinned override whose provider is still configured", async () => {
    const cfg = baseConfig({
      "local-keep": localProvider(41001, "keep-model"),
      "local-other": localProvider(41004, "other-model"),
    });
    const storePath = path.join(dir, "sessions.json");
    const sessionKey = "agent:main:main";
    fs.writeFileSync(
      storePath,
      JSON.stringify({
        [sessionKey]: {
          sessionId: "s",
          updatedAt: 1,
          providerOverride: "local-other",
          modelOverride: "other-model",
        },
      }),
    );
    setRuntimeConfigSnapshot(cfg, cfg);
    const reloader = startReloader(cfg);
    try {
      // An unrelated provider edit (a new port for local-keep) is not a removal of local-other.
      await reloader.edit(
        baseConfig({
          "local-keep": localProvider(41005, "keep-model"),
          "local-other": localProvider(41004, "other-model"),
        }),
      );
      const store = loadSessionStore(storePath, { skipCache: true });
      const state = await createModelSelectionState({
        cfg,
        agentCfg: cfg.agents?.defaults,
        agentId: "main",
        sessionEntry: store[sessionKey],
        sessionStore: store,
        sessionKey,
        storePath,
        defaultProvider: "local-keep",
        defaultModel: "keep-model",
        provider: "local-keep",
        model: "keep-model",
        hasModelDirective: false,
      });
      expect(state).toMatchObject({ provider: "local-other", model: "other-model" });
      expect(state.removedModelNotice).toBeUndefined();
    } finally {
      await reloader.stop();
    }
  });
});
