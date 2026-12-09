import { getRuntimeConfigSnapshot, type OpenClawConfig } from "../config/config.js";

/**
 * Overlay the active runtime config's `models` section onto a config object a caller captured earlier.
 *
 * Long-running callers (channel monitors, plugin services) keep the config object they were started
 * with and pass it into every agent turn. A hot reload of `models.providers.<id>.baseUrl` / `.apiKey`
 * swaps the runtime snapshot but does not restart those callers, so without this overlay the turn keeps
 * resolving the old endpoint and key, and the models.json merge re-applies the old values on top of
 * the new source config. Providers only present in the caller's config are kept.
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
  const liveProviders = liveModels.providers;
  const callerProviders = config.models?.providers;
  return {
    ...config,
    models: {
      ...config.models,
      ...liveModels,
      ...(liveProviders || callerProviders
        ? { providers: { ...callerProviders, ...liveProviders } }
        : {}),
    },
  };
}
