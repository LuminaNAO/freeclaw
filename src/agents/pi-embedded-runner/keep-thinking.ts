import type { StreamFn } from "@mariozechner/pi-agent-core";
import { keepsThinkingBlocksForModel } from "../provider-capabilities.js";
import { streamWithPayloadPatch } from "./stream-payload-utils.js";

// Models with the keep-thinking hint (Qwen) must see their past reasoning as
// reasoning on every wire format, never as text (docs/design/qwen-keep-thinking.md §2).
// The model library only replays thinking as thinking when provider, api and
// model id all match, and on anthropic-messages only with a non-empty signature.

type Model = Parameters<StreamFn>[0];
type Context = Parameters<StreamFn>[1];

const OPENAI_REASONING_FIELDS = new Set(["reasoning_content", "reasoning", "reasoning_text"]);
// Placeholder signature so the model library keeps the block as `thinking`;
// the payload patch below puts the empty signature llama.cpp streamed back.
const EMPTY_SIGNATURE_PLACEHOLDER = "openclaw-keep-thinking-empty-signature";

export function normalizeKeepThinkingModelId(modelId: unknown): string {
  if (typeof modelId !== "string") {
    return "";
  }
  const base = modelId.trim().split(/[\\/]/).pop() ?? "";
  return base.replace(/\.gguf$/i, "").toLowerCase();
}

function appliesTo(model: Model): boolean {
  return (
    (model?.api === "anthropic-messages" || model?.api === "openai-completions") &&
    keepsThinkingBlocksForModel(model.id)
  );
}

type Block = {
  type?: unknown;
  thinking?: unknown;
  thinkingSignature?: unknown;
  redacted?: unknown;
};

/**
 * Prepare past assistant turns for a keep-thinking model: turns from the same
 * model id are re-labelled as the current provider/api/model so their thinking
 * goes out as reasoning; thinking from any other model is dropped (never text).
 * Returns the original array when nothing changes.
 */
export function prepareKeptThinkingMessages(messages: unknown[], model: Model): unknown[] {
  if (!appliesTo(model)) {
    return messages;
  }
  const targetId = normalizeKeepThinkingModelId(model.id);
  const isAnthropic = model.api === "anthropic-messages";
  let touched = false;
  const out = messages.map((msg) => {
    const m = msg as {
      role?: unknown;
      content?: unknown;
      provider?: unknown;
      api?: unknown;
      model?: unknown;
    };
    if (!m || m.role !== "assistant" || !Array.isArray(m.content)) {
      return msg;
    }
    const content = m.content as Block[];
    if (!content.some((b) => b?.type === "thinking")) {
      return msg;
    }
    touched = true;
    if (normalizeKeepThinkingModelId(m.model) !== targetId) {
      return { ...m, content: content.filter((b) => b?.type !== "thinking") };
    }
    const nextContent = content.map((b) => {
      if (b?.type !== "thinking" || b.redacted) {
        return b;
      }
      const signature = typeof b.thinkingSignature === "string" ? b.thinkingSignature : "";
      if (isAnthropic) {
        // Qwen carries no Anthropic signature; llama.cpp streams an empty one.
        return { ...b, thinkingSignature: EMPTY_SIGNATURE_PLACEHOLDER };
      }
      if (!OPENAI_REASONING_FIELDS.has(signature)) {
        return { ...b, thinkingSignature: "reasoning_content" };
      }
      return b;
    });
    return {
      ...m,
      provider: model.provider,
      api: model.api,
      model: model.id,
      content: nextContent,
    };
  });
  return touched ? out : messages;
}

function restoreEmptyThinkingSignatures(payload: Record<string, unknown>): void {
  const messages = payload.messages;
  if (!Array.isArray(messages)) {
    return;
  }
  for (const msg of messages) {
    const content = (msg as { content?: unknown })?.content;
    if (!Array.isArray(content)) {
      continue;
    }
    for (const block of content) {
      const b = block as { type?: unknown; signature?: unknown };
      if (b?.type === "thinking" && b.signature === EMPTY_SIGNATURE_PLACEHOLDER) {
        b.signature = "";
      }
    }
  }
}

export function createKeepThinkingWrapper(inner: StreamFn): StreamFn {
  return (model, context, options) => {
    if (!appliesTo(model)) {
      return inner(model, context, options);
    }
    const messages = (context as unknown as { messages?: unknown })?.messages;
    const nextContext = Array.isArray(messages)
      ? ({
          ...(context as unknown as Record<string, unknown>),
          messages: prepareKeptThinkingMessages(messages, model),
        } as unknown as Context)
      : context;
    if (model.api !== "anthropic-messages") {
      return inner(model, nextContext, options);
    }
    return streamWithPayloadPatch(
      inner,
      model,
      nextContext,
      options,
      restoreEmptyThinkingSignatures,
    );
  };
}
