// Model resolution (ported). `entry.model` is deliberately never read: it records the
// last run, not the model the next turn will use.

export type SessionEntryLike = {
  providerOverride?: unknown;
  modelOverride?: unknown;
  model?: unknown;
};

export function defaultModelOf(gatewayConfig: unknown): string | null {
  const d = (gatewayConfig as { agents?: { defaults?: { model?: unknown } } } | undefined)?.agents
    ?.defaults?.model;
  const v = typeof d === "string" ? d : (d as { primary?: unknown } | undefined)?.primary;
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

export function resolveModel(
  entry: SessionEntryLike | undefined,
  defaultModel: string | null,
): { model: string | null; pinned: boolean } {
  const p = entry?.providerOverride;
  const m = entry?.modelOverride;
  if (typeof p === "string" && p && typeof m === "string" && m) {
    return { model: `${p}/${m}`, pinned: true };
  }
  return { model: defaultModel, pinned: false };
}

function snapshotModels(modelsJson: unknown): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const providers = (
    modelsJson as { providers?: Record<string, { models?: Array<{ id?: unknown }> }> } | undefined
  )?.providers;
  if (providers && typeof providers === "object") {
    for (const [key, prov] of Object.entries(providers)) {
      const ids = new Set<string>();
      for (const m of Array.isArray(prov?.models) ? prov.models : []) {
        if (typeof m?.id === "string" && m.id) {
          ids.add(`${key}/${m.id}`);
        }
      }
      out.set(key, ids);
    }
  }
  return out;
}

// The snapshot alone (models.json plus the configured default). Kept for callers that
// only have the snapshot; the engine uses resolveAvailability.
export function availableModels(modelsJson: unknown, defaultModel: string | null): Set<string> {
  const out = new Set<string>();
  for (const ids of snapshotModels(modelsJson).values()) {
    for (const id of ids) {
      out.add(id);
    }
  }
  if (defaultModel) {
    out.add(defaultModel);
  }
  return out;
}

export type Availability = {
  // What marks are resolved against and assets are built for.
  available: Set<string>;
  // From the live gateway config (the authority).
  live: string[];
  // Pinned by a session (`providerOverride`/`modelOverride`) and listed nowhere else: the
  // gateway accepted the switch, so the model is in use even though the snapshot has not
  // caught up (a model newer than models.json).
  sessions: string[];
  // Defects, reported in status, never a reason to paint:
  // listed by the live config under a declared provider but missing from models.json
  // (the snapshot lags);
  snapshotLags: string[];
  // listed in models.json under a provider the config declares with `models.mode:
  // "replace"`, but no longer in the config (the snapshot has not caught up with a
  // removal). Not available.
  snapshotStale: string[];
};

// ARCH §2.2 availability, resolved from the live config plus the session entries. The
// generated models.json snapshot is a fast path: it adds the models only it knows
// (implicit and discovered providers, and a declared provider's implicit models under
// the default `models.mode: "merge"`). Where the two disagree the live config wins and
// the disagreement is reported; a model is never made unavailable because the snapshot
// lags. With `models.mode: "replace"` a declared provider's models are exactly the
// config's.
export function resolveAvailability(opts: {
  gatewayConfig: unknown;
  modelsJson: unknown;
  store?: Record<string, SessionEntryLike>;
  agentId?: string;
}): Availability {
  const live = liveConfigModels(opts.gatewayConfig, opts.agentId);
  const replace =
    (opts.gatewayConfig as { models?: { mode?: unknown } } | undefined)?.models?.mode === "replace";
  const declared = declaredProviders(opts.gatewayConfig);
  const closed = (model: string) => replace && declared.has(modelProviderKey(model));
  const snap = snapshotModels(opts.modelsJson);
  const available = new Set(live);
  const snapshotStale: string[] = [];
  for (const ids of snap.values()) {
    for (const id of ids) {
      if (live.has(id)) {
        continue;
      }
      if (closed(id)) {
        snapshotStale.push(id);
      } else {
        available.add(id);
      }
    }
  }
  const snapshotLags: string[] = [];
  // Only declared providers are always written to models.json; a built-in catalogue
  // model the defaults name is legitimately absent from it.
  for (const id of live) {
    if (declared.has(modelProviderKey(id)) && !snap.get(modelProviderKey(id))?.has(id)) {
      snapshotLags.push(id);
    }
  }
  const sessions = new Set<string>();
  for (const entry of Object.values(opts.store ?? {})) {
    const { model, pinned } = resolveModel(entry, null);
    if (pinned && model && !available.has(model) && !closed(model) && pinnedFresh(model, snap)) {
      sessions.add(model);
    }
  }
  for (const m of sessions) {
    available.add(m);
  }
  return {
    available,
    live: [...live].toSorted(),
    sessions: [...sessions].toSorted(),
    snapshotLags: snapshotLags.toSorted(),
    snapshotStale: snapshotStale.toSorted(),
  };
}

// A session pin counts as evidence that a model exists only while the snapshot does not
// know the pinned provider at all (it is newer than the snapshot). A provider the
// snapshot lists without that model had it removed: the pin is then stale, not fresh.
function pinnedFresh(model: string, snap: Map<string, Set<string>>): boolean {
  return !snap.has(modelProviderKey(model));
}

function providersOf(gatewayConfig: unknown) {
  const p = (
    gatewayConfig as
      | { models?: { providers?: Record<string, { models?: Array<{ id?: unknown }> }> } }
      | undefined
  )?.models?.providers;
  return p && typeof p === "object" ? p : {};
}

function declaredProviders(gatewayConfig: unknown): Set<string> {
  return new Set(Object.keys(providersOf(gatewayConfig)));
}

function declaredModels(gatewayConfig: unknown): string[] {
  const out: string[] = [];
  for (const [key, prov] of Object.entries(providersOf(gatewayConfig))) {
    for (const m of Array.isArray(prov?.models) ? prov.models : []) {
      if (typeof m?.id === "string" && m.id) {
        out.push(`${key}/${m.id}`);
      }
    }
  }
  return out;
}

function modelRefs(v: unknown): string[] {
  if (typeof v === "string") {
    return v.trim() ? [v.trim()] : [];
  }
  const o = v as { primary?: unknown; fallbacks?: unknown } | undefined;
  const out: string[] = [];
  if (typeof o?.primary === "string" && o.primary.trim()) {
    out.push(o.primary.trim());
  }
  if (Array.isArray(o?.fallbacks)) {
    for (const f of o.fallbacks) {
      if (typeof f === "string" && f.trim()) {
        out.push(f.trim());
      }
    }
  }
  return out;
}

// The models the live gateway config makes available to an agent: every model listed
// under `models.providers`, the agent defaults' primary and fallbacks, the defaults'
// model allowlist (`agents.defaults.models`, qualified keys) and the agent's own entry in
// `agents.list`. This is the authority; the generated models.json snapshot is only a
// fast path and may lag it (it is rewritten later than the config).
export function liveConfigModels(gatewayConfig: unknown, agentId?: string): Set<string> {
  const out = new Set<string>();
  const cfg = gatewayConfig as
    | {
        agents?: {
          defaults?: { model?: unknown; models?: Record<string, unknown> };
          list?: Array<{ id?: unknown; model?: unknown }>;
        };
      }
    | undefined;
  for (const m of declaredModels(gatewayConfig)) {
    out.add(m);
  }
  for (const m of modelRefs(cfg?.agents?.defaults?.model)) {
    out.add(m);
  }
  const allow = cfg?.agents?.defaults?.models;
  if (allow && typeof allow === "object" && !Array.isArray(allow)) {
    for (const k of Object.keys(allow)) {
      if (k.includes("/")) {
        out.add(k);
      }
    }
  }
  if (agentId && Array.isArray(cfg?.agents?.list)) {
    for (const a of cfg.agents.list) {
      if (typeof a?.id === "string" && a.id.toLowerCase() === agentId.toLowerCase()) {
        for (const m of modelRefs(a.model)) {
          out.add(m);
        }
      }
    }
  }
  return out;
}

// What the watcher compares per session to detect a model swap.
export function overrideSnapshot(entry: SessionEntryLike | undefined): string {
  return JSON.stringify([entry?.providerOverride ?? null, entry?.modelOverride ?? null]);
}

export function modelSuffix(model: string): string {
  const i = model.indexOf("/");
  return i === -1 ? model : model.slice(i + 1);
}

export function modelProviderKey(model: string): string {
  const i = model.indexOf("/");
  return i === -1 ? "" : model.slice(0, i);
}
