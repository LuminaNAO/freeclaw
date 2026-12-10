import { beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => {
  const spawnSubagentDirectMock = vi.fn();
  return {
    spawnSubagentDirectMock,
  };
});

vi.mock("../subagent-spawn.js", () => ({
  SUBAGENT_SPAWN_MODES: ["run", "session"],
  spawnSubagentDirect: (...args: unknown[]) => hoisted.spawnSubagentDirectMock(...args),
}));

const { createSessionsSpawnTool } = await import("./sessions-spawn-tool.js");

describe("sessions_spawn tool", () => {
  beforeEach(() => {
    hoisted.spawnSubagentDirectMock.mockReset().mockResolvedValue({
      status: "accepted",
      childSessionKey: "agent:main:subagent:1",
      runId: "run-subagent",
    });
  });

  it("tells the model to always pass a short label (ARCH subagent-session-names §4)", () => {
    const tool = createSessionsSpawnTool();
    expect(tool.description).toMatch(/Always pass a short "label"/);
  });

  it("uses subagent runtime by default", async () => {
    const tool = createSessionsSpawnTool({
      agentSessionKey: "agent:main:main",
      agentChannel: "discord",
      agentAccountId: "default",
      agentTo: "channel:123",
      agentThreadId: "456",
    });

    const result = await tool.execute("call-1", {
      task: "build feature",
      agentId: "main",
      model: "anthropic/claude-sonnet-4-6",
      thinking: "medium",
      runTimeoutSeconds: 5,
      thread: true,
      mode: "session",
      cleanup: "keep",
    });

    expect(result.details).toMatchObject({
      status: "accepted",
      childSessionKey: "agent:main:subagent:1",
      runId: "run-subagent",
    });
    expect(hoisted.spawnSubagentDirectMock).toHaveBeenCalledWith(
      expect.objectContaining({
        task: "build feature",
        agentId: "main",
        model: "anthropic/claude-sonnet-4-6",
        thinking: "medium",
        runTimeoutSeconds: 5,
        thread: true,
        mode: "session",
        cleanup: "keep",
      }),
      expect.objectContaining({
        agentSessionKey: "agent:main:main",
      }),
    );
  });

  it("passes inherited workspaceDir from tool context, not from tool args", async () => {
    const tool = createSessionsSpawnTool({
      agentSessionKey: "agent:main:main",
      workspaceDir: "/parent/workspace",
    });

    await tool.execute("call-ws", {
      task: "inspect AGENTS",
      workspaceDir: "/tmp/attempted-override",
    });

    expect(hoisted.spawnSubagentDirectMock).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        workspaceDir: "/parent/workspace",
      }),
    );
  });

  it('rejects runtime="acp": external coding agents are not available', async () => {
    const tool = createSessionsSpawnTool({
      agentSessionKey: "agent:main:main",
      agentChannel: "discord",
    });

    const result = await tool.execute("call-acp", {
      runtime: "acp",
      agentId: "codex",
      task: "investigate flaky tests",
      thread: true,
      mode: "session",
    });

    expect(result.details).toMatchObject({ status: "error" });
    expect((result.details as { error?: string }).error).toContain("runtime=acp is not supported");
    expect(hoisted.spawnSubagentDirectMock).not.toHaveBeenCalled();
  });

  it("only offers the subagent runtime in its schema and description", () => {
    const tool = createSessionsSpawnTool();
    const schema = tool.parameters as {
      properties?: Record<string, { enum?: string[]; anyOf?: Array<{ const?: string }> }>;
    };
    const runtime = schema.properties?.runtime;
    const runtimeValues = runtime?.enum ?? runtime?.anyOf?.map((entry) => entry.const) ?? [];
    expect(runtimeValues).toEqual(["subagent"]);
    expect(schema.properties).not.toHaveProperty("resumeSessionId");
    expect(schema.properties).not.toHaveProperty("streamTo");
    expect(tool.description).not.toMatch(/acp/i);
  });

  it.each([
    ["resumeSessionId", "7f4a78e0-f6be-43fe-855c-c1c4fd229bc4"],
    ["streamTo", "parent"],
  ])("rejects the removed %s parameter", async (key, value) => {
    const tool = createSessionsSpawnTool({ agentSessionKey: "agent:main:main" });

    const result = await tool.execute("call-removed", { task: "resume prior work", [key]: value });

    expect(result.details).toMatchObject({ status: "error" });
    expect((result.details as { error?: string }).error).toContain(`${key} is not supported`);
    expect(hoisted.spawnSubagentDirectMock).not.toHaveBeenCalled();
  });

  it("keeps attachment content schema unconstrained for llama.cpp grammar safety", () => {
    const tool = createSessionsSpawnTool();
    const schema = tool.parameters as {
      properties?: {
        attachments?: {
          items?: {
            properties?: {
              content?: {
                type?: string;
                maxLength?: number;
              };
            };
          };
        };
      };
    };

    const contentSchema = schema.properties?.attachments?.items?.properties?.content;
    expect(contentSchema?.type).toBe("string");
    expect(contentSchema?.maxLength).toBeUndefined();
  });
});
