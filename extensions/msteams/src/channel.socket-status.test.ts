import type { OpenClawConfig } from "openclaw/plugin-sdk/msteams";
import { describe, expect, it, vi } from "vitest";
import { msteamsPlugin } from "./channel.js";
import { toMSTeamsSocketStatusPatch } from "./socket-monitor.js";

type ChannelAccountSnapshot = Parameters<
  NonNullable<NonNullable<typeof msteamsPlugin.gateway>["startAccount"]>
>[0]["setStatus"] extends (next: infer S) => void
  ? S
  : never;

const monitor = vi.hoisted(() => ({
  calls: [] as Array<Record<string, unknown>>,
}));

vi.mock("./index.js", () => ({
  monitorMSTeamsProvider: async (opts: Record<string, unknown>) => {
    monitor.calls.push(opts);
    return { app: null, shutdown: async () => {} };
  },
}));

describe("msteams socket status", () => {
  it("is connected only while at least one geo is ready and lists every geo", () => {
    const patch = toMSTeamsSocketStatusPatch({
      connected: true,
      geos: [
        { geo: "amer", state: "ready", connectionId: "c1", lastReadyAt: 5, reconnectAttempts: 0 },
        {
          geo: "emea",
          state: "stopped",
          lastDisconnect: "connect failed with status 403",
          reconnectAttempts: 0,
        },
        { geo: "apac", state: "backoff", lastDisconnect: "socket closed", reconnectAttempts: 2 },
      ],
    });
    expect(patch).toMatchObject({ connected: true, mode: "socket", lastConnectedAt: 5 });
    expect(patch.socket.geos.map((g) => g.state)).toEqual(["ready", "stopped", "backoff"]);

    const down = toMSTeamsSocketStatusPatch({
      connected: false,
      geos: [
        { geo: "amer", state: "stopped", lastDisconnect: "a", reconnectAttempts: 0 },
        { geo: "emea", state: "stopped", lastDisconnect: "b", reconnectAttempts: 0 },
      ],
    });
    expect(down.connected).toBe(false);
    expect(down.lastError).toContain("all geos stopped");
  });

  it("startAccount in socket mode reports no port and forwards per-geo status", async () => {
    const statuses: ChannelAccountSnapshot[] = [];
    const cfg = { channels: { msteams: { delivery: "socket" } } } as OpenClawConfig;
    await msteamsPlugin.gateway!.startAccount!({
      cfg,
      accountId: "default",
      account: {} as never,
      runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() as never },
      abortSignal: new AbortController().signal,
      getStatus: () => ({ accountId: "default" }),
      setStatus: (next) => statuses.push(next),
    });
    expect(statuses[0]).toMatchObject({ port: null, mode: "socket", connected: false });
    const onSocketStatus = monitor.calls[0]!.onSocketStatus as (p: unknown) => void;
    onSocketStatus(
      toMSTeamsSocketStatusPatch({
        connected: true,
        geos: [
          { geo: "amer", state: "ready", connectionId: "c", lastReadyAt: 1, reconnectAttempts: 0 },
        ],
      }),
    );
    expect(statuses.at(-1)).toMatchObject({
      accountId: "default",
      connected: true,
      mode: "socket",
    });

    const snapshot = msteamsPlugin.status!.buildAccountSnapshot!({
      account: { accountId: "default", enabled: true, configured: true } as never,
      cfg,
      runtime: statuses.reduce((acc, s) => ({ ...acc, ...s }), {} as ChannelAccountSnapshot),
    });
    expect(snapshot).toMatchObject({ connected: true, mode: "socket", port: null });
    expect((snapshot as { socket?: { geos: unknown[] } }).socket?.geos).toHaveLength(1);
  });

  it("startAccount in http mode is unchanged (port status, no socket callback)", async () => {
    monitor.calls.length = 0;
    const statuses: ChannelAccountSnapshot[] = [];
    await msteamsPlugin.gateway!.startAccount!({
      cfg: { channels: { msteams: { webhook: { port: 4100 } } } } as OpenClawConfig,
      accountId: "default",
      account: {} as never,
      runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() as never },
      abortSignal: new AbortController().signal,
      getStatus: () => ({ accountId: "default" }),
      setStatus: (next) => statuses.push(next),
    });
    expect(statuses).toEqual([{ accountId: "default", port: 4100 }]);
    expect(monitor.calls[0]).not.toHaveProperty("onSocketStatus");
  });
});
