import {
  buildAllowedModelSet,
  isCliProvider,
  modelKey,
  normalizeModelRef,
  resolveDefaultModelForAgent,
} from "../agents/model-selection.js";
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
  allowCli?: boolean;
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
    if (
      allowed.allowAny ||
      allowed.allowedKeys.has(modelKey(ref.provider, ref.model)) ||
      (params.allowCli && isCliProvider(ref.provider, cfg))
    ) {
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
