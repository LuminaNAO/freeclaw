import { getRecord, type LegacyConfigMigration } from "./legacy.shared.js";

// The integrated external coding agents (the ACP harness and the CLI coding backends) were
// removed. Old configs may still carry their keys; drop them so the gateway starts, and report
// it in one change line.

const THREAD_BINDING_CHANNELS = ["discord", "telegram"] as const;

function dropKey(record: Record<string, unknown> | null, key: string): boolean {
  if (!record || !(key in record)) {
    return false;
  }
  delete record[key];
  return true;
}

function dropAcpBindings(raw: Record<string, unknown>): boolean {
  if (!Array.isArray(raw.bindings)) {
    return false;
  }
  const kept = raw.bindings.filter((binding) => getRecord(binding)?.type !== "acp");
  if (kept.length === raw.bindings.length) {
    return false;
  }
  raw.bindings = kept;
  return true;
}

function dropAcpAgentRuntimes(raw: Record<string, unknown>): boolean {
  const list = getRecord(raw.agents)?.list;
  if (!Array.isArray(list)) {
    return false;
  }
  let changed = false;
  for (const agent of list) {
    const entry = getRecord(agent);
    if (getRecord(entry?.runtime)?.type === "acp") {
      delete entry?.runtime;
      changed = true;
    }
  }
  return changed;
}

function dropSpawnAcpSessions(raw: Record<string, unknown>): boolean {
  const channels = getRecord(raw.channels);
  let changed = false;
  for (const channelId of THREAD_BINDING_CHANNELS) {
    const channel = getRecord(channels?.[channelId]);
    changed = dropKey(getRecord(channel?.threadBindings), "spawnAcpSessions") || changed;
    const accounts = getRecord(channel?.accounts);
    for (const account of Object.values(accounts ?? {})) {
      const threadBindings = getRecord(getRecord(account)?.threadBindings);
      changed = dropKey(threadBindings, "spawnAcpSessions") || changed;
    }
  }
  return changed;
}

/** Removes the keys and returns a label for each kind of setting that was present. */
function dropRemovedCodingAgentKeys(raw: Record<string, unknown>): string[] {
  const removed: string[] = [];
  if (dropKey(raw, "acp")) {
    removed.push("acp");
  }
  if (dropKey(getRecord(getRecord(raw.agents)?.defaults), "cliBackends")) {
    removed.push("agents.defaults.cliBackends");
  }
  if (dropAcpAgentRuntimes(raw)) {
    removed.push('agents.list[].runtime (type "acp")');
  }
  if (dropAcpBindings(raw)) {
    removed.push('bindings[] (type "acp")');
  }
  if (dropSpawnAcpSessions(raw)) {
    removed.push("channels.*.threadBindings.spawnAcpSessions");
  }
  return removed;
}

export const LEGACY_CONFIG_MIGRATIONS_PART_4: LegacyConfigMigration[] = [
  {
    id: "remove-external-coding-agents",
    describe: "Drop config for the removed external coding agents (ACP harness, CLI backends)",
    apply: (raw, changes) => {
      const removed = dropRemovedCodingAgentKeys(raw);
      if (removed.length === 0) {
        return;
      }
      changes.push(
        `Removed ${removed.join(", ")}: external coding agents are no longer supported (settings ignored).`,
      );
    },
  },
];
