import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import chokidar from "chokidar";
import { afterEach, expect, it, vi } from "vitest";
import {
  __setModelCatalogImportForTest,
  loadModelCatalog,
  resetModelCatalogCacheForTest,
} from "../agents/model-catalog.js";
import { createSessionStatusTool } from "../agents/tools/session-status-tool.js";
import { createModelSelectionState } from "../auto-reply/reply/model-selection.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
  type ConfigFileSnapshot,
  type OpenClawConfig,
} from "../config/config.js";
import { clearSessionStoreCacheForTest, loadSessionStore } from "../config/sessions/store.js";
import { startGatewayConfigReloader } from "./config-reload.js";

vi.mock("../agents/models-config.js", () => ({
  ensureOpenClawModelsJson: vi.fn(async () => ({ agentDir: "/tmp", wrote: false })),
}));
vi.mock("../infra/provider-usage.js", () => ({
  resolveUsageProviderId: () => undefined,
  loadProviderUsageSummary: async () => ({ updatedAt: 0, providers: [] }),
  formatUsageWindowSummary: () => "",
}));

const dirs: string[] = [];
afterEach(() => {
  clearRuntimeConfigSnapshot();
  resetModelCatalogCacheForTest();
  clearSessionStoreCacheForTest();
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("a hot-reloaded provider is accepted by session_status and its override survives the next turn (§11)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "catalog-reload-"));
  dirs.push(dir);
  const storePath = path.join(dir, "sessions.json");
  const sessionKey = "agent:main:signal:group:example";
  fs.writeFileSync(
    storePath,
    JSON.stringify({ [sessionKey]: { sessionId: "example-session", updatedAt: 1 } }),
  );
  let discoveries = 0;
  let discovered = [{ provider: "provider-a", id: "one", name: "One" }];
  __setModelCatalogImportForTest(
    async () =>
      ({
        discoverAuthStorage: () => ({}),
        ModelRegistry: class {
          getAll() {
            discoveries++;
            return discovered;
          }
        },
      }) as never,
  );
  const cfg: OpenClawConfig = {
    gateway: { reload: { mode: "hot", debounceMs: 0 } },
    agents: {
      defaults: {
        workspace: dir,
        model: { primary: "provider-a/one" },
        models: { "provider-a/one": {} },
      },
    },
    session: { store: storePath },
  };
  await loadModelCatalog({ config: cfg });
  expect(discoveries).toBe(1);
  const next: OpenClawConfig = {
    ...cfg,
    agents: {
      defaults: {
        ...cfg.agents?.defaults,
        models: { "provider-a/one": {}, "provider-b/two": { alias: "second" } },
      },
    },
    models: {
      providers: {
        "provider-b": {
          baseUrl: "https://example.invalid/v1",
          api: "openai-completions",
          models: [
            {
              id: "two",
              name: "Two",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 32000,
              maxTokens: 2048,
            },
          ],
        },
      },
    },
  };
  setRuntimeConfigSnapshot(cfg);
  const tool = createSessionStatusTool({ agentSessionKey: sessionKey, config: cfg });
  let snapshot = next;
  const handlers = new Map<string, () => void>();
  const watcher = {
    on(event: string, handler: () => void) {
      handlers.set(event, handler);
      return this;
    },
    close: vi.fn(async () => {}),
  };
  vi.spyOn(chokidar, "watch").mockReturnValue(watcher as never);
  const onHotReload = vi.fn(async (_plan: unknown, current: OpenClawConfig) => {
    if (current === next) {
      // The old snapshot is still active: this discovery proves explicit invalidation,
      // independently of the catalog key changing after activation.
      expect(await loadModelCatalog({ config: cfg })).toContainEqual({
        provider: "provider-b",
        id: "two",
        name: "Two",
      });
    }
    setRuntimeConfigSnapshot(current);
  });
  const onRestart = vi.fn();
  const reloader = startGatewayConfigReloader({
    initialConfig: cfg,
    readSnapshot: async () =>
      ({ exists: true, valid: true, config: snapshot }) as ConfigFileSnapshot,
    onHotReload,
    onRestart,
    watchPath: path.join(dir, "config.json"),
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  });
  try {
    discovered = [...discovered, { provider: "provider-b", id: "two", name: "Two" }];
    handlers.get("change")!();
    await vi.waitFor(() => expect(onHotReload).toHaveBeenCalledOnce());
    expect(onRestart).not.toHaveBeenCalled();
    expect(discoveries).toBe(2);
    await tool.execute("switch", { model: "second" });
    const store = loadSessionStore(storePath, { skipCache: true });
    expect(store[sessionKey]).toMatchObject({
      providerOverride: "provider-b",
      modelOverride: "two",
    });
    const select = (turnConfig: OpenClawConfig) =>
      createModelSelectionState({
        cfg: turnConfig,
        agentCfg: turnConfig.agents?.defaults,
        agentId: "main",
        sessionEntry: store[sessionKey],
        sessionStore: store,
        sessionKey,
        storePath,
        defaultProvider: "provider-a",
        defaultModel: "one",
        provider: "provider-a",
        model: "one",
        hasModelDirective: false,
      });
    expect(await select(cfg)).toMatchObject({
      provider: "provider-b",
      model: "two",
      resetModelOverride: false,
    });
    expect(loadSessionStore(storePath, { skipCache: true })[sessionKey].modelOverride).toBe("two");

    // Discovery still lists the model and the caller still holds the pre-removal config.
    snapshot = cfg;
    handlers.get("change")!();
    await vi.waitFor(() => expect(onHotReload).toHaveBeenCalledTimes(2));
    await expect(tool.execute("removed", { model: "provider-b/two" })).rejects.toThrow(
      "is not allowed",
    );
    expect(await select(next)).toMatchObject({
      provider: "provider-a",
      model: "one",
      resetModelOverride: true,
    });
    const saved = loadSessionStore(storePath, { skipCache: true })[sessionKey];
    expect(saved.modelOverride).toBeUndefined();
    expect(saved.providerOverride).toBeUndefined();
  } finally {
    await reloader.stop();
  }
});
