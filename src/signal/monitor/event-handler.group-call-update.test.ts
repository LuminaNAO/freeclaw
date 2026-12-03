import { describe, expect, it, vi } from "vitest";
import type { SignalTrustGate } from "../trust/gate.js";
import { createSignalEventHandler } from "./event-handler.js";
import {
  createBaseSignalEventHandlerDeps,
  createSignalReceiveEvent,
} from "./event-handler.test-harness.js";
import type { SignalCallNotesHooks } from "./event-handler.types.js";

// Round 3: a group call update is never dropped silently between signal-cli and call notes.
// Each drop in the event handler logs one line with its reason (tags only, no ids or text).

const ALICE = "a1a1a1a1-0000-4000-8000-000000000001";
const GROUP = "Z3JvdXAtZW5hYmxlZC0wMDAwMDAwMDAwMDAwMDAwMDA=";

function callUpdate(overrides: Record<string, unknown> = {}) {
  return createSignalReceiveEvent({
    sourceUuid: ALICE,
    sourceNumber: null,
    dataMessage: {
      timestamp: 1,
      groupInfo: { groupId: GROUP, groupName: "Planning", type: "DELIVER" },
      groupCallUpdate: { eraId: "era-1" },
    },
    ...overrides,
  });
}

function setup(gate?: Partial<SignalTrustGate>) {
  const logs: string[] = [];
  const deps = createBaseSignalEventHandlerDeps({
    // oxlint-disable-next-line typescript/no-explicit-any
    runtime: { log: (m: string) => logs.push(m), error: (m: string) => logs.push(m) } as any,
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
  const onGroupCallUpdate = vi.fn<SignalCallNotesHooks["onGroupCallUpdate"]>();
  return { handler, logs, onGroupCallUpdate };
}

const hooksFor = (fn: SignalCallNotesHooks["onGroupCallUpdate"]): SignalCallNotesHooks => ({
  onGroupCallUpdate: fn,
  onOpaqueCallMessage: vi.fn(),
  noteName: vi.fn(),
});

describe("group call updates in the event handler", () => {
  it("reaches the call notes hook (with the starter and era)", async () => {
    const t = setup();
    t.handler.setCallNotesHooks(hooksFor(t.onGroupCallUpdate));
    await t.handler(callUpdate());
    expect(t.onGroupCallUpdate).toHaveBeenCalledWith({
      groupId: GROUP,
      groupName: "Planning",
      eraId: "era-1",
      starter: { uuid: ALICE, name: "Alice" },
    });
  });

  it("logs a drop by the trust gate, with the reason", async () => {
    const t = setup({});
    t.handler.setCallNotesHooks(hooksFor(t.onGroupCallUpdate));
    await t.handler(callUpdate());
    expect(t.onGroupCallUpdate).not.toHaveBeenCalled();
    expect(t.logs).toEqual([
      expect.stringMatching(
        /^call notes \(signal-group\): group call update in group#[0-9a-f]{8} era #[0-9a-f]{8} dropped: sender denied by the trust gate \(not_trusted\)$/,
      ),
    ]);
  });

  it("logs a drop when group call notes are off", async () => {
    const t = setup();
    await t.handler(callUpdate());
    expect(t.logs.some((l) => /dropped: group call notes are off/.test(l))).toBe(true);
  });

  it("logs a drop when the sender has no uuid", async () => {
    const t = setup();
    t.handler.setCallNotesHooks(hooksFor(t.onGroupCallUpdate));
    await t.handler(callUpdate({ sourceUuid: null, sourceNumber: "+15550002222" }));
    expect(t.onGroupCallUpdate).not.toHaveBeenCalled();
    expect(t.logs.some((l) => /dropped: sender has no uuid/.test(l))).toBe(true);
  });

  it("logs a drop when the message has no group id", async () => {
    const t = setup();
    t.handler.setCallNotesHooks(hooksFor(t.onGroupCallUpdate));
    await t.handler(
      callUpdate({ dataMessage: { timestamp: 1, groupCallUpdate: { eraId: "era-1" } } }),
    );
    expect(t.onGroupCallUpdate).not.toHaveBeenCalled();
    expect(t.logs.some((l) => /group#none era #[0-9a-f]{8} dropped: no group id/.test(l))).toBe(
      true,
    );
  });

  it("never logs the group id, era id, uuid or names", async () => {
    const t = setup({});
    await t.handler(callUpdate());
    const all = t.logs.join("\n");
    for (const secret of [GROUP, "era-1", ALICE, "Planning"]) {
      expect(all).not.toContain(secret);
    }
  });
});
