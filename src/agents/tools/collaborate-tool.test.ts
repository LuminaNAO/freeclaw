import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCollaborationManager } from "../../collaboration/manager.js";
import { createCollaborateTool, COLLABORATE_TOOL_DESCRIPTION } from "./collaborate-tool.js";

/** collaboration-mode §1: the `collaborate` tool. */

const SESSION = "agent:main:telegram:direct:42";
let workspace: string;
let manager: ReturnType<typeof createCollaborationManager>;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "collab-tool-"));
  manager = createCollaborationManager({
    runAgent: async () => {},
    subscribeAgentEvents: () => () => {},
    snapshotDesk: async () => ({
      fingerprint: "f",
      text: "t",
      textHash: "t",
      screenHash: "s",
    }),
  });
});

afterEach(() => {
  manager.stopAll();
  fs.rmSync(workspace, { recursive: true, force: true });
});

function tool(sessionKey = SESSION) {
  return createCollaborateTool({ agentSessionKey: sessionKey, workspaceDir: workspace, manager });
}

async function call(args: Record<string, unknown>, sessionKey?: string) {
  return (await tool(sessionKey).execute("c", args)).details as Record<string, unknown>;
}

describe("collaborate tool", () => {
  it("tells the model when to turn it on and off", () => {
    expect(COLLABORATE_TOOL_DESCRIPTION).toContain("Turn it on by yourself");
    expect(COLLABORATE_TOOL_DESCRIPTION).toContain("when the work is done");
    expect(COLLABORATE_TOOL_DESCRIPTION).toContain('"collaboration mode on/off"');
    expect(COLLABORATE_TOOL_DESCRIPTION).toContain('"on" again replaces it');
  });

  it("on / status / off for any channel session", async () => {
    expect(await call({ action: "status" })).toMatchObject({ status: "ok", on: false });
    expect(await call({ action: "on", source: { kind: "desk" } })).toMatchObject({
      status: "ok",
      on: true,
      source: { kind: "desk" },
      intervalSec: 5,
      idleOffMin: 15,
    });
    expect(await call({ action: "status" })).toMatchObject({ on: true, source: { kind: "desk" } });
    expect(await call({ action: "off" })).toMatchObject({ status: "ok", on: false, wasOn: true });
    expect(manager.status(SESSION).on).toBe(false);
  });

  it("clamps intervalSec to 2..60", async () => {
    expect(await call({ action: "on", source: { kind: "desk" }, intervalSec: 600 })).toMatchObject({
      intervalSec: 60,
    });
    expect(await call({ action: "on", source: { kind: "desk" }, intervalSec: 0 })).toMatchObject({
      intervalSec: 2,
    });
  });

  it("refuses a file outside the workspace and a bad source", async () => {
    expect(
      await call({ action: "on", source: { kind: "file", path: "/etc/hostname" } }),
    ).toMatchObject({
      status: "refused",
      reason: "source",
    });
    expect(await call({ action: "on", source: { kind: "web" } })).toMatchObject({
      status: "refused",
    });
    await expect(tool().execute("c", { action: "on" })).rejects.toThrow(/needs a source/);
    expect(manager.status(SESSION).on).toBe(false);
  });

  it("watches a workspace file", async () => {
    fs.writeFileSync(path.join(workspace, "plan.md"), "# plan");
    expect(await call({ action: "on", source: { kind: "file", path: "plan.md" } })).toMatchObject({
      on: true,
      source: { kind: "file", path: "plan.md" },
    });
  });
});
