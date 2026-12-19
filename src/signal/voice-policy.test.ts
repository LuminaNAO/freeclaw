import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { it, expect, vi } from "vitest";
import type { RunEmbeddedPiAgentParams } from "../agents/pi-embedded-runner/run/params.js";
import { voiceOps } from "./voice-ops.js";
const run = vi.hoisted(() =>
  vi.fn(async (_params: RunEmbeddedPiAgentParams) => ({
    meta: {},
    payloads: [{ text: "summary" }],
  })),
);
vi.mock("../agents/pi-embedded.js", () => ({ runEmbeddedPiAgent: run }));
it("recomputes authority per group speaker, keeps approval gates, and removes only scratch sessions", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "voice-policy-"));
  const activation = new AbortController();
  try {
    const store = path.join(root, "sessions.json");
    const key = "agent:main:signal:group:fixture";
    const original = JSON.stringify({
      [key]: { sessionId: "original", updatedAt: 1, execAsk: "always", execSecurity: "deny" },
    });
    await fs.writeFile(store, original);
    let allowed = true;
    const ops = voiceOps({
      cfg: {
        session: { store },
        commands: { ownerAllowFrom: ["uuid:owner"] },
        messages: { tts: { kokoro: { enabled: true, scriptPath: "/unused" } } },
      },
      root,
      settings: {},
      accountId: "test",
      conversation: { kind: "group", groupId: "fixture", startedBy: { id: "owner" } },
      log: vi.fn(),
      fail: vi.fn(),
      allowed: async () => allowed,
      transcribe: vi.fn(),
    });
    await ops.prepare!(activation.signal);
    await ops.catchUp!(activation.signal, ["never run this old command"]);
    expect(run.mock.calls[0][0].disableTools).toBe(true);
    run.mockClear();
    for (const speaker of ["owner", "member"]) {
      await ops.answer(
        {
          activation: activation.signal,
          speaker,
          text: "current",

          signal: new AbortController().signal,
        },
        vi.fn(),
      );
    }
    const [first, second] = run.mock.calls.map(([params]) => params);
    for (const turn of [first, second]) {
      expect(`${turn.provider}/${turn.model}`).toBe("cloudburst-deepseek-flash/deepseek-flash");
    }
    expect(first.senderIsOwner).toBe(true);
    expect(second).toMatchObject({
      pinModel: true,
      senderIsOwner: false,
      senderId: "uuid:member",
      agentAccountId: "test",
      groupId: "fixture",
      messageTo: "group:fixture",
      sessionId: first.sessionId,
      sessionFile: first.sessionFile,
      disableMessageTool: false,
      execOverrides: { ask: "always", security: "deny" },
    });
    expect(second.runId).not.toBe(first.runId);
    expect(second.bashElevated).toBeUndefined();
    expect(JSON.parse(second.prompt)).toEqual({ speaker: "member", text: "current" });
    await second.singlePassToolGuard!();
    allowed = false;
    await expect(second.singlePassToolGuard!()).rejects.toThrow("revoked");
    activation.abort();
    await vi.waitFor(async () => expect(await fs.readdir(root)).toEqual(["sessions.json"]));
    expect(await fs.readFile(store, "utf8")).toEqual(original);
  } finally {
    activation.abort();
    await fs.rm(root, { recursive: true, force: true });
  }
});
