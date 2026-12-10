import fs from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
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
    for (let i = 0; i < 100; i++) {
      const key = keys[i % 44];
      expect(readDesktopSessionStatus(key, {}, store.read(key)).model).toContain(data[key].model);
    }
    expect(store.fullIndexReads()).toBe(reads);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
