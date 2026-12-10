import fs from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createDesktopLinkHub } from "./hub.js";
import { readDesktopSessionStatus } from "./session-status.js";
import { watchDesktopStatusStore } from "./status-store.js";
import { makeTempDir } from "./test-helpers.js";

it("foreign index and transcript commits notify only the changed session; status reads never reload the index", async () => {
  const dir = makeTempDir("status-store-");
  const file = path.join(dir, "sessions.json");
  const keys = Array.from({ length: 44 }, (_, i) => `agent:main:signal:group:g${i}`);
  const data = Object.fromEntries(
    keys.map((key, i) => [key, { sessionId: `s${i}`, model: "before", updatedAt: 1 }]),
  );
  fs.writeFileSync(file, JSON.stringify(data));
  const changed = vi.fn();
  const store = await watchDesktopStatusStore({ paths: [file], changed, debounceMs: 20 });
  try {
    changed.mockClear();
    data[keys[3]].model = "after";
    fs.writeFileSync(file + ".tmp", JSON.stringify(data));
    fs.renameSync(file + ".tmp", file);
    await vi.waitFor(() => expect(changed.mock.calls).toEqual([[keys[3]]]));
    expect(store.read(keys[3])?.model).toBe("after");
    const reads = store.fullIndexReads();
    changed.mockClear();
    fs.writeFileSync(
      path.join(dir, "s3.jsonl"),
      JSON.stringify({ message: { role: "assistant", usage: { input: 42 } } }) + "\n",
    );
    await vi.waitFor(() => expect(changed.mock.calls).toEqual([[keys[3]]]));
    expect(store.read(keys[3])?.totalTokens).toBe(42);
    let now = 0;
    let depth = 0;
    const status = (key: string) => ({
      ...readDesktopSessionStatus(key, {}, store.read(key)),
      queueDepth: depth,
    });
    const hub = createDesktopLinkHub({
      now: () => now,
      readStatus: status,
      rosters: { groupsFor: () => new Set(keys.map((k) => k.split(":").at(-1)!)) },
    });
    const send = vi.fn();
    const sub = {
      deviceId: "device",
      signalId: "owner",
      subscription: { mode: "list" as const, keys: new Set(keys) },
      send,
      close: vi.fn(),
    };
    hub.add(sub);
    hub.sendSubscribed(
      sub,
      {
        type: "subscribed",
        agent: "agent",
        mode: "list",
        sessions: keys,
        refused: [],
        scope: keys.map((sessionKey) => ({
          sessionKey,
          kind: "group",
          status: { ...status(sessionKey), runInProgress: false },
        })),
      },
      true,
    );
    send.mockClear();
    for (let i = 0; i < 100; i++) {
      const key = keys[i % 44];
      now += 1000;
      depth++;
      hub.statusChanged(key);
      expect(send).toHaveBeenLastCalledWith({
        type: "status",
        sessionKey: key,
        queueDepth: depth,
        rev: i + 2,
      });
    }
    expect(send).toHaveBeenCalledTimes(100);
    expect(store.fullIndexReads()).toBe(reads);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
