import {
  buildAllowedModelSet,
  buildModelAliasIndex,
  modelKey,
  resolveDefaultModelForAgent,
  resolveModelRefFromString,
  type ModelRef,
} from "../agents/model-selection.js";
import { resolveChannelModelOverride } from "../channels/model-overrides.js";
import type { OpenClawConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { resolveThreadParentSessionKey } from "./session-key-utils.js";

/**
 * §2.2: the session's own model, i.e. the model a normal message to that session would run on:
 * the session's stored model override (or its parent's), else the channel model override, else
 * the agent default. A stored override outside the model allowlist falls through to the channel
 * override, then the agent default.
 *
 * Shared by status and heartbeat compaction. Neither last-run metadata nor a per-job
 * model (such as heartbeat.model) selects the next normal turn.
 */
export function resolveEffectiveSessionModel(params: {
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  entry?: SessionEntry;
  store?: Record<string, SessionEntry | undefined>;
}): ModelRef {
  const { cfg, agentId, entry } = params;
  const defaults = resolveDefaultModelForAgent({ cfg, agentId });
  const defaultProvider = defaults.provider;

  const stored = resolveStoredOverride(entry, params.store, params.sessionKey);
  if (stored) {
    const provider = stored.provider || defaultProvider;
    const allowlist = cfg.agents?.defaults?.models ?? {};
    const allowed =
      Object.keys(allowlist).length === 0 ||
      buildAllowedModelSet({
        cfg,
        catalog: [],
        defaultProvider,
        defaultModel: defaults.model,
        agentId,
      }).allowedKeys.has(modelKey(provider, stored.model));
    if (allowed) {
      return { provider, model: stored.model };
    }
  }

  const channelOverride = resolveChannelModelOverride({
    cfg,
    channel: entry?.channel ?? entry?.origin?.provider ?? entry?.lastChannel,
    groupId: entry?.groupId,
    groupChannel: entry?.groupChannel,
    groupSubject: entry?.subject,
    // A thread session inherits its parent group's channel override, like a normal message.
    parentSessionKey: resolveThreadParentSessionKey(params.sessionKey),
  });
  if (channelOverride) {
    const resolved = resolveModelRefFromString({
      raw: channelOverride.model,
      defaultProvider,
      aliasIndex: buildModelAliasIndex({ cfg, defaultProvider }),
    });
    if (resolved) {
      return { provider: resolved.ref.provider, model: resolved.ref.model };
    }
  }

  return { provider: defaults.provider, model: defaults.model };
}

function resolveStoredOverride(
  entry: SessionEntry | undefined,
  store: Record<string, SessionEntry | undefined> | undefined,
  sessionKey: string,
): { provider?: string; model: string } | null {
  const direct = entry?.modelOverride?.trim();
  if (direct) {
    return { provider: entry?.providerOverride?.trim() || undefined, model: direct };
  }
  const parentKey = resolveThreadParentSessionKey(sessionKey);
  const parent = parentKey && parentKey !== sessionKey ? store?.[parentKey] : undefined;
  const parentModel = parent?.modelOverride?.trim();
  if (parentModel) {
    return { provider: parent?.providerOverride?.trim() || undefined, model: parentModel };
  }
  return null;
}
