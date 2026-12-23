import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import readline from "node:readline";
import type { CallParticipant, CallSource, CallSourceSink } from "../call-notes/types.js";
import type { VoicePort } from "../call-notes/voice.js";
import { describeGroupCallAuthAnswer, type CallRpc } from "./call-notes-rpc.js";
import { groupVoice } from "./voice-group.js";

/**
 * signal-call-notes §6.3/§6.6 source `signal-group`: joins a Signal group call as a silent
 * note-taker through `signal-group-call-tunnel --receive-only`.
 *
 * - Trigger: a data message with `groupCallUpdate` in any group the agent is in (the core asks
 *   the channel's group policy and trust gate whether the member who started the call may
 *   message the agent there, and declines otherwise; nothing rings, so a decline is a no-op
 *   here).
 * - Join: `getGroupCallAuth {groupId}`, then spawn the tunnel and write the join config.
 * - Media keys: opaque call messages from members of the group whose call is running go to
 *   the tunnel's stdin. Others, and any that arrive with no call running, are dropped and never
 *   logged in full. Every decision is counted per call and logged as counts with reasons (never
 *   content or keys): at the first forward, with the tunnel's checkpoint and at the end, plus the
 *   tunnel's per-device "media key received" and "first decrypted audio".
 * - Leave: `{"type":"leave"}` on stdin, then acknowledge the flushed departure notice. A tunnel that does not exit within
 *   the grace period is killed.
 * - Only a group departure update and RingRTC leaving notice go out. Never media or keys.
 */

const ACI_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
export const SIGNAL_SFU_URL = "https://sfu.voip.signal.org";
// Allow the disconnect callback and the 15 s signal-cli RPC timeout before the kill fallback.
const TUNNEL_EXIT_GRACE_MS = 20_000;
const TUNNEL_READY_TIMEOUT_MS = 30_000;
const MAX_TUNNEL_LINE = 64 * 1024;
/** The most a tunnel's `speaking.agoMs` may move an edge back (its debounce is 1 s at most). */
const MAX_SPEAKING_AGO_MS = 5_000;
/** An offer the core has not answered within this time is stale and never blocks the group. */
const OFFER_STALE_MS = 60_000;

/** Log-safe short tag for a group or era id (never the id itself). */
export function logTag(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 8);
}

export type GroupCallAuth = {
  membershipProof: string;
  members: Array<{ aci: string; memberId: string }>;
  groupId: string;
};

export type GroupTunnelProcess = Pick<ChildProcess, "stdin" | "stdout" | "stderr" | "pid"> & {
  kill: (signal?: NodeJS.Signals) => boolean;
  once: ChildProcess["once"];
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
};

export type SpawnGroupTunnel = (bin: string, args: string[]) => GroupTunnelProcess;

export const spawnGroupTunnel: SpawnGroupTunnel = (bin, args) =>
  spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"], env: process.env });

export type SignalGroupCallSource = CallSource & {
  voicePort: (callId: string) => VoicePort | undefined;
  /** A data message with `groupCallUpdate` arrived in this group. */
  onGroupCallUpdate: (params: {
    groupId: string;
    groupName?: string;
    eraId?: string;
    starter?: { uuid: string; name?: string };
  }) => void;
  /** An opaque call message (callMessage.opaqueMessage) from `senderAci`. */
  onOpaqueCallMessage: (params: {
    senderAci: string;
    senderDeviceId: number;
    opaque: string;
    receivedAt?: number;
    sentAt?: number;
  }) => void;
  /** Remember a display name seen in a group (envelope sourceName). */
  noteName: (aci: string, name: string) => void;
  /** Kill any tunnel left (channel stopping). */
  dispose: () => Promise<void>;
};

type Running = {
  voice?: ReturnType<typeof groupVoice>;
  callId: string;
  groupId: string;
  eraId?: string;
  onReady?: (device: string | undefined) => void;
  members: Set<string>;
  tunnel?: GroupTunnelProcess;
  exited: Promise<void>;
  ended: boolean;
  outputDevice?: string;
  /** The tunnel reported `joined` (the call was really up). */
  joined: boolean;
  /** We asked the tunnel to leave (hang-up, maxMinutes, channel stop). */
  leaving: boolean;
  /** Internal teardown of a capability probe is not a user hangup. */
  abandoningProbe?: boolean;
  rtcGroupId: string;
  flush?: Promise<void>;
  /** Opaque call message decisions for this call (counts only). */
  keys: OpaqueCounts;
};

/** What happened to the opaque call messages (media keys) of one call. Counts only. */
export type OpaqueCounts = {
  received: number;
  forwarded: number;
  rejected: { notMember: number; badDevice: number; badPayload: number; tunnelClosed: number };
  /** Senders (ACI tags) whose message reached the tunnel. */
  senders: Set<string>;
};

const newCounts = (): OpaqueCounts => ({
  received: 0,
  forwarded: 0,
  rejected: { notMember: 0, badDevice: 0, badPayload: 0, tunnelClosed: 0 },
  senders: new Set(),
});

/** One log line for the counts (no ids, no content). */
export function formatOpaqueCounts(c: OpaqueCounts): string {
  const r = c.rejected;
  return `opaque call messages received ${c.received}, forwarded ${c.forwarded} from ${c.senders.size} member(s), rejected ${
    r.notMember + r.badDevice + r.badPayload + r.tunnelClosed
  } (not a member ${r.notMember}, bad device ${r.badDevice}, bad payload ${r.badPayload}, tunnel closed ${r.tunnelClosed})`;
}

/**
 * Tunnel end reasons after which the call is over for us, so later updates of the same era
 * (members joining or leaving) must not rejoin it. Anything else (a crash, an exit, a join that
 * never completed) is a failure and must never block the next attempt.
 */
const CLEAN_END_REASONS = new Set(["leave", "empty", "stdinClosed", "signal"]);

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function parseAuth(value: unknown): GroupCallAuth {
  const v = value as Partial<GroupCallAuth> | null;
  if (!v || typeof v !== "object") {
    throw new Error("getGroupCallAuth returned nothing");
  }
  const ok = (s: unknown) => typeof s === "string" && s.length > 0 && BASE64_RE.test(s);
  if (!ok(v.membershipProof) || !ok(v.groupId) || !Array.isArray(v.members)) {
    throw new Error("getGroupCallAuth returned an incomplete result");
  }
  const members = v.members
    .filter(
      (m): m is { aci: string; memberId: string } =>
        Boolean(m) &&
        typeof m.aci === "string" &&
        ACI_RE.test(m.aci.toLowerCase()) &&
        ok(m.memberId),
    )
    .map((m) => ({ aci: m.aci.toLowerCase(), memberId: m.memberId }));
  if (members.length === 0) {
    throw new Error("getGroupCallAuth returned no members");
  }
  return { membershipProof: v.membershipProof!, groupId: v.groupId!, members };
}

// Accept only the canonical CallMessage{group_call_message:{group_id,leaving:{demux_id}}}
// emitted by this tunnel. In particular no extra fields (media keys), even in a mixed packet.
function isDeparture(opaque: unknown, groupId: string): opaque is string {
  if (typeof opaque !== "string" || !BASE64_RE.test(opaque)) {
    return false;
  }
  const group = Buffer.from(groupId, "base64");
  const bytes = Buffer.from(opaque, "base64");
  const size = bytes.length - group.length - 7;
  if (group.length !== 32 || size < 1 || size > 5) {
    return false;
  }
  const prefix = Buffer.concat([
    Buffer.from([10, bytes.length - 2, 10, group.length]),
    group,
    Buffer.from([34, size + 1, 8]),
  ]);
  const id = bytes.subarray(prefix.length);
  return (
    bytes.subarray(0, prefix.length).equals(prefix) &&
    id.subarray(0, -1).every((b) => b >= 128) &&
    id[size - 1] > 0 &&
    id[size - 1] <= (size === 5 ? 15 : 127)
  );
}

export function createSignalGroupCallSource(params: {
  groupTunnelBin: string;
  rpc: CallRpc;
  sink: () => CallSourceSink | undefined;
  /** Our own ACI: never reported as a participant. */
  selfAci?: string;
  spawnTunnel?: SpawnGroupTunnel;
  interactive?: boolean;
  log: (message: string) => void;
  error: (message: string) => void;
  now?: () => number;
  exitGraceMs?: number;
  readyTimeoutMs?: number;
  offerStaleMs?: number;
}): SignalGroupCallSource {
  const spawnTunnel = params.spawnTunnel ?? spawnGroupTunnel;
  const now = params.now ?? Date.now;
  const exitGraceMs = params.exitGraceMs ?? TUNNEL_EXIT_GRACE_MS;
  const readyTimeoutMs = params.readyTimeoutMs ?? TUNNEL_READY_TIMEOUT_MS;
  const offerStaleMs = params.offerStaleMs ?? OFFER_STALE_MS;
  const selfAci = params.selfAci?.toLowerCase();
  /** Group id -> call id of an offer the core has not answered yet. */
  const offered = new Map<string, string>();
  const offeredGroup = new Map<string, { groupId: string; eraId?: string; at: number }>();
  const leftEras = new Map<string, string>();
  let running: Running | undefined;
  /** Profile names from signal-cli (listContacts): preferred (§6.3 "profile name"). */
  const profileNames = new Map<string, string>();
  /** Names seen on envelopes in groups: a fallback when no profile name is known. */
  const seenNames = new Map<string, string>();
  const lookedUp = new Set<string>();

  const send = (call: Running, line: Record<string, unknown>): boolean => {
    const stdin = call.tunnel?.stdin;
    if (stdin && !stdin.destroyed && stdin.writable) {
      stdin.write(`${JSON.stringify(line)}\n`);
      return true;
    }
    return false;
  };
  /** Opaque messages that arrived with no group call running (counted, logged once per call). */
  let idleOpaque = 0;

  const lookupNames = async (acis: string[]) => {
    const missing = acis.filter((aci) => !lookedUp.has(aci));
    if (missing.length === 0) {
      return;
    }
    for (const aci of missing) {
      lookedUp.add(aci);
    }
    try {
      const contacts = await params.rpc("listContacts", { recipient: missing });
      if (!Array.isArray(contacts)) {
        return;
      }
      for (const c of contacts as Array<Record<string, unknown>>) {
        const uuid = typeof c.uuid === "string" ? c.uuid.toLowerCase() : undefined;
        const profile = (c.profile ?? {}) as Record<string, unknown>;
        const profileName = [profile.givenName, profile.familyName]
          .filter((p): p is string => typeof p === "string" && p.trim() !== "")
          .join(" ")
          .trim();
        const name =
          profileName ||
          (typeof c.name === "string" && c.name.trim()) ||
          (typeof c.givenName === "string" && c.givenName.trim()) ||
          "";
        if (uuid && name) {
          profileNames.set(uuid, name);
        }
      }
    } catch (err) {
      params.log(`call notes (signal-group): name lookup failed: ${errorText(err)}`);
    }
  };

  const toParticipants = (acis: string[]): CallParticipant[] =>
    acis.map((aci) => {
      const name = profileNames.get(aci) ?? seenNames.get(aci);
      return name ? { id: aci, name } : { id: aci };
    });

  const flushLeave = async (call: Running, msg: Record<string, unknown>) => {
    const sends: Promise<unknown>[] = [];
    if (call.joined) {
      // Already-disconnected peers refresh their call banner on this era update.
      const eraId = call.eraId ?? (typeof msg.eraId === "string" ? msg.eraId : undefined);
      if (eraId) {
        sends.push(params.rpc("sendGroupCallUpdate", { groupId: call.groupId, eraId }));
      }
      const recipient = Array.isArray(msg.recipients)
        ? [
            ...new Set(
              msg.recipients.filter(
                (id): id is string =>
                  typeof id === "string" && id !== selfAci && call.members.has(id),
              ),
            ),
          ]
        : [];
      if (recipient.length && isDeparture(msg.opaque, call.rtcGroupId)) {
        sends.push(params.rpc("sendCallMessage", { recipient, opaque: msg.opaque, urgent: false }));
      }
    }
    const results = await Promise.allSettled(sends);
    const failed = results.flatMap((r) => (r.status === "rejected" ? [errorText(r.reason)] : []));
    if (failed.length > 0) {
      params.error(`call notes (signal-group): departure signaling failed: ${failed.join("; ")}`);
    }
    send(call, { type: "leaveFlushed" });
  };

  const handleLine = (call: Running, line: string) => {
    const sink = params.sink();
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
      if (!msg || typeof msg !== "object") {
        throw new Error("invalid tunnel event");
      }
    } catch {
      call.voice?.disable();
      return;
    }
    if (!sink || call.ended) {
      return;
    }
    if (call.abandoningProbe && msg.type !== "ended" && msg.type !== "leaving") {
      return;
    }
    if (!call.leaving) {
      call.voice?.observe(msg, now());
    }
    switch (msg.type) {
      case "ready": {
        const device = typeof msg.outputDeviceName === "string" ? msg.outputDeviceName : "";
        call.outputDevice = device.trim() || undefined;
        call.onReady?.(call.outputDevice);
        return;
      }
      case "joined":
        call.joined = true;
        sink({ type: "connected", callId: call.callId, outputDevice: call.outputDevice });
        return;
      case "participants": {
        const list = Array.isArray(msg.participants) ? msg.participants : [];
        const acis = [
          ...new Set(
            list
              .map((p) => (p as Record<string, unknown>)?.aci)
              .filter((a): a is string => typeof a === "string")
              .map((a) => a.toLowerCase())
              .filter((a) => ACI_RE.test(a) && a !== selfAci),
          ),
        ];
        void lookupNames(acis).then(() => {
          if (!call.ended) {
            sink({ type: "participants", callId: call.callId, list: toParticipants(acis) });
          }
        });
        return;
      }
      case "speaking": {
        const aci = typeof msg.aci === "string" ? msg.aci.toLowerCase() : "";
        if (
          ACI_RE.test(aci) &&
          aci !== selfAci &&
          (msg.state === "start" || msg.state === "stop")
        ) {
          // §6.8: the tunnel dates a debounced edge `agoMs` before its line (capped: a stale or
          // bogus value must not move a turn by more than the debounce can explain).
          const ago =
            typeof msg.agoMs === "number" && Number.isFinite(msg.agoMs)
              ? Math.min(Math.max(0, msg.agoMs), MAX_SPEAKING_AGO_MS)
              : 0;
          params.log(
            `call notes (signal-group): call ${call.callId}: speaking ${msg.state} at ${new Date(now() - ago).toISOString().slice(11, 23)} for member#${logTag(aci)}`,
          );
          sink({
            type: "speaking",
            callId: call.callId,
            participantId: aci,
            speaking: msg.state === "start",
            ...(ago > 0 ? { agoMs: ago } : {}),
          });
        }
        return;
      }
      case "mediaKey":
      case "audio": {
        const demux = typeof msg.demuxId === "number" ? msg.demuxId : -1;
        const after = typeof msg.afterMs === "number" ? Math.round(msg.afterMs) : -1;
        const aci = typeof msg.aci === "string" ? msg.aci.toLowerCase() : "";
        const who = ACI_RE.test(aci) ? `member#${logTag(aci)}` : "a device with no ACI";
        params.log(
          `call notes (signal-group): call ${call.callId}: ${
            msg.type === "mediaKey" ? "media key received" : "first decrypted audio"
          } for ${who} (demux ${demux}, ${after} ms after joining)`,
        );
        return;
      }
      case "stats": {
        const at = msg.at === "end" ? "end" : "checkpoint";
        const cm = (msg.callMessages ?? {}) as Record<string, unknown>;
        const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
        const list = (v: unknown) =>
          Array.isArray(v) ? v.filter((d) => typeof d === "number").join(",") || "none" : "none";
        const noKey = Array.isArray(msg.noKey) ? msg.noKey.length : 0;
        const line = `call notes (signal-group): call ${call.callId} media keys (${at}): ${formatOpaqueCounts(
          call.keys,
        )}; tunnel accepted ${num(cm.accepted)} of ${num(cm.received)} (rejected ${num(
          cm.rejectedNotMember,
        )} not a member, ${num(cm.badLines)} bad lines); devices ${num(msg.devices)}, with key ${num(
          msg.withKey,
        )}, with audio ${num(msg.withAudio)}; without key now: ${list(msg.noKey)}; key but no audio yet: ${list(
          msg.noAudio,
        )}`;
        if (noKey > 0) {
          params.error(line);
        } else {
          params.log(line);
        }
        return;
      }
      case "peeked":
        params.log(
          `call notes (signal-group): call ${call.callId}: peek: ${
            typeof msg.devices === "number" ? `${msg.devices} device(s) in the call` : "failed"
          }`,
        );
        return;
      case "leaving":
        call.flush ??= flushLeave(call, msg);
        return;
      case "ended":
        finish(call, typeof msg.reason === "string" ? msg.reason : "ended");
        return;
      default:
        return;
    }
  };

  const finish = (call: Running, reason: string) => {
    if (call.ended) {
      return;
    }
    call.voice?.close();
    call.ended = true;
    call.onReady?.(undefined);
    // Only a call we were really in and that ended cleanly (we left, or everyone else did)
    // marks its era as left. A failed call (tunnel crash, exit before joining, join timeout)
    // leaves nothing behind: the next update for the group is offered again.
    const clean = call.joined && (call.leaving || CLEAN_END_REASONS.has(reason));
    if (call.eraId && clean) {
      leftEras.set(call.groupId, call.eraId);
    } else if (leftEras.get(call.groupId) === call.eraId) {
      leftEras.delete(call.groupId);
    }
    params.log(
      `call notes (signal-group): call ${call.callId} in group#${logTag(call.groupId)} ended (${reason}); ${
        clean && call.eraId
          ? "this call will not be rejoined"
          : "the next update for this group is offered again"
      }`,
    );
    params.log(
      `call notes (signal-group): call ${call.callId} media keys (gateway, end): ${formatOpaqueCounts(call.keys)}${
        idleOpaque > 0 ? `; ${idleOpaque} arrived with no group call running` : ""
      }`,
    );
    idleOpaque = 0;
    if (running === call) {
      running = undefined;
    }
    if (!call.voice || call.outputDevice || call.joined || call.leaving) {
      params.sink()?.({ type: "ended", callId: call.callId, reason });
    }
  };

  const stopTunnel = async (call: Running, probe = false) => {
    const tunnel = call.tunnel;
    if (!tunnel) {
      return;
    }
    const stopping = call.leaving || call.abandoningProbe;
    if (probe) {
      call.abandoningProbe = true;
    } else {
      call.leaving = true;
    }
    if (!stopping && !call.flush) {
      send(call, { type: "leave" });
    }
    const timer = setTimeout(() => {
      if (tunnel.exitCode === null && tunnel.signalCode === null) {
        params.error("call notes (signal-group): tunnel did not exit after leave; killing it");
        tunnel.kill("SIGKILL");
      }
    }, exitGraceMs);
    timer.unref?.();
    await call.exited;
    clearTimeout(timer);
    await call.flush;
  };

  const join = async (
    callId: string,
    interactive = params.interactive === true && Boolean(selfAci),
  ): Promise<{ outputDevice?: string }> => {
    const offer = offeredGroup.get(callId);
    offeredGroup.delete(callId);
    if (!offer) {
      throw new Error("no such group call");
    }
    const { groupId, eraId } = offer;
    offered.delete(groupId);
    if (running) {
      throw new Error("a group call is already running");
    }
    const answer = await params.rpc("getGroupCallAuth", { groupId });
    // §6.12 / kit §3.3: the kit reports how long it took and whether it refreshed the group.
    const kitReport = describeGroupCallAuthAnswer(answer);
    if (kitReport) {
      params.log(`call notes (signal-group): getGroupCallAuth answered (${kitReport})`);
    }
    const auth = parseAuth(answer);
    // §6.8: speaker names come from the group member list. Look every member up now, while the
    // tunnel starts, so a member who speaks has a name by the time the transcript is written.
    const memberNames = lookupNames(
      auth.members.map((m) => m.aci).filter((aci) => aci !== selfAci),
    );
    const call: Running = {
      callId,
      groupId,
      ...(eraId ? { eraId } : {}),
      members: new Set(auth.members.map((m) => m.aci)),
      exited: Promise.resolve(),
      ended: false,
      joined: false,
      leaving: false,
      rtcGroupId: auth.groupId,
      keys: newCounts(),
    };
    if (idleOpaque > 0) {
      params.log(
        `call notes (signal-group): ${idleOpaque} opaque call message(s) arrived with no group call running before this call`,
      );
      idleOpaque = 0;
    }
    running = call;
    let tunnel: GroupTunnelProcess;
    try {
      tunnel = spawnTunnel(params.groupTunnelBin, [
        interactive ? "--interactive" : "--receive-only",
      ]);
    } catch (err) {
      running = undefined;
      throw new Error(`could not start the group call tunnel (${errorText(err)})`, { cause: err });
    }
    call.tunnel = tunnel;
    if (interactive && selfAci) {
      call.voice = groupVoice({
        members: call.members,
        self: selfAci,
        rpc: params.rpc,
        error: params.error,
        log: (line) => params.log(`call notes (signal-group): call ${call.callId}: ${line}`),
        tag: logTag,
        send: (line) => {
          if (
            call.ended ||
            call.leaving ||
            !tunnel.stdin ||
            tunnel.stdin.destroyed ||
            !tunnel.stdin.writable
          ) {
            return false;
          }
          if (line.type === "voiceAudio" && tunnel.stdin.writableLength > 16384) {
            return false;
          }
          return send(call, line);
        },
      });
    }
    call.exited = new Promise<void>((resolve) => {
      tunnel.once("exit", (code, signal) => {
        params.log(
          `call notes (signal-group): tunnel exited (${signal ?? `code ${String(code)}`})`,
        );
        finish(call, "tunnel exited");
        resolve();
      });
      tunnel.once("error", (err) => {
        params.error(`call notes (signal-group): tunnel error: ${errorText(err)}`);
        finish(call, "tunnel error");
        resolve();
      });
    });
    tunnel.stdin?.on("error", () => {});
    if (tunnel.stderr) {
      const err = readline.createInterface({ input: tunnel.stderr });
      err.on("line", (line) => {
        if (line.length <= 2000 && /\b(ERROR|WARN)\b/.test(line)) {
          params.log(`call notes (signal-group tunnel): ${line}`);
        }
      });
    }
    if (tunnel.stdout) {
      const out = readline.createInterface({ input: tunnel.stdout });
      out.on("line", (line) => {
        if (line.length <= MAX_TUNNEL_LINE) {
          handleLine(call, line);
        } else {
          call.voice?.disable();
        }
      });
    }
    const ready = new Promise<string | undefined>((resolve) => {
      call.onReady = resolve;
      const timer = setTimeout(() => resolve(undefined), readyTimeoutMs);
      timer.unref?.();
    });
    send(call, {
      groupId: auth.groupId,
      sfuUrl: SIGNAL_SFU_URL,
      hkdfExtraInfo: "",
      membershipProof: auth.membershipProof,
      members: auth.members,
    });
    const outputDevice = await ready;
    call.onReady = undefined;
    if (!outputDevice) {
      if (!call.ended) {
        await stopTunnel(call, interactive && !call.joined);
      }
      if (interactive && !call.joined && !call.leaving) {
        params.error("interactive tunnel unavailable; retrying receive-only");
        offeredGroup.set(callId, offer);
        return join(callId, false);
      }
      throw new Error("the group call tunnel did not report an output device");
    }
    await memberNames;
    const named = auth.members.filter((m) => profileNames.has(m.aci) || seenNames.has(m.aci));
    params.log(
      `call notes (signal-group): joining the group call (${auth.members.length} members, ${named.length} with a name)`,
    );
    return { outputDevice };
  };

  return {
    id: "signal-group",
    voicePort: (callId) => (running?.callId === callId ? running.voice?.port : undefined),
    capabilities: { receive: true, send: params.interactive === true },
    accept: join,
    decline: async (callId, reason) => {
      const offer = offeredGroup.get(callId);
      offeredGroup.delete(callId);
      if (offer && offered.get(offer.groupId) === callId) {
        offered.delete(offer.groupId);
      }
      params.log(
        `call notes (signal-group): offer ${callId}${offer ? ` for group#${logTag(offer.groupId)}` : ""} declined (${reason})`,
      );
    },
    hangup: async (callId) => {
      const call = running;
      if (!call || call.callId !== callId) {
        return;
      }
      await stopTunnel(call);
    },
    isLive: async (callId) => running?.callId === callId && !running.ended,
    onGroupCallUpdate: ({ groupId, groupName, eraId, starter }) => {
      const where = `group#${logTag(groupId)} era ${eraId ? `#${logTag(eraId)}` : "none"}`;
      const ignored = (why: string) =>
        params.log(`call notes (signal-group): group call update in ${where} ignored: ${why}`);
      params.log(`call notes (signal-group): group call update received in ${where}`);
      if (starter?.name && ACI_RE.test(starter.uuid.toLowerCase())) {
        seenNames.set(starter.uuid.toLowerCase(), starter.name);
      }
      const sink = params.sink();
      if (!sink) {
        ignored("call notes are not attached");
        return;
      }
      if (running?.groupId === groupId && !running.ended) {
        // An update for the call we are on (someone joined or left, or the call ended): the
        // tunnel peeks the SFU now (with a fresh membership proof; the join one may have
        // expired) and records the tail when nobody else is left.
        const call = running;
        ignored(
          `already in this group's call (${call.callId}); asking the tunnel to check who is left`,
        );
        void params
          .rpc("getGroupCallAuth", { groupId })
          .then((value) => parseAuth(value).membershipProof)
          .catch((err: unknown) => {
            params.log(
              `call notes (signal-group): fresh call auth failed (${errorText(err)}); peeking with the join proof`,
            );
            return undefined;
          })
          .then((membershipProof) => {
            if (!call.ended) {
              send(call, { type: "peek", ...(membershipProof ? { membershipProof } : {}) });
            }
          });
        return;
      }
      const pending = offered.get(groupId);
      if (pending) {
        const at = offeredGroup.get(pending)?.at ?? 0;
        if (now() - at < offerStaleMs) {
          ignored(`an offer for this group is waiting for the call notes core (${pending})`);
          return;
        }
        // Never answered: drop it so it cannot block the group.
        params.log(`call notes (signal-group): offer ${pending} was never answered; dropped`);
        offered.delete(groupId);
        offeredGroup.delete(pending);
      }
      if (eraId && leftEras.get(groupId) === eraId) {
        ignored("already left this call (same era)");
        return;
      }
      const callId = `g${randomBytes(8).toString("hex")}`;
      offered.set(groupId, callId);
      offeredGroup.set(callId, eraId ? { groupId, eraId, at: now() } : { groupId, at: now() });
      params.log(`call notes (signal-group): offered call ${callId} for ${where}`);
      sink({
        type: "offered",
        callId,
        conversation: {
          kind: "group",
          groupId,
          ...(groupName ? { groupName } : {}),
          ...(starter ? { startedBy: { id: starter.uuid.toLowerCase() } } : {}),
        },
      });
    },
    onOpaqueCallMessage: ({ senderAci, senderDeviceId, opaque, receivedAt, sentAt }) => {
      const call = running;
      const aci = senderAci.toLowerCase();
      if (!call || call.ended || !call.tunnel) {
        // No group call running: ignored, never logged in full (counted, see `finish`/`join`).
        idleOpaque += 1;
        return;
      }
      const keys = call.keys;
      keys.received += 1;
      if (!call.members.has(aci)) {
        keys.rejected.notMember += 1;
        params.log("call notes (signal-group): call message from a non-member dropped");
        return;
      }
      if (!Number.isInteger(senderDeviceId) || senderDeviceId < 1) {
        keys.rejected.badDevice += 1;
        params.log("call notes (signal-group): call message without a valid sender device dropped");
        return;
      }
      if (opaque.length === 0 || !BASE64_RE.test(opaque)) {
        keys.rejected.badPayload += 1;
        params.log("call notes (signal-group): call message with a malformed payload dropped");
        return;
      }
      const ageMs =
        typeof sentAt === "number" && sentAt > 0 ? Math.max(0, (receivedAt ?? now()) - sentAt) : 0;
      if (!send(call, { type: "callMessage", senderAci: aci, senderDeviceId, opaque, ageMs })) {
        keys.rejected.tunnelClosed += 1;
        params.log("call notes (signal-group): call message dropped: the tunnel's input is closed");
        return;
      }
      keys.forwarded += 1;
      const tag = logTag(aci);
      if (!keys.senders.has(tag)) {
        keys.senders.add(tag);
        params.log(
          `call notes (signal-group): call ${call.callId}: first call message from member#${tag} forwarded to the tunnel (${keys.senders.size} member(s) so far)`,
        );
      }
    },
    noteName: (aci, name) => {
      const id = aci.toLowerCase();
      if (ACI_RE.test(id) && name.trim()) {
        seenNames.set(id, name.trim());
      }
    },
    dispose: async () => {
      const call = running;
      if (call) {
        await stopTunnel(call);
      }
    },
  };
}
