import { getRuntimeConfigSnapshot, type OpenClawConfig } from "../config/config.js";

/**
 * Overlay the active runtime config's `models` section onto a config object a caller captured earlier.
 *
 * Long-running callers (channel monitors, plugin services) keep the config object they were started
 * with and pass it into every agent turn. A hot reload of `models.providers` swaps the runtime
 * snapshot but does not restart those callers, so without this overlay the turn keeps resolving the
 * old endpoint and key, and the models.json merge re-applies the old values on top of the new
 * source config.
 *
 * The live `models.providers` map replaces the caller's map as a whole: a provider removed from
 * config is gone on the next turn, not kept alive through a caller's stale capture (which would
 * keep calling its old endpoint). A caller config without a live `models` section is left as is.
 */
export function withLiveModelProviders<T extends OpenClawConfig | undefined>(config: T): T {
  const live = getRuntimeConfigSnapshot();
  if (!config || !live || config === live) {
    return config;
  }
  const liveModels = live.models;
  if (!liveModels || config.models === liveModels) {
    return config;
  }
  const { providers: _callerProviders, ...callerModels } = config.models ?? {};
  return {
    ...config,
    models: {
      ...callerModels,
      ...liveModels,
    },
  };
}
