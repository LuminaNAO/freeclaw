// docs/design/gateway-plain-errors-and-stale-cwd.md §2: removing an agent drops its cached state.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import { listRemovedAgentIds, releaseRemovedAgents } from "./agent-removal.js";
import {
  clearAllBootstrapSnapshots,
  getOrLoadBootstrapFiles,
  hasBootstrapSnapshotForTest,
} from "./bootstrap-cache.js";
import { ensureSkillsWatcher, hasSkillsWatcherForTest } from "./skills/refresh.js";

const roots: string[] = [];
afterEach(() => {
  clearAllBootstrapSnapshots();
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-agent-removal-unit-"));
  roots.push(root);
  const ws = { a: path.join(root, "a"), b: path.join(root, "b") };
  fs.mkdirSync(ws.a);
  fs.mkdirSync(ws.b);
  const cfg = (ids: Array<"a" | "b">) =>
    ({
      agents: { list: ids.map((id) => ({ id, workspace: ws[id], default: id === "a" })) },
    }) as OpenClawConfig;
  return { ws, cfg };
}

describe("releaseRemovedAgents", () => {
  it("lists only agents that left agents.list", () => {
    const { cfg } = setup();
    expect(listRemovedAgentIds(cfg(["a", "b"]), cfg(["a"]))).toEqual(["b"]);
    expect(listRemovedAgentIds(cfg(["a"]), cfg(["a", "b"]))).toEqual([]);
  });

  it("drops the removed agent's bootstrap snapshots and skills watcher, keeps the others", async () => {
    const { ws, cfg } = setup();
    await getOrLoadBootstrapFiles({ workspaceDir: ws.a, sessionKey: "agent:a:main" });
    await getOrLoadBootstrapFiles({ workspaceDir: ws.b, sessionKey: "agent:b:main" });
    ensureSkillsWatcher({ workspaceDir: ws.a });
    ensureSkillsWatcher({ workspaceDir: ws.b });

    expect(releaseRemovedAgents(cfg(["a", "b"]), cfg(["a"]))).toEqual(["b"]);

    expect(hasBootstrapSnapshotForTest("agent:b:main")).toBe(false);
    expect(hasSkillsWatcherForTest(ws.b)).toBe(false);
    expect(hasBootstrapSnapshotForTest("agent:a:main")).toBe(true);
    expect(hasSkillsWatcherForTest(ws.a)).toBe(true);
    releaseRemovedAgents(cfg(["a"]), cfg(["b"]));
  });
});
