import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type DesktopDeliveryEvent,
  onDesktopDelivery,
} from "../../infra/desktop-delivery-events.js";
import { createSignalEventHandler } from "./event-handler.js";
import {
  createBaseSignalEventHandlerDeps,
  createSignalReceiveEvent,
} from "./event-handler.test-harness.js";

// desktop-link §4/§5: `delivered` carries the Signal timestamp the send returned for the run's
// reply, with the run id the reply path saw start. Placeholders only.

const { dispatchInboundMessageMock } = vi.hoisted(() => ({
  dispatchInboundMessageMock: vi.fn(
    async (params: {
      ctx: { SessionKey?: string };
      replyOptions?: { onAgentRunStart?: (runId: string) => void };
      dispatcher: {
        sendToolResult: (p: { text: string }) => boolean;
        sendFinalReply: (p: { text: string }) => boolean;
        waitForIdle(): Promise<void>;
      };
    }) => {
      params.replyOptions?.onAgentRunStart?.("run-placeholder");
      params.dispatcher.sendToolResult({ text: "tool summary" });
      params.dispatcher.sendFinalReply({ text: "the reply" });
      await params.dispatcher.waitForIdle();
      return { queuedFinal: true, counts: { tool: 1, block: 0, final: 1 } };
    },
  ),
}));

vi.mock("../send.js", () => ({
  sendMessageSignal: vi.fn(),
  sendTypingSignal: vi.fn().mockResolvedValue(true),
  sendReadReceiptSignal: vi.fn().mockResolvedValue(true),
}));

vi.mock("../../auto-reply/dispatch.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../auto-reply/dispatch.js")>();
  return {
    ...actual,
    dispatchInboundMessage: dispatchInboundMessageMock,
    dispatchInboundMessageWithDispatcher: dispatchInboundMessageMock,
    dispatchInboundMessageWithBufferedDispatcher: dispatchInboundMessageMock,
  };
});

vi.mock("../../pairing/pairing-store.js", () => ({
  readChannelAllowFromStore: vi.fn().mockResolvedValue([]),
  upsertChannelPairingRequest: vi.fn(),
}));

const offs: Array<() => void> = [];
afterEach(() => {
  for (const off of offs.splice(0)) {
    off();
  }
});

describe("Signal reply path emits desktop `delivered` (desktop-link §5)", () => {
  it("delivered matches the Signal send result of the final reply", async () => {
    const events: DesktopDeliveryEvent[] = [];
    offs.push(onDesktopDelivery((evt) => events.push(evt)));
    let call = 0;
    const deliverReplies = vi.fn(async (params: { onSent?: (ts: number) => void }) => {
      call += 1;
      params.onSent?.(1_764_000_000_000 + call);
    });
    const handler = createSignalEventHandler(
      createBaseSignalEventHandlerDeps({
        // oxlint-disable-next-line typescript/no-explicit-any
        cfg: { messages: { inbound: { debounceMs: 0 } } } as any,
        historyLimit: 0,
        deliverReplies,
      }),
    );
    await handler(
      createSignalReceiveEvent({
        sourceUuid: "00000000-0000-4000-8000-00000000000a",
        dataMessage: {
          message: "hi",
          attachments: [],
          groupInfo: { groupId: "placeholder-group", groupName: "Placeholder" },
        },
      }),
    );
    const ctx = dispatchInboundMessageMock.mock.calls[0][0].ctx;
    expect(deliverReplies).toHaveBeenCalledTimes(2);
    // Only the reply (not the tool summary) is reported, with that send's timestamp.
    expect(events).toEqual([
      {
        runId: "run-placeholder",
        sessionKey: ctx.SessionKey,
        channel: "signal",
        messageTimestamp: 1_764_000_000_002,
      },
    ]);
  });
});

// Synthetic graph profiles for this suite; the account store and channel policy still apply.
vi.mock("../../gateway/desktop-link/trust-graph.js", () => ({
  readSenderTrust: async ({ senderUuid }: { senderUuid: string }) =>
    ["00000000-0000-4000-8000-00000000000a"].includes(senderUuid) ? 1 : 0,
}));
