import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { withTempHome } from "./test-helpers.js";

const { migrateLegacyConfig, readConfigFileSnapshot, validateConfigObject } =
  await vi.importActual<typeof import("./config.js")>("./config.js");

// Configs written before the external coding agents were removed must still load: the keys are
// reported as legacy, then dropped by the same migration the gateway runs at startup.
const LEGACY_CODING_AGENT_CONFIG = {
  agents: {
    defaults: {
      workspace: "~/work",
      cliBackends: {
        "claude-cli": { command: "claude", args: ["-p"] },
      },
    },
  },
  gateway: { port: 18789 },
};

describe("legacy config: removed external coding agents", () => {
  it("rejects agents.defaults.cliBackends before migration", () => {
    const res = validateConfigObject(LEGACY_CODING_AGENT_CONFIG);
    expect(res.ok).toBe(false);
  });

  it("drops agents.defaults.cliBackends with one change line", () => {
    const res = migrateLegacyConfig(structuredClone(LEGACY_CODING_AGENT_CONFIG));
    expect(res.changes).toHaveLength(1);
    expect(res.changes[0]).toContain("agents.defaults.cliBackends");
    expect(res.changes[0]).toContain("no longer supported");
    expect(res.config).not.toBeNull();
    const defaults = res.config?.agents?.defaults as Record<string, unknown> | undefined;
    expect(defaults?.cliBackends).toBeUndefined();
    expect(defaults?.workspace).toBe("~/work");
    expect(res.config?.gateway?.port).toBe(18789);
  });

  it("leaves a config without the removed keys alone", () => {
    const res = migrateLegacyConfig({ agents: { defaults: { workspace: "~/work" } } });
    expect(res.changes).toEqual([]);
    expect(res.config).toBeNull();
  });

  it("reports the removed keys as legacy issues in the file snapshot", async () => {
    await withTempHome(async (home) => {
      const configPath = path.join(home, ".openclaw", "openclaw.json");
      await fs.mkdir(path.dirname(configPath), { recursive: true });
      await fs.writeFile(configPath, JSON.stringify(LEGACY_CODING_AGENT_CONFIG, null, 2), "utf-8");

      const snap = await readConfigFileSnapshot();
      expect(snap.legacyIssues.map((issue) => issue.path)).toContain("agents.defaults.cliBackends");

      // The gateway startup path: migrate the parsed file, then it validates.
      const migrated = migrateLegacyConfig(snap.parsed);
      expect(migrated.config).not.toBeNull();
      expect(migrated.changes).toHaveLength(1);
    });
  });
});
