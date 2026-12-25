import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import type { RunEmbeddedPiAgentParams } from "../agents/pi-embedded-runner/run/params.js";
import type { CallConversation } from "../call-notes/types.js";
import { voiceOps } from "./voice-ops.js";

const run = vi.hoisted(() =>
  vi.fn(async (_params: RunEmbeddedPiAgentParams) => ({ meta: {}, payloads: [] })),
);
vi.mock("../agents/pi-embedded.js", () => ({ runEmbeddedPiAgent: run }));

async function fixture(
  conversation: CallConversation,
  key: string,
  model?: string,
  members: string[] = [],
) {
  run.mockClear();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "voice-ops-"));
  const store = path.join(root, "sessions.json");
  await fs.writeFile(
    store,
    JSON.stringify({ [key]: { sessionId: "chat", updatedAt: 1, execAsk: "always" } }),
  );
  await fs.writeFile(
    path.join(root, "chat.jsonl"),
    JSON.stringify({ type: "message", message: { role: "user", content: "the code is violet" } }),
  );
  const trust: Record<string, number> = { owner: 5, member: 2 };
  const ops = voiceOps({
    cfg: {
      agents: { defaults: { model: { primary: "fixture/normal" } } },
      session: { store },
      commands: { ownerAllowFrom: ["uuid:owner"] },
      messages: { tts: { kokoro: { enabled: true, scriptPath: "/unused" } } },
    },
    root,
    settings: { model },
    accountId: "test",
    conversation,
    members: () => members,
    access: async (id) =>
      trust[id] ? { allowed: true, trust: trust[id] } : { allowed: false, reason: "trust" },
    label: (id) => (id ? `Name ${id}` : "Unknown"),
    log: vi.fn(),
    fail: vi.fn(),
    transcribe: vi.fn(),
  });
  return { ops, root, cleanup: () => fs.rm(root, { recursive: true, force: true }) };
}
const listen = () => ({ signal: new AbortController().signal, text: vi.fn(), tool: vi.fn() });

it("seeds the chat and the call once, without a model run, in one disposable session", async () => {
  const f = await fixture(
    { kind: "direct", peer: { id: "owner" } },
    "agent:main:signal:direct:uuid:owner",
  );
  try {
    const agent = await f.ops.seed(["Caller: hello there"]);
    expect(run).not.toHaveBeenCalled();
    const turn = { speakers: ["owner"] };
    await agent.answer({ ...turn, text: "first question" }, listen());
    await agent.answer({ ...turn, text: "second question" }, listen());
    const [first, second] = run.mock.calls.map(([params]) => params);
    for (const part of ["the code is violet", "Caller: hello there", "first question"]) {
      expect(first.prompt).toContain(part);
    }
    expect(second.prompt).toContain("second question");
    expect(second.prompt).not.toMatch(/violet|hello there|first question/);
    expect(second.prompt).toMatch(/"timestamp": "\w{3} \d{4}-/);
    expect(second.sessionFile).toBe(first.sessionFile);
    expect(first).toMatchObject({
      provider: "fixture",
      model: "normal",
      sessionKey: "agent:main:signal:direct:uuid:owner",
      senderIsOwner: true,
      disableTools: false,
      execOverrides: { ask: "always" },
    });
    await agent.close();
    expect((await fs.readdir(f.root)).toSorted()).toEqual(["chat.jsonl", "sessions.json"]);
  } finally {
    await f.cleanup();
  }
});

it("runs a group turn as its speaker, or as the least trusted person in the call when unknown", async () => {
  const f = await fixture(
    { kind: "group", groupId: "FiXture=" },
    "agent:main:signal:group:fixture=",
    "other/chosen",
    ["owner", "member"],
  );
  try {
    const agent = await f.ops.seed([]);
    const ask = async (...speakers: (string | undefined)[]) => {
      await agent.answer({ text: "do it", speakers }, listen());
      return run.mock.calls.at(-1)![0];
    };
    expect(await ask("owner")).toMatchObject({
      senderIsOwner: true,
      provider: "other",
      model: "chosen",
    });
    const member = await ask("member");
    expect(member).toMatchObject({
      senderId: "uuid:member",
      senderIsOwner: false,
      disableTools: false,
      messageTo: "group:FiXture=",
    });
    expect(member.prompt).toContain("Name member");
    // One answer to several people runs with the rights of the least trusted of them.
    const both = await ask("owner", "member");
    expect(both).toMatchObject({ senderId: "uuid:member", senderIsOwner: false });
    expect(both.prompt).toContain("Name owner, Name member");
    const unknown = await ask(undefined);
    expect(unknown).toMatchObject({ senderId: "uuid:member", senderIsOwner: false });
    expect(unknown.prompt).toContain("Unknown");
    expect(unknown.prompt).not.toContain("member");
    expect(await f.ops.allowed(undefined)).toBe(true);
    expect(await ask("stranger")).toMatchObject({ disableTools: true });
    expect(await f.ops.allowed("owner")).toBe(true);
    expect(await f.ops.allowed("stranger")).toBe(false);
  } finally {
    await f.cleanup();
  }
});

it("streams new text per message and reports every tool with its result", async () => {
  const f = await fixture(
    { kind: "direct", peer: { id: "owner" } },
    "agent:main:signal:direct:uuid:owner",
  );
  try {
    run.mockImplementationOnce(async ({ onAgentEvent, onAssistantMessageStart }) => {
      const emit = (stream: string, data: Record<string, unknown>) =>
        onAgentEvent?.({ stream, data });
      emit("assistant", { text: "One" });
      emit("assistant", { text: "One moment." });
      emit("tool", { phase: "start", name: "message", toolCallId: "t" });
      emit("tool", { phase: "result", name: "message", toolCallId: "t", isError: true });
      await onAssistantMessageStart?.();
      emit("assistant", { text: "It failed." });
      return { meta: {}, payloads: [] };
    });
    const on = listen();
    const agent = await f.ops.seed([]);
    await agent.answer({ text: "send", speakers: ["owner"] }, on);
    const said = on.text.mock.calls.map(([delta, done]) => delta + (done ? "|" : "")).join("");
    expect(said).toBe("One moment.||It failed.|");
    expect(on.tool.mock.calls).toEqual([
      ["t", "message"],
      ["t", "message", false],
    ]);
  } finally {
    await f.cleanup();
  }
});
