import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TemplateContext } from "../templating.js";
import type { FollowupRun, QueueSettings } from "./queue.js";
import {
  clearFollowupQueue,
  enqueueFollowupRun,
  getFollowupQueueDepth,
  scheduleFollowupDrain,
} from "./queue.js";
import { clearFollowupDrainCallback } from "./queue/drain.js";
import { createMockFollowupRun, createMockTypingController } from "./test-helpers.js";

// signal-call-notes §6.12: when the call ends, the transcript turn is queued on the chat's
// session like an inbound message. A busy session: queued (logged once), runs right after the
// running turn, the running turn is never steered or aborted, and the transcript is never
// dropped (not by the queue's cap, not by drop policy "new").

const embedded = vi.hoisted(() => ({
  queueEmbeddedPiMessage: vi.fn(() => true),
  abortEmbeddedPiRun: vi.fn(() => true),
}));
vi.mock("../../agents/pi-embedded.js", () => ({
  queueEmbeddedPiMessage: embedded.queueEmbeddedPiMessage,
  abortEmbeddedPiRun: embedded.abortEmbeddedPiRun,
  runEmbeddedPiAgent: vi.fn(async () => ({ payloads: [] })),
  waitForEmbeddedPiRunEnd: vi.fn(async () => true),
}));

const { runReplyAgent } = await import("./agent-runner.js");

let n = 0;
let KEY = "";

beforeEach(() => {
  n += 1;
  KEY = `agent:main:signal:group:queue-behind-${n}`;
});
afterEach(() => {
  clearFollowupQueue(KEY);
  clearFollowupDrainCallback(KEY);
  vi.clearAllMocks();
});

async function handOffWhileBusy(params: {
  messageId: string;
  queue: QueueSettings;
  onQueued: () => void;
}) {
  const followupRun: FollowupRun = {
    ...createMockFollowupRun({
      prompt: `[Signal group call transcript] ${params.messageId}`,
      messageId: params.messageId,
      run: { sessionKey: KEY },
    }),
    // Set by get-reply-run for a queueBehindRunningTurn turn.
    neverDrop: true,
  };
  return await runReplyAgent({
    commandBody: followupRun.prompt,
    followupRun,
    queueKey: KEY,
    resolvedQueue: params.queue,
    // get-reply-run never steers such a turn and always takes the followup path.
    shouldSteer: false,
    shouldFollowup: true,
    isActive: true,
    isStreaming: true,
    opts: { queueBehindRunningTurn: true, onQueuedBehindRunningTurn: params.onQueued },
    typing: createMockTypingController(),
    sessionCtx: { Provider: "signal" } as TemplateContext,
    defaultModel: "anthropic/claude",
    resolvedVerboseLevel: "off",
    isNewSession: false,
    blockStreamingEnabled: false,
    resolvedBlockStreamingBreak: "message_end",
    shouldInjectGroupIntro: false,
    typingMode: "instant",
  });
}

describe("a transcript turn handed to a busy session (§6.12)", () => {
  it("is queued once (logged once), runs after the running turn, never steers or aborts it", async () => {
    const order: string[] = [];
    const onQueued = vi.fn(() => order.push("queued"));
    const result = await handOffWhileBusy({
      messageId: "call-1",
      queue: { mode: "collect", debounceMs: 0 },
      onQueued,
    });
    expect(result).toBeUndefined();
    expect(onQueued).toHaveBeenCalledTimes(1);
    expect(getFollowupQueueDepth(KEY)).toBe(1);
    expect(embedded.queueEmbeddedPiMessage).not.toHaveBeenCalled();
    expect(embedded.abortEmbeddedPiRun).not.toHaveBeenCalled();

    // The running turn finishes normally; its end drains the queue (finalizeWithFollowup).
    order.push("running turn finished");
    const ran: string[] = [];
    scheduleFollowupDrain(KEY, async (run) => {
      ran.push(run.prompt);
      order.push("transcript turn ran");
    });
    await vi.waitFor(() => expect(ran).toHaveLength(1));
    expect(ran[0]).toContain("[Signal group call transcript] call-1");
    expect(order).toEqual(["queued", "running turn finished", "transcript turn ran"]);
    expect(getFollowupQueueDepth(KEY)).toBe(0);
  });

  it("keeps overlapping call delivery capabilities separate in collect mode", async () => {
    const callbacks = [vi.fn(), vi.fn()];
    for (const [i, deliverQueuedMedia] of callbacks.entries()) {
      const id = `queued-call-${i}`;
      enqueueFollowupRun(
        KEY,
        {
          ...createMockFollowupRun({ messageId: id, prompt: id }),
          neverDrop: true,
          deliverQueuedMedia,
        },
        { mode: "collect", debounceMs: 0 },
      );
    }
    scheduleFollowupDrain(KEY, async (run) => {
      await run.deliverQueuedMedia?.({ text: run.prompt });
    });
    await vi.waitFor(() => expect(callbacks[1]).toHaveBeenCalledTimes(1));
    expect(callbacks[0]).toHaveBeenCalledExactlyOnceWith({ text: "queued-call-0" });
    expect(callbacks[1]).toHaveBeenCalledExactlyOnceWith({ text: "queued-call-1" });
  });

  it("is never dropped by the queue's cap, even with drop policy 'new'", async () => {
    const queue: QueueSettings = {
      mode: "followup",
      debounceMs: 60_000,
      cap: 2,
      dropPolicy: "new",
    };
    for (const id of ["typed-1", "typed-2"]) {
      expect(
        enqueueFollowupRun(KEY, createMockFollowupRun({ messageId: id, prompt: id }), queue),
      ).toBe(true);
    }
    // A typed message over the cap is refused (unchanged).
    expect(
      enqueueFollowupRun(KEY, createMockFollowupRun({ messageId: "typed-3", prompt: "t3" }), queue),
    ).toBe(false);
    const onQueued = vi.fn();
    await handOffWhileBusy({ messageId: "call-2", queue, onQueued });
    expect(onQueued).toHaveBeenCalledTimes(1);
    expect(getFollowupQueueDepth(KEY)).toBe(3);
  });

  it("is never the one dropped when drop policy 'old' or 'summarize' makes room", async () => {
    for (const dropPolicy of ["old", "summarize"] as const) {
      clearFollowupQueue(KEY);
      clearFollowupDrainCallback(KEY);
      const queue: QueueSettings = { mode: "followup", debounceMs: 0, cap: 2, dropPolicy };
      const onQueued = vi.fn();
      await handOffWhileBusy({ messageId: `call-${dropPolicy}`, queue, onQueued });
      for (const id of ["a", "b", "c"]) {
        enqueueFollowupRun(
          KEY,
          createMockFollowupRun({ messageId: `${dropPolicy}-${id}`, prompt: id }),
          queue,
        );
      }
      const ran: string[] = [];
      scheduleFollowupDrain(KEY, async (run) => {
        ran.push(run.prompt);
      });
      await vi.waitFor(() => expect(getFollowupQueueDepth(KEY)).toBe(0), { timeout: 5000 });
      expect(ran.some((p) => p.includes(`[Signal group call transcript] call-${dropPolicy}`))).toBe(
        true,
      );
    }
  });
});
