import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CALL_JOIN_RPC_TIMEOUT_MS,
  CALL_RPC_TIMEOUT_MS,
  callRpcTimeoutMs,
  createCallNotesRpc,
} from "./call-notes-rpc.js";

// signal-call-notes §6.12: the join-path RPCs get the send budget and a progress line.

describe("call notes rpc budgets (§6.12)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("the join-path RPCs get 60 s; every other call RPC keeps 15 s", () => {
    for (const method of [
      "getGroupCallAuth",
      "acceptCall",
      "sendGroupCallUpdate",
      "sendCallMessage",
    ]) {
      expect(callRpcTimeoutMs(method), method).toBe(60_000);
    }
    for (const method of ["listCalls", "rejectCall", "hangupCall", "listContacts"]) {
      expect(callRpcTimeoutMs(method), method).toBe(15_000);
    }
    expect(CALL_JOIN_RPC_TIMEOUT_MS).toBe(60_000);
    expect(CALL_RPC_TIMEOUT_MS).toBe(15_000);
  });

  it("a slow join RPC is waited for with a 'joining' line every 10 s, and nothing fails", async () => {
    const logs: string[] = [];
    const request = vi.fn(
      (_method: string, _params: Record<string, unknown>, _timeoutMs: number) =>
        new Promise<unknown>((resolve) => setTimeout(() => resolve({ ok: true }), 30_000)),
    );
    const rpc = createCallNotesRpc({ request, log: (m) => logs.push(m) });
    const pending = rpc("getGroupCallAuth", { groupId: "g" });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(logs).toEqual([
      "call notes: joining: waiting for getGroupCallAuth (10 s of 60 s)",
      "call notes: joining: waiting for getGroupCallAuth (20 s of 60 s)",
    ]);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toEqual({ ok: true });
    expect(request).toHaveBeenCalledWith("getGroupCallAuth", { groupId: "g" }, 60_000);
    // The 30 s line falls on the answer's tick; after the answer the progress line stops.
    const atAnswer = logs.length;
    expect(atAnswer).toBeLessThanOrEqual(3);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(logs).toHaveLength(atAnswer);
  });

  it("an error names the RPC and the elapsed time; other RPCs pass through unchanged", async () => {
    const logs: string[] = [];
    const request = vi.fn(
      (method: string, _params: Record<string, unknown>, _timeoutMs: number) =>
        new Promise<unknown>((_resolve, reject) =>
          setTimeout(() => reject(new Error(`Signal RPC -1: ${method} broke`)), 12_300),
        ),
    );
    const rpc = createCallNotesRpc({ request, log: (m) => logs.push(m) });
    const failed = rpc("acceptCall", { callId: 1 }).catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(12_300);
    expect(String(await failed)).toBe(
      "Error: acceptCall failed after 12.3 s (Signal RPC -1: acceptCall broke)",
    );
    expect(logs).toEqual(["call notes: joining: waiting for acceptCall (10 s of 60 s)"]);

    const other = rpc("listCalls", {}).catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(12_300);
    expect(String(await other)).toBe("Error: Signal RPC -1: listCalls broke");
    expect(request).toHaveBeenLastCalledWith("listCalls", {}, 15_000);
    expect(logs).toHaveLength(1);
  });

  it("the leave-path sends log under their own phase", async () => {
    const logs: string[] = [];
    const rpc = createCallNotesRpc({
      request: () => new Promise((resolve) => setTimeout(resolve, 10_500)),
      log: (m) => logs.push(m),
    });
    const sent = rpc("sendCallMessage", {}, { phase: "leaving" });
    await vi.advanceTimersByTimeAsync(10_500);
    await sent;
    expect(logs).toEqual(["call notes: leaving: waiting for sendCallMessage (10 s of 60 s)"]);
  });
});
