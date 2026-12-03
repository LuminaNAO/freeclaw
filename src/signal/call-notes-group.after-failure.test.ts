import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCallNotesCore } from "../call-notes/core.js";
import type { StartCallRecorder } from "../call-notes/recorder.js";
import { createSignalGroupCallSource, type GroupTunnelProcess } from "./call-notes-group.js";

// Round 3 (live, 3 Dec): after the 2 Dec call whose tunnel crashed before it connected, a new
// group call in the same group produced no call-notes line at all. This drives the real core
// and the real signal-group source: a tunnel that crashes after "ready" (as on 2 Dec), then
// new groupCallUpdates in that group.

const ALICE = "a1a1a1a1-0000-4000-8000-000000000001";
const GROUP = "Z3JvdXAtZW5hYmxlZC0wMDAwMDAwMDAwMDAwMDAwMDA=";

type TunnelMode = "crash-after-ready" | "never-ready" | "ok";

function fakeTunnel(mode: TunnelMode) {
  const emitter = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const written: Array<Record<string, unknown>> = [];
  const proc = Object.assign(emitter, {
    stdin,
    stdout,
    stderr,
    pid: 1,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill: (signal?: NodeJS.Signals) => {
      exit(null, signal ?? "SIGTERM");
      return true;
    },
  });
  const exit = (code: number | null, signal: NodeJS.Signals | null) => {
    if (proc.exitCode !== null || proc.signalCode !== null) {
      return;
    }
    proc.exitCode = code;
    proc.signalCode = signal;
    stdout.end();
    emitter.emit("exit", code, signal);
  };
  let buf = "";
  stdin.on("data", (chunk: Buffer) => {
    buf += chunk.toString();
    let nl;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const msg = JSON.parse(buf.slice(0, nl)) as Record<string, unknown>;
      buf = buf.slice(nl + 1);
      written.push(msg);
      if (written.length === 1 && mode !== "never-ready") {
        stdout.write(
          `${JSON.stringify({ type: "ready", outputDeviceName: "signal_output_group_7" })}\n`,
        );
        if (mode === "crash-after-ready") {
          // 2 Dec: SIGSEGV ~0.2 s after join, before "joined".
          setTimeout(() => exit(null, "SIGSEGV"), 20);
        } else {
          setTimeout(() => stdout.write(`${JSON.stringify({ type: "joined" })}\n`), 10);
        }
      }
      if (msg.type === "leave") {
        stdout.write(`${JSON.stringify({ type: "ended", reason: "leave" })}\n`);
        setTimeout(() => exit(0, null), 5);
      }
    }
  });
  return { proc: proc as unknown as GroupTunnelProcess, written };
}

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "groupfail-"));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function setup(modes: TunnelMode[], opts: { slowHandOff?: boolean; noSink?: boolean } = {}) {
  const failAuth = { next: false };
  let handOffs = 0;
  const logs: string[] = [];
  const errors: string[] = [];
  const posts: string[] = [];
  const spawned: ReturnType<typeof fakeTunnel>[] = [];
  const rpc = vi.fn(async (method: string) => {
    if (method !== "getGroupCallAuth") {
      return [];
    }
    if (failAuth.next) {
      failAuth.next = false;
      throw new Error("signal-cli timed out");
    }
    return {
      membershipProof: "cHJvb2Y=",
      groupId: "AAEC",
      members: [{ aci: ALICE, memberId: "QQ==" }],
    };
  });
  const startRecorder: StartCallRecorder = async ({ filePath }) => {
    fs.writeFileSync(filePath, Buffer.alloc(44), { mode: 0o600 });
    return {
      exited: Promise.resolve({ code: 0, signal: null }),
      isRunning: () => false,
      stop: async () => ({ code: 0, signal: "SIGTERM" as const }),
    };
  };
  const core = createCallNotesCore({
    allowDirect: new Set(),
    allowGroups: new Set([GROUP]),
    maxCallMs: 60 * 60_000,
    keepAudio: false,
    audioRoot: path.join(root, "call-notes"),
    startRecorder,
    transcribe: async () => ({ text: "hello", outcome: "transcribed" }),
    post: async (_to, text) => {
      posts.push(text);
    },
    handToSession: async () => {
      handOffs += 1;
      if (opts.slowHandOff) {
        await new Promise(() => {});
      }
    },
    log: (m) => logs.push(m),
    error: (m) => errors.push(m),
    stuckCheckMs: 1,
  });
  let sink: ReturnType<typeof core.attach> | undefined;
  const source = createSignalGroupCallSource({
    groupTunnelBin: "/opt/tunnel/signal-group-call-tunnel",
    rpc,
    sink: () => (opts.noSink ? undefined : sink),
    spawnTunnel: () => {
      const t = fakeTunnel(modes[spawned.length] ?? "ok");
      spawned.push(t);
      return t.proc;
    },
    log: (m) => logs.push(m),
    error: (m) => errors.push(m),
    exitGraceMs: 50,
    readyTimeoutMs: 500,
  });
  sink = core.attach(source);
  const auths = () => rpc.mock.calls.filter(([m]) => m === "getGroupCallAuth").length;
  return {
    core,
    source,
    logs,
    errors,
    posts,
    spawned,
    auths,
    failAuth,
    handOffs: () => handOffs,
  };
}

describe("signal-group: a failed call never blocks the next one", () => {
  it("2 Dec repro: tunnel crashes before connect; the next call in the group (same era) is joined", async () => {
    const t = setup(["crash-after-ready", "ok"]);
    t.source.onGroupCallUpdate({ groupId: GROUP, eraId: "era-A", starter: { uuid: ALICE } });
    await sleep(100);
    await t.core.idle();
    expect(t.logs.some((l) => l.includes("tunnel exited (SIGSEGV)"))).toBe(true);
    expect(t.logs.some((l) => l.includes("ended before it connected"))).toBe(true);
    expect(t.core.activeCallId()).toBeUndefined();
    // Signal keeps the era of a group call while anyone is in it, and every member's join or
    // leave re-sends groupCallUpdate with that era. A retry by the same people is the same era.
    t.source.onGroupCallUpdate({ groupId: GROUP, eraId: "era-A", starter: { uuid: ALICE } });
    await sleep(100);
    await t.core.idle();
    expect(t.auths()).toBe(2);
    expect(t.spawned).toHaveLength(2);
    expect(t.core.activeCallId()).toMatch(/^g[0-9a-f]{16}$/);
    await t.core.stop();
  });

  it("a call we left on purpose (same era) is not rejoined, and that is logged", async () => {
    const t = setup(["ok"]);
    t.source.onGroupCallUpdate({ groupId: GROUP, eraId: "era-B", starter: { uuid: ALICE } });
    await sleep(60);
    await t.core.idle();
    const callId = t.core.activeCallId();
    expect(callId).toBeDefined();
    await t.source.hangup(callId!);
    await t.core.idle();
    t.source.onGroupCallUpdate({ groupId: GROUP, eraId: "era-B", starter: { uuid: ALICE } });
    await t.core.idle();
    expect(t.auths()).toBe(1);
    expect(t.logs.some((l) => /ignored.*already left this call/.test(l))).toBe(true);
    // A new era (a new call) is joined.
    t.source.onGroupCallUpdate({ groupId: GROUP, eraId: "era-C", starter: { uuid: ALICE } });
    await sleep(60);
    await t.core.idle();
    expect(t.auths()).toBe(2);
    await t.core.stop();
  });

  it("getGroupCallAuth failing does not block the next update", async () => {
    const t = setup(["ok"]);
    t.failAuth.next = true;
    t.source.onGroupCallUpdate({ groupId: GROUP, eraId: "era-D", starter: { uuid: ALICE } });
    await sleep(30);
    await t.core.idle();
    expect(t.posts.some((p) => p.startsWith("Call notes failed: could not answer the call"))).toBe(
      true,
    );
    expect(t.core.activeCallId()).toBeUndefined();
    t.source.onGroupCallUpdate({ groupId: GROUP, eraId: "era-D", starter: { uuid: ALICE } });
    await sleep(60);
    await t.core.idle();
    expect(t.core.activeCallId()).toMatch(/^g/);
    await t.core.stop();
  });

  it("a tunnel that never reports ready (join timeout) does not block the next update", async () => {
    const t = setup(["never-ready", "ok"]);
    t.source.onGroupCallUpdate({ groupId: GROUP, eraId: "era-E", starter: { uuid: ALICE } });
    await sleep(700);
    await t.core.idle();
    expect(t.core.activeCallId()).toBeUndefined();
    t.source.onGroupCallUpdate({ groupId: GROUP, eraId: "era-E", starter: { uuid: ALICE } });
    await sleep(60);
    await t.core.idle();
    expect(t.spawned).toHaveLength(2);
    expect(t.core.activeCallId()).toMatch(/^g/);
    await t.core.stop();
  });

  it("a long transcription or agent turn after a call does not hold up the next call's events", async () => {
    const t = setup(["ok", "ok"], { slowHandOff: true });
    t.source.onGroupCallUpdate({ groupId: GROUP, eraId: "era-F", starter: { uuid: ALICE } });
    await sleep(60);
    await t.core.idle();
    const first = t.core.activeCallId();
    const firstStdout = t.spawned[0]?.proc.stdout as PassThrough | undefined;
    firstStdout?.write(`${JSON.stringify({ type: "ended", reason: "empty" })}\n`);
    await sleep(60);
    // The hand-off to the session is still running (never resolves in this test).
    expect(t.handOffs()).toBe(1);
    expect(t.core.activeCallId()).toBeUndefined();
    t.source.onGroupCallUpdate({ groupId: GROUP, eraId: "era-G", starter: { uuid: ALICE } });
    await sleep(60);
    expect(t.core.activeCallId()).toMatch(/^g/);
    expect(t.core.activeCallId()).not.toBe(first);
  });

  it("logs when call notes are not attached, and an unanswered offer goes stale", async () => {
    let now = 1_000;
    const logs: string[] = [];
    let sink: ((e: unknown) => void) | undefined;
    const offers: string[] = [];
    const source = createSignalGroupCallSource({
      groupTunnelBin: "/opt/tunnel/signal-group-call-tunnel",
      rpc: async () => [],
      sink: () => sink as never,
      log: (m) => logs.push(m),
      error: (m) => logs.push(m),
      now: () => now,
      offerStaleMs: 60_000,
    });
    source.onGroupCallUpdate({ groupId: GROUP, eraId: "e1", starter: { uuid: ALICE } });
    expect(logs.at(-1)).toMatch(/ignored: call notes are not attached$/);
    // A sink that swallows offers (a core that never answers).
    sink = (e) => offers.push((e as { callId: string }).callId);
    source.onGroupCallUpdate({ groupId: GROUP, eraId: "e1", starter: { uuid: ALICE } });
    source.onGroupCallUpdate({ groupId: GROUP, eraId: "e1", starter: { uuid: ALICE } });
    expect(offers).toHaveLength(1);
    expect(logs.at(-1)).toMatch(/ignored: an offer for this group is waiting/);
    now += 61_000;
    source.onGroupCallUpdate({ groupId: GROUP, eraId: "e1", starter: { uuid: ALICE } });
    expect(offers).toHaveLength(2);
    expect(logs.some((l) => /offer g[0-9a-f]+ was never answered; dropped/.test(l))).toBe(true);
    // No group id, era id or ACI in any line: only short hashes.
    const all = logs.join("\n");
    expect(all).not.toContain(GROUP);
    expect(all).not.toContain("e1 ");
    expect(all).not.toContain(ALICE);
  });
});
