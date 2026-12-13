import type { OpenClawConfig } from "../config/config.js";
import { normalizeProviderId } from "./model-selection.js";

/**
 * Provider ids removed from config `models.providers` by a hot reload in this process. A session
 * pinned to one of their models is reset to the default on its next turn (with one plain line),
 * instead of failing on an unknown model. Only a real removal counts: a model that is merely
 * missing from the catalog never resets an override. Adding the provider back clears the record.
 */
const removedProviders = new Set<string>();

function providerIds(cfg: OpenClawConfig | undefined): Set<string> {
  return new Set(
    Object.keys(cfg?.models?.providers ?? {})
      .map((key) => normalizeProviderId(key))
      .filter(Boolean),
  );
}

/** Record the providers a config change removed (and forget the ones it defines again). */
export function recordModelProviderChanges(
  prev: OpenClawConfig | undefined,
  next: OpenClawConfig | undefined,
): string[] {
  const nextIds = providerIds(next);
  const removed = [...providerIds(prev)].filter((id) => !nextIds.has(id));
  for (const id of removed) {
    removedProviders.add(id);
  }
  for (const id of nextIds) {
    removedProviders.delete(id);
  }
  return removed;
}

export function wasModelProviderRemoved(provider: string): boolean {
  return removedProviders.has(normalizeProviderId(provider));
}

export function resetRemovedModelProvidersForTest(): void {
  removedProviders.clear();
}
