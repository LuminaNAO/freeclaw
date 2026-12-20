import { randomUUID } from "node:crypto";
import { isAbortRequestText } from "../auto-reply/reply/abort-text.js";
import type { GatewayChatClient } from "./gateway-chat.js";
import type { TuiOptions, TuiStateAccess } from "./tui-types.js";

type RunContext = {
  state: TuiStateAccess;
  opts: TuiOptions;
  client: Pick<GatewayChatClient, "sendChat" | "abortChat">;
  chatLog: { addSystem: (text: string) => void; addUser: (text: string) => void };
  tui: { requestRender: () => void };
  setActivityStatus: (text: string) => void;
  noteLocalRunId: (id: string) => void;
  forgetLocalRunId?: (id: string) => void;
  deliverDefault: boolean;
};

export function createRunOperations(context: RunContext) {
  const { state, client, chatLog, tui, setActivityStatus, opts } = context;
  const pending = new Map<string, string[]>();
  const aborting = new Set<string>();
  const isCurrent = (key: string, id: string) =>
    state.currentSessionKey === key && state.activeChatRunId === id;
  const report = (message: string) => {
    chatLog.addSystem(message);
    tui.requestRender();
  };

  async function abortActive() {
    const { currentSessionKey: sessionKey, activeChatRunId: runId } = state;
    if (!runId) {
      report("no active run");
      return;
    }
    if (aborting.has(runId)) {
      return;
    }
    aborting.add(runId);
    try {
      const result = await client.abortChat({ sessionKey, runId });
      // The terminal broadcast can arrive before the RPC response, advancing the queue.
      if (!isCurrent(sessionKey, runId)) {
        return;
      }
      if (!result.ok || !result.aborted || (result.runIds && !result.runIds.includes(runId))) {
        setActivityStatus("abort failed");
        report("abort failed: active run not confirmed stopped");
        return;
      }
      setActivityStatus("aborting");
      tui.requestRender();
    } catch (err) {
      if (isCurrent(sessionKey, runId)) {
        setActivityStatus("abort failed");
        report(`abort failed: ${String(err)}`);
      }
    } finally {
      aborting.delete(runId);
    }
  }

  async function drain() {
    const sessionKey = state.currentSessionKey;
    const queue = pending.get(sessionKey);
    if (!state.isConnected || state.activeChatRunId || !queue?.length) {
      return;
    }
    const text = queue.shift();
    if (text === undefined) {
      return;
    }
    if (!queue.length) {
      pending.delete(sessionKey);
    }
    const runId = randomUUID();
    state.activeChatRunId = runId;
    context.noteLocalRunId(runId);
    chatLog.addUser(text);
    setActivityStatus("sending");
    tui.requestRender();
    try {
      await client.sendChat({
        sessionKey,
        message: text,
        thinking: opts.thinking,
        deliver: context.deliverDefault,
        timeoutMs: opts.timeoutMs,
        runId,
      });
      if (isCurrent(sessionKey, runId)) {
        setActivityStatus("waiting");
        tui.requestRender();
      }
    } catch (err) {
      context.forgetLocalRunId?.(runId);
      if (!isCurrent(sessionKey, runId)) {
        return;
      }
      state.activeChatRunId = null;
      setActivityStatus("error");
      report(`send failed: ${String(err)}`);
      void drain();
    }
  }
  async function sendMessage(text: string) {
    if (isAbortRequestText(text)) {
      return abortActive();
    }
    if (!state.isConnected) {
      setActivityStatus("disconnected");
      report("not connected to gateway — message not sent");
      return;
    }
    const key = state.currentSessionKey;
    const queue = pending.get(key) ?? [];
    queue.push(text);
    pending.set(key, queue);
    if (state.activeChatRunId) {
      report(`queued (${queue.length})`);
      return;
    }
    await drain();
  }
  return { sendMessage, abortActive, drain };
}
