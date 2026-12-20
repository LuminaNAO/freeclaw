import { expect, it, vi } from "vitest";
import { abortChatRunById } from "../gateway/chat-abort.js";
import { createCommandHandlers } from "./tui-command-handlers.js";
import { createEventHandlers } from "./tui-event-handlers.js";

function harness() {
  const state = {
    currentSessionKey: "agent:main:main",
    activeChatRunId: null as string | null,
    isConnected: true,
    sessionInfo: {},
  };
  const sendChat = vi.fn(async ({ runId }: { runId: string; message: string }) => ({ runId }));
  const abortChat = vi.fn().mockResolvedValue({ ok: true, aborted: false, runIds: [] });
  const setActivityStatus = vi.fn();
  const context = {
    state,
    client: { sendChat, abortChat },
    opts: {},
    chatLog: { addUser: vi.fn(), addSystem: vi.fn(), dropAssistant: vi.fn() },
    tui: { requestRender: vi.fn() },
    setActivityStatus,
    noteLocalRunId: vi.fn(),
  };

  const { sendMessage, handleCommand, abortActive, drain } = createCommandHandlers(
    context as never,
  );
  const { handleChatEvent } = createEventHandlers({ ...context, onRunEnd: drain } as never);
  const terminal = (runId: string | null, kind = "aborted") =>
    handleChatEvent({ runId, sessionKey: state.currentSessionKey, state: kind });
  return {
    handleChatEvent,
    sendMessage,
    handleCommand,
    terminal,
    abortActive,
    state,
    sendChat,
    abortChat,
    setActivityStatus,
  };
}
it("retains the abort target and drains prompts once in order", async () => {
  const h = harness();
  await h.sendMessage("first");
  const first = h.state.activeChatRunId;
  await h.sendMessage("second");
  await h.sendMessage("third");
  expect(h.sendChat).toHaveBeenCalledTimes(1);
  await h.handleCommand("/abort");
  expect(h.abortChat).toHaveBeenCalledWith({ sessionKey: h.state.currentSessionKey, runId: first });
  expect(h.state.activeChatRunId).toBe(first);
  h.terminal(first);
  h.terminal(first);
  expect(h.sendChat).toHaveBeenCalledTimes(2);
  h.terminal(h.state.activeChatRunId, "final");
  expect(h.sendChat.mock.calls.map(([x]) => x.message)).toEqual(["first", "second", "third"]);
});
it("does not report an abort when the gateway found no target", async () => {
  const h = harness();
  await h.sendMessage("first");
  await h.abortActive();
  expect(h.setActivityStatus).not.toHaveBeenCalledWith("aborted");
});

it("interrupts only the targeted controller and ignores a late ack after the broadcast", async () => {
  const h = harness();
  await h.sendMessage("first");
  const runId = h.state.activeChatRunId!;
  const sessionKey = h.state.currentSessionKey;
  await h.sendMessage("next");
  const entry = {
    sessionKey,
    sessionId: "test",
    startedAtMs: 0,
    expiresAtMs: 100,
    controller: new AbortController(),
  };
  const other = { ...entry, controller: new AbortController() };
  const controllers = new Map([
    [runId, entry],
    ["other", other],
  ]);
  h.abortChat.mockImplementation(async (target: { sessionKey: string; runId: string }) => {
    const result = abortChatRunById(
      {
        chatAbortControllers: controllers,
        chatRunBuffers: new Map(),
        chatDeltaSentAt: new Map(),
        chatAbortedRuns: new Map(),
        agentRunSeq: new Map(),
        removeChatRun: vi.fn(),
        nodeSendToSession: vi.fn(),
        broadcast: (_, payload) => h.handleChatEvent(payload),
      },
      target,
    );
    return { ok: true, ...result, runIds: [target.runId] };
  });
  await h.sendMessage("stop");
  expect(entry.controller.signal.aborted).toBe(true);
  expect(other.controller.signal.aborted).toBe(false);
  expect(h.state.activeChatRunId).toBe(h.sendChat.mock.calls[1][0].runId);
  expect(h.setActivityStatus).toHaveBeenLastCalledWith("waiting");
  h.terminal(runId, "delta");
  expect(h.sendChat).toHaveBeenCalledTimes(2);
});

it("does not advance on a foreign final or an unconfirmed stop; drains on error", async () => {
  const h = harness();
  await h.sendMessage("first");
  const id = h.state.activeChatRunId;
  await h.sendMessage("second");
  h.terminal("foreign", "final");
  h.abortChat.mockResolvedValue({ ok: true, aborted: true, runIds: ["foreign"] });
  await h.abortActive();
  expect(h.setActivityStatus).toHaveBeenLastCalledWith("abort failed");
  expect(h.sendChat).toHaveBeenCalledTimes(1);
  h.terminal(id, "error");
  expect(h.sendChat).toHaveBeenCalledTimes(2);
});

it("does not let a delayed send failure clear its successor", async () => {
  const h = harness();
  const sent = Promise.withResolvers<{ runId: string }>();
  h.sendChat.mockReturnValueOnce(sent.promise);
  const first = h.sendMessage("first");
  await h.sendMessage("second");
  h.terminal(h.state.activeChatRunId, "final");
  sent.reject(new Error("late"));
  await first;
  expect(h.state.activeChatRunId).toBe(h.sendChat.mock.calls[1][0].runId);
  expect(h.setActivityStatus).toHaveBeenLastCalledWith("waiting");
});
