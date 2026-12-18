import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CALL_RPC_TIMEOUT_MS,
  createCallNotesRpc,
  describeGroupCallAuthAnswer,
} from "./call-notes-rpc.js";

// signal-call-notes §6.12: every call RPC uses the normal call RPC timeout; a join-path failure
// names the RPC, the elapsed time and the kit's cause.

describe("call notes rpc (§6.12)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("every call RPC, join path included, uses the normal call RPC timeout", async () => {
    const request = vi.fn(async () => ({ ok: true }));
    const rpc = createCallNotesRpc({ request });
    for (const method of [
      "getGroupCallAuth",
      "acceptCall",
      "sendGroupCallUpdate",
      "sendCallMessage",
      "listCalls",
      "rejectCall",
      "hangupCall",
      "listContacts",
    ]) {
      await expect(rpc(method, { x: 1 })).resolves.toEqual({ ok: true });
      expect(request).toHaveBeenLastCalledWith(method, { x: 1 }, 15_000);
    }
    expect(CALL_RPC_TIMEOUT_MS).toBe(15_000);
  });

  it("a join RPC error names the RPC, the elapsed time and the cause; other RPCs pass through", async () => {
    const request = vi.fn(
      (method: string, _params: Record<string, unknown>, _timeoutMs: number) =>
        new Promise<unknown>((_resolve, reject) =>
          setTimeout(() => reject(new Error(`Signal RPC -1: ${method} broke`)), 12_300),
        ),
    );
    const rpc = createCallNotesRpc({ request });
    const failed = rpc("acceptCall", { callId: 1 }).catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(12_300);
    expect(String(await failed)).toBe(
      "Error: acceptCall failed after 12.3 s (Signal RPC -1: acceptCall broke)",
    );

    const other = rpc("listCalls", {}).catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(12_300);
    expect(String(await other)).toBe("Error: Signal RPC -1: listCalls broke");
  });

  it("a pending join RPC sets no progress timer of its own", async () => {
    const rpc = createCallNotesRpc({
      request: () => new Promise((resolve) => setTimeout(() => resolve({}), 14_000)),
    });
    const pending = rpc("getGroupCallAuth", { groupId: "g" });
    // Only the fake request's own timer is pending: no 10 s progress interval any more.
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(14_000);
    await expect(pending).resolves.toEqual({});
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("describeGroupCallAuthAnswer (kit §3.3 elapsedMs / refreshed)", () => {
  it("reports what the kit says when present, nothing otherwise", () => {
    expect(describeGroupCallAuthAnswer({ elapsedMs: 840, refreshed: false })).toBe(
      "0.8 s in the kit, stored group",
    );
    expect(describeGroupCallAuthAnswer({ elapsedMs: 2_400, refreshed: true })).toBe(
      "2.4 s in the kit, group refreshed",
    );
    expect(describeGroupCallAuthAnswer({ elapsedMs: 300 })).toBe("0.3 s in the kit");
    expect(describeGroupCallAuthAnswer({ refreshed: true })).toBe("group refreshed");
    expect(describeGroupCallAuthAnswer({ membershipProof: "x" })).toBeUndefined();
    expect(describeGroupCallAuthAnswer({ elapsedMs: "5", refreshed: "yes" })).toBeUndefined();
    expect(describeGroupCallAuthAnswer(null)).toBeUndefined();
    expect(describeGroupCallAuthAnswer(undefined)).toBeUndefined();
  });
});
