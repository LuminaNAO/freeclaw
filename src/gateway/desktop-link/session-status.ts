import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import { DEFAULT_PROVIDER } from "../../agents/defaults.js";
import { modelKey, parseModelRef, resolveThinkingDefault } from "../../agents/model-selection.js";
import { getFollowupQueueDepth } from "../../auto-reply/reply/queue/enqueue.js";
import { readCollaborationStatus } from "../../collaboration/manager.js";
import type { OpenClawConfig } from "../../config/config.js";
import { resolveFreshSessionTotalTokens } from "../../config/sessions/types.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { resolveSessionContextWindowSummary } from "../../sessions/context-limit-summary.js";
import { resolveEffectiveSessionModel } from "../../sessions/effective-model.js";
import type { DesktopStoredStatus } from "./protocol.js";

/**
 * collaboration-mode §2: the configured alias whose target equals `provider/model` (first match in
 * `agents.defaults.models` order), else null.
 */
export function resolveDesktopModelAlias(
  cfg: OpenClawConfig | undefined,
  provider: string | undefined,
  model: string | undefined,
): string | null {
  if (!cfg || !provider || !model) {
    return null;
  }
  const target = modelKey(provider, model).toLowerCase();
  for (const [key, entry] of Object.entries(cfg.agents?.defaults?.models ?? {})) {
    const raw = (entry as { alias?: unknown } | undefined)?.alias;
    const alias = typeof raw === "string" ? raw.trim() : "";
    if (!alias) {
      continue;
    }
    const ref = parseModelRef(key, DEFAULT_PROVIDER);
    if (ref && modelKey(ref.provider, ref.model).toLowerCase() === target) {
      return alias;
    }
  }
  return null;
}

/** §4 `status` for one session, read from the session store (read-only; no working state). */
export function readDesktopSessionStatus(
  sessionKey: string,
  cfg: OpenClawConfig,
  entry?: SessionEntry,
): DesktopStoredStatus {
  try {
    const ref = resolveEffectiveSessionModel({
      cfg,
      entry,
      sessionKey,
      agentId: resolveSessionAgentId({ config: cfg, sessionKey }),
    });
    const thinking =
      entry?.thinkingLevel ??
      resolveThinkingDefault({ cfg, provider: ref.provider, model: ref.model });
    const window = resolveSessionContextWindowSummary({
      cfg,
      provider: ref.provider,
      model: ref.model,
      entry,
    });
    return {
      sessionKey,
      model: ref.model ? `${ref.provider}/${ref.model}` : null,
      modelAlias: ref.model ? resolveDesktopModelAlias(cfg, ref.provider, ref.model) : null,
      thinking: thinking ?? null,
      contextUsed: resolveFreshSessionTotalTokens(entry) ?? null,
      contextLimit: window.tokens ?? null,
      compactions: entry?.compactionCount ?? 0,
      queueDepth: getFollowupQueueDepth(sessionKey),
      collaboration: readCollaborationStatus(sessionKey),
    };
  } catch {
    return {
      sessionKey,
      model: null,
      modelAlias: null,
      thinking: null,
      contextUsed: null,
      contextLimit: null,
      compactions: 0,
      queueDepth: 0,
      collaboration: readCollaborationStatus(sessionKey),
    };
  }
}
