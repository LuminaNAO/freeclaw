import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CallRecorder, StartCallRecorder } from "../call-notes/recorder.js";
import {
  createSignalCallNotes,
  formatCallDuration,
  formatCallSessionTurn,
  formatCallTranscriptPost,
  type CallNotesTranscription,
  type SignalCallNotesDeps,
} from "./call-notes.js";

const PEER = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const STRANGER = "11111111-2222-4333-8444-555555555555";
const OUT_DEVICE = "signal_output_1_42";

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "callnotes-"));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function fakeRecorder() {
  const started: Array<{ outputDeviceName: string; filePath: string }> = [];
  let running = 0;
  let stops = 0;
  const start: StartCallRecorder = async ({ outputDeviceName, filePath }) => {
    started.push({ outputDeviceName, filePath });
    fs.writeFileSync(filePath, "RIFF-fake-wav", { mode: 0o600, flag: "wx" });
    running += 1;
    let alive = true;
    let resolveExit!: (v: { code: number | null; signal: NodeJS.Signals | null }) => void;
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (r) => (resolveExit = r),
    );
    const recorder: CallRecorder = {
      exited,
      isRunning: () => alive,
      stop: async () => {
        if (alive) {
          alive = false;
          running -= 1;
          stops += 1;
          resolveExit({ code: 0, signal: "SIGTERM" });
        }
        return await exited;
      },
    };
    return recorder;
  };
  return { start, started, running: () => running, stops: () => stops };
}

function setup(overrides: Partial<SignalCallNotesDeps> & { listed?: () => unknown[] } = {}) {
  const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const posts: string[] = [];
  const files: Array<{ name: string; caption: string; body: string }> = [];
  const turns: string[] = [];
  const errors: string[] = [];
  const recorder = fakeRecorder();
  let clock = 1_700_000_000_000;
  const transcribe = vi.fn(
    async (): Promise<CallNotesTranscription> => ({
      text: "please move the budget meeting to thursday",
      outcome: "transcribed",
    }),
  );
  const notes = createSignalCallNotes({
    // Stand-in for the channel's dmPolicy/allowFrom and trust gate: only PEER may message the agent.
    checkPeer: async (peer) =>
      peer.uuid === PEER
        ? { allowed: true }
        : { allowed: false, reason: "dmPolicy=allowlist (not allowlisted)" },
    maxCallMs: 60 * 60_000,
    keepAudio: false,
    audioRoot: path.join(root, "call-notes"),
    userTimezone: "UTC",
    rpc: async (method, params) => {
      rpcCalls.push({ method, params });
      if (method === "listCalls") {
        return overrides.listed?.() ?? [];
      }
      if (method === "acceptCall") {
        return { callId: params.callId, state: "CONNECTING", outputDeviceName: OUT_DEVICE };
      }
      return {};
    },
    startRecorder: recorder.start,
    transcribe,
    postToChat: async (_peer, text) => {
      posts.push(text);
    },
    postFileToChat: async (_peer, file) => {
      files.push({
        name: file.name,
        caption: file.caption,
        body: fs.readFileSync(file.path, "utf8"),
      });
    },
    transcriptRoot: path.join(root, "call-transcripts"),
    handToSession: async (_peer, text) => {
      turns.push(text);
    },
    log: () => {},
    error: (m) => errors.push(m),
    now: () => clock,
    stuckCheckMs: 1,
    ...overrides,
  });
  return {
    notes,
    rpcCalls,
    posts,
    files,
    turns,
    errors,
    recorder,
    transcribe,
    advance: (ms: number) => (clock += ms),
    methods: () => rpcCalls.map((c) => c.method),
  };
}

function ring(callId: string, uuid = PEER, extra: Record<string, unknown> = {}) {
  return { callId, state: "RINGING_INCOMING", uuid, isOutgoing: false, ...extra };
}

const rawCallId = (call: { params: Record<string, unknown> }) =>
  JSON.stringify({ id: call.params.callId });

describe("call notes formatting", () => {
  it("formats m:ss", () => {
    expect(formatCallDuration(0)).toBe("0:00");
    expect(formatCallDuration(65_400)).toBe("1:05");
    expect(formatCallDuration(61 * 60_000)).toBe("61:00");
  });

  it("formats the chat post and the session turn", () => {
    expect(
      formatCallTranscriptPost({
        text: " hello there ",
        startedAt: new Date("2026-12-01T03:04:00Z"),
        durationMs: 75_000,
        timeZone: "UTC",
      }),
    ).toBe("Call transcript (2026-12-01 03:04 UTC, 1:15)");
    expect(
      formatCallTranscriptPost({ text: "  ", startedAt: new Date(0), durationMs: 9_000 }),
    ).toBe("Call transcript: no speech detected (0:09)");
    expect(formatCallSessionTurn("hi", 5_000)).toBe("[Signal voice call, 0:05] hi");
  });
});

describe("signal call notes", () => {
  it("allowed peer: accepts, records on CONNECTED, transcribes, posts, hands off, deletes the WAV", async () => {
    const t = setup();
    t.notes.onCallEvent(ring("9223372036854775807"));
    t.notes.onCallEvent({ callId: "9223372036854775807", state: "CONNECTING" });
    t.notes.onCallEvent({
      callId: "9223372036854775807",
      state: "CONNECTED",
      outputDeviceName: OUT_DEVICE,
    });
    await t.notes.idle();
    expect(t.recorder.started).toHaveLength(1);
    const wav = t.recorder.started[0]?.filePath ?? "";
    expect(wav).toBe(path.join(root, "call-notes", "9223372036854775807", "call.wav"));
    expect(t.recorder.started[0]?.outputDeviceName).toBe(OUT_DEVICE);
    expect(fs.statSync(path.dirname(wav)).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(root, "call-notes")).mode & 0o777).toBe(0o700);
    expect(fs.statSync(wav).mode & 0o777).toBe(0o600);

    t.advance(83_000);
    t.notes.onCallEvent({ callId: "9223372036854775807", state: "ENDED", reason: "remote_hangup" });
    await t.notes.idle();

    expect(t.methods()).toContain("acceptCall");
    const accept = t.rpcCalls.find((c) => c.method === "acceptCall");
    expect(accept && rawCallId(accept)).toBe('{"id":9223372036854775807}');
    expect(t.recorder.running()).toBe(0);
    expect(t.transcribe).toHaveBeenCalledWith({ filePath: wav, peer: { uuid: PEER } });
    expect(t.files).toHaveLength(1);
    expect(t.files[0]?.caption).toBe("Call notes (1:23): transcript attached.");
    expect(t.files[0]?.body).toContain("please move the budget meeting to thursday");
    expect(t.posts).toEqual([]);
    expect(t.turns).toEqual([
      "[Signal voice call, 1:23] please move the budget meeting to thursday",
    ]);
    expect(fs.existsSync(wav)).toBe(false);
    expect(fs.existsSync(path.dirname(wav))).toBe(false);
    expect(t.notes.activeCallId()).toBeUndefined();
    expect(t.methods()).not.toContain("startCall");
    expect(t.errors).toEqual([]);
  });

  it("keeps the WAV after a successful transcript when keepAudio is set", async () => {
    const t = setup({ keepAudio: true });
    t.notes.onCallEvent(ring("5"));
    t.notes.onCallEvent({ callId: "5", state: "CONNECTED" });
    t.notes.onCallEvent({ callId: "5", state: "ENDED" });
    await t.notes.idle();
    expect(fs.existsSync(t.recorder.started[0]?.filePath ?? "")).toBe(true);
    expect(t.files).toHaveLength(1);
  });

  it("a caller the dmPolicy refuses: rejected, never accepted, nothing recorded or posted", async () => {
    const t = setup();
    t.notes.onCallEvent(ring("7", STRANGER));
    t.notes.onCallEvent({ callId: "7", state: "CONNECTED", outputDeviceName: OUT_DEVICE });
    t.notes.onCallEvent({ callId: "7", state: "ENDED" });
    await t.notes.idle();
    expect(t.methods()).toEqual(["rejectCall"]);
    expect(t.recorder.started).toEqual([]);
    expect(t.posts).toEqual([]);
    expect(t.turns).toEqual([]);
  });

  it("rejects callers without a uuid, outgoing calls are never accepted", async () => {
    const t = setup();
    t.notes.onCallEvent({ callId: "8", state: "RINGING_INCOMING", number: "+15550002222" });
    t.notes.onCallEvent(ring("9", PEER, { isOutgoing: true }));
    await t.notes.idle();
    expect(t.methods()).toEqual(["rejectCall"]);
  });

  it("a dmPolicy that refuses everyone answers nobody", async () => {
    const t = setup({ checkPeer: async () => ({ allowed: false, reason: "dmPolicy=disabled" }) });
    t.notes.onCallEvent(ring("3"));
    await t.notes.idle();
    expect(t.methods()).toEqual(["rejectCall"]);
  });

  it("the trust gate (part of the policy check) can refuse a caller", async () => {
    const t = setup({
      checkPeer: async () => ({ allowed: false, reason: "denied by the trust gate (not_trusted)" }),
    });
    t.notes.onCallEvent(ring("3"));
    t.notes.onCallEvent(ring("4"));
    await t.notes.idle();
    expect(t.methods()).toEqual(["rejectCall", "rejectCall"]);
    expect(t.notes.activeCallId()).toBeUndefined();
  });

  it("a second call while busy is rejected as busy; the first continues", async () => {
    const t = setup();
    t.notes.onCallEvent(ring("1"));
    t.notes.onCallEvent({ callId: "1", state: "CONNECTED" });
    t.notes.onCallEvent(ring("2"));
    await t.notes.idle();
    expect(t.methods()).toEqual(["acceptCall", "rejectCall"]);
    expect(t.rpcCalls[1]?.params.callId).toEqual(expect.anything());
    expect(rawCallId(t.rpcCalls[1] as never)).toBe('{"id":2}');
    expect(t.notes.activeCallId()).toBe("1");
    // A repeated RINGING for the active call is not rejected.
    t.notes.onCallEvent(ring("1"));
    t.notes.onCallEvent({ callId: "2", state: "ENDED" });
    t.notes.onCallEvent({ callId: "1", state: "ENDED" });
    await t.notes.idle();
    expect(t.methods().filter((m) => m === "rejectCall")).toHaveLength(1);
    expect(t.files).toHaveLength(1);
  });

  it("maxMinutes: hangupCall, recorder stopped, transcript still posted", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const t = setup({ maxCallMs: 60_000 });
      t.notes.onCallEvent(ring("11"));
      t.notes.onCallEvent({ callId: "11", state: "CONNECTED" });
      await vi.advanceTimersByTimeAsync(0);
      expect(t.recorder.running()).toBe(1);
      t.advance(60_000);
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.advanceTimersByTimeAsync(10);
      await vi.runAllTimersAsync();
      await t.notes.idle();
      expect(t.methods()).toContain("hangupCall");
      expect(t.recorder.running()).toBe(0);
      expect(t.files[0]?.caption).toBe("Call notes (1:00): transcript attached.");
      // The ENDED that follows our hang-up does not post twice.
      t.notes.onCallEvent({ callId: "11", state: "ENDED", reason: "local_hangup" });
      await t.notes.idle();
      expect(t.files).toHaveLength(1);
      expect(t.turns).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("empty transcript posts the no-speech line and deletes the WAV", async () => {
    const t = setup({ transcribe: async () => ({ text: undefined, outcome: "empty" }) });
    t.notes.onCallEvent(ring("12"));
    t.notes.onCallEvent({ callId: "12", state: "CONNECTED" });
    await t.notes.idle();
    t.advance(4_000);
    t.notes.onCallEvent({ callId: "12", state: "ENDED" });
    await t.notes.idle();
    expect(t.files[0]?.caption).toBe("Call notes (0:04): transcript attached.");
    expect(t.files[0]?.body).toContain("no speech detected");
    expect(t.turns).toEqual(["[Signal voice call, 0:04] no speech detected"]);
    expect(fs.existsSync(t.recorder.started[0]?.filePath ?? "")).toBe(false);
  });

  it("transcription failure posts one failure line, keeps the WAV, no session turn", async () => {
    const t = setup({
      transcribe: async () => ({ text: undefined, outcome: "failed", reason: "whisper exited 6" }),
    });
    t.notes.onCallEvent(ring("13"));
    t.notes.onCallEvent({ callId: "13", state: "CONNECTED" });
    t.notes.onCallEvent({ callId: "13", state: "ENDED" });
    await t.notes.idle();
    expect(t.posts).toEqual([
      "Call notes failed: could not transcribe the call (whisper exited 6)",
    ]);
    expect(t.turns).toEqual([]);
    const wav = t.recorder.started[0]?.filePath ?? "";
    expect(fs.existsSync(wav)).toBe(true);
    expect(fs.statSync(wav).mode & 0o777).toBe(0o600);
  });

  it("a throwing transcriber is a failure too (WAV kept)", async () => {
    const t = setup({
      transcribe: async () => {
        throw new Error("boom");
      },
    });
    t.notes.onCallEvent(ring("14"));
    t.notes.onCallEvent({ callId: "14", state: "CONNECTED" });
    t.notes.onCallEvent({ callId: "14", state: "ENDED" });
    await t.notes.idle();
    expect(t.posts).toEqual(["Call notes failed: could not transcribe the call (boom)"]);
    expect(fs.existsSync(t.recorder.started[0]?.filePath ?? "")).toBe(true);
  });

  it("accept failure posts the failure line and ends the call", async () => {
    const t = setup({
      rpc: async (method) => {
        if (method === "acceptCall") {
          throw new Error("Signal RPC -1: no such call");
        }
        return method === "listCalls" ? [] : {};
      },
    });
    t.notes.onCallEvent(ring("15"));
    await t.notes.idle();
    expect(t.posts).toEqual([
      "Call notes failed: could not answer the call (Signal RPC -1: no such call)",
    ]);
    expect(t.notes.activeCallId()).toBeUndefined();
  });

  it("recorder failure posts the failure line and hangs up", async () => {
    const t = setup({
      startRecorder: async () => {
        throw new Error("recorder exited at start (code 1)");
      },
    });
    t.notes.onCallEvent(ring("16"));
    t.notes.onCallEvent({ callId: "16", state: "CONNECTED" });
    await t.notes.idle();
    expect(t.posts).toEqual([
      "Call notes failed: could not record the call (recorder exited at start (code 1))",
    ]);
    expect(t.methods()).toContain("hangupCall");
    t.notes.onCallEvent({ callId: "16", state: "ENDED" });
    await t.notes.idle();
    expect(t.posts).toHaveLength(1);
    expect(t.notes.activeCallId()).toBeUndefined();
  });

  it("a call that ends before connecting posts nothing and frees the line", async () => {
    const t = setup();
    t.notes.onCallEvent(ring("17"));
    t.notes.onCallEvent({ callId: "17", state: "ENDED", reason: "remote_hangup" });
    await t.notes.idle();
    expect(t.posts).toEqual([]);
    expect(t.recorder.started).toEqual([]);
    expect(t.notes.activeCallId()).toBeUndefined();
  });

  it("hang-up is absolute: a call still listed after ENDED is hung up and logged as stuck", async () => {
    const t = setup({ listed: () => [{ callId: 18, state: "CONNECTED" }] });
    t.notes.onCallEvent(ring("18"));
    t.notes.onCallEvent({ callId: "18", state: "CONNECTED" });
    t.notes.onCallEvent({ callId: "18", state: "ENDED" });
    await t.notes.idle();
    expect(t.methods().filter((m) => m === "hangupCall")).toHaveLength(1);
    expect(t.errors.some((e) => /still listed .* \(stuck\)/.test(e))).toBe(true);
  });

  it("a reconnect reconciles a call whose ENDED was missed", async () => {
    const t = setup();
    t.notes.onCallEvent(ring("19"));
    t.notes.onCallEvent({ callId: "19", state: "CONNECTED" });
    await t.notes.idle();
    t.notes.onSubscribed();
    await t.notes.idle();
    expect(t.recorder.running()).toBe(0);
    expect(t.files).toHaveLength(1);
  });

  it("stop() hangs up, stops the recorder, posts nothing, keeps the audio", async () => {
    const t = setup();
    t.notes.onCallEvent(ring("20"));
    t.notes.onCallEvent({ callId: "20", state: "CONNECTED" });
    await t.notes.idle();
    await t.notes.stop();
    await t.notes.idle();
    expect(t.methods()).toContain("hangupCall");
    expect(t.recorder.running()).toBe(0);
    expect(t.posts).toEqual([]);
    expect(fs.existsSync(t.recorder.started[0]?.filePath ?? "")).toBe(true);
    t.notes.onCallEvent(ring("21"));
    await t.notes.idle();
    expect(t.methods().at(-1)).toBe("rejectCall");
  });

  it("never calls startCall and never touches the input device", async () => {
    const t = setup();
    t.notes.onCallEvent(
      ring("22", PEER, { inputDeviceName: "signal_input_22", outputDeviceName: OUT_DEVICE }),
    );
    t.notes.onCallEvent({
      callId: "22",
      state: "CONNECTED",
      inputDeviceName: "signal_input_22",
      outputDeviceName: OUT_DEVICE,
    });
    t.notes.onCallEvent({ callId: "22", state: "ENDED" });
    await t.notes.idle();
    expect(t.methods()).not.toContain("startCall");
    expect(JSON.stringify(t.recorder.started)).not.toContain("signal_input");
    expect(JSON.stringify(t.rpcCalls)).not.toContain("signal_input");
  });
});
