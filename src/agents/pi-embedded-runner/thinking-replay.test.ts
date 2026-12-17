import type { AgentMessage } from "@mariozechner/pi-agent-core";
import { streamSimple, type Context, type Model } from "@mariozechner/pi-ai";
import { describe, expect, it } from "vitest";
import { resolveTranscriptPolicy } from "../transcript-policy.js";
import { createThinkingReplayWrapper } from "./thinking-replay.js";
import { dropThinkingBlocks } from "./thinking.js";

const QWEN = "Qwen4-35B-A3B-UD-Q4_K_XL.gguf";
const GEMMA = "gemma-4-26B-A4B-it-Q8_0.gguf";
const REASONING = "I should list the files first.";

type Api = "openai-completions" | "anthropic-messages";

function makeModel(api: Api, id: string): Model<Api> {
  return {
    id,
    name: id,
    api,
    provider: "llama.cpp",
    baseUrl: "http://127.0.0.1:1/v1",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32768,
    maxTokens: 4096,
  } as Model<Api>;
}

function assistant(
  api: Api,
  model: string,
  content: unknown[],
  extra?: Record<string, unknown>,
): AgentMessage {
  return {
    role: "assistant",
    content,
    api,
    provider: "llama.cpp",
    model,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse",
    timestamp: 1,
    ...extra,
  } as unknown as AgentMessage;
}

function history(api: Api, modelId: string, signature: string): AgentMessage[] {
  return [
    { role: "user", content: "list the files", timestamp: 1 } as AgentMessage,
    assistant(api, modelId, [
      { type: "thinking", thinking: REASONING, thinkingSignature: signature },
      { type: "toolCall", id: "call1", name: "ls", arguments: { path: "." } },
    ]),
    {
      role: "toolResult",
      toolCallId: "call1",
      toolName: "ls",
      content: [{ type: "text", text: "a.txt" }],
      isError: false,
      timestamp: 1,
    } as AgentMessage,
    assistant(
      api,
      modelId,
      [
        { type: "thinking", thinking: "   ", thinkingSignature: signature },
        { type: "text", text: "There is a.txt." },
      ],
      { stopReason: "stop" },
    ),
    { role: "user", content: "thanks", timestamp: 1 } as AgentMessage,
  ];
}

/** Run the real pi-ai serializer and capture the outgoing payload (no network). */
async function capturePayload(params: {
  api: Api;
  modelId: string;
  messages: AgentMessage[];
}): Promise<Record<string, unknown>> {
  const model = makeModel(params.api, params.modelId);
  const policy = resolveTranscriptPolicy({
    modelApi: params.api,
    provider: model.provider,
    modelId: model.id,
  });
  const messages = policy.dropThinkingBlocks
    ? dropThinkingBlocks(params.messages)
    : params.messages;
  const wrapped = createThinkingReplayWrapper(streamSimple);
  let captured: Record<string, unknown> | undefined;
  const stream = await wrapped(model, { messages } as Context, {
    apiKey: "test-key",
    onPayload: (payload) => {
      captured = structuredClone(payload) as Record<string, unknown>;
      throw new Error("stop before network");
    },
  });
  await stream.result();
  if (!captured) {
    throw new Error("no payload captured");
  }
  return captured;
}

function assistantTurns(payload: Record<string, unknown>): Array<Record<string, unknown>> {
  return (payload.messages as Array<Record<string, unknown>>).filter((m) => m.role === "assistant");
}

function contentText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
          ? (part as { text: string }).text
          : "",
      )
      .join("");
  }
  return "";
}

describe("Qwen keeps its reasoning in history", () => {
  it("keeps thinking blocks for Qwen on llama.cpp in both APIs; Gemma still drops them", () => {
    for (const modelApi of ["openai-completions", "anthropic-messages"] as const) {
      expect(
        resolveTranscriptPolicy({ modelApi, provider: "llama.cpp", modelId: QWEN })
          .dropThinkingBlocks,
      ).toBe(false);
      expect(
        resolveTranscriptPolicy({ modelApi, provider: "llama.cpp", modelId: GEMMA })
          .dropThinkingBlocks,
      ).toBe(true);
    }
  });

  it("openai-completions: past reasoning goes in reasoning_content, never in content", async () => {
    const payload = await capturePayload({
      api: "openai-completions",
      modelId: QWEN,
      messages: history("openai-completions", QWEN, "reasoning_content"),
    });
    const turns = assistantTurns(payload);
    expect(turns).toHaveLength(2);
    expect(turns[0].reasoning_content).toBe(REASONING);
    expect(turns[0].content).toBeNull();
    expect(turns[0].tool_calls).toHaveLength(1);
    // Empty reasoning is not sent.
    expect(turns[1]).not.toHaveProperty("reasoning_content");
    expect(turns[1].content).toBe("There is a.txt.");
    expect(JSON.stringify(payload)).not.toContain("oc-reasoning");
    for (const turn of turns) {
      expect(contentText(turn.content)).not.toContain(REASONING);
    }
  });

  it("openai-completions: reasoning from another model still goes in reasoning_content", async () => {
    const payload = await capturePayload({
      api: "openai-completions",
      modelId: QWEN,
      messages: history("openai-completions", "Qwen3.5-35B-A3B.gguf", "reasoning_content"),
    });
    const [first] = assistantTurns(payload);
    expect(first.reasoning_content).toBe(REASONING);
    expect(contentText(first.content)).not.toContain(REASONING);
  });

  it("anthropic-messages: past reasoning goes back as a thinking block without signature", async () => {
    // llama.cpp streams an empty signature for local models.
    const payload = await capturePayload({
      api: "anthropic-messages",
      modelId: QWEN,
      messages: history("anthropic-messages", QWEN, ""),
    });
    const turns = assistantTurns(payload);
    expect(turns).toHaveLength(2);
    expect(turns[0].content).toEqual([
      { type: "thinking", thinking: REASONING },
      { type: "tool_use", id: "call1", name: "ls", input: { path: "." } },
    ]);
    // Empty reasoning is not sent.
    expect(turns[1].content).toEqual([{ type: "text", text: "There is a.txt." }]);
    expect(JSON.stringify(payload)).not.toContain("oc-reasoning");
  });

  it("Gemma on llama.cpp sends no past reasoning in either API", async () => {
    for (const api of ["openai-completions", "anthropic-messages"] as const) {
      const payload = await capturePayload({
        api,
        modelId: GEMMA,
        messages: history(api, GEMMA, api === "openai-completions" ? "reasoning_content" : ""),
      });
      const serialized = JSON.stringify(payload);
      expect(serialized).not.toContain(REASONING);
      expect(serialized).not.toContain("reasoning_content");
      expect(serialized).not.toContain('"thinking"');
    }
  });
});
