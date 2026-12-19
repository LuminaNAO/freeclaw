import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MsgContext } from "../../auto-reply/templating.js";
import type { GetReplyOptions } from "../../auto-reply/types.js";
import { resolveSignalInboundRoute } from "../inbound-route.js";
import { createSignalEventHandler } from "./event-handler.js";
import { createBaseSignalEventHandlerDeps } from "./event-handler.test-harness.js";

// signal-call-notes §6.12: the call transcript enters the chat's session like an inbound message
// that waits its turn: queueBehindRunningTurn is set, and a busy session at hand-off is logged
// once ("queued behind a running turn"). A typed message is unchanged.

const ALICE = "a1a1a1a1-0000-4000-8000-000000000001";
const GROUP = "Z3JvdXAtZW5hYmxlZC0wMDAwMDAwMDAwMDAwMDAwMDA=";

const { dispatchInboundMessageMock, busy } = vi.hoisted(() => {
  const state = { busy: true };
  return {
    busy: state,
    dispatchInboundMessageMock: vi.fn(
      async (params: { ctx: MsgContext; replyOptions?: GetReplyOptions }) => {
        // A busy session: the reply path queues the turn (agent-runner enqueue-followup).
        if (state.busy && params.replyOptions?.queueBehindRunningTurn) {
          params.replyOptions.onQueuedBehindRunningTurn?.();
        }
        return { queuedFinal: false, counts: { tool: 0, block: 0, final: 0 } };
      },
    ),
  };
});

vi.mock("../../gateway/desktop-link/trust-graph.js", () => ({
  readSenderTrust: async ({ senderUuid }: { senderUuid: string }) => (senderUuid === ALICE ? 2 : 0),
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

function setup() {
  const logs: string[] = [];
  const handler = createSignalEventHandler(
    createBaseSignalEventHandlerDeps({
      // oxlint-disable-next-line typescript/no-explicit-any
      cfg: { messages: { inbound: { debounceMs: 0 } } } as any,
      historyLimit: 0,
      runtime: {
        log: (m: unknown) => logs.push(String(m)),
        error: () => {},
        exit: () => {},
      },
    }),
  );
  return { handler, logs };
}

const lastReplyOptions = () => dispatchInboundMessageMock.mock.calls.at(-1)?.[0].replyOptions;
const queuedLines = (logs: string[]) =>
  logs.filter((l) => l.includes("queued behind a running turn"));

describe("call transcript hand-off to a busy session (§6.12)", () => {
  beforeEach(() => {
    dispatchInboundMessageMock.mockClear();
    busy.busy = true;
  });

  it("a group transcript waits its turn and is logged once when queued", async () => {
    const { handler, logs } = setup();
    const delivered = await handler.injectGroupCallTranscript({
      groupId: GROUP,
      groupName: "Planning",
      starter: { uuid: ALICE },
      text: "[Signal group call transcript]",
    });
    expect(delivered).toBe(true);
    expect(dispatchInboundMessageMock).toHaveBeenCalledTimes(1);
    expect(lastReplyOptions()?.queueBehindRunningTurn).toBe(true);
    expect(queuedLines(logs)).toEqual([
      "signal call notes: transcript turn queued behind a running turn (group session); it runs when that turn finishes",
    ]);
  });

  it("a 1:1 transcript waits its turn too; an idle session logs nothing", async () => {
    const { handler, logs } = setup();
    await handler.injectCallTranscript({ peer: { uuid: ALICE }, text: "[Signal voice call]" });
    expect(lastReplyOptions()?.queueBehindRunningTurn).toBe(true);
    expect(queuedLines(logs)).toHaveLength(1);
    expect(queuedLines(logs)[0]).toContain("(1:1 session)");

    busy.busy = false;
    await handler.injectCallTranscript({ peer: { uuid: ALICE }, text: "[Signal voice call]" });
    expect(lastReplyOptions()?.queueBehindRunningTurn).toBe(true);
    expect(queuedLines(logs)).toHaveLength(1);
  });

  it("a typed message is unchanged (no queue-behind option)", async () => {
    const { handler } = setup();
    await handler({
      event: "receive",
      data: JSON.stringify({
        envelope: {
          sourceUuid: ALICE,
          sourceName: "Alice",
          timestamp: 1700000000000,
          dataMessage: { message: "hi", attachments: [] },
        },
      }),
    });
    expect(dispatchInboundMessageMock).toHaveBeenCalledTimes(1);
    expect(lastReplyOptions()?.queueBehindRunningTurn).toBeUndefined();
  });
});

it("recovers the real DM route after recreating the monitor, excluding injected call prompts", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dm-"));
  try {
    const store = path.join(root, "sessions.json");
    const deps = createBaseSignalEventHandlerDeps({
      voiceContext: true,
      cfg: { session: { store } },
      historyLimit: 0,
    });
    const key = resolveSignalInboundRoute({
      cfg: deps.cfg,
      accountId: deps.accountId,
      isGroup: false,
      senderPeerId: `uuid:${ALICE}`,
    }).sessionKey;
    fs.writeFileSync(
      store,
      JSON.stringify({ [key]: { sessionId: "current", updatedAt: Date.now() } }),
    );
    const handler = createSignalEventHandler(deps);
    await handler({
      event: "receive",
      data: JSON.stringify({
        envelope: {
          sourceUuid: ALICE,
          timestamp: Date.now(),
          dataMessage: { message: "pre-call-marker", attachments: [] },
        },
      }),
    });
    await handler.injectCallTranscript({ peer: { uuid: ALICE }, text: "hidden" });
    const after = createSignalEventHandler(deps);
    expect(after.visible?.(key, `signal:${ALICE}`, store)).toEqual([
      JSON.stringify({ speaker: `uuid:${ALICE}`, text: "pre-call-marker" }),
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
