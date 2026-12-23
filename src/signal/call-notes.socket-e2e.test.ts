import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// signal-call-notes §4: the real Signal monitor, socket client, call-notes manager, recorder
// process handling and transcribeAudioFile, against a fake signal-cli JSON-RPC socket daemon
// that plays a call event sequence and records every RPC it receives. The recorder is a fake
// command with parec's argv; the transcriber is a fake CLI audio model. No account, no network.

// Substitute only the audio boundary and model responses. The live turn state
// machine, ledger, hangup, monitor dispatch and socket delivery are real.
vi.mock("../call-notes/voice-worker.js", async () => {
  const { createVoiceSession } = await import("../call-notes/voice.js");
  return {
    recoveryDetector: () => ({ detect: async () => false, close: () => {} }),
    startVoiceWorker: ({ ops }: { ops: import("../call-notes/voice.js").VoiceOps }) => {
      const session = createVoiceSession(
        { speaker: () => PEER, frame: () => {}, stop: () => {}, settleMs: 0 },
        {
          ...ops,
          prepare: async () => true,
          catchUp: async () => {},
          transcribe: async (pcm) => pcm.toString(),
          synthesize: async () => Buffer.alloc(1920),
          answer: async ({ text, action }, say) => {
            if (text.includes("invoice")) {
              action?.("tool-uncertain");
              await new Promise((resolve) => setTimeout(resolve, 150));
              return;
            }
            if (text.includes("minutes")) {
              throw new Error("fixture failure");
            }
            say("NO_REPLY");
          },
        },
      );
      const turns = (async () => {
        for (const text of [
          "interactive mode on",
          "send invoice",
          "stop speaking",
          "cancel that",
          "write minutes",
          "which color was chosen?",
        ]) {
          session.turn(Buffer.from(text), Date.now(), Date.now() + 5);
          await new Promise((resolve) => setTimeout(resolve, 95));
        }
      })();
      return async () => {
        await turns;
        session.close();
        await session.drain();
      };
    },
  };
});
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
const PEER = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const STRANGER = "11111111-2222-4333-8444-555555555555";
const CALL_ID = "9223372036854775807";

// Scenario-driven fake daemon. FAKE_SCENARIO picks the call sequence played after
// subscribeCallEvents; every request line is logged verbatim so callIds stay exact.
const FAKE_SIGNAL_CLI = String.raw`#!/usr/bin/env node
const net = require("net");
const fs = require("fs");
const argv = process.argv.slice(2);
fs.writeFileSync(process.env.FAKE_ARGV_FILE, JSON.stringify({ argv, tunnelBin: process.env.SIGNAL_CALL_TUNNEL_BIN ?? null }));
const sockPath = argv[argv.indexOf("--socket") + 1];
const scenario = process.env.FAKE_SCENARIO;
const log = (line) => fs.appendFileSync(process.env.FAKE_LOG_FILE, line + "\n");
const PEER = "${PEER}";
const STRANGER = "${STRANGER}";
const CALL = "${CALL_ID}";
const listed = new Set();
// Like signal-cli, call events go to every connection that subscribed (RPCs such as
// acceptCall arrive on their own short-lived connections).
const subscribers = new Map();
// Raw so a 64-bit callId goes out as an exact JSON number, as signal-cli does.
const callEvent = (callId, body) => {
  for (const [conn, sub] of subscribers) {
    conn.write('{"jsonrpc":"2.0","method":"callEvent","params":{"subscription":' + sub +
      ',"result":{"callId":' + callId + "," + JSON.stringify(body).slice(1) + "}}\n");
  }
};
const server = net.createServer((c) => {
  let buf = "";
  const send = (o) => c.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\n");
  c.on("close", () => subscribers.delete(c));
  const later = (ms, fn) => setTimeout(fn, ms);
  c.on("data", (d) => {
    buf += d;
    let nl;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      log(line);
      const req = JSON.parse(line);
      const callIdText = (line.match(/"callId":(-?\d+)/) || [])[1];
      if (req.method === "subscribeReceive") {
        send({ result: 0, id: req.id });
      } else if (req.method === "subscribeCallEvents") {
        subscribers.set(c, 1);
        send({ result: 1, id: req.id });
        const out = { inputDeviceName: "signal_input_x", outputDeviceName: "signal_output_x" };
        if (scenario === "allowed" || scenario === "maxMinutes" || scenario === "empty" || scenario === "fail") {
          listed.add(CALL);
          later(20, () => callEvent(CALL, { state: "RINGING_INCOMING", uuid: PEER, number: "+15550002222", isOutgoing: false, ...out }));
        } else if (scenario === "stranger") {
          later(20, () => callEvent(77, { state: "RINGING_INCOMING", uuid: STRANGER, isOutgoing: false, ...out }));
        } else if (scenario === "busy") {
          listed.add(CALL);
          later(20, () => callEvent(CALL, { state: "RINGING_INCOMING", uuid: PEER, isOutgoing: false, ...out }));
          later(400, () => callEvent(88, { state: "RINGING_INCOMING", uuid: PEER, isOutgoing: false, ...out }));
          later(700, () => { listed.delete(CALL); callEvent(CALL, { state: "ENDED", reason: "remote_hangup", uuid: PEER, isOutgoing: false }); });
        }
      } else if (req.method === "acceptCall") {
        send({ result: { callId: 0, state: "CONNECTING", inputDeviceName: "signal_input_x", outputDeviceName: "signal_output_x" }, id: req.id });
        const id = callIdText;
        later(20, () => callEvent(id, { state: "CONNECTING", uuid: PEER, isOutgoing: false }));
        later(60, () => callEvent(id, { state: "CONNECTED", uuid: PEER, isOutgoing: false, inputDeviceName: "signal_input_x", outputDeviceName: "signal_output_x" }));
        if (scenario === "allowed" || scenario === "empty" || scenario === "fail") {
          later(900, () => { listed.delete(id); callEvent(id, { state: "ENDED", reason: "remote_hangup", uuid: PEER, isOutgoing: false }); });
        }
      } else if (req.method === "hangupCall") {
        send({ result: {}, id: req.id });
        listed.delete(callIdText);
        later(10, () => callEvent(callIdText, { state: "ENDED", reason: "local_hangup", uuid: PEER, isOutgoing: false }));
      } else if (req.method === "rejectCall") {
        send({ result: {}, id: req.id });
        later(10, () => callEvent(callIdText, { state: "ENDED", reason: "rejected", isOutgoing: false }));
      } else if (req.method === "listCalls") {
        send({ result: [...listed].map((id) => ({ callId: Number(id), state: "CONNECTED" })), id: req.id });
      } else if (req.method === "send") {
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

// Fake recorder with parec's interface: logs its argv, writes a WAV header + audio to stdout
// until SIGTERM. It never sees the input device.
const FAKE_RECORDER = String.raw`#!/usr/bin/env node
const fs = require("fs");
fs.appendFileSync(process.env.FAKE_RECORDER_LOG, JSON.stringify(process.argv.slice(2)) + "\n");
const header = Buffer.alloc(44);
header.write("RIFF", 0); header.writeUInt32LE(0x7fffffff, 4); header.write("WAVEfmt ", 8);
header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
header.writeUInt32LE(48000, 24); header.writeUInt32LE(96000, 28); header.writeUInt16LE(2, 32);
header.writeUInt16LE(16, 34); header.write("data", 36); header.writeUInt32LE(0x7fffffff, 40);
process.stdout.write(header);
const timer = setInterval(() => process.stdout.write(Buffer.alloc(9600, 1)), 50);
process.on("SIGTERM", () => {
  clearInterval(timer);
  fs.appendFileSync(process.env.FAKE_RECORDER_LOG, JSON.stringify(["stopped"]) + "\n");
  process.exit(0);
});
`;

// Fake STT CLI model for tools.media.audio: prints FAKE_STT_TEXT (or fails / prints nothing).
const FAKE_STT = String.raw`#!/usr/bin/env node
const fs = require("fs");
fs.appendFileSync(process.env.FAKE_STT_LOG, process.argv[2] + "\n");
if (process.env.FAKE_STT_MODE === "fail") { process.stderr.write("model crashed\n"); process.exit(6); }
if (process.env.FAKE_STT_MODE === "empty") { process.exit(0); }
process.stdout.write(process.env.FAKE_STT_TEXT + "\n");
`;

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) {
    fs.rmSync(r, { recursive: true, force: true });
  }
  vi.unstubAllEnvs();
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

type Harness = Awaited<ReturnType<typeof startHarness>>;

async function startHarness(params: {
  scenario: string;
  callNotes?: Record<string, unknown> | null;
  sttMode?: "ok" | "empty" | "fail";
  maxCallMs?: number;
  /** Channel settings over the defaults (dmPolicy "allowlist", allowFrom [PEER]). */
  signal?: Record<string, unknown>;
}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "callnotes-e2e-"));
  roots.push(root);
  fs.chmodSync(root, 0o700);
  const write = (name: string, body: string) => {
    const p = path.join(root, name);
    fs.writeFileSync(p, body, { mode: 0o755 });
    return p;
  };
  vi.stubEnv("XDG_DATA_HOME", root);
  const cli = write("signal-cli", FAKE_SIGNAL_CLI);
  const recorderBin = write("fake-parec", FAKE_RECORDER);
  const stt = write("fake-stt", FAKE_STT);
  const tunnelBin = path.join(root, "signal-call-tunnel");
  const files = {
    argv: path.join(root, "argv.json"),
    rpc: path.join(root, "rpc.log"),
    recorder: path.join(root, "recorder.log"),
    stt: path.join(root, "stt.log"),
  };
  for (const f of [files.rpc, files.recorder, files.stt]) {
    fs.writeFileSync(f, "");
  }
  Object.assign(process.env, {
    FAKE_ARGV_FILE: files.argv,
    FAKE_LOG_FILE: files.rpc,
    FAKE_SCENARIO: params.scenario,
    FAKE_RECORDER_LOG: files.recorder,
    FAKE_STT_LOG: files.stt,
    FAKE_STT_MODE: params.sttMode ?? "ok",
    FAKE_STT_TEXT: "please move the budget meeting to thursday",
  });
  const audioRoot = path.join(root, "state", "call-notes");
  if (params.signal?.accountUuid) {
    const { callVoiceDefaults } = await import("./call-voice-defaults.js");
    const { settings } = callVoiceDefaults({}, {});
    fs.mkdirSync(path.dirname(settings.python), { recursive: true });
    fs.symlinkSync(process.execPath, settings.python);
  }
  const callNotes =
    params.callNotes === null ? undefined : { enabled: true, tunnelBin, ...params.callNotes };
  config = {
    session: { store: path.join(root, "sessions.json") },
    messages: params.signal?.accountUuid
      ? { tts: { kokoro: { enabled: true, scriptPath: "/unused" } } }
      : {},
    tools: {
      media: { audio: { models: [{ type: "cli", command: stt, args: ["{{MediaPath}}"] }] } },
    },
    channels: {
      signal: {
        account: ACCOUNT,
        cliPath: cli,
        socketPath: path.join(root, "sockets", "default.sock"),
        dmPolicy: "allowlist",
        allowFrom: [`uuid:${PEER}`],
        startupTimeoutMs: 15_000,
        ...params.signal,
        ...(callNotes ? { callNotes } : {}),
      },
    },
  };
  replyMock.mockResolvedValue({ text: "noted, moving it" });
  const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() as never };
  const abort = new AbortController();
  const done = monitorSignalProvider({
    abortSignal: abort.signal,
    runtime: runtime as never,
    callNotesDeps: {
      audioRoot,
      startRecorder: createParecRecorder(recorderBin),
      stuckCheckMs: 50,
      ...(params.maxCallMs ? { maxCallMs: params.maxCallMs } : {}),
    },
  });
  const rawRpc = () => fs.readFileSync(files.rpc, "utf8").split("\n").filter(Boolean);
  const rpc = () =>
    rawRpc().map((l) => JSON.parse(l) as { method: string; params?: Record<string, unknown> });
  const methods = () => rpc().map((e) => e.method);
  const sends = () =>
    rpc()
      .filter((e) => e.method === "send")
      .map((e) => e.params as { message?: string; recipient?: string[] });
  const recorderRuns = () =>
    fs
      .readFileSync(files.recorder, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as string[])
      .filter((argv) => argv[0] !== "stopped");
  const recorderStops = () =>
    fs
      .readFileSync(files.recorder, "utf8")
      .split("\n")
      .filter((l) => l.includes("stopped")).length;
  const stop = async () => {
    abort.abort();
    await done;
    // Audit invariants for every scenario: never a call of our own, never the input device,
    // and every recorder started was stopped.
    expect(methods()).not.toContain("startCall");
    expect(JSON.stringify(recorderRuns())).not.toContain("signal_input");
    expect(recorderStops()).toBe(recorderRuns().length);
  };
  return {
    root,
    audioRoot,
    files,
    runtime,
    rawRpc,
    rpc,
    methods,
    sends,
    recorderRuns,
    recorderStops,
    stop,
    tunnelBin,
  };
}

const callWav = (h: Harness) => path.join(h.audioRoot, CALL_ID, "call.wav");

describe("signal call notes over a fake signal-cli socket daemon", () => {
  it("actually dispatches the interrupted, failed and silent turns once and delivers the outstanding answer", async () => {
    const h = await startHarness({
      scenario: "allowed",
      signal: { accountUuid: STRANGER },
    });
    try {
      replyMock.mockImplementationOnce(async ({ BodyForAgent: body }: { BodyForAgent: string }) => {
        if (
          body.includes('"reply":"interrupted","action":"tool-uncertain"') &&
          body.includes('"text":"cancel that"') &&
          body.includes('"text":"write minutes","reply":"failed"') &&
          body.includes('"text":"which color was chosen?","reply":"silent"')
        ) {
          return { text: "Violet. Invoice status unknown; no retry." };
        }
        return { text: "unexpected review" };
      });
      await waitFor(() => h.sends().length >= 2);
      expect(replyMock).toHaveBeenCalledTimes(1);
      expect(replyMock.mock.calls[0][1]).toMatchObject({
        queueBehindRunningTurn: true,
        disableTools: true,
      });
      expect(h.sends()[1]).toMatchObject({
        recipient: [PEER],
        message: "Violet. Invoice status unknown; no retry.",
      });
    } finally {
      await h.stop();
    }
  }, 30000);
  it("a caller the dmPolicy allows: subscribe, accept, record, transcribe, post, session turn, WAV deleted", async () => {
    const h = await startHarness({ scenario: "allowed" });
    try {
      await waitFor(() => replyMock.mock.calls.length > 0);
      await waitFor(() => h.sends().length >= 2);
      const methods = h.methods();
      expect(methods.indexOf("subscribeCallEvents")).toBeGreaterThan(
        methods.indexOf("subscribeReceive"),
      );
      const raw = h.rawRpc();
      expect(raw.find((l) => l.includes('"subscribeCallEvents"'))).toContain(
        `"account":"${ACCOUNT}"`,
      );
      // 64-bit call id goes back exactly.
      expect(raw.find((l) => l.includes('"acceptCall"'))).toContain(`"callId":${CALL_ID}`);
      expect(methods).not.toContain("rejectCall");
      // Recorder: fixed argv on the output device monitor only.
      expect(h.recorderRuns()).toEqual([
        [
          "--device=signal_output_x.monitor",
          "--rate=48000",
          "--channels=1",
          "--format=s16le",
          "--file-format=wav",
        ],
      ]);
      // Transcriber ran on the WAV in the state dir.
      expect(fs.readFileSync(h.files.stt, "utf8").trim()).toBe(callWav(h));
      const [post, reply] = h.sends() as Array<{
        recipient?: string[];
        message?: string;
        attachments?: string[];
      }>;
      expect(post?.recipient).toEqual([PEER]);
      // Operator 12 Dec 2026: the transcript is a file with a one-line caption, not a chat dump.
      expect(post?.message).toMatch(/^Call notes \(0:0\d\): transcript attached\.$/);
      expect(post?.attachments?.[0]).toMatch(/call-transcript-.*\.txt$/);
      // The session turn: same inbound path, the transcript as the body.
      const ctx = replyMock.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(ctx.BodyForAgent).toMatch(
        /^\[Signal call review:[\s\S]*please move the budget meeting to thursday/,
      );
      expect(ctx.ChatType).toBe("direct");
      expect(ctx.From).toBe(`signal:${PEER}`);
      expect(ctx.CommandAuthorized).toBe(false);
      const { visibleSignalTurns } = await import("./voice-context.js");
      const index = visibleSignalTurns(String(ctx.AccountId), ACCOUNT);
      const history = () =>
        index.read(String(ctx.SessionKey), `uuid:${PEER}`, path.join(h.root, "sessions.json"));
      await vi.waitFor(() => expect(history()).toHaveLength(1));
      expect(history()[0]).toContain("please move the budget meeting to thursday");
      expect(history()[0]).not.toMatch(
        /raw transcript of what was said|Signal voice call|Directory:|unrelated diagnostic/,
      );
      expect(reply?.message).toBe("noted, moving it");
      // Audio deleted after success.
      await waitFor(() => !fs.existsSync(path.join(h.audioRoot, CALL_ID)));
      expect(fs.statSync(h.audioRoot).mode & 0o777).toBe(0o700);
      // The daemon got the tunnel path.
      expect(JSON.parse(fs.readFileSync(h.files.argv, "utf8")).tunnelBin).toBe(h.tunnelBin);
      expect(methods).not.toContain("startCall");
    } finally {
      await h.stop();
    }
  }, 30_000);

  it("a caller the dmPolicy refuses: rejectCall, nothing recorded or posted", async () => {
    const h = await startHarness({ scenario: "stranger" });
    try {
      await waitFor(() => h.methods().includes("rejectCall"));
      await sleep(300);
      expect(h.rawRpc().find((l) => l.includes('"rejectCall"'))).toContain('"callId":77');
      expect(h.methods()).not.toContain("acceptCall");
      expect(h.recorderRuns()).toEqual([]);
      expect(h.sends()).toEqual([]);
      expect(fs.existsSync(h.audioRoot)).toBe(false);
      const logs = h.runtime.log.mock.calls.map((c) => String(c[0]));
      expect(
        logs.some((l) =>
          /declining call 77: caller may not message the agent \(dmPolicy=allowlist/.test(l),
        ),
      ).toBe(true);
    } finally {
      await h.stop();
    }
  }, 30_000);

  it("dmPolicy open answers any caller; dmPolicy pairing refuses an unpaired caller without a pairing reply", async () => {
    const open = await startHarness({
      scenario: "stranger",
      signal: { dmPolicy: "open", allowFrom: ["*"] },
    });
    try {
      await waitFor(() => open.methods().includes("acceptCall"));
      expect(open.methods()).not.toContain("rejectCall");
    } finally {
      await open.stop();
    }
    const pairing = await startHarness({
      scenario: "stranger",
      signal: { dmPolicy: "pairing", allowFrom: [] },
    });
    try {
      await waitFor(() => pairing.methods().includes("rejectCall"));
      await sleep(300);
      expect(pairing.methods()).not.toContain("acceptCall");
      expect(pairing.sends()).toEqual([]);
    } finally {
      await pairing.stop();
    }
  }, 40_000);

  it("an old config with callNotes.allowFrom and groups loads, logs one deprecation line, and the lists are ignored", async () => {
    // The old list names only the stranger: the dmPolicy still decides (the peer is answered, the
    // stranger is refused).
    const old = { allowFrom: [STRANGER], groups: ["Z3JvdXAtb2xkLTAwMDAwMDAwMDAwMDAwMDAwMDAwMDA="] };
    for (const [scenario, expected] of [
      ["allowed", "acceptCall"],
      ["stranger", "rejectCall"],
    ] as const) {
      const h = await startHarness({ scenario, callNotes: old });
      try {
        await waitFor(() => h.methods().includes(expected));
        const logs = h.runtime.log.mock.calls.map((c) => String(c[0]));
        const deprecations = logs.filter((l) => l.includes("deprecated and ignored"));
        expect(deprecations).toEqual([
          expect.stringMatching(
            /^signal call notes: callNotes\.allowFrom and callNotes\.groups are deprecated and ignored; /,
          ),
        ]);
        expect(h.methods()).not.toContain(expected === "acceptCall" ? "rejectCall" : "acceptCall");
        // No group tunnel in this config: group calls stay off.
        expect(logs.some((l) => l.includes("group calls off (no groupTunnelBin)"))).toBe(true);
      } finally {
        await h.stop();
      }
    }
  }, 40_000);

  it("callNotes disabled: no subscribeCallEvents at all, and no tunnel env for the daemon", async () => {
    for (const callNotes of [null, { enabled: false }]) {
      const h = await startHarness({ scenario: "allowed", callNotes });
      try {
        await waitFor(() => h.methods().includes("subscribeReceive"));
        await sleep(300);
        expect(h.methods()).not.toContain("subscribeCallEvents");
        expect(h.methods()).not.toContain("acceptCall");
        expect(JSON.parse(fs.readFileSync(h.files.argv, "utf8")).tunnelBin).toBeNull();
      } finally {
        await h.stop();
      }
    }
  }, 30_000);

  it("a second call while busy is rejected as busy", async () => {
    const h = await startHarness({ scenario: "busy" });
    try {
      await waitFor(() => h.sends().length >= 1);
      const raw = h.rawRpc();
      expect(raw.filter((l) => l.includes('"acceptCall"'))).toHaveLength(1);
      expect(raw.find((l) => l.includes('"rejectCall"'))).toContain('"callId":88');
      expect(h.recorderRuns()).toHaveLength(1);
      expect(h.sends()[0]?.message).toMatch(/^Call notes \(/);
    } finally {
      await h.stop();
    }
  }, 30_000);

  it("maxMinutes reached: hangupCall sent, recorder stopped, transcript still posted", async () => {
    const h = await startHarness({ scenario: "maxMinutes", maxCallMs: 600 });
    try {
      await waitFor(() => h.sends().length >= 1);
      expect(h.rawRpc().find((l) => l.includes('"hangupCall"'))).toContain(`"callId":${CALL_ID}`);
      expect(h.recorderStops()).toBe(1);
      expect(h.sends()[0]?.message).toMatch(/^Call notes \([^)]*\): transcript attached\.$/);
      await waitFor(() => replyMock.mock.calls.length > 0);
      expect(h.runtime.error).not.toHaveBeenCalledWith(expect.stringContaining("stuck"));
    } finally {
      await h.stop();
    }
  }, 30_000);

  it("empty transcript: the no speech detected line", async () => {
    const h = await startHarness({ scenario: "empty", sttMode: "empty" });
    try {
      await waitFor(() => replyMock.mock.calls.length > 0);
      await waitFor(() => h.sends().length >= 1);
      expect(h.sends()[0]?.message).toMatch(/^Call notes \(0:0\d\): transcript attached\.$/);
      // WAV cleanup does not join the asynchronous session review. Wait for
      // this call's review before resetting the shared mock for the failure case.
      await waitFor(() => replyMock.mock.calls.length > 0);
      expect(replyMock).toHaveBeenCalledTimes(1);
      expect(replyMock.mock.calls[0][0].BodyForAgent).toContain("no speech detected");
      await waitFor(() => !fs.existsSync(path.join(h.audioRoot, CALL_ID)));
    } finally {
      await h.stop();
    }
  }, 30_000);

  it("transcription failure: one failure line, WAV kept 0600, no session turn", async () => {
    const h = await startHarness({ scenario: "fail", sttMode: "fail" });
    try {
      await waitFor(() => h.sends().length >= 1);
      await sleep(200);
      expect(h.sends()).toHaveLength(1);
      expect(h.sends()[0]?.message).toMatch(/^Call notes failed: could not transcribe the call \(/);
      expect(replyMock).not.toHaveBeenCalled();
      expect(fs.statSync(callWav(h)).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.dirname(callWav(h))).mode & 0o777).toBe(0o700);
      expect(fs.statSync(callWav(h)).size).toBeGreaterThan(44);
    } finally {
      await h.stop();
    }
  }, 30_000);
});

// Synthetic graph profiles for this suite; the account store and channel policy still apply.
vi.mock("../gateway/desktop-link/trust-graph.js", () => ({
  readSenderTrust: async ({ senderUuid }: { senderUuid: string }) =>
    ["11111111-2222-4333-8444-555555555555", "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"].includes(
      senderUuid,
    )
      ? 2
      : 0,
}));
