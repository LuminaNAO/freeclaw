import { completeSimple } from "@mariozechner/pi-ai";
import type { OpenClawConfig } from "../config/config.js";
import { ensureCustomApiRegistered } from "./custom-api-registry.js";
import { getApiKeyForModel, requireApiKey } from "./model-auth.js";
import type { ModelRef } from "./model-selection.js";
import { createConfiguredOllamaStreamFn } from "./ollama-stream.js";
import { resolveModel } from "./pi-embedded-runner/model.js";

/** One question to a model, outside any session and without tools; its text answer. */
export async function completeText(params: {
  cfg: OpenClawConfig;
  ref: ModelRef;
  agentDir?: string;
  system?: string;
  prompt: string;
  maxTokens: number;
  temperature?: number;
  signal: AbortSignal;
}): Promise<string> {
  const { cfg, ref, agentDir, signal } = params;
  const { model, error } = resolveModel(ref.provider, ref.model, agentDir, cfg);
  if (!model) {
    throw new Error(error ?? `Unknown model: ${ref.provider}/${ref.model}`);
  }
  const apiKey = requireApiKey(await getApiKeyForModel({ model, cfg, agentDir }), ref.provider);
  if (model.api === "ollama") {
    const providerBaseUrl = cfg.models?.providers?.[model.provider]?.baseUrl;
    ensureCustomApiRegistered(
      model.api,
      createConfiguredOllamaStreamFn({ model, providerBaseUrl }),
    );
  }
  const { content, stopReason, errorMessage } = await completeSimple(
    model,
    {
      systemPrompt: params.system,
      messages: [{ role: "user", content: params.prompt, timestamp: Date.now() }],
    },
    { apiKey, maxTokens: params.maxTokens, temperature: params.temperature, signal },
  );
  if (stopReason === "error" || stopReason === "aborted") {
    throw new Error(errorMessage ?? `model ${stopReason}`);
  }
  return content
    .flatMap((block) => (block.type === "text" ? [block.text.trim()] : []))
    .filter(Boolean)
    .join(" ")
    .trim();
}
