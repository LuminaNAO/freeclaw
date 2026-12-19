import { describe, expect, it, vi } from "vitest";
import type { SignalTrustGate } from "../trust/gate.js";
import { createSignalEventHandler } from "./event-handler.js";
import {
  createBaseSignalEventHandlerDeps,
  createSignalReceiveEvent,
} from "./event-handler.test-harness.js";
import type { SignalCallNotesHooks } from "./event-handler.types.js";

// signal-call-notes §6.6: an opaque call message (a member's media key) reaches the call notes
// hook, or its drop is logged with the reason. Never the payload, ids or names.

const ALICE = "a1a1a1a1-0000-4000-8000-000000000001";
const SELF = "99999999-9999-4999-8999-999999999999";
const PAYLOAD = "U0VDUkVUS0VZQllURVM=";

function opaque(overrides: Record<string, unknown> = {}) {
  return createSignalReceiveEvent({
    sourceUuid: ALICE,
    sourceNumber: null,
    sourceDevice: 3,
    timestamp: 1_000,
    callMessage: { opaqueMessage: { opaque: PAYLOAD, urgency: "HANDLE_IMMEDIATELY" } },
    ...overrides,
  });
}

function setup(gate?: Partial<SignalTrustGate>) {
  const logs: string[] = [];
  const deps = createBaseSignalEventHandlerDeps({
    // oxlint-disable-next-line typescript/no-explicit-any
    runtime: { log: (m: string) => logs.push(m), error: (m: string) => logs.push(m) } as any,
    accountUuid: SELF,
    ...(gate
      ? {
          trustGate: {
            enforced: true,
            recheck: async () => false,
            describe: async () => "",
            evaluate: async () => ({ allow: false, reason: "not_trusted" }),
            ...gate,
          } as unknown as SignalTrustGate,
        }
      : {}),
  });
  const handler = createSignalEventHandler(deps);
  const onOpaqueCallMessage = vi.fn<SignalCallNotesHooks["onOpaqueCallMessage"]>();
  const hooks: SignalCallNotesHooks = {
    onGroupCallUpdate: vi.fn(),
    onOpaqueCallMessage,
    noteName: vi.fn(),
  };
  return { handler, logs, hooks, onOpaqueCallMessage };
}

const callNoteLines = (logs: string[]) =>
  logs.filter((l) => l.startsWith("call notes (signal-group):"));

describe("opaque call messages in the event handler", () => {
  it("reach the hook with the sender, device and send time; nothing else happens", async () => {
    const t = setup();
    t.handler.setCallNotesHooks(t.hooks);
    await t.handler(opaque());
    expect(t.onOpaqueCallMessage).toHaveBeenCalledWith({
      senderAci: ALICE,
      senderDeviceId: 3,
      opaque: PAYLOAD,
      sentAt: 1_000,
    });
    expect(callNoteLines(t.logs)).toEqual([]);
  });

  it("an envelope without a device id passes device 0 (the source rejects and counts it)", async () => {
    const t = setup();
    t.handler.setCallNotesHooks(t.hooks);
    await t.handler(opaque({ sourceDevice: undefined }));
    expect(t.onOpaqueCallMessage).toHaveBeenCalledWith(
      expect.objectContaining({ senderDeviceId: 0 }),
    );
  });

  it("call notes off: not forwarded, no log line per message", async () => {
    const t = setup();
    await t.handler(opaque());
    expect(t.onOpaqueCallMessage).not.toHaveBeenCalled();
    expect(callNoteLines(t.logs)).toEqual([]);
  });

  it("call notes off: drops before the hook log nothing either", async () => {
    const t = setup({});
    await t.handler(opaque());
    await t.handler(opaque({ syncMessage: null }));
    await t.handler({ event: "receive", data: '{"envelope":{"callMessage":{"opaqueMessage":' });
    expect(callNoteLines(t.logs)).toEqual([]);
  });

  it("our own linked device's call message is not forwarded and not logged", async () => {
    const t = setup();
    t.handler.setCallNotesHooks(t.hooks);
    await t.handler(opaque({ sourceUuid: SELF }));
    expect(t.onOpaqueCallMessage).not.toHaveBeenCalled();
    expect(callNoteLines(t.logs)).toEqual([]);
  });

  const drops: Array<{
    name: string;
    gate?: Partial<SignalTrustGate>;
    event: { event?: string; data?: string };
    reason: string;
  }> = [
    {
      name: "denied by the trust gate",
      gate: {},
      event: opaque(),
      reason: "sender denied by the trust gate (not_trusted)",
    },
    { name: "no sender", event: opaque({ sourceUuid: null }), reason: "no sender on the envelope" },
    {
      name: "sender has no uuid",
      event: opaque({ sourceUuid: null, sourceNumber: "+15550002222" }),
      reason: "sender has no uuid",
    },
    {
      name: "a sync message",
      event: opaque({ syncMessage: null }),
      reason: "sync message",
    },
    {
      name: "no payload",
      event: opaque({ callMessage: { opaqueMessage: { urgency: "DROPPABLE" } } }),
      reason: "no payload",
    },
    {
      name: "malformed event",
      event: { event: "receive", data: '{"envelope":{"callMessage":{"opaqueMessage":' },
      reason: "malformed event",
    },
    {
      name: "non-receive event",
      event: {
        event: "other",
        data: JSON.stringify({ envelope: { callMessage: { opaqueMessage: { opaque: PAYLOAD } } } }),
      },
      reason: "not a receive event",
    },
    {
      name: "event without an envelope",
      event: {
        event: "receive",
        data: JSON.stringify({ result: { opaqueMessage: { opaque: PAYLOAD } } }),
      },
      reason: "event without an envelope",
    },
  ];
  for (const c of drops) {
    it(`logs a drop: ${c.name}`, async () => {
      const t = setup(c.gate);
      t.handler.setCallNotesHooks(t.hooks);
      await t.handler(c.event);
      expect(t.onOpaqueCallMessage).not.toHaveBeenCalled();
      const lines = callNoteLines(t.logs);
      expect(lines).toEqual([
        `call notes (signal-group): opaque call message dropped: ${c.reason}`,
      ]);
      for (const secret of [PAYLOAD, ALICE, SELF, "+15550002222"]) {
        expect(lines[0]).not.toContain(secret);
      }
    });
  }
});

// Synthetic graph profiles for this suite; the account store and channel policy still apply.
vi.mock("../../gateway/desktop-link/trust-graph.js", () => ({
  readSenderTrust: async ({ senderUuid }: { senderUuid: string }) =>
    ["99999999-9999-4999-8999-999999999999", "a1a1a1a1-0000-4000-8000-000000000001"].includes(
      senderUuid,
    )
      ? 2
      : 0,
}));
