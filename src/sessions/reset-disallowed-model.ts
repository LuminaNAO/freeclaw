import {
  buildAllowedModelSet,
  findNormalizedProviderValue,
  modelKey,
  normalizeModelRef,
  normalizeProviderId,
  resolveDefaultModelForAgent,
} from "../agents/model-selection.js";
import { wasModelProviderRemoved } from "../agents/removed-model-providers.js";
import { getRuntimeConfigSnapshot, type OpenClawConfig } from "../config/config.js";
import { updateSessionStore, type SessionEntry } from "../config/sessions.js";
import { applyModelOverrideToSessionEntry } from "./model-overrides.js";

/** Recheck a proposed destructive reset against current policy and the entry inside the store lock. */
export async function resetDisallowedModelOverride(params: {
  cfg: OpenClawConfig;
  agentId?: string;
  entry: SessionEntry;
  sessionKey: string;
  storePath?: string;
}) {
  const reset = (entry?: SessionEntry) => {
    if (
      !entry?.modelOverride ||
      entry.modelOverride !== params.entry.modelOverride ||
      entry.providerOverride !== params.entry.providerOverride
    ) {
      return false;
    }
    const cfg = getRuntimeConfigSnapshot() ?? params.cfg;
    const defaults = resolveDefaultModelForAgent({ cfg, agentId: params.agentId });
    const ref = normalizeModelRef(entry.providerOverride || defaults.provider, entry.modelOverride);
    const allowed = buildAllowedModelSet({
      cfg,
      catalog: [],
      defaultProvider: defaults.provider,
      defaultModel: defaults.model,
      agentId: params.agentId,
    });
    if (allowed.allowAny || allowed.allowedKeys.has(modelKey(ref.provider, ref.model))) {
      return false;
    }
    const selection = { ...defaults, isDefault: true };
    applyModelOverrideToSessionEntry({ entry, selection });
    if (entry !== params.entry) {
      applyModelOverrideToSessionEntry({ entry: params.entry, selection });
    }
    return true;
  };
  return params.storePath
    ? updateSessionStore(params.storePath, (store) => reset(store[params.sessionKey]))
    : reset(params.entry);
}

/**
 * A stored override whose provider was removed from config `models.providers` by a hot reload and
 * is not provided any other way (not back in config, not in the model catalog, not the default).
 * The override is reset to the agent default inside the store lock, so the next turn runs instead
 * of failing on an unknown model. A model merely missing from the catalog is never reset here.
 *
 * Returns the removed `provider/model` label when the override was reset, else undefined.
 */
export async function resetRemovedProviderOverride(params: {
  cfg: OpenClawConfig;
  agentId?: string;
  entry: SessionEntry;
  sessionKey: string;
  storePath?: string;
  catalog?: ReadonlyArray<{ provider: string }> | null;
}): Promise<string | undefined> {
  const pinnedProvider = params.entry.providerOverride?.trim();
  if (!pinnedProvider || !wasModelProviderRemoved(pinnedProvider)) {
    return undefined;
  }
  const catalogProviders = new Set(
    (params.catalog ?? []).map((entry) => normalizeProviderId(entry.provider)),
  );
  let removedLabel: string | undefined;
  const reset = (entry?: SessionEntry) => {
    if (
      !entry?.modelOverride ||
      entry.modelOverride !== params.entry.modelOverride ||
      entry.providerOverride !== params.entry.providerOverride
    ) {
      return false;
    }
    const cfg = getRuntimeConfigSnapshot() ?? params.cfg;
    const defaults = resolveDefaultModelForAgent({ cfg, agentId: params.agentId });
    const ref = normalizeModelRef(entry.providerOverride || defaults.provider, entry.modelOverride);
    const provider = normalizeProviderId(ref.provider);
    if (
      !wasModelProviderRemoved(provider) ||
      provider === normalizeProviderId(defaults.provider) ||
      catalogProviders.has(provider) ||
      findNormalizedProviderValue(cfg.models?.providers, provider)
    ) {
      return false;
    }
    const selection = { ...defaults, isDefault: true };
    applyModelOverrideToSessionEntry({ entry, selection });
    if (entry !== params.entry) {
      applyModelOverrideToSessionEntry({ entry: params.entry, selection });
    }
    removedLabel = `${ref.provider}/${ref.model}`;
    return true;
  };
  const didReset = params.storePath
    ? await updateSessionStore(params.storePath, (store) => reset(store[params.sessionKey]))
    : reset(params.entry);
  return didReset ? removedLabel : undefined;
}

// Model refs named in the chat line: a closed charset and bounded length, else left out.
const MODEL_REF_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/;

/** The one line a chat gets when its pinned model's provider was removed from config. */
export function formatRemovedModelNotice(params: {
  removed: string;
  defaultProvider: string;
  defaultModel: string;
}): string {
  const removed = MODEL_REF_SHAPE.test(params.removed) ? ` (${params.removed})` : "";
  const fallback = `${params.defaultProvider}/${params.defaultModel}`;
  const target = MODEL_REF_SHAPE.test(fallback) ? ` (${fallback})` : "";
  return `The model this chat was set to${removed} is no longer configured, so it is back on the default model${target}.`;
}
