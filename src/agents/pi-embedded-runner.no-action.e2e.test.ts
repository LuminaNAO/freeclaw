/**
 * collaboration-mode §1 (runner side): `no_action` is always offered (any channel, with or without a
 * reply target) and ends the run with no message and no delivery, through the `no_reply` path.
 * Mock LLM → agent loop → tool execution → attempt result → run result.
 */
import path from "node:path";
import "./test-helpers/fast-coding-tools.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import {
  cleanupEmbeddedPiRunnerTestWorkspace,
  createEmbeddedPiRunnerOpenAiConfig,
  createEmbeddedPiRunnerTestWorkspace,
  type EmbeddedPiRunnerTestWorkspace,
  immediateEnqueue,
} from "./test-helpers/pi-embedded-runner-e2e-fixtures.js";

const toolCalls = vi.hoisted(() => ({
  exec: [] as unknown[],
  message: [] as unknown[],
}));

vi.mock("./bash-tools.js", async () => {
  const actual = await vi.importActual<typeof import("./bash-tools.js")>("./bash-tools.js");
  return {
    ...actual,
    createExecTool: () => ({
      name: "exec",
      label: "exec",
      description: "exec stub",
      parameters: { type: "object", properties: { command: { type: "string" } } },
      execute: async (_id: string, args: unknown) => {
        toolCalls.exec.push(args);
        return { content: [{ type: "text", text: "exec ok" }], details: { status: "completed" } };
      },
    }),
  };
});

vi.mock("./tools/message-tool.js", () => ({
  createMessageTool: () => ({
    name: "message",
    label: "message",
    description: "message stub",
    parameters: {
      type: "object",
      properties: { action: { type: "string" }, message: { type: "string" } },
    },
    execute: async (_id: string, args: unknown) => {
      toolCalls.message.push(args);
      return { content: [{ type: "text", text: '{"ok":true}' }], details: { ok: true } };
    },
  }),
}));

function createMockUsage(input: number, output: number) {
  return {
    input,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: input + output,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

type PlannedBlock =
  | { type: "text"; text: string }
  | { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> };
type PlannedMessage = { content: PlannedBlock[] };

let streamCallCount = 0;
let observedToolNames: string[][] = [];
let observedSystemPrompts: string[] = [];
let plan: PlannedMessage[] = [];

vi.mock("@mariozechner/pi-coding-agent", async () => {
  return await vi.importActual<typeof import("@mariozechner/pi-coding-agent")>(
    "@mariozechner/pi-coding-agent",
  );
});

vi.mock("@mariozechner/pi-ai", async () => {
  const actual = await vi.importActual<typeof import("@mariozechner/pi-ai")>("@mariozechner/pi-ai");
  const buildMessage = (
    model: { api: string; provider: string; id: string },
    planned: PlannedMessage,
  ) => {
    const hasToolCall = planned.content.some((block) => block.type === "toolCall");
    return {
      role: "assistant" as const,
      content: planned.content,
      stopReason: hasToolCall ? ("toolUse" as const) : ("stop" as const),
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: createMockUsage(1, 1),
      timestamp: Date.now(),
    };
  };
  const next = (model: { api: string; provider: string; id: string }) =>
    buildMessage(model, plan.shift() ?? { content: [{ type: "text", text: "Acknowledged." }] });
  return {
    ...actual,
    complete: async (model: { api: string; provider: string; id: string }) => {
      streamCallCount++;
      return next(model);
    },
    completeSimple: async (model: { api: string; provider: string; id: string }) => {
      streamCallCount++;
      return next(model);
    },
    streamSimple: (
      model: { api: string; provider: string; id: string },
      context: { systemPrompt?: string; tools?: Array<{ name?: string }> },
    ) => {
      streamCallCount++;
      observedToolNames.push((context.tools ?? []).map((tool) => tool.name ?? ""));
      observedSystemPrompts.push(context.systemPrompt ?? "");
      const message = next(model);
      const stream = actual.createAssistantMessageEventStream();
      queueMicrotask(() => {
        // Stream the text and tool calls like a provider would, so block streaming sees them.
        stream.push({ type: "start", partial: { ...message, content: [] } });
        const partialContent: PlannedBlock[] = [];
        message.content.forEach((block, contentIndex) => {
          partialContent.push(block);
          const partial = { ...message, content: partialContent.slice() };
          if (block.type === "text") {
            stream.push({ type: "text_start", contentIndex, partial });
            stream.push({ type: "text_delta", contentIndex, delta: block.text, partial });
            stream.push({ type: "text_end", contentIndex, content: block.text, partial });
          } else {
            stream.push({ type: "toolcall_start", contentIndex, partial });
            stream.push({ type: "toolcall_end", contentIndex, toolCall: block, partial });
          }
        });
        stream.push({
          type: "done",
          reason: message.stopReason === "toolUse" ? "toolUse" : "stop",
          message,
        });
        stream.end();
      });
      return stream;
    },
  };
});

let runEmbeddedPiAgent: typeof import("./pi-embedded-runner/run.js").runEmbeddedPiAgent;
let e2eWorkspace: EmbeddedPiRunnerTestWorkspace | undefined;
let agentDir: string;
let workspaceDir: string;

beforeAll(async () => {
  vi.useRealTimers();
  ({ runEmbeddedPiAgent } = await import("./pi-embedded-runner/run.js"));
  e2eWorkspace = await createEmbeddedPiRunnerTestWorkspace("openclaw-no-action-e2e-");
  ({ agentDir, workspaceDir } = e2eWorkspace);
}, 180_000);

afterAll(async () => {
  await cleanupEmbeddedPiRunnerTestWorkspace(e2eWorkspace);
  e2eWorkspace = undefined;
});

beforeEach(() => {
  streamCallCount = 0;
  observedToolNames = [];
  observedSystemPrompts = [];
  plan = [];
  toolCalls.exec.length = 0;
  toolCalls.message.length = 0;
});

let runCounter = 0;
async function run(params: {
  hasReplyTarget?: boolean;
  messageChannel?: string;
  onBlockReply?: (payload: { text?: string }) => void;
  onSilentReply?: () => void;
  blockStreaming?: "on" | "off";
  blockReplyBreak?: "text_end" | "message_end";
  sessionKey?: string;
  groupId?: string;
  mutateConfig?: (cfg: OpenClawConfig) => void;
}) {
  runCounter += 1;
  const sessionFile = path.join(workspaceDir, `session-no-action-${runCounter}.jsonl`);
  const sessionId = `no-action-e2e-${runCounter}`;
  const config = createEmbeddedPiRunnerOpenAiConfig(["mock-no-reply"]);
  params.mutateConfig?.(config);
  const result = await runEmbeddedPiAgent({
    sessionId,
    sessionKey: params.sessionKey ?? `agent:main:signal:direct:no-action-${runCounter}`,
    groupId: params.groupId,
    sessionFile,
    workspaceDir,
    config,
    prompt: "[collaboration] desk changed:\n@@ line 2\n+ A2: ok",
    provider: "openai",
    model: "mock-no-reply",
    timeoutMs: 10_000,
    agentDir,
    runId: `run-no-action-${runCounter}`,
    enqueue: immediateEnqueue,
    hasReplyTarget: params.hasReplyTarget ?? true,
    messageChannel: params.messageChannel ?? "signal",
    senderIsOwner: true,
    onBlockReply: params.onBlockReply,
    onSilentReply: params.onSilentReply,
    blockReplyBreak: params.blockReplyBreak ?? "text_end",
    blockStreaming: params.blockStreaming,
  });
  return { result, sessionFile, sessionId };
}

const noActionCall = (id = "tc-no-action"): PlannedBlock => ({
  type: "toolCall",
  id,
  name: "no_action",
  arguments: {},
});

describe("no_action e2e (collaboration-mode §1)", () => {
  it("is offered in every run, with or without a reply target, and on any channel", async () => {
    plan = [{ content: [{ type: "text", text: "ok" }] }];
    await run({ hasReplyTarget: false, messageChannel: "telegram" });
    plan = [{ content: [{ type: "text", text: "ok" }] }];
    await run({});
    expect(observedToolNames[0]).toContain("no_action");
    expect(observedToolNames[1]).toContain("no_action");
    expect(observedToolNames[1]).toContain("collaborate");
  });

  it("ends the run with no message and no delivery", async () => {
    const blocks: string[] = [];
    plan = [{ content: [{ type: "text", text: "Nothing to do here." }, noActionCall()] }];
    const { result } = await run({
      // Pending text of the message that calls no_action is dropped (no-reply-tool §4.4 path).
      blockStreaming: "on",
      blockReplyBreak: "message_end",
      onBlockReply: (p) => {
        if (p.text) {
          blocks.push(p.text);
        }
      },
    });
    expect(streamCallCount).toBe(1);
    expect(result.silent).toBe(true);
    expect(result.payloads).toBeUndefined();
    expect(result.didSendViaMessagingTool).toBeFalsy();
    expect(toolCalls.message).toEqual([]);
    expect(blocks).toEqual([]);
  });

  it("also ends a run that is not offered no_reply (no reply target)", async () => {
    plan = [{ content: [noActionCall()] }];
    const { result } = await run({ hasReplyTarget: false });
    expect(streamCallCount).toBe(1);
    expect(result.silent).toBe(true);
    expect(result.payloads).toBeUndefined();
  });
});
