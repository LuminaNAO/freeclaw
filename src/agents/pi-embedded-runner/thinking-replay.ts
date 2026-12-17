import { randomUUID } from "node:crypto";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import { streamSimple } from "@mariozechner/pi-ai";
import { keepsThinkingBlocksForModel } from "../provider-capabilities.js";

/**
 * Models that keep their reasoning in history (Qwen) must get it back on the
 * wire as reasoning, never as plain text:
 * - openai-completions: in the field the server streamed it in
 *   (`reasoning_content` for llama.cpp), not in `content`;
 * - anthropic-messages: as a `thinking` block without signature.
 * Empty reasoning is not sent.
 *
 * pi-ai turns thinking blocks into text when they come from another model or,
 * on anthropic-messages, when they carry no signature (llama.cpp streams an
 * empty one). So each such block is carried through pi-ai as a marked text
 * block and turned back into reasoning on the outgoing payload.
 */

const OPENAI_REASONING_FIELDS = ["reasoning_content", "reasoning", "reasoning_text"] as const;
const DEFAULT_OPENAI_REASONING_FIELD = "reasoning_content";

type ThinkingBlock = {
  type: "thinking";
  thinking?: unknown;
  thinkingSignature?: unknown;
  redacted?: unknown;
};

type AssistantLike = {
  role: "assistant";
  content: unknown[];
  provider?: unknown;
  api?: unknown;
  model?: unknown;
};

function isThinkingBlock(block: unknown): block is ThinkingBlock {
  return !!block && typeof block === "object" && (block as { type?: unknown }).type === "thinking";
}

function isAssistantLike(message: unknown): message is AssistantLike {
  return (
    !!message &&
    typeof message === "object" &&
    (message as { role?: unknown }).role === "assistant" &&
    Array.isArray((message as { content?: unknown }).content)
  );
}

function resolveOpenAiReasoningField(signature: unknown): string {
  return typeof signature === "string" &&
    (OPENAI_REASONING_FIELDS as readonly string[]).includes(signature)
    ? signature
    : DEFAULT_OPENAI_REASONING_FIELD;
}

function hasSignature(block: ThinkingBlock): boolean {
  return typeof block.thinkingSignature === "string" && block.thinkingSignature.trim().length > 0;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

type Markers = {
  open: (field: string) => string;
  close: string;
  pattern: () => RegExp;
};

function createMarkers(): Markers {
  const nonce = randomUUID();
  const close = `</oc-reasoning:${nonce}>`;
  return {
    open: (field) => `<oc-reasoning:${nonce}:${field}>`,
    close,
    pattern: () =>
      new RegExp(
        `<oc-reasoning:${escapeRegExp(nonce)}:([a-z_]+)>([\\s\\S]*?)${escapeRegExp(close)}`,
        "g",
      ),
  };
}

/**
 * Replace the thinking blocks pi-ai would not send as reasoning with marked
 * text blocks. Returns the original array when nothing changed.
 */
function markThinkingBlocks(params: {
  messages: unknown[];
  api: string;
  model: { provider?: unknown; api?: unknown; id?: unknown };
  markers: Markers;
}): unknown[] {
  const { messages, api, model, markers } = params;
  let touched = false;
  const out = messages.map((message) => {
    if (!isAssistantLike(message)) {
      return message;
    }
    const isSameModel =
      message.provider === model.provider &&
      message.api === model.api &&
      message.model === model.id;
    let changed = false;
    const content = message.content.map((block) => {
      if (!isThinkingBlock(block) || block.redacted) {
        return block;
      }
      if (typeof block.thinking !== "string" || block.thinking.trim().length === 0) {
        // Empty reasoning is not sent; pi-ai drops these blocks.
        return block;
      }
      if (api === "anthropic-messages" && isSameModel && hasSignature(block)) {
        // pi-ai already replays signed thinking for the same model.
        return block;
      }
      const field =
        api === "openai-completions"
          ? resolveOpenAiReasoningField(block.thinkingSignature)
          : "thinking";
      changed = true;
      return { type: "text", text: `${markers.open(field)}${block.thinking}${markers.close}` };
    });
    if (!changed) {
      return message;
    }
    touched = true;
    return { ...message, content };
  });
  return touched ? out : messages;
}

function restoreOpenAiPayload(
  payload: Record<string, unknown>,
  markers: Markers,
  emptyContent: "" | null,
): void {
  const messages = payload.messages;
  if (!Array.isArray(messages)) {
    return;
  }
  const kept: unknown[] = [];
  for (const message of messages) {
    if (!message || typeof message !== "object") {
      kept.push(message);
      continue;
    }
    const msg = message as Record<string, unknown>;
    if (msg.role !== "assistant") {
      kept.push(msg);
      continue;
    }
    const reasoning = new Map<string, string[]>();
    const strip = (text: string): string =>
      text.replace(markers.pattern(), (_match, field: string, thinking: string) => {
        const parts = reasoning.get(field) ?? [];
        parts.push(thinking);
        reasoning.set(field, parts);
        return "";
      });
    if (typeof msg.content === "string") {
      const text = strip(msg.content);
      msg.content = text.length > 0 ? text : emptyContent;
    } else if (Array.isArray(msg.content)) {
      const parts = msg.content
        .map((part) => {
          if (
            part &&
            typeof part === "object" &&
            (part as { type?: unknown }).type === "text" &&
            typeof (part as { text?: unknown }).text === "string"
          ) {
            return { ...part, text: strip((part as { text: string }).text) };
          }
          return part;
        })
        .filter(
          (part) =>
            !(
              part &&
              typeof part === "object" &&
              (part as { type?: unknown }).type === "text" &&
              (part as { text?: unknown }).text === ""
            ),
        );
      msg.content = parts.length > 0 ? parts : emptyContent;
    }
    if (reasoning.size === 0) {
      kept.push(msg);
      continue;
    }
    for (const [field, parts] of reasoning) {
      const existing = typeof msg[field] === "string" ? [msg[field]] : [];
      msg[field] = [...existing, ...parts].join("\n");
    }
    // Same rule as pi-ai: an assistant turn needs content or tool calls.
    const hasContent =
      msg.content !== null &&
      msg.content !== undefined &&
      (typeof msg.content === "string" || Array.isArray(msg.content)) &&
      msg.content.length > 0;
    const hasToolCalls = Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
    if (!hasContent && !hasToolCalls) {
      continue;
    }
    kept.push(msg);
  }
  payload.messages = kept;
}

function restoreAnthropicPayload(payload: Record<string, unknown>, markers: Markers): void {
  const messages = payload.messages;
  if (!Array.isArray(messages)) {
    return;
  }
  for (const message of messages) {
    if (!message || typeof message !== "object") {
      continue;
    }
    const msg = message as Record<string, unknown>;
    if (msg.role !== "assistant" || !Array.isArray(msg.content)) {
      continue;
    }
    const next: unknown[] = [];
    for (const block of msg.content) {
      if (
        !block ||
        typeof block !== "object" ||
        (block as { type?: unknown }).type !== "text" ||
        typeof (block as { text?: unknown }).text !== "string"
      ) {
        next.push(block);
        continue;
      }
      const text = (block as { text: string }).text;
      let rest = text;
      const thinking: string[] = [];
      rest = text.replace(markers.pattern(), (_match, _field: string, value: string) => {
        thinking.push(value);
        return "";
      });
      for (const value of thinking) {
        next.push({ type: "thinking", thinking: value });
      }
      if (thinking.length === 0) {
        next.push(block);
      } else if (rest.trim().length > 0) {
        next.push({ ...block, text: rest });
      }
    }
    msg.content = next;
  }
}

/**
 * Wrap a stream function so models that keep their reasoning in history send
 * it back as reasoning on openai-completions and anthropic-messages.
 */
export function createThinkingReplayWrapper(baseStreamFn: StreamFn | undefined): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, options) => {
    const api = model.api;
    if (
      (api !== "openai-completions" && api !== "anthropic-messages") ||
      !keepsThinkingBlocksForModel(model.id)
    ) {
      return underlying(model, context, options);
    }
    const compat = (
      model as {
        compat?: { requiresAssistantAfterToolResult?: boolean; requiresThinkingAsText?: boolean };
      }
    ).compat;
    const messages = (context as { messages?: unknown }).messages;
    // An explicitly configured requiresThinkingAsText model keeps pi-ai's text replay.
    if (!Array.isArray(messages) || compat?.requiresThinkingAsText) {
      return underlying(model, context, options);
    }
    const markers = createMarkers();
    const marked = markThinkingBlocks({ messages, api, model, markers });
    if (marked === messages) {
      return underlying(model, context, options);
    }
    const emptyContent: "" | null = compat?.requiresAssistantAfterToolResult ? "" : null;
    const originalOnPayload = options?.onPayload;
    return underlying(model, { ...context, messages: marked } as typeof context, {
      ...options,
      onPayload: (payload, payloadModel) => {
        if (payload && typeof payload === "object") {
          if (api === "openai-completions") {
            restoreOpenAiPayload(payload as Record<string, unknown>, markers, emptyContent);
          } else {
            restoreAnthropicPayload(payload as Record<string, unknown>, markers);
          }
        }
        return originalOnPayload?.(payload, payloadModel ?? model);
      },
    });
  };
}
