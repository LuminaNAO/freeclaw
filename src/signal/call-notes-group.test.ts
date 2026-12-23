import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import type { CallSourceEvent } from "../call-notes/types.js";
import {
  createSignalGroupCallSource,
  logTag,
  type GroupTunnelProcess,
} from "./call-notes-group.js";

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
  return { proc: proc as unknown as GroupTunnelProcess, written, kill: proc.kill, stdout };
}

function setup(tunnel: ReturnType<typeof fakeTunnel>) {
  const events: CallSourceEvent[] = [];
  const errors: string[] = [];
  const logs: string[] = [];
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
    log: (m) => logs.push(m),
    error: (m) => errors.push(m),
    exitGraceMs: 50,
    readyTimeoutMs: 100,
  });
  return { source, events, errors, logs, spawnTunnel };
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

  it.each([true, false])(
    "flushes only the group departure before acknowledging shutdown (valid=%s)",
    async (valid) => {
      const t = fakeTunnel({ ignoreLeave: true });
      const group = Buffer.alloc(32, 7);
      const notice = Buffer.concat([
        Buffer.from([10, 38, 10, 32]),
        group,
        Buffer.from([34, 2, 8, 32]),
      ]);
      const opaque = (valid ? notice : Buffer.concat([notice, Buffer.from([18, 0])])).toString(
        "base64",
      );
      const events: CallSourceEvent[] = [];
      let flushed!: () => void;
      const pending = new Promise<void>((resolve) => {
        flushed = resolve;
      });
      const rpc = vi.fn(async (method: string, _params: Record<string, unknown>) => {
        if (method === "getGroupCallAuth") {
          return {
            groupId: group.toString("base64"),
            membershipProof: "AA==",
            members: [ALICE, SELF].map((aci) => ({ aci, memberId: "AA==" })),
          };
        }
        if (method === "sendGroupCallUpdate") {
          await pending;
        }
        return [];
      });
      const source = createSignalGroupCallSource({
        groupTunnelBin: "/opt/tunnel",
        selfAci: SELF,
        rpc,
        spawnTunnel: () => t.proc,
        sink: () => (e) => events.push(e),
        log: () => {},
        error: () => {},
      });
      source.onGroupCallUpdate({ groupId: GROUP, eraId: "era" });
      await source.accept(offeredId(events));
      const stop = source.dispose();
      const out = (type: string) =>
        t.stdout.write(`${JSON.stringify({ type, recipients: [ALICE, SELF, MALLORY], opaque })}\n`);
      out("sendCallMessage");
      out("leaving");
      out("leaving");
      expect(rpc.mock.calls.filter(([method]) => method === "sendGroupCallUpdate")).toEqual([
        ["sendGroupCallUpdate", { groupId: GROUP, eraId: "era" }],
      ]);
      expect(rpc.mock.calls.filter(([method]) => method === "sendCallMessage")).toEqual(
        valid ? [["sendCallMessage", { recipient: [ALICE], opaque, urgent: false }]] : [],
      );
      expect(t.written.at(-1)).toEqual({ type: "leave" });
      flushed();
      await vi.waitFor(() => expect(t.written.at(-1)).toEqual({ type: "leaveFlushed" }));
      out("ended");
      t.proc.kill();
      await stop;
    },
  );

  it("a tunnel that never reports ready fails the join and is stopped", async () => {
    const t = fakeTunnel({ ready: false, ignoreLeave: true });
    const { source, events } = setup(t);
    source.onGroupCallUpdate({ groupId: GROUP, starter: { uuid: ALICE } });
    await expect(source.accept(offeredId(events))).rejects.toThrow(/output device/);
    expect(t.written.some((m) => m.type === "leave")).toBe(true);
    // It ignored leave: killed after the grace period.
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

  describe("media key decision log (§6.6)", () => {
    const BOB = "b2b2b2b2-0000-4000-8000-000000000002";

    function setupTwoMembers(tunnel: ReturnType<typeof fakeTunnel>) {
      const events: CallSourceEvent[] = [];
      const logs: string[] = [];
      const errors: string[] = [];
      const source = createSignalGroupCallSource({
        groupTunnelBin: "/opt/tunnel/signal-group-call-tunnel",
        rpc: async (method) =>
          method === "getGroupCallAuth"
            ? {
                membershipProof: "cHJvb2Y=",
                groupId: "AAEC",
                members: [
                  { aci: ALICE, memberId: "QQ==" },
                  { aci: BOB, memberId: "Qg==" },
                ],
              }
            : [],
        sink: () => (e) => events.push(e),
        spawnTunnel: () => tunnel.proc,
        log: (m) => logs.push(m),
        error: (m) => errors.push(m),
        exitGraceMs: 50,
        readyTimeoutMs: 100,
      });
      return { source, events, logs, errors };
    }

    it("counts every decision per call with its reason and logs the totals at the end", async () => {
      const t = fakeTunnel();
      const { source, events, logs } = setupTwoMembers(t);
      // Before any call: counted as idle, logged once when the next call starts.
      source.onOpaqueCallMessage({ senderAci: ALICE, senderDeviceId: 1, opaque: "AQ==" });
      source.onGroupCallUpdate({ groupId: GROUP, starter: { uuid: ALICE } });
      const callId = offeredId(events);
      await source.accept(callId);
      expect(logs).toContain(
        "call notes (signal-group): 1 opaque call message(s) arrived with no group call running before this call",
      );
      source.onOpaqueCallMessage({ senderAci: ALICE, senderDeviceId: 2, opaque: "Ag==" });
      source.onOpaqueCallMessage({ senderAci: ALICE, senderDeviceId: 2, opaque: "Aw==" });
      source.onOpaqueCallMessage({ senderAci: BOB, senderDeviceId: 1, opaque: "BA==" });
      source.onOpaqueCallMessage({ senderAci: MALLORY, senderDeviceId: 1, opaque: "BQ==" });
      source.onOpaqueCallMessage({ senderAci: ALICE, senderDeviceId: 0, opaque: "Bg==" });
      source.onOpaqueCallMessage({ senderAci: ALICE, senderDeviceId: 1, opaque: "not base64!" });
      source.onOpaqueCallMessage({ senderAci: ALICE, senderDeviceId: 1, opaque: "" });
      // One "first message" line per member, never one per message.
      const firsts = logs.filter((l) => l.includes("first call message from member#"));
      expect(firsts).toHaveLength(2);
      expect(firsts[0]).toMatch(
        new RegExp(
          `^call notes \\(signal-group\\): call ${callId}: first call message from member#[0-9a-f]{8} forwarded to the tunnel \\(1 member\\(s\\) so far\\)$`,
        ),
      );
      expect(logs).toContain("call notes (signal-group): call message from a non-member dropped");
      expect(logs).toContain(
        "call notes (signal-group): call message without a valid sender device dropped",
      );
      expect(
        logs.filter(
          (l) => l === "call notes (signal-group): call message with a malformed payload dropped",
        ),
      ).toHaveLength(2);
      await source.hangup(callId);
      expect(logs).toContain(
        `call notes (signal-group): call ${callId} media keys (gateway, end): opaque call messages received 7, forwarded 3 from 2 member(s), rejected 4 (not a member 1, bad device 1, bad payload 2, tunnel closed 0)`,
      );
      expect(t.written.filter((m) => m.type === "callMessage")).toHaveLength(3);
    });

    it("a message after the tunnel's input closed is counted as tunnel closed, not forwarded", async () => {
      const t = fakeTunnel();
      const { source, events, logs } = setupTwoMembers(t);
      source.onGroupCallUpdate({ groupId: GROUP, starter: { uuid: ALICE } });
      const callId = offeredId(events);
      await source.accept(callId);
      t.proc.stdin?.destroy();
      source.onOpaqueCallMessage({ senderAci: ALICE, senderDeviceId: 2, opaque: "Ag==" });
      expect(logs).toContain(
        "call notes (signal-group): call message dropped: the tunnel's input is closed",
      );
      t.stdout.write(`${JSON.stringify({ type: "ended", reason: "leave" })}\n`);
      await new Promise((r) => setTimeout(r, 10));
      expect(logs.find((l) => l.includes("media keys (gateway, end)"))).toContain(
        "received 1, forwarded 0 from 0 member(s), rejected 1 (not a member 0, bad device 0, bad payload 0, tunnel closed 1)",
      );
      await source.dispose();
    });

    it("logs the tunnel's per-device key and first audio, and its stats (error when a device has no key)", async () => {
      const t = fakeTunnel();
      const { source, events, logs, errors } = setupTwoMembers(t);
      source.onGroupCallUpdate({ groupId: GROUP, starter: { uuid: ALICE } });
      const callId = offeredId(events);
      await source.accept(callId);
      source.onOpaqueCallMessage({ senderAci: ALICE, senderDeviceId: 2, opaque: "Ag==" });
      const line = (v: Record<string, unknown>) => t.stdout.write(`${JSON.stringify(v)}\n`);
      line({ type: "mediaKey", aci: ALICE, demuxId: 32, afterMs: 1500 });
      line({ type: "audio", aci: ALICE, demuxId: 32, afterMs: 1700 });
      line({ type: "mediaKey", aci: null, demuxId: 96, afterMs: 20 });
      line({
        type: "stats",
        at: "checkpoint",
        callMessages: { received: 1, accepted: 1, rejectedNotMember: 0, badLines: 0 },
        devices: 2,
        withKey: 1,
        withAudio: 1,
        noKey: [64],
        noAudio: [],
      });
      line({
        type: "stats",
        at: "end",
        callMessages: { received: 1, accepted: 1, rejectedNotMember: 0, badLines: 0 },
        devices: 2,
        withKey: 2,
        withAudio: 1,
        noKey: [],
        noAudio: [64],
      });
      await new Promise((r) => setTimeout(r, 10));
      expect(logs).toContainEqual(
        expect.stringMatching(
          new RegExp(
            `^call notes \\(signal-group\\): call ${callId}: media key received for member#[0-9a-f]{8} \\(demux 32, 1500 ms after joining\\)$`,
          ),
        ),
      );
      expect(logs).toContainEqual(
        expect.stringMatching(/first decrypted audio for member#[0-9a-f]{8} \(demux 32, 1700 ms/),
      );
      expect(logs).toContain(
        `call notes (signal-group): call ${callId}: media key received for a device with no ACI (demux 96, 20 ms after joining)`,
      );
      // A device in the call without a key is an error line (the live failure would show here).
      expect(errors).toEqual([
        `call notes (signal-group): call ${callId} media keys (checkpoint): opaque call messages received 1, forwarded 1 from 1 member(s), rejected 0 (not a member 0, bad device 0, bad payload 0, tunnel closed 0); tunnel accepted 1 of 1 (rejected 0 not a member, 0 bad lines); devices 2, with key 1, with audio 1; without key now: 64; key but no audio yet: none`,
      ]);
      expect(logs).toContain(
        `call notes (signal-group): call ${callId} media keys (end): opaque call messages received 1, forwarded 1 from 1 member(s), rejected 0 (not a member 0, bad device 0, bad payload 0, tunnel closed 0); tunnel accepted 1 of 1 (rejected 0 not a member, 0 bad lines); devices 2, with key 2, with audio 1; without key now: none; key but no audio yet: 64`,
      );
      await source.dispose();
    });

    it("never logs an ACI, key bytes or the payload", async () => {
      const t = fakeTunnel();
      const { source, events, logs, errors } = setupTwoMembers(t);
      source.onGroupCallUpdate({ groupId: GROUP, starter: { uuid: ALICE } });
      const callId = offeredId(events);
      await source.accept(callId);
      const secret = "U0VDUkVUS0VZQllURVM=";
      source.onOpaqueCallMessage({ senderAci: ALICE, senderDeviceId: 2, opaque: secret });
      source.onOpaqueCallMessage({ senderAci: MALLORY, senderDeviceId: 2, opaque: secret });
      t.stdout.write(
        `${JSON.stringify({ type: "mediaKey", aci: ALICE, demuxId: 32, afterMs: 1 })}\n`,
      );
      await source.hangup(callId);
      for (const l of [...logs, ...errors]) {
        expect(l).not.toContain(secret);
        expect(l).not.toContain(ALICE);
        expect(l).not.toContain(BOB);
        expect(l).not.toContain(MALLORY);
      }
    });
  });

  describe("leave when everyone else has left (operator, 14 Dec)", () => {
    it("an update for the running call sends peek with a fresh membership proof", async () => {
      const t = fakeTunnel();
      const rpcCalls: string[] = [];
      let proof = "cHJvb2Y=";
      const events: CallSourceEvent[] = [];
      const logs: string[] = [];
      const source = createSignalGroupCallSource({
        groupTunnelBin: "/opt/tunnel/signal-group-call-tunnel",
        rpc: async (method) => {
          rpcCalls.push(method);
          return method === "getGroupCallAuth"
            ? {
                membershipProof: proof,
                groupId: "AAEC",
                members: [{ aci: ALICE, memberId: "QQ==" }],
              }
            : [];
        },
        sink: () => (e) => events.push(e),
        spawnTunnel: () => t.proc,
        log: (m) => logs.push(m),
        error: () => {},
        exitGraceMs: 50,
        readyTimeoutMs: 100,
      });
      source.onGroupCallUpdate({ groupId: GROUP, eraId: "e1", starter: { uuid: ALICE } });
      await source.accept(offeredId(events));
      proof = "bmV3cHJvb2Y=";
      source.onGroupCallUpdate({ groupId: GROUP, eraId: "e1", starter: { uuid: ALICE } });
      await new Promise((r) => setTimeout(r, 10));
      expect(t.written.filter((m) => m.type === "peek")).toEqual([
        { type: "peek", membershipProof: "bmV3cHJvb2Y=" },
      ]);
      expect(rpcCalls.filter((m) => m === "getGroupCallAuth")).toHaveLength(2);
      t.stdout.write(`${JSON.stringify({ type: "peeked", devices: 2 })}\n`);
      t.stdout.write(`${JSON.stringify({ type: "peeked", devices: null })}\n`);
      await new Promise((r) => setTimeout(r, 10));
      expect(logs.filter((l) => l.includes(": peek: "))).toEqual([
        expect.stringMatching(/: peek: 2 device\(s\) in the call$/),
        expect.stringMatching(/: peek: failed$/),
      ]);
      // No second offer: still one call.
      expect(events.filter((e) => e.type === "offered")).toHaveLength(1);
      await source.dispose();
    });

    it("a failed auth fetch still peeks (with the join proof); an ended call is not peeked", async () => {
      const t = fakeTunnel();
      let fail = false;
      const events: CallSourceEvent[] = [];
      const logs: string[] = [];
      const source = createSignalGroupCallSource({
        groupTunnelBin: "/opt/tunnel/signal-group-call-tunnel",
        rpc: async (method) => {
          if (fail) {
            throw new Error("socket closed");
          }
          return method === "getGroupCallAuth"
            ? {
                membershipProof: "cHJvb2Y=",
                groupId: "AAEC",
                members: [{ aci: ALICE, memberId: "QQ==" }],
              }
            : [];
        },
        sink: () => (e) => events.push(e),
        spawnTunnel: () => t.proc,
        log: (m) => logs.push(m),
        error: () => {},
        exitGraceMs: 50,
        readyTimeoutMs: 100,
      });
      source.onGroupCallUpdate({ groupId: GROUP, eraId: "e1", starter: { uuid: ALICE } });
      const callId = offeredId(events);
      await source.accept(callId);
      fail = true;
      source.onGroupCallUpdate({ groupId: GROUP, eraId: "e1", starter: { uuid: ALICE } });
      await new Promise((r) => setTimeout(r, 10));
      expect(t.written.filter((m) => m.type === "peek")).toEqual([{ type: "peek" }]);
      expect(logs).toContain(
        "call notes (signal-group): fresh call auth failed (socket closed); peeking with the join proof",
      );
      await source.hangup(callId);
      expect(t.written.filter((m) => m.type === "peek")).toHaveLength(1);
    });

    it("the tunnel's `empty` end marks the era left: later updates of that call do not rejoin", async () => {
      const t = fakeTunnel();
      const { source, events } = setup(t);
      source.onGroupCallUpdate({ groupId: GROUP, eraId: "e9", starter: { uuid: ALICE } });
      const callId = offeredId(events);
      await source.accept(callId);
      t.stdout.write(`${JSON.stringify({ type: "ended", reason: "empty" })}\n`);
      await new Promise((r) => setTimeout(r, 10));
      expect(events.at(-1)).toEqual({ type: "ended", callId, reason: "empty" });
      source.onGroupCallUpdate({ groupId: GROUP, eraId: "e9", starter: { uuid: ALICE } });
      expect(events.filter((e) => e.type === "offered")).toHaveLength(1);
      await source.dispose();
    });
  });
});

it("interactive fixture: member key forwarding, ready gate, exact frames and inclusive flush", async () => {
  const t = fakeTunnel();
  const events: CallSourceEvent[] = [];
  const spawnTunnel = vi.fn(() => t.proc);
  const rpc = vi.fn(async (method: string, _args: Record<string, unknown>) =>
    method === "getGroupCallAuth"
      ? { membershipProof: "AQ==", groupId: "AAEC", members: [{ aci: ALICE, memberId: "AA==" }] }
      : [],
  );
  const log = vi.fn();
  const source = createSignalGroupCallSource({
    interactive: true,
    selfAci: SELF,
    groupTunnelBin: "/kit",
    rpc,
    spawnTunnel,
    sink: () => (e) => events.push(e),
    log,
    error: vi.fn(),
  });
  source.onGroupCallUpdate({ groupId: GROUP, starter: { uuid: ALICE } });
  const id = offeredId(events);
  await source.accept(id);
  expect(spawnTunnel).toHaveBeenCalledWith("/kit", ["--interactive"]);
  const port = source.voicePort(id)!;
  const audio = Buffer.alloc(1920, 42);
  expect(() => port.frame(1, audio)).toThrow();
  const emit = (msg: object) => t.stdout.write(JSON.stringify(msg) + "\n");
  emit({
    type: "sendCallMessage",
    recipients: [ALICE, SELF, MALLORY],
    opaque: "AA==",
    urgent: true,
  });
  emit({ type: "voiceReady" });
  expect(rpc).toHaveBeenCalledWith("sendCallMessage", {
    recipient: [ALICE],
    opaque: "AA==",
    urgent: true,
  });
  expect(t.written).toHaveLength(1);
  port.frame(1, audio);
  port.stop(1);
  expect(t.written.slice(1)).toEqual([
    { type: "voiceAudio", generation: 1, pcm: audio.toString("base64") },
    { type: "voiceStop", generation: 1 },
  ]);
  expect(() => port.frame(1, audio)).toThrow();
  // Why a segment got its name can be read from the log, without the id or a word of it.
  emit({ type: "speaking", aci: ALICE, demuxId: 32, state: "start", agoMs: 400 });
  const at = Date.now();
  port.named?.(at - 100, at, ALICE);
  const lines = log.mock.calls.map(([line]) => String(line));
  const who = `member#${logTag(ALICE)}`;
  expect(lines.some((l) => l.includes("speaking start at ") && l.endsWith(`for ${who}`))).toBe(
    true,
  );
  expect(lines.at(-1)).toContain(`named ${who}; speaking edges: ${who} 100 ms`);
  expect(lines.join()).not.toContain(ALICE);
  await source.dispose();
  expect(() => port.frame(2, audio)).toThrow();
});
it("never-ready interactive probe falls back to the receive-only recording device without ending the call", async () => {
  const probe = fakeTunnel({ ready: false }),
    notes = fakeTunnel();
  const events: CallSourceEvent[] = [];
  const spawnTunnel = vi.fn((_bin: string, args: string[]) =>
    args.includes("--interactive") ? probe.proc : notes.proc,
  );
  const source = createSignalGroupCallSource({
    interactive: true,
    selfAci: SELF,
    groupTunnelBin: "/arbitrary/tunnel",
    readyTimeoutMs: 20,
    exitGraceMs: 100,
    spawnTunnel,
    sink: () => (e) => events.push(e),
    rpc: async (method) =>
      method === "getGroupCallAuth"
        ? { membershipProof: "AQ==", groupId: "AAEC", members: [{ aci: ALICE, memberId: "AA==" }] }
        : [],
    log: vi.fn(),
    error: vi.fn(),
  });
  source.onGroupCallUpdate({ groupId: GROUP, starter: { uuid: ALICE } });
  const id = offeredId(events);
  expect(await source.accept(id)).toEqual({ outputDevice: "signal_output_group_1" });
  expect(spawnTunnel.mock.calls.map((c) => c[1])).toEqual([["--interactive"], ["--receive-only"]]);
  expect(events.map((e) => e.type)).toEqual(["offered", "connected"]);
  expect(source.voicePort(id)).toBeUndefined();
  await source.dispose();
  expect(events.map((e) => e.type)).toEqual(["offered", "connected", "ended"]);
});
