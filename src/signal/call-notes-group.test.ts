import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import type { CallSourceEvent } from "../call-notes/types.js";
import { createSignalGroupCallSource, type GroupTunnelProcess } from "./call-notes-group.js";

// The signal-group source on its own: a fake rpc and a fake tunnel process (no spawn).

const ALICE = "a1a1a1a1-0000-4000-8000-000000000001";
const MALLORY = "c3c3c3c3-0000-4000-8000-000000000003";
const SELF = "99999999-9999-4999-8999-999999999999";
const GROUP = "Z3JvdXAtZW5hYmxlZC0wMDAwMDAwMDAwMDAwMDAwMDA=";

function fakeTunnel(opts: { ready?: boolean; ignoreLeave?: boolean } = {}) {
  const emitter = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const written: Array<Record<string, unknown>> = [];
  let buf = "";
  const proc = Object.assign(emitter, {
    stdin,
    stdout,
    stderr,
    pid: 1,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill: vi.fn((signal?: NodeJS.Signals) => {
      proc.signalCode = signal ?? "SIGTERM";
      emitter.emit("exit", null, proc.signalCode);
      return true;
    }),
  });
  const exit = () => {
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.exitCode = 0;
      emitter.emit("exit", 0, null);
    }
  };
  stdin.on("data", (chunk: Buffer) => {
    buf += chunk.toString();
    let nl;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const msg = JSON.parse(buf.slice(0, nl)) as Record<string, unknown>;
      buf = buf.slice(nl + 1);
      written.push(msg);
      if (written.length === 1 && opts.ready !== false) {
        stdout.write(
          `${JSON.stringify({ type: "ready", outputDeviceName: "signal_output_group_1" })}\n`,
        );
        stdout.write(`${JSON.stringify({ type: "joined" })}\n`);
      }
      if (msg.type === "leave" && !opts.ignoreLeave) {
        stdout.write(`${JSON.stringify({ type: "ended", reason: "leave" })}\n`);
        setTimeout(exit, 5);
      }
    }
  });
  return { proc: proc as unknown as GroupTunnelProcess, written, kill: proc.kill };
}

function setup(tunnel: ReturnType<typeof fakeTunnel>) {
  const events: CallSourceEvent[] = [];
  const errors: string[] = [];
  const spawnTunnel = vi.fn(() => tunnel.proc);
  const source = createSignalGroupCallSource({
    groupTunnelBin: "/opt/tunnel/signal-group-call-tunnel",
    rpc: async (method) =>
      method === "getGroupCallAuth"
        ? {
            membershipProof: "cHJvb2Y=",
            groupId: "AAEC",
            members: [{ aci: ALICE, memberId: "QQ==" }],
          }
        : [],
    sink: () => (e) => events.push(e),
    spawnTunnel,
    log: () => {},
    error: (m) => errors.push(m),
    exitGraceMs: 50,
    readyTimeoutMs: 100,
  });
  return { source, events, errors, spawnTunnel };
}

const offeredId = (events: CallSourceEvent[]) =>
  (events.find((e) => e.type === "offered") as Extract<CallSourceEvent, { type: "offered" }>)
    .callId;

describe("signal-group source", () => {
  it("reports receive-only capabilities and spawns the tunnel with --receive-only", async () => {
    const t = fakeTunnel();
    const { source, events, spawnTunnel } = setup(t);
    expect(source.capabilities).toEqual({ receive: true, send: false });
    source.onGroupCallUpdate({ groupId: GROUP, eraId: "e1", starter: { uuid: ALICE } });
    // A repeated update for the same group is not a second offer.
    source.onGroupCallUpdate({ groupId: GROUP, eraId: "e1", starter: { uuid: ALICE } });
    expect(events.filter((e) => e.type === "offered")).toHaveLength(1);
    const accepted = await source.accept(offeredId(events));
    expect(accepted).toEqual({ outputDevice: "signal_output_group_1" });
    expect(spawnTunnel).toHaveBeenCalledWith("/opt/tunnel/signal-group-call-tunnel", [
      "--receive-only",
    ]);
    await source.dispose();
  });

  it("only members' opaque messages reach the tunnel, and none before or after the call", async () => {
    const t = fakeTunnel();
    const { source, events } = setup(t);
    source.onOpaqueCallMessage({ senderAci: ALICE, senderDeviceId: 1, opaque: "AQ==" });
    source.onGroupCallUpdate({ groupId: GROUP, starter: { uuid: ALICE } });
    const callId = offeredId(events);
    await source.accept(callId);
    source.onOpaqueCallMessage({ senderAci: MALLORY, senderDeviceId: 1, opaque: "Ag==" });
    source.onOpaqueCallMessage({
      senderAci: ALICE.toUpperCase(),
      senderDeviceId: 2,
      opaque: "Aw==",
      sentAt: 1_000,
      receivedAt: 1_040,
    });
    source.onOpaqueCallMessage({ senderAci: ALICE, senderDeviceId: 0, opaque: "BA==" });
    await source.hangup(callId);
    source.onOpaqueCallMessage({ senderAci: ALICE, senderDeviceId: 2, opaque: "BQ==" });
    await new Promise((r) => setTimeout(r, 20));
    const messages = t.written.filter((m) => m.type === "callMessage");
    expect(messages).toEqual([
      { type: "callMessage", senderAci: ALICE, senderDeviceId: 2, opaque: "Aw==", ageMs: 40 },
    ]);
    expect(t.written.filter((m) => m.type === "leave")).toHaveLength(1);
    expect(events.at(-1)).toEqual({ type: "ended", callId, reason: "leave" });
  });

  it("§6.8: speaking events carry agoMs (capped) and ignore our own ACI; every member is looked up by name at join", async () => {
    const t = fakeTunnel();
    const rpc = vi.fn(async (method: string) =>
      method === "getGroupCallAuth"
        ? {
            membershipProof: "cHJvb2Y=",
            groupId: "AAEC",
            members: [
              { aci: ALICE, memberId: "QQ==" },
              { aci: MALLORY, memberId: "Qg==" },
              { aci: SELF, memberId: "Qw==" },
            ],
          }
        : [],
    );
    const events: CallSourceEvent[] = [];
    const source = createSignalGroupCallSource({
      groupTunnelBin: "/opt/tunnel/signal-group-call-tunnel",
      rpc,
      selfAci: SELF,
      sink: () => (e) => events.push(e),
      spawnTunnel: () => t.proc,
      log: () => {},
      error: () => {},
      exitGraceMs: 50,
      readyTimeoutMs: 100,
    });
    source.onGroupCallUpdate({ groupId: GROUP, starter: { uuid: ALICE } });
    const callId = offeredId(events);
    await source.accept(callId);
    // Names for every member but ourselves, before the call is reported joined.
    expect(rpc).toHaveBeenCalledWith("listContacts", { recipient: [ALICE, MALLORY] });
    const out = (o: Record<string, unknown>) =>
      (t.proc.stdout as PassThrough).write(`${JSON.stringify(o)}\n`);
    out({ type: "speaking", aci: ALICE, demuxId: 32, state: "start", agoMs: 400 });
    out({ type: "speaking", aci: ALICE, demuxId: 32, state: "stop", agoMs: 999_999 });
    out({ type: "speaking", aci: ALICE, demuxId: 32, state: "start" });
    out({ type: "speaking", aci: ALICE, demuxId: 32, state: "start", agoMs: -5 });
    out({ type: "speaking", aci: SELF, demuxId: 96, state: "start", agoMs: 200 });
    await new Promise((r) => setTimeout(r, 20));
    const speaking = events.filter((e) => e.type === "speaking");
    expect(speaking).toEqual([
      { type: "speaking", callId, participantId: ALICE, speaking: true, agoMs: 400 },
      { type: "speaking", callId, participantId: ALICE, speaking: false, agoMs: 5_000 },
      { type: "speaking", callId, participantId: ALICE, speaking: true },
      { type: "speaking", callId, participantId: ALICE, speaking: true },
    ]);
    await source.dispose();
  });

  it("a tunnel that never reports ready fails the join and is stopped", async () => {
    const t = fakeTunnel({ ready: false, ignoreLeave: true });
    const { source, events } = setup(t);
    source.onGroupCallUpdate({ groupId: GROUP, starter: { uuid: ALICE } });
    await expect(source.accept(offeredId(events))).rejects.toThrow(/output device/);
    expect(t.written.some((m) => m.type === "leave")).toBe(true);
    // It ignored leave and stdin close: killed after the grace period.
    expect(t.kill).toHaveBeenCalledWith("SIGKILL");
  });

  it("does not rejoin an era it already left", async () => {
    const t = fakeTunnel();
    const { source, events } = setup(t);
    source.onGroupCallUpdate({ groupId: GROUP, eraId: "e1", starter: { uuid: ALICE } });
    const callId = offeredId(events);
    await source.accept(callId);
    await source.hangup(callId);
    source.onGroupCallUpdate({ groupId: GROUP, eraId: "e1", starter: { uuid: ALICE } });
    expect(events.filter((e) => e.type === "offered")).toHaveLength(1);
    // A new era (a new call in the same group) is offered again.
    source.onGroupCallUpdate({ groupId: GROUP, eraId: "e2", starter: { uuid: ALICE } });
    expect(events.filter((e) => e.type === "offered")).toHaveLength(2);
  });

  it("a declined offer leaves nothing behind", async () => {
    const t = fakeTunnel();
    const { source, events, spawnTunnel } = setup(t);
    source.onGroupCallUpdate({ groupId: GROUP, starter: { uuid: ALICE } });
    const callId = offeredId(events);
    await source.decline(callId, "busy");
    await expect(source.accept(callId)).rejects.toThrow(/no such group call/);
    expect(spawnTunnel).not.toHaveBeenCalled();
    // The group can be offered again later.
    source.onGroupCallUpdate({ groupId: GROUP, starter: { uuid: ALICE } });
    expect(events.filter((e) => e.type === "offered")).toHaveLength(2);
  });
});
