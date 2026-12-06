// docs/design/gateway-plain-errors-and-stale-cwd.md §2: removing an agent by config hot reload never
// leaves any later run in the removed workspace.
import fs from "node:fs/promises";
import path from "node:path";
import "./test-helpers/fast-coding-tools.js";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import { buildGatewayReloadPlan, diffConfigPaths } from "../gateway/config-reload.js";
import { createGatewayReloadHandlers } from "../gateway/server-reload-handlers.js";
import {
  cleanupEmbeddedPiRunnerTestWorkspace,
  createEmbeddedPiRunnerOpenAiConfig,
  createEmbeddedPiRunnerTestWorkspace,
  type EmbeddedPiRunnerTestWorkspace,
  immediateEnqueue,
} from "./test-helpers/pi-embedded-runner-e2e-fixtures.js";

// A prompt containing `hold:<key>` makes the mock model wait until the test releases <key>.
const holds = new Map<string, { promise: Promise<void>; release: () => void }>();
function hold(key: string) {
  let release = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  holds.set(key, { promise, release });
  return release;
}

vi.mock("@mariozechner/pi-ai", async () => {
  const actual = await vi.importActual<typeof import("@mariozechner/pi-ai")>("@mariozechner/pi-ai");
  const usage = {
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 2,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  const reply = (model: { api: string; provider: string; id: string }) => ({
    role: "assistant" as const,
    content: [{ type: "text" as const, text: "ok" }],
    stopReason: "stop" as const,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage,
    timestamp: Date.now(),
  });
  const lastUserText = (context: { messages?: Array<{ role?: string; content?: unknown }> }) => {
    const last = [...(context.messages ?? [])].toReversed().find((m) => m.role === "user");
    const content = last?.content;
    if (typeof content === "string") {
      return content;
    }
    return Array.isArray(content)
      ? content.map((part) => (part as { text?: string }).text ?? "").join(" ")
      : "";
  };
  return {
    ...actual,
    complete: async (model: { api: string; provider: string; id: string }) => reply(model),
    completeSimple: async (model: { api: string; provider: string; id: string }) => reply(model),
    streamSimple: (
      model: { api: string; provider: string; id: string },
      context: { messages?: Array<{ role?: string; content?: unknown }> },
    ) => {
      const stream = actual.createAssistantMessageEventStream();
      const key = /hold:(\w+)/.exec(lastUserText(context))?.[1];
      void (async () => {
        if (key) {
          await holds.get(key)?.promise;
        }
        stream.push({ type: "done", reason: "stop", message: reply(model) });
        stream.end();
      })();
      return stream;
    },
  };
});

let runEmbeddedPiAgent: typeof import("./pi-embedded-runner/run.js").runEmbeddedPiAgent;
let e2e: EmbeddedPiRunnerTestWorkspace | undefined;
let runCounter = 0;

beforeAll(async () => {
  vi.useRealTimers();
  ({ runEmbeddedPiAgent } = await import("./pi-embedded-runner/run.js"));
  e2e = await createEmbeddedPiRunnerTestWorkspace("openclaw-agent-removal-");
}, 180_000);

afterAll(async () => {
  await cleanupEmbeddedPiRunnerTestWorkspace(e2e);
  e2e = undefined;
});

afterEach(() => {
  for (const entry of holds.values()) {
    entry.release();
  }
  holds.clear();
  vi.restoreAllMocks();
});

function workspaces() {
  const root = e2e!.tempRoot;
  return { a: path.join(root, "ws-a"), b: path.join(root, "ws-b") };
}

function cfgWithAgents(ids: Array<"a" | "b">): OpenClawConfig {
  const ws = workspaces();
  return {
    ...createEmbeddedPiRunnerOpenAiConfig(["mock-1"]),
    agents: { list: ids.map((id) => ({ id, workspace: ws[id], default: id === "a" })) },
  } as OpenClawConfig;
}

function createReloader(initialConfig: OpenClawConfig) {
  let current = initialConfig;
  const { applyHotReload } = createGatewayReloadHandlers({
    deps: {} as never,
    broadcast: () => {},
    getState: () =>
      ({
        hooksConfig: null,
        hookClientIpConfig: {},
        heartbeatRunner: { updateConfig: () => {} },
        cronState: {},
        browserControl: null,
        channelHealthMonitor: null,
      }) as never,
    setState: () => {},
    startChannel: async () => {},
    stopChannel: async () => {},
    logHooks: { info: () => {}, warn: () => {}, error: () => {} },
    logBrowser: { error: () => {} },
    logChannels: { info: () => {}, error: () => {} },
    logCron: { error: () => {} },
    logReload: { info: () => {}, warn: () => {} },
    createHealthMonitor: () => null as never,
    initialConfig,
  });
  return async (next: OpenClawConfig) => {
    const plan = buildGatewayReloadPlan(diffConfigPaths(current, next));
    expect(plan.restartGateway).toBe(false);
    current = next;
    await applyHotReload(plan, next);
  };
}

async function runAgent(agentId: "a" | "b", cfg: OpenClawConfig, prompt = "hello") {
  runCounter += 1;
  return await runEmbeddedPiAgent({
    sessionId: `session-${agentId}-${runCounter}`,
    sessionKey: `agent:${agentId}:main`,
    agentId,
    sessionFile: path.join(e2e!.tempRoot, `session-${agentId}-${runCounter}.jsonl`),
    workspaceDir: workspaces()[agentId],
    config: cfg,
    prompt,
    provider: "openai",
    model: "mock-1",
    timeoutMs: 10_000,
    agentDir: e2e!.agentDir,
    runId: `agent-removal-${runCounter}`,
    enqueue: immediateEnqueue,
  });
}

function expectOk(result: Awaited<ReturnType<typeof runAgent>>) {
  expect(result.payloads?.some((p) => p.isError)).toBeFalsy();
  expect(result.payloads?.map((p) => p.text)).toContain("ok");
}

describe("agent removed by hot reload (stale-cwd §2)", () => {
  it("add B, run B, remove B and delete its workspace, then A runs fine", async () => {
    const ws = workspaces();
    await fs.mkdir(ws.a, { recursive: true });
    const startCwd = process.cwd();
    const chdir = vi.spyOn(process, "chdir");
    const reload = createReloader(cfgWithAgents(["a"]));

    await reload(cfgWithAgents(["a", "b"]));
    expectOk(await runAgent("b", cfgWithAgents(["a", "b"])));

    await reload(cfgWithAgents(["a"]));
    await fs.rm(ws.b, { recursive: true, force: true });

    expectOk(await runAgent("a", cfgWithAgents(["a"])));
    expectOk(await runAgent("a", cfgWithAgents(["a"])));
    expect(process.cwd()).toBe(startCwd);
    expect(chdir).not.toHaveBeenCalled();
  }, 60_000);

  it("B removed while A is mid-run: A finishes and later A runs are fine", async () => {
    const ws = workspaces();
    await fs.mkdir(ws.a, { recursive: true });
    const startCwd = process.cwd();
    const chdir = vi.spyOn(process, "chdir");
    const reload = createReloader(cfgWithAgents(["a"]));
    await reload(cfgWithAgents(["a", "b"]));
    const both = cfgWithAgents(["a", "b"]);

    // B starts first, A starts while B runs, B ends, then B is removed while A is still running.
    const releaseB = hold("bee");
    const releaseA = hold("ay");
    const runB = runAgent("b", both, "hold:bee");
    await vi.waitFor(() => expect(holds.has("bee")).toBe(true));
    const runA = runAgent("a", both, "hold:ay");
    await new Promise((resolve) => setTimeout(resolve, 200));
    releaseB();
    expectOk(await runB);

    await reload(cfgWithAgents(["a"]));
    await fs.rm(ws.b, { recursive: true, force: true });
    releaseA();
    expectOk(await runA);

    expectOk(await runAgent("a", cfgWithAgents(["a"])));
    expect(process.cwd()).toBe(startCwd);
    expect(chdir).not.toHaveBeenCalled();
  }, 60_000);

  it("a run whose workspace was deleted recreates it and affects no other agent", async () => {
    const ws = workspaces();
    await fs.rm(ws.b, { recursive: true, force: true });
    expectOk(await runAgent("b", cfgWithAgents(["a", "b"])));
    await expect(fs.stat(ws.b)).resolves.toBeTruthy();
    expectOk(await runAgent("a", cfgWithAgents(["a", "b"])));
  }, 60_000);
});
