import { afterEach, describe, expect, it, vi } from "vitest";
import { createDesktopLogPulls, DesktopLogsError } from "./logs.js";

/** §13 reassembly and bounds, without a socket. */

afterEach(() => {
  vi.useRealTimers();
});

function startPull(pulls: ReturnType<typeof createDesktopLogPulls>, owner: object) {
  let id = "";
  const done = pulls.start({
    deviceId: "device-1",
    owner,
    send: (msg) => {
      id = msg.id;
    },
    query: {},
  });
  return { done, id: () => id };
}

describe("desktop log pulls", () => {
  it("reassembles byte-identical across chunk boundaries inside multi-byte characters' lines", async () => {
    const pulls = createDesktopLogPulls();
    const owner = {};
    const { done, id } = startPull(pulls, owner);
    const lines = ["ünïcödé ✓ 日本語\n", "🙂 emoji line\n", "plain\n", "no trailing newline"];
    lines.forEach((data, seq) =>
      pulls.chunk(owner, {
        type: "logs.chunk",
        id: id(),
        seq,
        last: seq === lines.length - 1,
        data,
        ...(seq === lines.length - 1
          ? { meta: { path: "/p", size: 1, lines: 4, version: "1", posture: "production" } }
          : {}),
      }),
    );
    const result = await done;
    expect(result.data.equals(Buffer.from(lines.join(""), "utf8"))).toBe(true);
    expect(result.chunks).toBe(4);
    expect(result.meta).toEqual({
      path: "/p",
      size: 1,
      lines: 4,
      version: "1",
      posture: "production",
    });
  });

  it("an empty log is one last chunk with empty data", async () => {
    const pulls = createDesktopLogPulls();
    const owner = {};
    const { done, id } = startPull(pulls, owner);
    pulls.chunk(owner, { type: "logs.chunk", id: id(), seq: 0, last: true, data: "" });
    const result = await done;
    expect(result.data.byteLength).toBe(0);
    expect(result.meta).toEqual({
      path: null,
      size: null,
      lines: null,
      version: null,
      posture: null,
    });
  });

  it("refuses a chunk over 256 KiB and a total over the bound", async () => {
    const pulls = createDesktopLogPulls({ maxTotalBytes: 300 * 1024 });
    const owner = {};
    const a = startPull(pulls, owner);
    pulls.chunk(owner, { id: a.id(), seq: 0, last: false, data: "x".repeat(256 * 1024 + 1) });
    await expect(a.done).rejects.toMatchObject({ code: "protocol" });
    const b = startPull(pulls, owner);
    pulls.chunk(owner, { id: b.id(), seq: 0, last: false, data: "x".repeat(200 * 1024) });
    pulls.chunk(owner, { id: b.id(), seq: 1, last: true, data: "x".repeat(200 * 1024) });
    await expect(b.done).rejects.toBeInstanceOf(DesktopLogsError);
    await expect(b.done).rejects.toMatchObject({ code: "too-large" });
  });

  it("times out on silence, and each chunk restarts the wait", async () => {
    vi.useFakeTimers();
    const pulls = createDesktopLogPulls({ timeoutMs: 1000 });
    const owner = {};
    const { done, id } = startPull(pulls, owner);
    const failed = done.then(
      () => null,
      (err: DesktopLogsError) => err,
    );
    vi.advanceTimersByTime(900);
    pulls.chunk(owner, { id: id(), seq: 0, last: false, data: "a\n" });
    vi.advanceTimersByTime(900);
    expect(pulls.busy("device-1")).toBe(true);
    vi.advanceTimersByTime(200);
    expect((await failed)?.code).toBe("timeout");
    expect(pulls.busy("device-1")).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ignores chunks from another connection and frees the device when its own drops", async () => {
    const pulls = createDesktopLogPulls();
    const owner = {};
    const { done, id } = startPull(pulls, owner);
    expect(pulls.chunk({}, { id: id(), seq: 0, last: true, data: "x" })).toBe(false);
    expect(pulls.busy("device-1")).toBe(true);
    pulls.drop(owner);
    await expect(done).rejects.toMatchObject({ code: "disconnected" });
    expect(pulls.busy("device-1")).toBe(false);
  });
});
