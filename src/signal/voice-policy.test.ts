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
    const key = "agent:main:signal:group:FiXture=";
    const original = JSON.stringify({
      [key]: { sessionId: "original", updatedAt: 1, execAsk: "always", execSecurity: "deny" },
    });
    await fs.writeFile(store, original);
    await fs.writeFile(
      path.join(root, "original.jsonl"),
      JSON.stringify({ type: "message", message: { role: "user", content: "chat marker" } }),
    );
    let allowed = true;
    const ops = voiceOps({
      cfg: {
        agents: { defaults: { model: { primary: "fixture/normal" } } },
        session: { store },
        commands: { ownerAllowFrom: ["uuid:owner"] },
        messages: { tts: { kokoro: { enabled: true, scriptPath: "/unused" } } },
      },
      root,
      settings: {},
      accountId: "test",
      conversation: { kind: "group", groupId: "FiXture=", startedBy: { id: "owner" } },
      log: vi.fn(),
      fail: vi.fn(),
      allowed: async () => allowed,
      transcribe: vi.fn(),
    });
    await ops.prepare!(activation.signal);
    await ops.catchUp!(activation.signal, ["never run this old command"]);
    expect(run.mock.calls.map(([p]) => [p.disableTools, JSON.parse(p.prompt).source])).toEqual([
      [true, "visible chat"],
      [true, "call so far"],
    ]);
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
      expect(`${turn.provider}/${turn.model}`).toBe("fixture/normal");
    }
    expect(first.senderIsOwner).toBe(true);
    expect(second).toMatchObject({
      pinModel: true,
      senderIsOwner: false,
      senderId: "uuid:member",
      agentAccountId: "test",
      groupId: "FiXture=",
      messageTo: "group:FiXture=",
      sessionId: first.sessionId,
      sessionFile: first.sessionFile,
      disableMessageTool: false,
      execOverrides: { ask: "always", security: "deny" },
    });
    expect(second.runId).not.toBe(first.runId);
    expect(second.bashElevated).toBeUndefined();
    expect(JSON.parse(second.prompt)).toEqual({ speaker: "member", text: "current" });
    await second.singlePassToolGuard!();
    const action = vi.fn();
    const ask = async (text: string) => {
      const say = vi.fn();
      await ops.answer(
        {
          activation: activation.signal,
          signal: activation.signal,
          speaker: "member",
          text,
          action,
        },
        say,
      );
      return say.mock.calls;
    };
    run.mockImplementationOnce(async (params) => {
      await params.onBlockReply?.({ text: "It covers costs." });
      return { meta: {}, payloads: [] };
    });
    expect(await ask("What's in the report?")).toEqual([["It covers costs."]]);
    expect(await ask("Explain the document")).toEqual([["summary"]]);
    const delivered = vi.fn();
    for (const destination of [
      { target: "signal:alice" },
      { to: "group:fixture=" },
      { channelId: "group:FiXture%3D" },
      { target: "group:FiXture=", to: "signal:alice" },
      { target: "group:FiXture%3D" },
    ]) {
      run.mockImplementationOnce(async (params) => {
        await expect(
          params.singlePassToolGuard!("message", { action: "send", ...destination }).then(
            delivered,
          ),
        ).rejects.toThrow("scoped");
        await params.onBlockReply?.({ text: "Sent." });
        return { meta: {}, payloads: [{ text: "Sent." }], didSendViaMessagingTool: true };
      });
      expect(await ask("Send to this chat")).toEqual([["I couldn’t verify delivery."]]);
    }
    expect(delivered).not.toHaveBeenCalled();
    expect(action.mock.calls).toEqual(Array(5).fill(["send-refused"]));
    action.mockClear();
    run.mockImplementationOnce(async (params) => {
      await params.singlePassToolGuard!("message", { action: "send", target: "group:FiXture=" });
      return {
        meta: {},
        payloads: [],
        didSendViaMessagingTool: true,
        messagingToolSentTargets: [{ tool: "message", provider: "signal", to: "group:FiXture%3D" }],
      };
    });
    expect(await ask("Send to this chat")).toEqual([["I couldn’t verify delivery."]]);
    expect(action.mock.calls).toEqual([["send-refused"], ["tool-uncertain"]]);
    action.mockClear();
    run.mockImplementationOnce(async (params) => {
      const input = { action: "send", message: "booked" };
      await params.singlePassToolGuard!("message", input);
      expect(input).toHaveProperty("target", params.currentChannelId);
      return {
        meta: {},
        payloads: [],
        didSendViaMessagingTool: true,
        messagingToolSentTexts: ["booked"],
      };
    });
    expect(await ask("Send to this chat")).toEqual([["Sent."]]);
    action.mockClear();
    run.mockImplementationOnce(async (params) => {
      await expect(
        params.singlePassToolGuard!("message", { action: "send", target: "signal:alice" }),
      ).rejects.toThrow("scoped");
      await params.singlePassToolGuard!("message", {
        action: "send",
        channel: "signal",
        accountId: "test",
        target: "group:FiXture=",
      });
      await params.onBlockReply?.({ text: "Private body" });
      return {
        meta: {},
        payloads: [{ text: "Private body" }],
        didSendViaMessagingTool: true,
        messagingToolSentTargets: [{ tool: "message", provider: "signal", to: "group:FiXture=" }],
      };
    });
    expect(await ask("Could you let the family know we're running late?")).toEqual([["Sent."]]);
    expect(action.mock.calls).toEqual([["send-refused"], ["tool-uncertain"], ["send-confirmed"]]);
    action.mockClear();
    const next = new AbortController();
    await ops.prepare!(next.signal);
    await ops.catchUp!(next.signal, ["new call"]);
    run.mockImplementationOnce(async (params) => {
      await params.singlePassToolGuard!("message", { action: "send" });
      await params.onBlockReply?.({ text: "Sent." });
      return { meta: {}, payloads: [{ text: "Written report body" }] };
    });
    const spoken = vi.fn();
    await ops.answer(
      {
        activation: next.signal,
        signal: next.signal,
        speaker: "member",
        text: "please DM me the written report",
        action,
      },
      spoken,
    );
    expect(action.mock.calls).toEqual([["send-refused"], ["tool-uncertain"]]);
    const fresh = run.mock.calls.at(-1)![0];
    expect(fresh.sessionId).not.toBe(first.sessionId);
    expect(JSON.parse(fresh.prompt)).toEqual({
      speaker: "member",
      text: "please DM me the written report",
    });
    await fresh.singlePassToolGuard!("message", {
      action: "send",
      channel: "signal",
      accountId: "test",
    });
    await expect(
      fresh.singlePassToolGuard!("message", { action: "send", accountId: "other" }),
    ).rejects.toThrow("scoped");
    expect(spoken.mock.calls).toEqual([["I couldn’t verify delivery."]]);
    next.abort();
    await expect(fresh.singlePassToolGuard!()).rejects.toThrow();
    allowed = false;
    await expect(second.singlePassToolGuard!()).rejects.toThrow("revoked");
    activation.abort();
    await vi.waitFor(async () =>
      expect(await fs.readdir(root)).toEqual(["original.jsonl", "sessions.json"]),
    );
    expect(await fs.readFile(store, "utf8")).toEqual(original);
  } finally {
    activation.abort();
    await fs.rm(root, { recursive: true, force: true });
  }
});
