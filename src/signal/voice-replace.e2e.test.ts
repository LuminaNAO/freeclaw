/** A replaced answer whose tool was running: the real agent runner keeps the tool's result for the next answer. */
import path from "node:path";
import "../agents/test-helpers/fast-coding-tools.js";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  cleanupEmbeddedPiRunnerTestWorkspace,
  createEmbeddedPiRunnerOpenAiConfig,
  createEmbeddedPiRunnerTestWorkspace,
  type EmbeddedPiRunnerTestWorkspace,
} from "../agents/test-helpers/pi-embedded-runner-e2e-fixtures.js";
import { createVoiceSession } from "../call-notes/voice.js";
import { voiceOps } from "./voice-ops.js";

const seen = vi.hoisted(() => ({
  progress: "Let me check the records for order 1043.",
  lookup: Promise.withResolvers<void>(),
  runs: 0,
  deltas: undefined as string[] | undefined,
  contexts: [] as string[],
}));

vi.mock("../agents/tools/message-tool.js", () => ({
  createMessageTool: () => ({
    name: "message",
    label: "message",
    description: "message stub",
    parameters: { type: "object", properties: { message: { type: "string" } } },
    execute: async () => {
      seen.runs++;
      await new Promise((resolve) => setTimeout(resolve, 400));
      return { content: [{ type: "text", text: "receipt violet" }], details: { ok: true } };
    },
  }),
}));

vi.mock("@mariozechner/pi-ai", async () => {
  const actual = await vi.importActual<typeof import("@mariozechner/pi-ai")>("@mariozechner/pi-ai");
  return {
    ...actual,
    streamSimple: (
      model: { api: string; provider: string; id: string },
      context: { messages: unknown[] },
      options?: { signal?: AbortSignal },
    ) => {
      const stopped = options?.signal?.aborted;
      if (!stopped) {
        seen.contexts.push(JSON.stringify(context.messages));
      }
      const first = seen.contexts.length === 1;
      const message = {
        role: "assistant" as const,
        content: first
          ? [
              { type: "text" as const, text: seen.progress },
              { type: "toolCall" as const, id: "call_1", name: "message", arguments: {} },
            ]
          : [{ type: "text" as const, text: seen.deltas?.join("") ?? "It was sent." }],
        stopReason: first ? ("toolUse" as const) : ("stop" as const),
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        timestamp: Date.now(),
      };
      const stream = actual.createAssistantMessageEventStream();
      queueMicrotask(async () => {
        if (stopped) {
          // A provider sends nothing once the run is stopped.
          const error = { ...message, content: [], stopReason: "aborted" as const };
          stream.push({ type: "error", reason: "aborted", error });
          stream.end();
          return;
        }
        stream.push({ type: "start", partial: { ...message, content: [] } });
        if (first) {
          const partial = { ...message, content: message.content.slice(0, 1) };
          stream.push({ type: "text_delta", contentIndex: 0, delta: seen.progress, partial });
          // No text_end until the provider has generated the whole tool call.
          await seen.lookup.promise;
          stream.push({ type: "text_end", contentIndex: 0, content: seen.progress, partial });
        } else {
          for (const delta of seen.deltas ?? ["It was sent."]) {
            stream.push({ type: "text_delta", contentIndex: 0, delta, partial: message });
          }
        }
        stream.push({ type: "done", reason: first ? "toolUse" : "stop", message });
        stream.end();
      });
      return stream;
    },
  };
});

let workspace: EmbeddedPiRunnerTestWorkspace;
beforeAll(async () => {
  workspace = await createEmbeddedPiRunnerTestWorkspace("openclaw-voice-replace-");
  await import("../agents/pi-embedded.js");
}, 180_000);
afterAll(() => cleanupEmbeddedPiRunnerTestWorkspace(workspace));

function call() {
  const cfg = createEmbeddedPiRunnerOpenAiConfig(["mock-voice"]);
  const spoken: (string | undefined)[] = [];
  const outcomes: string[] = [];
  const ops = voiceOps({
    cfg: {
      ...cfg,
      agents: {
        defaults: { model: { primary: "openai/mock-voice" }, workspace: workspace.workspaceDir },
        list: [{ id: "main", default: true, agentDir: workspace.agentDir }],
      },
      session: { store: path.join(workspace.workspaceDir, "sessions.json") },
      messages: { tts: { kokoro: { enabled: true, scriptPath: "/unused" } } },
    },
    root: workspace.workspaceDir,
    settings: {},
    conversation: { kind: "local", scopes: ["operator.admin"] },
    label: () => "Ann",
    log: () => {},
    fail: () => {},
    transcribe: async () => ({ text: "", outcome: "empty" }),
  });
  const session = createVoiceSession(
    { frame: () => {}, stop: () => {} },
    {
      ...ops,
      intent: undefined,
      synthesize: async () => Buffer.alloc(5760),
      played: (_at, _pcm, text) => void spoken.push(text),
      outcome: (_seq, result) => void outcomes.push(result),
    },
  );
  const say = (text: string) => {
    const at = Date.now();
    session.heard({ stream: 0, speaker: "ann", text, from: at, to: at + 1 });
    session.endTurn(0);
  };
  const until = (check: () => void) => vi.waitFor(check, { timeout: 20_000, interval: 10 });
  return { session, spoken, outcomes, say, until };
}

it("runs the tool once and gives its result to the answer that replaces the first", async () => {
  const { session, spoken, outcomes, say, until } = call();
  say("interactive mode on");
  await until(() => expect(spoken).toContain("I'm listening"));
  say("send it");
  try {
    await until(() => expect(spoken).toContain(seen.progress));
  } finally {
    seen.lookup.resolve();
  }
  await until(() => expect(seen.runs).toBe(1));
  await delay(100);
  say("did it go out");
  await until(() => expect(outcomes).toEqual(["replaced", "played"]));
  expect(seen.runs).toBe(1);
  expect(seen.contexts).toHaveLength(2);
  expect(seen.contexts[1]).toContain("receipt violet");
  expect(seen.contexts[1]).toContain("did it go out");
  expect(spoken.filter((text) => text === seen.progress)).toHaveLength(1);
  expect(spoken.at(-1)).toBe("It was sent.");
  session.close();
  await session.drain();
}, 60_000);

it("never speaks the start of a silent token that arrives in pieces", async () => {
  const { session, spoken, outcomes, say, until } = call();
  say("interactive mode on");
  await until(() => expect(spoken).toContain("I'm listening"));
  const before = spoken.length;
  for (const deltas of [["N", "O_REPLY"], ["NO", "_", "REPLY"], ["NO_REPLY"]]) {
    const done = outcomes.length;
    seen.deltas = deltas;
    say("I am thinking we need to make, um");
    await until(() => expect(outcomes.length).toBe(done + 1));
    expect(outcomes.at(-1)).toBe("silent");
  }
  expect(spoken.slice(before)).toEqual([]);
  // The same first letters in a real answer are still spoken.
  for (const deltas of [["N", "O, that is wrong."], ["A"], ["No", "."]]) {
    seen.deltas = deltas;
    say("Is it A or B?");
    await until(() => expect(spoken.at(-1)).toBe(deltas.join("")));
  }
  session.close();
}, 60_000);
