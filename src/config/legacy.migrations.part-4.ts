import { getRecord, type LegacyConfigMigration } from "./legacy.shared.js";

// Integrated external coding agents (CLI coding backends) were removed. Old configs may still
// carry their keys; drop them so the gateway starts, and report it in one change line.

/** Config paths (dot form) that belonged to removed external coding-agent features. */
export const REMOVED_CODING_AGENT_CONFIG_PATHS = ["agents.defaults.cliBackends"] as const;

/** Removes the keys and returns the dot paths that were present. */
function dropRemovedCodingAgentKeys(raw: Record<string, unknown>): string[] {
  const removed: string[] = [];
  const defaults = getRecord(getRecord(raw.agents)?.defaults);
  if (defaults && "cliBackends" in defaults) {
    delete defaults.cliBackends;
    removed.push("agents.defaults.cliBackends");
  }
  return removed;
}

export const LEGACY_CONFIG_MIGRATIONS_PART_4: LegacyConfigMigration[] = [
  {
    id: "remove-external-coding-agents",
    describe: "Drop config for the removed external coding agents (CLI coding backends)",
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
