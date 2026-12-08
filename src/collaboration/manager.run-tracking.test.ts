import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearAgentRunContext,
  getAgentRunContext,
  registerAgentRunContext,
  resetAgentRunContextForTest,
  type AgentEventPayload,
} from "../infra/agent-events.js";
import type { CollaborationSnapshot } from "./sources.js";

/**
 * docs/design/collaboration-mode.md §4: the watcher's own runId -> session map, the 30 minute
 * safety net, `on: false` on every stop and the extra logging. Unlike manager.test.ts, the event
 * source here behaves like a channel (Signal) run: no `sessionKey` on any event, and the run
 * context already cleared when `end` arrives (the chat listener runs first).
 */

const logLines = vi.hoisted(() => ({
  info: [] as string[],
  warn: [] as string[],
  debug: [] as string[],
}));

vi.mock("../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({
    isEnabled: () => true,
    info: (m: string) => logLines.info.push(m),
    warn: (m: string) => logLines.warn.push(m),
    debug: (m: string) => logLines.debug.push(m),
    error: () => {},
    trace: () => {},
    fatal: () => {},
    raw: () => {},
    child: () => ({}),
  }),
}));

const {
  COLLABORATION_BUSY_WARN_MS,
  COLLABORATION_SETTLE_MS,
  COLLABORATION_STALE_RUN_MS,
  createCollaborationManager,
} = await import("./manager.js");
type CollaborationWake = import("./manager.js").CollaborationWake;
type CollaborationStatusChange = import("./manager.js").CollaborationStatusChange;

const SESSION = "agent:main:signal:group:placeholdergroup";

let wakes: CollaborationWake[];
let changes: Array<{ sessionKey: string } & CollaborationStatusChange>;
let listener: ((evt: AgentEventPayload) => void) | null;
let desk: { text: string };
let holdWakes: boolean;
let seq = 0;

/** A channel-run event: never a sessionKey (emitAgentEvent drops it for non-control-UI runs). */
function emit(runId: string, stream: string, data: Record<string, unknown>) {
  listener?.({ runId, stream, data, seq: ++seq, ts: Date.now() });
}

function makeManager() {
  return createCollaborationManager({
    runAgent: async (wake) => {
      wakes.push(wake);
      if (holdWakes) {
        await new Promise<void>(() => {});
      }
    },
    notify: async () => {},
    snapshotDesk: async (): Promise<CollaborationSnapshot> => ({
      fingerprint: desk.text,
      text: desk.text,
      textHash: desk.text,
      screenHash: "s",
      url: null,
      title: null,
    }),
    onStatusChange: (sessionKey, change) => changes.push({ sessionKey, ...change }),
    subscribeAgentEvents: (l) => {
      listener = l;
      return () => {
        listener = null;
      };
    },
  });
}

let manager: ReturnType<typeof makeManager>;

async function tick(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
  await manager.idle(SESSION);
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  vi.useFakeTimers({ now: 1_800_000_000_000 });
  resetAgentRunContextForTest();
  wakes = [];
  changes = [];
  listener = null;
  desk = { text: "A1: hello" };
  holdWakes = false;
  logLines.info.length = 0;
  logLines.warn.length = 0;
  logLines.debug.length = 0;
  manager = makeManager();
});

afterEach(() => {
  manager.stopAll();
  resetAgentRunContextForTest();
  vi.useRealTimers();
});

describe("collaboration run tracking (collaboration-mode §4)", () => {
  it("an end without sessionKey, with the run context already cleared, still ends the run", async () => {
    // The Signal run that calls `collaborate on` (the tool passes its run id).
    registerAgentRunContext("sig-1", { sessionKey: SESSION, isControlUiVisible: false });
    await manager.on({ sessionKey: SESSION, source: { kind: "desk" }, runId: "sig-1" });
    emit("sig-1", "tool", { phase: "result", toolCallId: "t-collab", name: "collaborate" });
    emit("sig-1", "assistant", { text: "On it", delta: "On it" });
    // The chat listener clears the context at `end` before the collaboration listener runs.
    clearAgentRunContext("sig-1");
    expect(getAgentRunContext("sig-1")).toBeUndefined();
    emit("sig-1", "lifecycle", { phase: "end" });
    await tick(0);
    expect(manager.activeRunIds(SESSION)).toEqual([]);

    desk.text = "A1: hello\nA2: from the person";
    await tick(5000 + COLLABORATION_SETTLE_MS);
    expect(wakes).toHaveLength(1);
    expect(wakes[0].sessionKey).toBe(SESSION);
  });

  it("learns a run from lifecycle start (run context) and ends it from our map alone", async () => {
    await manager.on({ sessionKey: SESSION, source: { kind: "desk" } });
    registerAgentRunContext("sig-2", { sessionKey: SESSION, isControlUiVisible: false });
    emit("sig-2", "lifecycle", { phase: "start" });
    clearAgentRunContext("sig-2");
    expect(manager.activeRunIds(SESSION)).toEqual(["sig-2"]);
    desk.text = "changed during the run";
    await tick(10_000);
    expect(wakes).toHaveLength(0);
    emit("sig-2", "lifecycle", { phase: "error" });
    await tick(0);
    await tick(COLLABORATION_SETTLE_MS);
    expect(manager.activeRunIds(SESSION)).toEqual([]);
    expect(wakes).toHaveLength(1);
  });

  it("learns a run from a tool event (its start predates the subscription)", async () => {
    await manager.on({ sessionKey: SESSION, source: { kind: "desk" } });
    registerAgentRunContext("sig-3", { sessionKey: SESSION, isControlUiVisible: false });
    emit("sig-3", "tool", { phase: "start", toolCallId: "t1", name: "exec" });
    clearAgentRunContext("sig-3");
    expect(manager.activeRunIds(SESSION)).toEqual(["sig-3"]);
    emit("sig-3", "tool", { phase: "result", toolCallId: "t1", name: "exec" });
    emit("sig-3", "lifecycle", { phase: "end" });
    await tick(0);
    expect(manager.activeRunIds(SESSION)).toEqual([]);
  });

  it("ignores events of runs it cannot place (no context, no key) and never ends someone else's run", async () => {
    await manager.on({ sessionKey: SESSION, source: { kind: "desk" }, runId: "sig-4" });
    emit("other-run", "lifecycle", { phase: "start" });
    emit("other-run", "lifecycle", { phase: "end" });
    expect(manager.activeRunIds(SESSION)).toEqual(["sig-4"]);
  });

  it("safety net: a run with no event for 30 minutes counts as ended, with a warning", async () => {
    await manager.on({
      sessionKey: SESSION,
      source: { kind: "desk" },
      runId: "sig-lost",
      idleOffMin: 120,
    });
    desk.text = "the person typed";
    await tick(COLLABORATION_STALE_RUN_MS - 60_000);
    expect(wakes).toHaveLength(0);
    expect(manager.activeRunIds(SESSION)).toEqual(["sig-lost"]);
    await tick(2 * 60_000);
    expect(manager.activeRunIds(SESSION)).toEqual([]);
    expect(logLines.warn.some((l) => l.includes("run sig-lost had no event for"))).toBe(true);
    await tick(5000 + COLLABORATION_SETTLE_MS);
    expect(wakes).toHaveLength(1);
  });

  it("safety net: any event keeps a long run alive", async () => {
    await manager.on({
      sessionKey: SESSION,
      source: { kind: "desk" },
      runId: "sig-long",
      idleOffMin: 120,
    });
    for (let i = 0; i < 4; i++) {
      await tick(20 * 60_000);
      emit("sig-long", "assistant", { text: `part ${i}`, delta: "x" });
    }
    expect(manager.activeRunIds(SESSION)).toEqual(["sig-long"]);
  });

  it("safety net covers a wake run that never resolves", async () => {
    holdWakes = true;
    await manager.on({ sessionKey: SESSION, source: { kind: "desk" }, idleOffMin: 120 });
    desk.text = "first";
    await tick(5000 + COLLABORATION_SETTLE_MS);
    expect(wakes).toHaveLength(1);
    desk.text = "second";
    await tick(COLLABORATION_STALE_RUN_MS + 10_000);
    expect(wakes).toHaveLength(2);
    expect(logLines.warn.some((l) => l.includes(`wake run ${wakes[0].runId}`))).toBe(true);
  });

  it("idle off works after a Signal run ended without a sessionKey", async () => {
    await manager.on({
      sessionKey: SESSION,
      source: { kind: "desk" },
      runId: "sig-5",
      idleOffMin: 1,
    });
    clearAgentRunContext("sig-5");
    emit("sig-5", "lifecycle", { phase: "end" });
    await tick(70_000);
    expect(manager.status(SESSION).on).toBe(false);
    expect(changes.at(-1)).toEqual({ sessionKey: SESSION, on: false, reason: "idle" });
  });

  it("every stop reports on: false with its reason", async () => {
    await manager.on({ sessionKey: SESSION, source: { kind: "desk" } });
    await manager.on({ sessionKey: SESSION, source: { kind: "desk", desk: "other" } });
    manager.off(SESSION);
    await manager.on({ sessionKey: SESSION, source: { kind: "desk" } });
    manager.stopAll();
    expect(changes).toEqual([
      { sessionKey: SESSION, on: true },
      { sessionKey: SESSION, on: false, reason: "replaced" },
      { sessionKey: SESSION, on: true },
      { sessionKey: SESSION, on: false, reason: "off" },
      { sessionKey: SESSION, on: true },
      { sessionKey: SESSION, on: false, reason: "shutdown" },
    ]);
  });

  it("logs one debug line per check result and one warn after 5 minutes busy", async () => {
    await manager.on({
      sessionKey: SESSION,
      source: { kind: "desk" },
      runId: "sig-busy",
      idleOffMin: 120,
    });
    await tick(5000);
    expect(logLines.debug.some((l) => /check: .*result=busy/.test(l))).toBe(true);
    expect(logLines.warn).toEqual([]);
    await tick(COLLABORATION_BUSY_WARN_MS);
    const busyWarns = logLines.warn.filter((l) => l.includes("skipped as busy"));
    expect(busyWarns).toHaveLength(1);
    expect(busyWarns[0]).toContain("runs=sig-busy");
    await tick(5 * 60_000);
    expect(logLines.warn.filter((l) => l.includes("skipped as busy"))).toHaveLength(1);

    emit("sig-busy", "lifecycle", { phase: "end" });
    await tick(5000);
    expect(logLines.debug.some((l) => /check: .*result=unchanged/.test(l))).toBe(true);
    desk.text = "changed";
    await tick(5000);
    expect(logLines.debug.some((l) => /check: .*result=changed by=human/.test(l))).toBe(true);
    await tick(COLLABORATION_SETTLE_MS);
    expect(logLines.info.some((l) => l.startsWith("collaboration wake:"))).toBe(true);
  });
});
