import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { withTempHome } from "./test-helpers.js";

const { migrateLegacyConfig, readConfigFileSnapshot, validateConfigObject } =
  await vi.importActual<typeof import("./config.js")>("./config.js");

// Configs written before the external coding agents (ACP harness, CLI coding backends) were
// removed must still load: the keys are reported as legacy, then dropped by the same migration
// the gateway runs at startup.
function legacyCodingAgentConfig() {
  return {
    acp: {
      enabled: true,
      backend: "acpx",
      defaultAgent: "codex",
      allowedAgents: ["codex", "claude"],
      dispatch: { enabled: true },
    },
    agents: {
      defaults: {
        workspace: "~/work",
        cliBackends: {
          "claude-cli": { command: "claude", args: ["-p"] },
        },
      },
      list: [
        { id: "main", default: true },
        { id: "coder", runtime: { type: "acp", acp: { agent: "codex", mode: "persistent" } } },
      ],
    },
    bindings: [
      { agentId: "main", match: { channel: "signal" } },
      {
        type: "acp",
        agentId: "coder",
        match: { channel: "discord", accountId: "default", peer: { kind: "channel", id: "c1" } },
        acp: { mode: "persistent" },
      },
    ],
    channels: {
      discord: {
        threadBindings: { enabled: true, spawnSubagentSessions: true, spawnAcpSessions: true },
        accounts: { work: { threadBindings: { spawnAcpSessions: false } } },
      },
    },
    gateway: { port: 18789 },
  };
}

describe("legacy config: removed external coding agents", () => {
  it("rejects the removed keys before migration", () => {
    expect(validateConfigObject({ acp: { enabled: true } }).ok).toBe(false);
    expect(
      validateConfigObject({ agents: { defaults: { cliBackends: { x: { command: "x" } } } } }).ok,
    ).toBe(false);
  });

  it("drops every removed key with one change line and keeps the rest", () => {
    const res = migrateLegacyConfig(legacyCodingAgentConfig());

    expect(res.changes).toHaveLength(1);
    const [line] = res.changes;
    expect(line).toContain("acp");
    expect(line).toContain("agents.defaults.cliBackends");
    expect(line).toContain("bindings[]");
    expect(line).toContain("agents.list[].runtime");
    expect(line).toContain("spawnAcpSessions");
    expect(line).toContain("no longer supported");
    expect(line).not.toContain("\n");

    const cfg = res.config;
    expect(cfg).not.toBeNull();
    expect((cfg as Record<string, unknown>).acp).toBeUndefined();
    const defaults = cfg?.agents?.defaults as Record<string, unknown> | undefined;
    expect(defaults?.cliBackends).toBeUndefined();
    expect(defaults?.workspace).toBe("~/work");
    expect(cfg?.agents?.list?.map((agent) => agent.id)).toEqual(["main", "coder"]);
    expect(cfg?.agents?.list?.[1]?.runtime).toBeUndefined();
    expect(cfg?.bindings).toEqual([{ agentId: "main", match: { channel: "signal" } }]);
    const threadBindings = cfg?.channels?.discord?.threadBindings as Record<string, unknown>;
    expect(threadBindings).toEqual({ enabled: true, spawnSubagentSessions: true });
    expect(cfg?.channels?.discord?.accounts?.work?.threadBindings).toEqual({});
    expect(cfg?.gateway?.port).toBe(18789);
  });

  it("migrates a config that only has agents.defaults.cliBackends", () => {
    const res = migrateLegacyConfig({
      agents: { defaults: { cliBackends: { "codex-cli": { command: "codex" } } } },
    });
    expect(res.changes).toEqual([
      "Removed agents.defaults.cliBackends: external coding agents are no longer supported (settings ignored).",
    ]);
    expect(res.config).not.toBeNull();
  });

  it("migrates a config that only has acp", () => {
    const res = migrateLegacyConfig({ acp: { enabled: false } });
    expect(res.changes).toEqual([
      "Removed acp: external coding agents are no longer supported (settings ignored).",
    ]);
    expect(res.config).not.toBeNull();
  });

  it("leaves a config without the removed keys alone", () => {
    const res = migrateLegacyConfig({
      agents: {
        defaults: { workspace: "~/work" },
        list: [{ id: "main", runtime: { type: "embedded" } }],
      },
      bindings: [{ agentId: "main", match: { channel: "signal" } }],
    });
    expect(res.changes).toEqual([]);
    expect(res.config).toBeNull();
  });

  it("reports the removed keys as legacy issues and migrates the file snapshot", async () => {
    await withTempHome(async (home) => {
      const configPath = path.join(home, ".openclaw", "openclaw.json");
      await fs.mkdir(path.dirname(configPath), { recursive: true });
      await fs.writeFile(configPath, JSON.stringify(legacyCodingAgentConfig(), null, 2), "utf-8");

      const snap = await readConfigFileSnapshot();
      expect(snap.legacyIssues.map((issue) => issue.path)).toEqual(
        expect.arrayContaining([
          "acp",
          "agents.defaults.cliBackends",
          "bindings",
          "agents.list",
          "channels.discord",
        ]),
      );

      // Gateway startup path: migrate the parsed file; the result validates.
      const migrated = migrateLegacyConfig(snap.parsed);
      expect(migrated.config).not.toBeNull();
      expect(migrated.changes).toHaveLength(1);
      expect(validateConfigObject(migrated.config).ok).toBe(true);
    });
  });
});
