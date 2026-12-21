import { describe, expect, it } from "vitest";
import { createSignalTrustGate } from "../trust/gate.js";
import {
  enqueueTrustedSignalSystemEvent,
  recordTrustedSignalPendingHistory,
} from "./trusted-sinks.js";

const gate = createSignalTrustGate(async () => true);
describe("trusted sinks require a gate-minted sender (ARCH §4.4)", () => {
  it("rejects plain objects at compile time and at runtime", async () => {
    const forged = { number: "+15550000001" };
    const queued = await enqueueTrustedSignalSystemEvent({
      gate,
      // @ts-expect-error a plain object is not a SignalTrustedSender
      trusted: forged,
      text: "x",
      options: { sessionKey: "agent:main:signal:direct:+15550000001" },
    });
    expect(queued).toBe(false);

    const recorded = await recordTrustedSignalPendingHistory({
      gate,
      // @ts-expect-error a plain object is not a SignalTrustedSender
      trusted: forged,
      historyMap: new Map(),
      historyKey: "g",
      limit: 5,
      entry: { sender: "x", body: "y" },
    });
    expect(recorded).toBe(false);
  });
});

it("rejects cross-account and revoked proofs at reaction and pending history sinks", async () => {
  let level = 1;
  const first = createSignalTrustGate(async () => level > 0);
  const proof = await first.evaluate({
    envelope: { sourceUuid: "00000000-0000-4000-8000-000000000001" },
  });
  if (!proof) {
    throw new Error("missing proof");
  }
  expect(await gate.recheck(proof, {})).toBe(false);
  level = 0;
  expect(
    await enqueueTrustedSignalSystemEvent({
      gate: first,
      trusted: proof,
      text: "reaction",
      options: { sessionKey: "test" },
    }),
  ).toBe(false);
  const historyMap = new Map();
  expect(
    await recordTrustedSignalPendingHistory({
      gate: first,
      trusted: proof,
      historyMap,
      historyKey: "group",
      entry: { sender: "x", body: "test" },
      limit: 5,
    }),
  ).toBe(false);
  expect(historyMap.size).toBe(0);
});
