import { expect, it, vi } from "vitest";
import { createDesktopLinkHub } from "./hub.js";
import type { DesktopStatus, DesktopServerMessage } from "./protocol.js";
import { sparseFields } from "./state-frames.js";

it("8 sessions x 20 switches: newest wins, at most once per second, no idle reads or sends", () => {
  vi.useFakeTimers();
  try {
    const keys = Array.from({ length: 8 }, (_, i) => `agent:main:signal:group:g${i}`);
    let model = "initial";
    const readStatus = vi.fn(
      (sessionKey: string): DesktopStatus => ({
        sessionKey,
        model,
        modelAlias: null,
        thinking: null,
        contextUsed: null,
        contextLimit: null,
        compactions: 0,
        queueDepth: 0,
        collaboration: { on: false, source: null, since: null },
        runInProgress: false,
      }),
    );
    const hub = createDesktopLinkHub({
      readStatus,
      rosters: { groupsFor: () => new Set(keys.map((k) => k.split(":").at(-1)!)) },
    });
    const sent: { at: number; msg: DesktopServerMessage }[] = [];
    const sub = {
      deviceId: "d",
      signalId: "s",
      subscription: { mode: "all-mine" as const },
      send: (msg: DesktopServerMessage) => sent.push({ at: Date.now(), msg }),
      close: vi.fn(),
    };
    hub.add(sub);
    hub.sendSubscribed(
      sub,
      {
        type: "subscribed",
        agent: "agent",
        mode: "all-mine",
        sessions: [],
        refused: [],
        scope: keys.map((sessionKey) => ({
          sessionKey,
          kind: "group",
          status: readStatus(sessionKey),
        })),
      },
      true,
    );
    for (let i = 0; i < 20; i++) {
      model = String(i);
      for (const key of keys) {
        hub.statusChanged(key);
      }
      vi.advanceTimersByTime(100);
    }
    for (const key of keys) {
      const frames = sent.filter((f) => f.msg.type === "status" && f.msg.sessionKey === key);
      expect(frames.length).toBe(3);
      expect(frames.at(-1)?.msg).toMatchObject({ model: "19" });
      for (let i = 1; i < frames.length; i++) {
        expect(frames[i].at - frames[i - 1].at).toBeGreaterThanOrEqual(1000);
      }
    }
    const reads = readStatus.mock.calls.length;
    vi.advanceTimersByTime(3_600_000);
    expect(readStatus).toHaveBeenCalledTimes(reads);
    expect(vi.getTimerCount()).toBe(0);
    expect(sparseFields({ gone: "value" }, {})).toEqual({ gone: null });
  } finally {
    vi.useRealTimers();
  }
});
