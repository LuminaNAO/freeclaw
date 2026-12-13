import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/config.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../auth-profiles/store.js";

// Hot reload of models.providers.<id>.baseUrl / .apiKey must reach the next turn even when the caller
// still holds the config object it captured before the reload (channel monitors do), and even when the
// agent dir still has the old values in models.json and auth-profiles.json.

const captured = vi.hoisted(() => ({
  turns: [] as Array<{ baseUrl?: string; apiKey?: string }>,
}));

vi.mock("./run/attempt.js", () => ({
  runEmbeddedAttempt: vi.fn(
    async (params: {
      model: { baseUrl?: string; provider: string };
      authStorage: { getApiKey: (provider: string) => Promise<string | undefined> };
    }) => {
      captured.turns.push({
        baseUrl: params.model.baseUrl,
        apiKey: await params.authStorage.getApiKey(params.model.provider),
      });
      return {
        aborted: false,
        timedOut: false,
        timedOutDuringCompaction: false,
        promptError: null,
        sessionIdUsed: "hot-reload-session",
        assistantTexts: ["ok"],
        toolMetas: [],
        lastAssistant: undefined,
        messagesSnapshot: [],
        didSendViaMessagingTool: false,
        messagingToolSentTexts: [],
        messagingToolSentMediaUrls: [],
        messagingToolSentTargets: [],
        cloudCodeAssistFormatError: false,
      };
    },
  ),
}));

vi.mock(import("../../plugins/hook-runner-global.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  getGlobalHookRunner: vi.fn(() => null),
}));

vi.mock("../runtime-plugins.js", () => ({
  ensureRuntimePluginsLoaded: vi.fn(),
}));

vi.mock("../../context-engine/index.js", () => ({
  ensureContextEnginesInitialized: vi.fn(),
  resolveContextEngine: vi.fn(async () => ({
    info: { ownsCompaction: false },
    compact: vi.fn(async () => ({ ok: false, compacted: false, reason: "n/a" })),
  })),
}));

vi.mock("../../browser/session-tab-registry.js", () => ({
  closeTrackedBrowserTabsForRun: vi.fn(async () => 0),
}));

const { runEmbeddedPiAgent } = await import("./run.js");

const PROVIDER = "hotswap";
const MODEL = "hotswap-model";
const URL_A = "https://old.example.test/v1";
const URL_B = "https://new.example.test/v1";
const KEY_1 = "sk-old-key-1"; // pragma: allowlist secret
const KEY_2 = "sk-new-key-2"; // pragma: allowlist secret

function providerConfig(params: { baseUrl: string; apiKey?: string }): OpenClawConfig {
  return {
    models: {
      mode: "merge",
      providers: {
        [PROVIDER]: {
          baseUrl: params.baseUrl,
          ...(params.apiKey ? { apiKey: params.apiKey } : {}),
          api: "openai-completions",
          models: [
            {
              id: MODEL,
              name: "Hot swap model",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 128000,
              maxTokens: 4096,
            },
          ],
        },
      },
    },
  };
}

let tempDir = "";
let agentDir = "";
const savedEnv: Record<string, string | undefined> = {};

async function runTurn(config: OpenClawConfig, runId: string) {
  await runEmbeddedPiAgent({
    sessionId: "hot-reload-session",
    sessionKey: "agent:main:hot-reload",
    sessionFile: path.join(tempDir, "session.jsonl"),
    workspaceDir: path.join(tempDir, "workspace"),
    agentDir,
    config,
    prompt: "hello",
    provider: PROVIDER,
    model: MODEL,
    timeoutMs: 30_000,
    runId,
  });
  return captured.turns.at(-1);
}

async function readModelsJsonProvider(): Promise<{ baseUrl?: string; apiKey?: string }> {
  const raw = await fs.readFile(path.join(agentDir, "models.json"), "utf8");
  const parsed = JSON.parse(raw) as {
    providers: Record<string, { baseUrl?: string; apiKey?: string }>;
  };
  return parsed.providers[PROVIDER] ?? {};
}

async function writeAuthProfiles(key: string) {
  await fs.writeFile(
    path.join(agentDir, "auth-profiles.json"),
    `${JSON.stringify(
      {
        version: 1,
        profiles: {
          [`${PROVIDER}:default`]: { type: "api_key", provider: PROVIDER, key },
        },
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
}

/** What a gateway hot reload leaves behind: the runtime snapshot now holds the new config. */
function applyHotReload(next: OpenClawConfig) {
  setRuntimeConfigSnapshot(structuredClone(next), structuredClone(next));
}

describe("runEmbeddedPiAgent after a models.providers hot reload", () => {
  beforeEach(async () => {
    captured.turns.length = 0;
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-provider-hot-reload-"));
    agentDir = path.join(tempDir, "agent");
    await fs.mkdir(agentDir, { recursive: true });
    await fs.mkdir(path.join(tempDir, "workspace"), { recursive: true });
    for (const key of ["OPENCLAW_STATE_DIR", "OPENCLAW_AGENT_DIR", "HOTSWAP_API_KEY"]) {
      savedEnv[key] = process.env[key];
    }
    process.env.OPENCLAW_STATE_DIR = path.join(tempDir, "state");
    process.env.OPENCLAW_AGENT_DIR = agentDir;
    delete process.env.HOTSWAP_API_KEY;
    clearRuntimeConfigSnapshot();
    clearRuntimeAuthProfileStoreSnapshots();
  });

  afterEach(async () => {
    clearRuntimeConfigSnapshot();
    clearRuntimeAuthProfileStoreSnapshots();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("uses the new baseUrl and apiKey even when the caller still holds the pre-reload config", async () => {
    const before = providerConfig({ baseUrl: URL_A, apiKey: KEY_1 });
    applyHotReload(before);
    const first = await runTurn(before, "turn-1");
    expect(first).toEqual({ baseUrl: URL_A, apiKey: KEY_1 });
    expect((await readModelsJsonProvider()).baseUrl).toBe(URL_A);

    applyHotReload(providerConfig({ baseUrl: URL_B, apiKey: KEY_2 }));
    // A channel monitor started before the reload keeps passing its captured config object.
    const second = await runTurn(before, "turn-2");
    expect(second).toEqual({ baseUrl: URL_B, apiKey: KEY_2 });
    const stored = await readModelsJsonProvider();
    expect(stored.baseUrl).toBe(URL_B);
    expect(stored.apiKey).toBe(KEY_2);
  });

  it("rewrites a stale models.json apiKey when config sets the provider apiKey explicitly", async () => {
    const before = providerConfig({ baseUrl: URL_A, apiKey: KEY_1 });
    applyHotReload(before);
    await runTurn(before, "turn-1");
    expect((await readModelsJsonProvider()).apiKey).toBe(KEY_1);

    const after = providerConfig({ baseUrl: URL_B, apiKey: KEY_2 });
    applyHotReload(after);
    await runTurn(after, "turn-2");
    const stored = await readModelsJsonProvider();
    expect(stored.baseUrl).toBe(URL_B);
    expect(stored.apiKey).toBe(KEY_2);
  });

  it("sends the config apiKey instead of a stale api_key auth profile for the provider", async () => {
    await writeAuthProfiles(KEY_1);
    const before = providerConfig({ baseUrl: URL_A, apiKey: KEY_1 });
    applyHotReload(before);
    expect(await runTurn(before, "turn-1")).toEqual({ baseUrl: URL_A, apiKey: KEY_1 });

    const after = providerConfig({ baseUrl: URL_B, apiKey: KEY_2 });
    applyHotReload(after);
    expect(await runTurn(after, "turn-2")).toEqual({ baseUrl: URL_B, apiKey: KEY_2 });
  });

  it("a turn after a provider is removed fails with a structured model_not_found, not a crash", async () => {
    const before = providerConfig({ baseUrl: URL_A, apiKey: KEY_1 });
    applyHotReload(before);
    expect(await runTurn(before, "turn-1")).toEqual({ baseUrl: URL_A, apiKey: KEY_1 });

    // The provider is removed from config; a caller still holds the pre-reload config with it.
    applyHotReload({ models: { mode: "merge", providers: {} } });
    const failure = await runTurn(before, "turn-2").then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(failure).toMatchObject({
      name: "FailoverError",
      reason: "model_not_found",
      provider: PROVIDER,
      model: MODEL,
    });
    // Nothing was sent to the removed provider's old endpoint.
    expect(captured.turns).toHaveLength(1);
    // The chat gets the plain line, never the raw error.
    const { toPlainFailureText, PLAIN_FAILURE_TEXT } = await import("../plain-failure.js");
    expect(toPlainFailureText(failure)).toBe(PLAIN_FAILURE_TEXT);
  });

  it("keeps the stored auth profile key when config does not set an apiKey", async () => {
    await writeAuthProfiles(KEY_1);
    const cfg = providerConfig({ baseUrl: URL_A });
    applyHotReload(cfg);
    expect(await runTurn(cfg, "turn-1")).toEqual({ baseUrl: URL_A, apiKey: KEY_1 });
  });
});
