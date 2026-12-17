import type { StreamFn } from "@mariozechner/pi-agent-core";
import {
  convertMessages as convertOpenAiCompletionsMessages,
  streamAnthropic,
  type Context,
  type Model,
} from "@mariozechner/pi-ai";
import { describe, expect, it } from "vitest";
import { createKeepThinkingWrapper, normalizeKeepThinkingModelId } from "./keep-thinking.js";

type Api = "anthropic-messages" | "openai-completions";

function makeModel(api: Api, id: string, provider = "llamacpp"): Model<Api> {
  return {
    id,
    name: id,
    api,
    provider,
    baseUrl: "http://127.0.0.1:9/v1",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32_000,
    maxTokens: 4096,
  } as Model<Api>;
}

function assistantTurn(params: {
  api: Api;
  provider: string;
  model: string;
  thinking: string;
  signature?: string;
  text?: string;
}) {
  return {
    role: "assistant" as const,
    api: params.api,
    provider: params.provider,
    model: params.model,
    content: [
      { type: "thinking" as const, thinking: params.thinking, thinkingSignature: params.signature },
      { type: "text" as const, text: params.text ?? "done" },
    ],
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop" as const,
    timestamp: 1,
  };
}

function contextWith(turns: ReturnType<typeof assistantTurn>[]): Context {
  const messages: Context["messages"] = [];
  for (const turn of turns) {
    messages.push({ role: "user", content: "next", timestamp: 1 });
    messages.push(turn as Context["messages"][number]);
  }
  messages.push({ role: "user", content: "go on", timestamp: 1 });
  return { systemPrompt: "sys", messages };
}

/** Builds the anthropic-messages request body through the model library and the wrapper. */
async function anthropicPayload(model: Model<Api>, context: Context) {
  let captured: Record<string, unknown> | undefined;
  const base: StreamFn = (m, c, o) => streamAnthropic(m as Model<"anthropic-messages">, c, o);
  const stream = createKeepThinkingWrapper(base)(model, context, {
    apiKey: "x",
    onPayload: (payload: unknown) => {
      captured = structuredClone(payload) as Record<string, unknown>;
      throw new Error("stop before network");
    },
  });
  await (stream as unknown as { result: () => Promise<unknown> }).result();
  expect(captured).toBeDefined();
  return captured as { messages: Array<{ role: string; content: unknown }> };
}

/** Builds the openai-completions messages through the model library and the wrapper. */
function openAiMessages(model: Model<Api>, context: Context) {
  let seen: Context | undefined;
  const base: StreamFn = (_m, c) => {
    seen = c;
    return undefined as unknown as ReturnType<StreamFn>;
  };
  void createKeepThinkingWrapper(base)(model, context, {});
  return convertOpenAiCompletionsMessages(
    model as Model<"openai-completions">,
    seen as Context,
    {
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: false,
      supportsUsageInStreaming: false,
      maxTokensField: "max_tokens",
      requiresToolResultName: false,
      requiresAssistantAfterToolResult: false,
      requiresThinkingAsText: false,
      thinkingFormat: "openai",
      openRouterRouting: {},
      vercelGatewayRouting: {},
      supportsStrictMode: false,
      reasoningEffortMap: {},
    } as never,
  ) as unknown as Array<Record<string, unknown>>;
}

function assistantBlocks(payload: { messages: Array<{ role: string; content: unknown }> }) {
  return payload.messages
    .filter((m) => m.role === "assistant")
    .map((m) => m.content as Array<Record<string, unknown>>);
}

function allText(blocks: Array<Array<Record<string, unknown>>>): string {
  return blocks
    .flat()
    .filter((b) => b.type === "text")
    .map((b) => String(b.text))
    .join("\n");
}

describe("normalizeKeepThinkingModelId", () => {
  it("strips path and .gguf suffix and lowercases", () => {
    expect(normalizeKeepThinkingModelId("/models/Qwen4-35B-A3B-Q4_K_M.gguf")).toBe(
      "qwen4-35b-a3b-q4_k_m",
    );
    expect(normalizeKeepThinkingModelId("Qwen4-35B-A3B-Q4_K_M")).toBe("qwen4-35b-a3b-q4_k_m");
  });
});

describe("keep-thinking: anthropic-messages", () => {
  const qwen = makeModel("anthropic-messages", "Qwen4-35B-A3B.gguf");

  it("sends same-model thinking with an empty signature as a thinking block, never as text", async () => {
    const payload = await anthropicPayload(
      qwen,
      contextWith([
        assistantTurn({
          api: "anthropic-messages",
          provider: "llamacpp",
          model: "Qwen4-35B-A3B.gguf",
          thinking: "plan A",
          signature: "",
        }),
      ]),
    );
    const blocks = assistantBlocks(payload);
    expect(blocks[0]).toContainEqual({ type: "thinking", thinking: "plan A", signature: "" });
    expect(allText(blocks)).not.toContain("plan A");
  });

  it("keeps reasoning from another provider entry, wire format or id spelling of the same model", async () => {
    const payload = await anthropicPayload(
      qwen,
      contextWith([
        assistantTurn({
          api: "openai-completions",
          provider: "local-oai",
          model: "/srv/models/qwen4-35b-a3b.GGUF",
          thinking: "from completions",
          signature: "reasoning_content",
        }),
        assistantTurn({
          api: "anthropic-messages",
          provider: "other-entry",
          model: "QWEN4-35B-A3B",
          thinking: "from other entry",
        }),
      ]),
    );
    const blocks = assistantBlocks(payload);
    expect(blocks[0]).toContainEqual({
      type: "thinking",
      thinking: "from completions",
      signature: "",
    });
    expect(blocks[1]).toContainEqual({
      type: "thinking",
      thinking: "from other entry",
      signature: "",
    });
    expect(allText(blocks)).not.toMatch(/from completions|from other entry/);
  });

  it("drops reasoning from a different model instead of sending it as text", async () => {
    const payload = await anthropicPayload(
      qwen,
      contextWith([
        assistantTurn({
          api: "anthropic-messages",
          provider: "anthropic",
          model: "claude-opus-5",
          thinking: "foreign thought",
          signature: "sig",
        }),
      ]),
    );
    const blocks = assistantBlocks(payload);
    expect(JSON.stringify(blocks)).not.toContain("foreign thought");
    expect(allText(blocks)).toContain("done");
  });

  it("does not send empty reasoning", async () => {
    const payload = await anthropicPayload(
      qwen,
      contextWith([
        assistantTurn({
          api: "anthropic-messages",
          provider: "llamacpp",
          model: "Qwen4-35B-A3B.gguf",
          thinking: "  ",
          signature: "",
        }),
      ]),
    );
    expect(
      assistantBlocks(payload)
        .flat()
        .some((b) => b.type === "thinking"),
    ).toBe(false);
  });

  it("leaves non-Qwen models to the model library (Gemma still turns signature-less thinking into text)", async () => {
    const gemma = makeModel("anthropic-messages", "gemma-4-27b.gguf");
    const payload = await anthropicPayload(
      gemma,
      contextWith([
        assistantTurn({
          api: "anthropic-messages",
          provider: "llamacpp",
          model: "gemma-4-27b.gguf",
          thinking: "gemma thought",
          signature: "",
        }),
      ]),
    );
    expect(
      assistantBlocks(payload)
        .flat()
        .some((b) => b.type === "thinking"),
    ).toBe(false);
  });
});

describe("keep-thinking: openai-completions", () => {
  const qwen = makeModel("openai-completions", "qwen4-35b-a3b.gguf");

  it("sends past reasoning in reasoning_content, including from another provider entry or wire format", () => {
    const messages = openAiMessages(
      qwen,
      contextWith([
        assistantTurn({
          api: "anthropic-messages",
          provider: "llamacpp-anth",
          model: "/models/Qwen4-35B-A3B.gguf",
          thinking: "from anthropic wire",
          signature: "",
        }),
        assistantTurn({
          api: "openai-completions",
          provider: "llamacpp",
          model: "qwen4-35b-a3b.gguf",
          thinking: "same entry",
          signature: "reasoning_content",
        }),
      ]),
    );
    const assistants = messages.filter((m) => m.role === "assistant");
    expect(assistants[0].reasoning_content).toBe("from anthropic wire");
    expect(assistants[1].reasoning_content).toBe("same entry");
    expect(JSON.stringify(assistants.map((m) => m.content))).not.toMatch(
      /from anthropic wire|same entry/,
    );
  });

  it("drops reasoning from a different model instead of sending it as text", () => {
    const messages = openAiMessages(
      qwen,
      contextWith([
        assistantTurn({
          api: "openai-completions",
          provider: "openai",
          model: "gpt-6.2",
          thinking: "foreign thought",
          signature: "reasoning_content",
        }),
      ]),
    );
    expect(JSON.stringify(messages)).not.toContain("foreign thought");
  });

  it("leaves non-Qwen models untouched", () => {
    const gemma = makeModel("openai-completions", "gemma-4-27b.gguf");
    const context = contextWith([
      assistantTurn({
        api: "anthropic-messages",
        provider: "x",
        model: "gemma-4-27b.gguf",
        thinking: "t",
        signature: "",
      }),
    ]);
    let seen: Context | undefined;
    void createKeepThinkingWrapper((_m, c) => {
      seen = c;
      return undefined as unknown as ReturnType<StreamFn>;
    })(gemma, context, {});
    expect(seen).toBe(context);
  });
});
