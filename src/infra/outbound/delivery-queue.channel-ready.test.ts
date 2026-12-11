import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChannelAccountSnapshot } from "../../channels/plugins/types.js";
import { createChannelReadyWaiter } from "./channel-ready.js";
import {
  type DeliverFn,
  enqueueDelivery,
  loadPendingDeliveries,
  recoverPendingDeliveries,
} from "./delivery-queue.js";

// Fixture queues only: every case writes to its own temp state dir.
describe("delivery recovery waits for channel readiness", () => {
  let tmpDir: string;
  const createLog = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-dq-ready-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("does not replay before the channel is ready, then replays once it is", async () => {
    await enqueueDelivery(
      { channel: "signal", to: "group:AbCdEf==", payloads: [{ text: "hi" }] },
      tmpDir,
    );
    let ready = false;
    const order: string[] = [];
    const waitForChannelReady = vi.fn(async () => {
      order.push("wait");
      await new Promise((resolve) => setTimeout(resolve, 20));
      ready = true;
      return true;
    });
    const deliver = vi.fn(async () => {
      order.push(ready ? "deliver-ready" : "deliver-early");
      return [];
    });

    const result = await recoverPendingDeliveries({
      deliver: deliver as unknown as DeliverFn,
      log: createLog(),
      cfg: {},
      stateDir: tmpDir,
      waitForChannelReady,
    });

    expect(order).toEqual(["wait", "deliver-ready"]);
    expect(waitForChannelReady).toHaveBeenCalledWith({ channel: "signal", accountId: undefined });
    expect(result).toMatchObject({ recovered: 1, failed: 0, deferredNotReady: 0 });
    expect(await loadPendingDeliveries(tmpDir)).toHaveLength(0);
  });

  it("leaves entries queued with an unchanged retry count when the channel never becomes ready", async () => {
    const id = await enqueueDelivery(
      { channel: "signal", to: "+15550001", payloads: [{ text: "hi" }] },
      tmpDir,
    );
    const deliver = vi.fn(async () => []);
    const log = createLog();

    const result = await recoverPendingDeliveries({
      deliver: deliver as unknown as DeliverFn,
      log,
      cfg: {},
      stateDir: tmpDir,
      waitForChannelReady: async () => false,
    });

    expect(deliver).not.toHaveBeenCalled();
    expect(result).toEqual({
      recovered: 0,
      failed: 0,
      skippedMaxRetries: 0,
      deferredBackoff: 0,
      deferredNotReady: 1,
    });
    const [entry] = await loadPendingDeliveries(tmpDir);
    expect(entry?.id).toBe(id);
    expect(entry?.retryCount).toBe(0);
    expect(entry?.lastAttemptAt).toBeUndefined();
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining("signal not ready"));
  });

  it("waits once per channel account and still replays other channels", async () => {
    await enqueueDelivery({ channel: "signal", to: "+1", payloads: [{ text: "a" }] }, tmpDir);
    await enqueueDelivery({ channel: "signal", to: "+2", payloads: [{ text: "b" }] }, tmpDir);
    await enqueueDelivery({ channel: "telegram", to: "3", payloads: [{ text: "c" }] }, tmpDir);
    const waitForChannelReady = vi.fn(async ({ channel }: { channel: string }) => {
      return channel !== "signal";
    });
    const deliver = vi.fn(async () => []);

    const result = await recoverPendingDeliveries({
      deliver: deliver as unknown as DeliverFn,
      log: createLog(),
      cfg: {},
      stateDir: tmpDir,
      waitForChannelReady,
    });

    expect(waitForChannelReady).toHaveBeenCalledTimes(2);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ channel: "telegram" }));
    expect(result).toMatchObject({ recovered: 1, deferredNotReady: 2 });
    const remaining = await loadPendingDeliveries(tmpDir);
    expect(remaining.map((e) => e.retryCount)).toEqual([0, 0]);
  });

  it("does not spend the recovery time budget while waiting for readiness", async () => {
    await enqueueDelivery({ channel: "signal", to: "+1", payloads: [{ text: "a" }] }, tmpDir);
    const deliver = vi.fn(async () => []);

    const result = await recoverPendingDeliveries({
      deliver: deliver as unknown as DeliverFn,
      log: createLog(),
      cfg: {},
      stateDir: tmpDir,
      maxRecoveryMs: 10,
      waitForChannelReady: async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
        return true;
      },
    });

    expect(result).toMatchObject({ recovered: 1, deferredNotReady: 0 });
  });
});

describe("createChannelReadyWaiter", () => {
  const snapshotWith = (signal: Partial<ChannelAccountSnapshot>) => ({
    channels: { signal: { accountId: "default", ...signal } },
    channelAccounts: { signal: { default: { accountId: "default", ...signal } } },
  });

  it("waits until the account is running and its transport check passes", async () => {
    let snapshot = snapshotWith({ running: false, enabled: true, configured: true });
    let checks = 0;
    const check = vi.fn(async () => {
      checks += 1;
      return checks >= 3;
    });
    const wait = createChannelReadyWaiter({
      cfg: {},
      getRuntimeSnapshot: () => snapshot,
      timeoutMs: 2_000,
      pollIntervalMs: 10,
      checks: { signal: check },
    });
    setTimeout(() => {
      snapshot = snapshotWith({ running: true, enabled: true, configured: true });
    }, 30);

    await expect(wait({ channel: "signal" })).resolves.toBe(true);
    expect(check).toHaveBeenCalledTimes(3);
  });

  it("gives up after its bound when the daemon socket never comes up", async () => {
    const check = vi.fn(async () => false);
    const wait = createChannelReadyWaiter({
      cfg: {},
      getRuntimeSnapshot: () => snapshotWith({ running: true, enabled: true, configured: true }),
      timeoutMs: 50,
      pollIntervalMs: 10,
      checks: { signal: check },
    });
    const started = Date.now();
    await expect(wait({ channel: "signal" })).resolves.toBe(false);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(check.mock.calls.length).toBeGreaterThan(1);
  });

  it("does not wait for disabled, unconfigured or unknown accounts, or when channels are skipped", async () => {
    const check = vi.fn(async () => false);
    const make = (
      snapshot: ReturnType<typeof snapshotWith> | { channels: {}; channelAccounts: {} },
      channelsStarted = true,
    ) =>
      createChannelReadyWaiter({
        cfg: {},
        getRuntimeSnapshot: () => snapshot,
        channelsStarted,
        timeoutMs: 10_000,
        checks: { signal: check },
      });
    await expect(make(snapshotWith({ enabled: false }))({ channel: "signal" })).resolves.toBe(true);
    await expect(make(snapshotWith({ configured: false }))({ channel: "signal" })).resolves.toBe(
      true,
    );
    await expect(make({ channels: {}, channelAccounts: {} })({ channel: "signal" })).resolves.toBe(
      true,
    );
    await expect(
      make(snapshotWith({ running: false, enabled: true }), false)({ channel: "signal" }),
    ).resolves.toBe(true);
    expect(check).not.toHaveBeenCalled();
  });

  it("uses the named account's runtime state", async () => {
    const snapshot = {
      channels: { signal: { accountId: "default", running: false } },
      channelAccounts: {
        signal: {
          default: { accountId: "default", running: false },
          work: { accountId: "work", running: true },
        },
      },
    };
    const check = vi.fn(async () => true);
    const wait = createChannelReadyWaiter({
      cfg: {},
      getRuntimeSnapshot: () => snapshot,
      timeoutMs: 50,
      pollIntervalMs: 10,
      checks: { signal: check },
    });
    await expect(wait({ channel: "signal", accountId: "work" })).resolves.toBe(true);
    expect(check).toHaveBeenCalledWith({ cfg: {}, accountId: "work" });
  });
});
