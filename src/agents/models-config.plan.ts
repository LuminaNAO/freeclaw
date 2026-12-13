import type { OpenClawConfig } from "../config/config.js";
import { isRecord } from "../utils.js";
import { ensureAuthProfileStore, listProfilesForProvider } from "./auth-profiles.js";
import {
  mergeProviders,
  mergeWithExistingProviderSecrets,
  type ExistingProviderConfig,
} from "./models-config.merge.js";
import {
  enforceSourceManagedProviderSecrets,
  normalizeProviders,
  resolveImplicitProviders,
  type ProviderConfig,
} from "./models-config.providers.js";

type ModelsConfig = NonNullable<OpenClawConfig["models"]>;

/**
 * models.json records which providers it wrote from config `models.providers`, so a later merge can
 * tell a provider removed from config from one added to models.json by hand. The model registry
 * ignores unknown top-level keys.
 */
const MODELS_JSON_META_KEY = "openclaw";

function resolveConfiguredProviderKeys(models: OpenClawConfig["models"] | undefined): string[] {
  return Object.keys(models?.providers ?? {})
    .map((key) => key.trim())
    .filter(Boolean)
    .toSorted();
}

function readPreviouslyConfiguredProviders(existing: unknown): ReadonlySet<string> | undefined {
  const meta = isRecord(existing) ? existing[MODELS_JSON_META_KEY] : undefined;
  const keys = isRecord(meta) ? meta.configProviders : undefined;
  if (!Array.isArray(keys)) {
    return undefined;
  }
  return new Set(
    keys.filter((key): key is string => typeof key === "string").map((key) => key.trim()),
  );
}

export type ModelsJsonPlan =
  | {
      action: "skip";
    }
  | {
      action: "noop";
    }
  | {
      action: "write";
      contents: string;
    };

async function resolveProvidersForModelsJson(params: {
  cfg: OpenClawConfig;
  agentDir: string;
  env: NodeJS.ProcessEnv;
}): Promise<Record<string, ProviderConfig>> {
  const { cfg, agentDir, env } = params;
  const explicitProviders = cfg.models?.providers ?? {};
  const implicitProviders = await resolveImplicitProviders({
    agentDir,
    config: cfg,
    env,
    explicitProviders,
  });
  return mergeProviders({
    implicit: implicitProviders,
    explicit: explicitProviders,
  });
}

function resolveExplicitBaseUrlProviders(
  providers: OpenClawConfig["models"] | undefined,
): ReadonlySet<string> {
  return new Set(
    Object.entries(providers?.providers ?? {})
      .map(([key, provider]) => [key.trim(), provider] as const)
      .filter(
        ([key, provider]) =>
          Boolean(key) && typeof provider?.baseUrl === "string" && provider.baseUrl.trim(),
      )
      .map(([key]) => key),
  );
}

function resolveExplicitApiKeyProviders(
  providers: OpenClawConfig["models"] | undefined,
): ReadonlySet<string> {
  return new Set(
    Object.entries(providers?.providers ?? {})
      .map(([key, provider]) => [key.trim(), provider] as const)
      .filter(([key, provider]) => {
        if (!key) {
          return false;
        }
        const apiKey: unknown = provider?.apiKey;
        // SecretRef objects count too; their models.json value is always the source marker.
        return typeof apiKey === "string" ? apiKey.trim().length > 0 : isRecord(apiKey);
      })
      .map(([key]) => key),
  );
}

async function resolveProvidersForMode(params: {
  mode: NonNullable<ModelsConfig["mode"]>;
  existingParsed: unknown;
  providers: Record<string, ProviderConfig>;
  secretRefManagedProviders: ReadonlySet<string>;
  explicitBaseUrlProviders: ReadonlySet<string>;
  explicitApiKeyProviders: ReadonlySet<string>;
  onDropped?: (providerKeys: string[]) => void;
  agentDir: string;
}): Promise<Record<string, ProviderConfig>> {
  if (params.mode !== "merge") {
    return params.providers;
  }
  const existing = params.existingParsed;
  if (!isRecord(existing) || !isRecord(existing.providers)) {
    return params.providers;
  }
  const existingProviders = existing.providers as Record<
    string,
    NonNullable<ModelsConfig["providers"]>[string]
  >;
  return mergeWithExistingProviderSecrets({
    nextProviders: params.providers,
    existingProviders: existingProviders as Record<string, ExistingProviderConfig>,
    secretRefManagedProviders: params.secretRefManagedProviders,
    explicitBaseUrlProviders: params.explicitBaseUrlProviders,
    explicitApiKeyProviders: params.explicitApiKeyProviders,
    onDropped: params.onDropped,
    previouslyConfigured: readPreviouslyConfiguredProviders(existing),
    hasAuthProfile: (providerKey) => {
      const store = ensureAuthProfileStore(params.agentDir, { allowKeychainPrompt: false });
      return listProfilesForProvider(store, providerKey).length > 0;
    },
  });
}

export async function planOpenClawModelsJson(params: {
  cfg: OpenClawConfig;
  sourceConfigForSecrets?: OpenClawConfig;
  agentDir: string;
  env: NodeJS.ProcessEnv;
  existingRaw: string;
  existingParsed: unknown;
  /** Receives the ids of providers dropped because config no longer defines them. */
  onDroppedProviders?: (providerKeys: string[]) => void;
}): Promise<ModelsJsonPlan> {
  const { cfg, agentDir, env } = params;
  const providers = await resolveProvidersForModelsJson({ cfg, agentDir, env });

  const mode = cfg.models?.mode ?? "merge";
  // No providers at all: nothing to write, unless an existing models.json still has providers the
  // config no longer defines (the last configured provider was removed) and merge mode must drop them.
  const existingHasProviders =
    isRecord(params.existingParsed) &&
    isRecord(params.existingParsed.providers) &&
    Object.keys(params.existingParsed.providers).length > 0;
  if (Object.keys(providers).length === 0 && !(mode === "merge" && existingHasProviders)) {
    return { action: "skip" };
  }

  const secretRefManagedProviders = new Set<string>();
  const normalizedProviders =
    normalizeProviders({
      providers,
      agentDir,
      env,
      secretDefaults: cfg.secrets?.defaults,
      sourceProviders: params.sourceConfigForSecrets?.models?.providers,
      sourceSecretDefaults: params.sourceConfigForSecrets?.secrets?.defaults,
      secretRefManagedProviders,
    }) ?? providers;
  const mergedProviders = await resolveProvidersForMode({
    mode,
    existingParsed: params.existingParsed,
    providers: normalizedProviders,
    secretRefManagedProviders,
    explicitBaseUrlProviders: resolveExplicitBaseUrlProviders(cfg.models),
    explicitApiKeyProviders: resolveExplicitApiKeyProviders(cfg.models),
    onDropped: params.onDroppedProviders,
    agentDir,
  });
  const secretEnforcedProviders =
    enforceSourceManagedProviderSecrets({
      providers: mergedProviders,
      sourceProviders: params.sourceConfigForSecrets?.models?.providers,
      sourceSecretDefaults: params.sourceConfigForSecrets?.secrets?.defaults,
      secretRefManagedProviders,
    }) ?? mergedProviders;
  const nextContents = `${JSON.stringify(
    {
      providers: secretEnforcedProviders,
      [MODELS_JSON_META_KEY]: { configProviders: resolveConfiguredProviderKeys(cfg.models) },
    },
    null,
    2,
  )}\n`;

  if (params.existingRaw === nextContents) {
    return { action: "noop" };
  }

  return {
    action: "write",
    contents: nextContents,
  };
}
