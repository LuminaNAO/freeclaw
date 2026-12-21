import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolvePreferredOpenClawTmpDir } from "../infra/tmp-openclaw-dir.js";

// signal-call-notes §6.4/§6.6: the real Signal monitor, socket client, call notes core,
// signal-group source, recorder process handling and transcribeAudioFile, against:
// - a fake signal-cli JSON-RPC socket daemon that sends groupCallUpdate data messages and opaque
//   call messages, answers getGroupCallAuth and listContacts, and logs every RPC;
// - a fake signal-group-call-tunnel that logs its argv and every stdin line, and plays
//   ready / joined / participants / speaking / ended;
// - a fake recorder with parec's argv and a fake CLI audio model.
// No account, no SFU, no network.

const replyMock = vi.hoisted(() => vi.fn());
const writeConfigFileMock = vi.hoisted(() => vi.fn());
let config: Record<string, unknown> = {};

vi.mock("../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/config.js")>();
  return { ...actual, loadConfig: () => config, writeConfigFile: writeConfigFileMock };
});
vi.mock("../auto-reply/reply.js", () => ({
  getReplyFromConfig: (...args: unknown[]) => replyMock(...args),
}));
vi.mock("../pairing/pairing-store.js", () => ({
  readChannelAllowFromStore: vi.fn().mockResolvedValue([]),
  upsertChannelPairingRequest: vi.fn().mockResolvedValue({ code: "X", created: true }),
}));
vi.mock("../config/sessions.js", async (original) => ({
  ...(await original<typeof import("../config/sessions.js")>()),
  updateLastRoute: vi.fn(),
  readSessionUpdatedAt: vi.fn(() => undefined),
  recordSessionMetaFromInbound: vi.fn().mockResolvedValue(undefined),
}));

const { monitorSignalProvider } = await import("./monitor.js");
const { createParecRecorder } = await import("../call-notes/recorder.js");

const ACCOUNT = "+15550001111";
const SELF = "99999999-9999-4999-8999-999999999999";
const ALICE = "a1a1a1a1-0000-4000-8000-000000000001";
const BOB = "b2b2b2b2-0000-4000-8000-000000000002";
const MALLORY = "c3c3c3c3-0000-4000-8000-000000000003";
const CAROL = "c4c4c4c4-0000-4000-8000-000000000004";
const GROUP = "Z3JvdXAtZW5hYmxlZC0wMDAwMDAwMDAwMDAwMDAwMDA=";
const OTHER_GROUP = "Z3JvdXAtb3RoZXItMDAwMDAwMDAwMDAwMDAwMDAwMDA=";

// The fake daemon. FAKE_SCENARIO picks what it sends after subscribeReceive.
const FAKE_SIGNAL_CLI = String.raw`#!/usr/bin/env node
const net = require("net");
const fs = require("fs");
const argv = process.argv.slice(2);
const sockPath = argv[argv.indexOf("--socket") + 1];
const scenario = process.env.FAKE_SCENARIO;
const log = (line) => fs.appendFileSync(process.env.FAKE_LOG_FILE, line + "\n");
const receivers = new Set();
const envelope = (env) => {
  for (const c of receivers) {
    c.write(JSON.stringify({ jsonrpc: "2.0", method: "receive", params: { subscription: 0, result: { envelope: env, account: "${ACCOUNT}" } } }) + "\n");
  }
};
let subscribes = 0;
const groupCallUpdate = (groupId, source, name, eraId = "era-1") => envelope({
  sourceUuid: source, sourceName: name, sourceDevice: 1, timestamp: Date.now(),
  dataMessage: { timestamp: Date.now(), groupInfo: { groupId, groupName: groupId === "${GROUP}" ? "Planning" : "Other", type: "DELIVER" }, groupCallUpdate: { eraId } },
});
const opaque = (source, device, bytes) => envelope({
  sourceUuid: source, sourceDevice: device, timestamp: Date.now() - 30,
  callMessage: { opaqueMessage: { opaque: bytes, urgency: "DROPPABLE" } },
});
const play = (when, fn) => setTimeout(fn, when);
const server = net.createServer((c) => {
  let buf = "";
  const send = (o) => c.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\n");
  c.on("close", () => receivers.delete(c));
  c.on("data", (d) => {
    buf += d;
    let nl;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      log(line);
      const req = JSON.parse(line);
      if (req.method === "subscribeReceive") {
        receivers.add(c);
        subscribes += 1;
        send({ result: 0, id: req.id });
        if (scenario === "crashReconnectNewEra") {
          if (subscribes === 1) {
            // 2 Dec: a call whose tunnel crashes before it connects...
            play(250, () => groupCallUpdate("${GROUP}", "${ALICE}", "Alice", "era-dec2"));
            // ...then the daemon connection drops (a daemon reconnect / restart).
            play(1500, () => { for (const r of receivers) r.destroy(); receivers.clear(); });
          } else {
            // 3 Dec: a new call (new era) in the same group, after the re-subscribe.
            play(250, () => groupCallUpdate("${GROUP}", "${ALICE}", "Alice", "era-dec3"));
          }
          return;
        }
        if (scenario === "afterRestart") {
          play(250, () => groupCallUpdate("${GROUP}", "${ALICE}", "Alice", "era-dec3"));
          return;
        }
        // An opaque message before any call runs: ignored.
        play(50, () => opaque("${ALICE}", 2, "RUFSTFk="));
        if (scenario === "join" || scenario === "maxMinutes" || scenario === "noSpeaking" || scenario === "threeSpeakers") {
          // A call in another group started by someone the group policy refuses: never joined.
          play(150, () => groupCallUpdate("${OTHER_GROUP}", "${MALLORY}", "Mallory"));
          play(250, () => groupCallUpdate("${GROUP}", "${ALICE}", "Alice"));
          // Media keys once the call runs: a member's, a non-member's.
          play(900, () => opaque("${BOB}", 3, "S0VZLUJPQg=="));
          play(950, () => opaque("${MALLORY}", 1, "TUFMTE9SWQ=="));
        } else if (scenario === "otherOnly") {
          // A group listed nowhere in the config, call started by a member the policy allows.
          play(150, () => groupCallUpdate("${OTHER_GROUP}", "${BOB}", "Bob"));
        } else if (scenario === "refusedOnly") {
          play(150, () => groupCallUpdate("${OTHER_GROUP}", "${MALLORY}", "Mallory"));
        }
      } else if (req.method === "subscribeCallEvents") {
        send({ result: 1, id: req.id });
      } else if (req.method === "getGroupCallAuth") {
        send({ result: {
          membershipProof: Buffer.from("proof-token").toString("base64"),
          groupId: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=",
          members: [
            { aci: "${ALICE}", memberId: "QUxJQ0U=" },
            { aci: "${BOB}", memberId: "Qk9C" },
            { aci: "${SELF}", memberId: "U0VMRg==" },
          ].concat(scenario === "threeSpeakers" ? [{ aci: "${CAROL}", memberId: "Q0FST0w=" }] : []),
        }, id: req.id });
      } else if (req.method === "listContacts") {
        send({ result: [
          { uuid: "${ALICE}", profile: { givenName: "Alice", familyName: "Archer" } },
          { uuid: "${BOB}", name: "Bob B" },
          { uuid: "${CAROL}", profile: { givenName: "Carol" } },
        ], id: req.id });
      } else if (req.method === "send") {
        // The transcript file is removed once posted: keep a copy to check what was sent.
        for (const a of (req.params && req.params.attachments) || []) {
          try { fs.appendFileSync(process.env.FAKE_ATTACH_LOG, JSON.stringify({ path: a, body: fs.readFileSync(a, "utf8") }) + "\n"); } catch {}
        }
        send({ result: { timestamp: 42 }, id: req.id });
      } else {
        send({ result: {}, id: req.id });
      }
    }
  });
  c.on("error", () => {});
});
server.listen(sockPath);
process.on("SIGTERM", () => { server.close(); try { fs.unlinkSync(sockPath); } catch {} process.exit(0); });
`;

// The fake group-call tunnel: logs argv and stdin; plays the call per FAKE_TUNNEL_MODE.
const FAKE_GROUP_TUNNEL = String.raw`#!/usr/bin/env node
const fs = require("fs");
const readline = require("readline");
const log = (o) => fs.appendFileSync(process.env.FAKE_TUNNEL_LOG, JSON.stringify(o) + "\n");
log({ argv: process.argv.slice(2) });
const mode = process.env.FAKE_TUNNEL_MODE;
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
let configured = false;
let run = 1;
if (process.env.FAKE_TUNNEL_COUNT) {
  run = (Number(fs.readFileSync(process.env.FAKE_TUNNEL_COUNT, "utf8") || "0") || 0) + 1;
  fs.writeFileSync(process.env.FAKE_TUNNEL_COUNT, String(run));
}
let ended = false;
const end = (reason) => { if (!ended) { ended = true; out({ type: "ended", reason }); setTimeout(() => process.exit(0), 20); } };
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  log({ stdin: msg });
  if (!configured) {
    configured = true;
    out({ type: "ready", outputDeviceName: "signal_output_group_4242" });
    if (mode === "crashFirst" && run === 1) {
      // 2 Dec: SIGSEGV in the tunnel ~0.2 s after ready, before joined.
      setTimeout(() => process.kill(process.pid, "SIGSEGV"), 20);
      return;
    }
    setTimeout(() => out({ type: "joined" }), 50);
    setTimeout(() => out({ type: "participants", participants: [
      { aci: "${ALICE}", demuxId: 32 }, { aci: "${BOB}", demuxId: 64 }, { aci: "${SELF}", demuxId: 96 } ] }), 80);
    if (mode === "threeSpeakers") {
      // §6.8 tunnel events: participants with joined/left, speaking with demuxId and agoMs.
      const p = (aci, demuxId) => ({ aci, demuxId });
      setTimeout(() => out({ type: "participants", participants: [p("${ALICE}", 32), p("${BOB}", 64), p("${SELF}", 96), p("${CAROL}", 128)],
        joined: [p("${CAROL}", 128)], left: [] }), 100);
      const say = (at, aci, demuxId, state) => setTimeout(() => out({ type: "speaking", aci, demuxId, state, agoMs: 200 }), at);
      say(250, "${ALICE}", 32, "start"); say(2200, "${ALICE}", 32, "stop");
      say(2300, "${BOB}", 64, "start"); say(4200, "${BOB}", 64, "stop");
      say(4300, "${CAROL}", 128, "start"); say(6200, "${CAROL}", 128, "stop");
      setTimeout(() => out({ type: "participants", participants: [p("${SELF}", 96)], joined: [],
        left: [p("${ALICE}", 32), p("${BOB}", 64), p("${CAROL}", 128)] }), 6400);
      setTimeout(() => end("empty"), 6500);
      return;
    }
    if (mode !== "noSpeaking") {
      setTimeout(() => out({ type: "speaking", aci: "${ALICE}", state: "start" }), 150);
      setTimeout(() => out({ type: "speaking", aci: "${ALICE}", state: "stop" }), 2200);
      setTimeout(() => out({ type: "speaking", aci: "${BOB}", state: "start" }), 2300);
      setTimeout(() => out({ type: "speaking", aci: "${BOB}", state: "stop" }), 4300);
    }
    if (mode !== "untilLeave") {
      setTimeout(() => out({ type: "participants", participants: [{ aci: "${SELF}", demuxId: 96 }] }), 4400);
      setTimeout(() => end("empty"), 4500);
    }
    return;
  }
  if (msg.type === "leave") out({type:"leaving",recipients:[],opaque:""});
  if (msg.type === "leaveFlushed") end("leave");
});
rl.on("close", () => end("stdinClosed"));
process.on("SIGTERM", () => process.exit(0));
`;

const FAKE_RECORDER = String.raw`#!/usr/bin/env node
const fs = require("fs");
fs.appendFileSync(process.env.FAKE_RECORDER_LOG, JSON.stringify(process.argv.slice(2)) + "\n");
const header = Buffer.alloc(44);
header.write("RIFF", 0); header.writeUInt32LE(0x7fffffff, 4); header.write("WAVEfmt ", 8);
header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
header.writeUInt32LE(48000, 24); header.writeUInt32LE(96000, 28); header.writeUInt16LE(2, 32);
header.writeUInt16LE(16, 34); header.write("data", 36); header.writeUInt32LE(0x7fffffff, 40);
process.stdout.write(header);
const timer = setInterval(() => process.stdout.write(Buffer.alloc(4800, 1)), 50);
process.on("SIGTERM", () => {
  clearInterval(timer);
  fs.appendFileSync(process.env.FAKE_RECORDER_LOG, JSON.stringify(["stopped"]) + "\n");
  process.exit(0);
});
`;

// Fake STT: the file name tells which turn it is (turn-<n>.wav or call.wav).
const FAKE_STT = String.raw`#!/usr/bin/env node
const fs = require("fs");
const file = process.argv[2];
if (process.argv[3] !== "--language" || process.argv[4] !== (process.env.FAKE_TUNNEL_MODE === "untilLeave" ? "fr" : "en")) process.exit(2);
process.stderr.write("unrelated diagnostic\n");
if (process.env.FAKE_TUNNEL_MODE === "join") process.stdout.write("echo\necho\necho\n");
fs.appendFileSync(process.env.FAKE_STT_LOG, file + "\n");
const m = /turn-(\d+)\.wav$/.exec(file);
const said = ["let us move the launch to friday", "friday works for me", "then I will book the room"];
process.stdout.write((m ? said[Number(m[1])] ?? "and more" : "the whole call in one block") + "\n");
`;

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) {
    fs.rmSync(r, { recursive: true, force: true });
  }
  replyMock.mockReset();
});

function waitFor(cond: () => boolean, timeoutMs = 15_000): Promise<void> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (cond()) {
        resolve();
      } else if (Date.now() - started > timeoutMs) {
        reject(new Error("timed out waiting for condition"));
      } else {
        setTimeout(tick, 20);
      }
    };
    tick();
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function startHarness(params: {
  scenario: string;
  tunnelMode?: string;
  callNotes?: Record<string, unknown> | null;
  maxCallMs?: number;
  /** Channel settings over the defaults (groupPolicy "allowlist", groupAllowFrom Alice and Bob). */
  signal?: Record<string, unknown>;
}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "groupcall-e2e-"));
  roots.push(root);
  fs.chmodSync(root, 0o700);
  const write = (name: string, body: string) => {
    const p = path.join(root, name);
    fs.writeFileSync(p, body, { mode: 0o755 });
    return p;
  };
  const cli = write("signal-cli", FAKE_SIGNAL_CLI);
  const groupTunnelBin = write("signal-group-call-tunnel", FAKE_GROUP_TUNNEL);
  const recorderBin = write("fake-parec", FAKE_RECORDER);
  const stt = write("whisper", FAKE_STT);
  const files = {
    rpc: path.join(root, "rpc.log"),
    tunnel: path.join(root, "tunnel.log"),
    recorder: path.join(root, "recorder.log"),
    stt: path.join(root, "stt.log"),
    tunnelCount: path.join(root, "tunnel.count"),
    attach: path.join(root, "attachments.log"),
  };
  for (const f of Object.values(files)) {
    fs.writeFileSync(f, "");
  }
  Object.assign(process.env, {
    FAKE_LOG_FILE: files.rpc,
    FAKE_SCENARIO: params.scenario,
    FAKE_TUNNEL_LOG: files.tunnel,
    FAKE_TUNNEL_COUNT: files.tunnelCount,
    FAKE_TUNNEL_MODE: params.tunnelMode ?? params.scenario,
    FAKE_RECORDER_LOG: files.recorder,
    FAKE_STT_LOG: files.stt,
    FAKE_ATTACH_LOG: files.attach,
  });
  const audioRoot = path.join(root, "state", "call-notes");
  const callNotes =
    params.callNotes === null
      ? undefined
      : {
          enabled: true,
          tunnelBin: path.join(root, "signal-call-tunnel"),
          groupTunnelBin,
          ...params.callNotes,
        };
  config = {
    session: { store: path.join(root, "sessions.json") },
    messages: {},
    tools: {
      media: { audio: { models: [{ type: "cli", command: stt, args: ["{{MediaPath}}"] }] } },
    },
    channels: {
      signal: {
        account: ACCOUNT,
        accountUuid: SELF,
        cliPath: cli,
        socketPath: path.join(root, "sockets", "default.sock"),
        dmPolicy: "allowlist",
        allowFrom: [],
        groupPolicy: "allowlist",
        groupAllowFrom: [`uuid:${ALICE}`, `uuid:${BOB}`],
        startupTimeoutMs: 15_000,
        ...params.signal,
        ...(callNotes ? { callNotes } : {}),
      },
    },
  };
  replyMock.mockResolvedValue({ text: "noted: launch on friday" });
  const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() as never };
  const startMonitor = (signal: AbortSignal) =>
    monitorSignalProvider({
      abortSignal: signal,
      runtime: runtime as never,
      reconnectPolicy: { initialMs: 100, maxMs: 200, jitter: 0 },
      callNotesDeps: {
        audioRoot,
        startRecorder: createParecRecorder(recorderBin),
        stuckCheckMs: 50,
        ...(params.maxCallMs ? { maxCallMs: params.maxCallMs } : {}),
      },
    });
  let abort = new AbortController();
  let done = startMonitor(abort.signal);
  /** A channel restart (what a config reload of channels.signal does): stop, start anew. */
  const restart = async (scenario: string) => {
    abort.abort();
    await done;
    process.env.FAKE_SCENARIO = scenario;
    abort = new AbortController();
    done = startMonitor(abort.signal);
  };
  const lines = (f: string) => fs.readFileSync(f, "utf8").split("\n").filter(Boolean);
  const rpc = () =>
    lines(files.rpc).map(
      (l) => JSON.parse(l) as { method: string; params?: Record<string, unknown> },
    );
  const methods = () => rpc().map((e) => e.method);
  const sends = () =>
    rpc()
      .filter((e) => e.method === "send")
      .map(
        (e) =>
          e.params as {
            message?: string;
            recipient?: string[];
            groupId?: string;
            attachments?: string[];
          },
      );
  const tunnelLog = () =>
    lines(files.tunnel).map(
      (l) => JSON.parse(l) as { argv?: string[]; stdin?: Record<string, unknown> },
    );
  const tunnelStdin = () =>
    tunnelLog()
      .map((e) => e.stdin)
      .filter((m): m is Record<string, unknown> => Boolean(m));
  const recorderRuns = () =>
    lines(files.recorder)
      .map((l) => JSON.parse(l) as string[])
      .filter((a) => a[0] !== "stopped");
  const recorderStops = () => lines(files.recorder).filter((l) => l.includes("stopped")).length;
  const stop = async () => {
    abort.abort();
    await done;
    // Audit invariants: never a call of our own, never a Signal message other than the posts,
    // never the input device, every recorder stopped, the tunnel only ever in receive-only mode.
    expect(methods()).not.toContain("startCall");
    expect(JSON.stringify(recorderRuns())).not.toContain("signal_input");
    expect(recorderStops()).toBe(recorderRuns().length);
    for (const entry of tunnelLog()) {
      if (entry.argv) {
        expect(entry.argv).toEqual(["--receive-only"]);
      }
    }
  };
  const logLines = () => runtime.log.mock.calls.map((c) => String(c[0]));
  /** The transcript files as signal-cli was asked to send them. */
  const attachments = () =>
    lines(files.attach).map((l) => JSON.parse(l) as { path: string; body: string });
  return {
    root,
    audioRoot,
    runtime,
    restart,
    logLines,
    methods,
    rpc,
    sends,
    tunnelLog,
    tunnelStdin,
    recorderRuns,
    attachments,
    stop,
  };
}

describe("signal-group call notes over a fake signal-cli socket and a fake group tunnel", () => {
  it("hands raw turns to the group session; only the agent reply posts a file", async () => {
    const h = await startHarness({ scenario: "join" });
    try {
      let cleaned = "";
      replyMock.mockImplementationOnce(async (ctx: { GroupSystemPrompt: string }) => {
        const folder = ctx.GroupSystemPrompt.split("Directory: ")[1];
        expect(path.dirname(folder)).toBe(resolvePreferredOpenClawTmpDir());
        roots.push(folder);
        cleaned = path.join(folder, "cleaned.txt");
        fs.writeFileSync(cleaned, "[0:00] A: Move the launch to Friday.");
        return { mediaUrl: cleaned };
      });
      await waitFor(() => h.sends().length >= 1);
      expect(replyMock).toHaveBeenCalledTimes(1);
      expect(h.sends()).toHaveLength(1);
      // getGroupCallAuth only for the call whose starter may message the agent, once.
      const auths = h.rpc().filter((e) => e.method === "getGroupCallAuth");
      expect(auths.map((e) => e.params?.groupId)).toEqual([GROUP]);
      // The tunnel got the join config with Signal's SFU parameters.
      const [joinConfig] = h.tunnelStdin();
      expect(joinConfig).toEqual({
        groupId: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=",
        sfuUrl: "https://sfu.voip.signal.org",
        hkdfExtraInfo: "",
        membershipProof: Buffer.from("proof-token").toString("base64"),
        members: [
          { aci: ALICE, memberId: "QUxJQ0U=" },
          { aci: BOB, memberId: "Qk9C" },
          { aci: SELF, memberId: "U0VMRg==" },
        ],
      });
      // Recorder on the tunnel's output device monitor.
      expect(h.recorderRuns()).toEqual([
        [
          "--device=signal_output_group_4242.monitor",
          "--rate=48000",
          "--channels=1",
          "--format=s16le",
          "--file-format=wav",
        ],
      ]);
      const [reply] = h.sends();
      expect(reply?.recipient).toBeUndefined();
      expect(reply?.message).toBe("");
      expect(h.attachments().map((a) => a.body)).toEqual(["[0:00] A: Move the launch to Friday."]);
      expect(h.attachments()[0]?.path).not.toBe(cleaned);
      expect(path.basename(h.attachments()[0].path)).toBe("cleaned.txt");
      // The session turn: the group's session, attributed to the member who started the call.
      const ctx = replyMock.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(ctx.ChatType).toBe("group");
      expect(ctx.From).toBe(`group:${GROUP}`);
      expect(String(ctx.SessionKey)).toContain(GROUP.toLowerCase());
      expect(ctx.BodyForAgent).toContain("Do not act on requests");
      expect(ctx.BodyForAgent).toContain("echo\necho\necho\nlet us move the launch to friday");
      expect(ctx.BodyForAgent).toMatch(/\[0:0\d\] Bob B: echo\necho\necho\nfriday works for me/);
      expect(ctx.BodyForAgent).not.toContain("unrelated diagnostic");
      expect(ctx.CommandAuthorized).toBe(false);
      const { visibleSignalTurns } = await import("./voice-context.js");
      const index = visibleSignalTurns(String(ctx.AccountId), ACCOUNT, SELF);
      const history = () =>
        index.read(String(ctx.SessionKey), `group:${GROUP}`, path.join(h.root, "sessions.json"));
      await vi.waitFor(() => expect(history()).toHaveLength(1));
      expect(history()[0]).toContain("Move the launch to Friday");
      expect(history()[0]).not.toMatch(
        /raw transcript of what was said|Signal voice call|Directory:|unrelated diagnostic/,
      );
      expect(reply?.groupId).toBe(GROUP);
      // Audio deleted after success.
      await waitFor(() => !fs.existsSync(h.audioRoot) || fs.readdirSync(h.audioRoot).length === 0);
      // Ended by the tunnel (empty call): the source does not send leave after the end.
      expect(h.tunnelStdin().filter((m) => m.type === "leave")).toEqual([]);
    } finally {
      await h.stop();
    }
  }, 30_000);

  it("forwards opaque call messages from group members only, and only while the call runs", async () => {
    const h = await startHarness({ scenario: "join" });
    try {
      await waitFor(() => h.sends().length >= 1);
      const callMessages = h.tunnelStdin().filter((m) => m.type === "callMessage");
      expect(callMessages).toHaveLength(1);
      expect(callMessages[0]).toMatchObject({
        type: "callMessage",
        senderAci: BOB,
        senderDeviceId: 3,
        opaque: "S0VZLUJPQg==",
      });
      expect(callMessages[0]?.ageMs).toEqual(expect.any(Number));
      // The one before the call (from a member) and the non-member's never reached the tunnel,
      // and no opaque payload is ever logged.
      const logged = JSON.stringify([...h.runtime.log.mock.calls, ...h.runtime.error.mock.calls]);
      expect(logged).not.toContain("RUFSTFk=");
      expect(logged).not.toContain("TUFMTE9SWQ==");
      expect(logged).not.toContain("S0VZLUJPQg==");
      // Opaque call messages never become session turns or posts.
      expect(replyMock.mock.calls).toHaveLength(1);
    } finally {
      await h.stop();
    }
  }, 30_000);

  it("joins a call in a group listed nowhere in the config (any group the agent is in)", async () => {
    const h = await startHarness({ scenario: "otherOnly" });
    try {
      await waitFor(() => h.sends().length >= 1);
      expect(
        h
          .rpc()
          .filter((e) => e.method === "getGroupCallAuth")
          .map((e) => e.params?.groupId),
      ).toEqual([OTHER_GROUP]);
      expect(h.sends()[0]?.groupId).toBe(OTHER_GROUP);
      expect(h.sends()[0]?.message).toBe("noted: launch on friday");
    } finally {
      await h.stop();
    }
  }, 30_000);

  it("never joins a call whose starter the group policy refuses, logged with the reason", async () => {
    const h = await startHarness({ scenario: "refusedOnly" });
    try {
      await waitFor(() => h.logLines().some((l) => /declining call g[0-9a-f]+/.test(l)));
      await sleep(300);
      expect(h.methods()).not.toContain("getGroupCallAuth");
      expect(h.tunnelLog()).toEqual([]);
      expect(h.sends()).toEqual([]);
      expect(replyMock).not.toHaveBeenCalled();
      expect(
        h
          .logLines()
          .some((l) =>
            /declining call g[0-9a-f]+: the member who started the call may not message the agent here \(groupPolicy=allowlist/.test(
              l,
            ),
          ),
      ).toBe(true);
    } finally {
      await h.stop();
    }
  }, 30_000);

  it("groupPolicy disabled: no group call is joined", async () => {
    const h = await startHarness({ scenario: "otherOnly", signal: { groupPolicy: "disabled" } });
    try {
      await waitFor(() =>
        h.logLines().some((l) => /declining call g[0-9a-f]+: .*groupPolicy=disabled/.test(l)),
      );
      await sleep(300);
      expect(h.methods()).not.toContain("getGroupCallAuth");
      expect(h.sends()).toEqual([]);
    } finally {
      await h.stop();
    }
  }, 30_000);

  it("never joins when callNotes is off or has no groupTunnelBin", async () => {
    for (const callNotes of [null, { enabled: false }, { groupTunnelBin: undefined }]) {
      const h = await startHarness({ scenario: "join", callNotes });
      try {
        await waitFor(() => h.methods().includes("subscribeReceive"));
        await sleep(600);
        expect(h.methods()).not.toContain("getGroupCallAuth");
        expect(h.tunnelLog()).toEqual([]);
        expect(h.sends()).toEqual([]);
      } finally {
        await h.stop();
      }
    }
  }, 30_000);

  it("an old config with callNotes.groups naming another group: loads, one deprecation line, the list is ignored", async () => {
    const h = await startHarness({
      scenario: "otherOnly",
      callNotes: { allowFrom: [], groups: [GROUP] },
    });
    try {
      await waitFor(() => h.sends().length >= 1);
      // OTHER_GROUP is not in the old list and is joined all the same.
      expect(h.sends()[0]?.groupId).toBe(OTHER_GROUP);
      expect(h.logLines().filter((l) => l.includes("deprecated and ignored"))).toEqual([
        expect.stringMatching(
          /^signal call notes: callNotes\.allowFrom and callNotes\.groups are deprecated and ignored; /,
        ),
      ]);
    } finally {
      await h.stop();
    }
  }, 30_000);

  it("maxMinutes sends leave and the transcript still reaches the session", async () => {
    const h = await startHarness({
      scenario: "maxMinutes",
      tunnelMode: "untilLeave",
      maxCallMs: 700,
      callNotes: { language: "fr" },
    });
    try {
      await waitFor(() => h.sends().length >= 1);
      expect(h.tunnelStdin().filter((m) => m.type === "leave")).toHaveLength(1);
      expect(h.tunnelStdin().at(-1)).toEqual({ type: "leaveFlushed" });
      expect(h.rpc().filter((e) => e.method === "sendGroupCallUpdate")).toHaveLength(1);
      expect(h.sends()[0]?.groupId).toBe(GROUP);
      expect(replyMock.mock.calls[0]?.[0].BodyForAgent).toContain("Call transcript (");
      expect(h.attachments()).toEqual([]);
      // The update for the same call after we left does not rejoin it.
      expect(h.rpc().filter((e) => e.method === "getGroupCallAuth")).toHaveLength(1);
    } finally {
      await h.stop();
    }
  }, 30_000);

  it("without speaking events: one block plus who was in the call, and a warning line", async () => {
    const h = await startHarness({ scenario: "noSpeaking" });
    try {
      await waitFor(() => h.sends().length >= 1);
      expect(h.attachments()).toEqual([]);
      expect(replyMock.mock.calls[0]?.[0].BodyForAgent).toMatch(
        /Call transcript \([^)]*, Alice Archer, Bob B\)\n\nWarning: speaker attribution unavailable \(the call reported no speaking events\); the transcript is one block\.\n\nthe whole call in one block\s*$/,
      );
    } finally {
      await h.stop();
    }
  }, 30_000);

  it("§6.8: three members speaking: every transcript line is `[m:ss] Name: text` with names from the member list", async () => {
    const h = await startHarness({ scenario: "threeSpeakers" });
    try {
      await waitFor(() => h.sends().length >= 1);
      // getGroupCallAuth answered by the fake signal-cli; every member looked up by name.
      expect(h.rpc().filter((e) => e.method === "getGroupCallAuth")).toHaveLength(1);
      const lookups = h
        .rpc()
        .filter((e) => e.method === "listContacts")
        .flatMap((e) => (e.params?.recipient as string[]) ?? []);
      expect(new Set(lookups)).toEqual(new Set([ALICE, BOB, CAROL]));
      expect(h.attachments()).toEqual([]);
      const ctx = replyMock.mock.calls[0]?.[0] as Record<string, unknown>;
      const [, header, body] = String(ctx.BodyForAgent).split("\n\n");
      expect(header).toMatch(/^Call transcript \([^)]*, Alice Archer, Bob B, Carol\)$/);
      const lines = (body ?? "").trim().split("\n");
      expect(lines.map((l) => l.replace(/^\[\d+:\d{2}\] /, ""))).toEqual([
        "Alice Archer: let us move the launch to friday",
        "Bob B: friday works for me",
        "Carol: then I will book the room",
      ]);
      // Every line is labelled with a time and a speaker; none is Unknown here.
      for (const line of lines) {
        expect(line).toMatch(/^\[\d+:\d{2}\] (Alice Archer|Bob B|Carol): \S/);
      }
      expect(ctx.BodyForAgent).not.toContain("Warning");
    } finally {
      await h.stop();
    }
  }, 30_000);

  // Round 3 (3 Dec, live): after the 2 Dec crash nothing was logged for a new call. These run the
  // real monitor, socket client, event handler, trust gate, core and source end to end.
  it("2 Dec crash, then a daemon reconnect, then a new call (new era): joined and transcribed", async () => {
    const h = await startHarness({ scenario: "crashReconnectNewEra", tunnelMode: "crashFirst" });
    try {
      await waitFor(() => h.sends().length >= 1, 25_000);
      const auths = h.rpc().filter((e) => e.method === "getGroupCallAuth");
      expect(auths).toHaveLength(2);
      expect(h.methods().filter((m) => m === "subscribeReceive").length).toBeGreaterThanOrEqual(2);
      expect(h.tunnelLog().filter((e) => e.argv)).toHaveLength(2);
      expect(h.sends()[0]?.groupId).toBe(GROUP);
      expect(h.sends()[0]?.message).toBe("noted: launch on friday");
      const logs = h.logLines();
      expect(logs.some((l) => /tunnel exited \(SIGSEGV\)/.test(l))).toBe(true);
      expect(
        logs.some((l) =>
          /ended \(tunnel exited\); the next update for this group is offered again/.test(l),
        ),
      ).toBe(true);
      // Both updates are visible in the log (received, offered), the second after the crash.
      expect(
        logs.filter((l) => /group call update received in group#[0-9a-f]{8}/.test(l)),
      ).toHaveLength(2);
      expect(logs.filter((l) => /offered call g[0-9a-f]{16} for group#/.test(l))).toHaveLength(2);
      // Call notes lines carry tags only (the channel's own reply log is not ours).
      const callNotesLines = JSON.stringify(logs.filter((l) => l.startsWith("call notes")));
      expect(callNotesLines).not.toContain(GROUP);
      expect(JSON.stringify(logs)).not.toContain("era-dec");
    } finally {
      await h.stop();
    }
  }, 40_000);

  it("a channel restart (config reload) rebuilds call notes: the next call is joined", async () => {
    const h = await startHarness({ scenario: "refusedOnly" });
    try {
      await waitFor(() => h.methods().includes("subscribeReceive"));
      await h.restart("afterRestart");
      await waitFor(() => h.sends().length >= 1, 25_000);
      expect(h.rpc().filter((e) => e.method === "getGroupCallAuth")).toHaveLength(1);
      expect(h.sends()[0]?.groupId).toBe(GROUP);
    } finally {
      await h.stop();
    }
  }, 40_000);
});

// Synthetic graph profiles for this suite; the account store and channel policy still apply.
vi.mock("../gateway/desktop-link/trust-graph.js", () => ({
  readSenderTrust: async ({ senderUuid }: { senderUuid: string }) =>
    [
      "99999999-9999-4999-8999-999999999999",
      "a1a1a1a1-0000-4000-8000-000000000001",
      "b2b2b2b2-0000-4000-8000-000000000002",
      "c3c3c3c3-0000-4000-8000-000000000003",
      "c4c4c4c4-0000-4000-8000-000000000004",
    ].includes(senderUuid)
      ? 2
      : 0,
}));
