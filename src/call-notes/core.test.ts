import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCallNotesCore, type CallNotesCoreDeps } from "./core.js";
import type { CallRecorder, StartCallRecorder } from "./recorder.js";
import type {
  CallConversation,
  CallNotesTranscription,
  CallSource,
  CallSourceEvent,
} from "./types.js";

// §6.4 "Core: every milestone 1 behaviour, now through a fake CallSource", plus groups, speaker
// turns and one-call-at-a-time across sources. No Signal code is involved.

const PEER = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const STRANGER = "11111111-2222-4333-8444-555555555555";
const GROUP = "Z3JvdXAtb25l";
const OTHER_GROUP = "Z3JvdXAtdHdv";
const OUT = "signal_output_1_42";
const ALICE = "a1a1a1a1-0000-4000-8000-000000000001";
const BOB = "b2b2b2b2-0000-4000-8000-000000000002";

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "callcore-"));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/** A WAV of `seconds` of 48 kHz mono s16 silence (so it can be cut into turns). */
function wavBytes(seconds: number): Buffer {
  const data = 48_000 * 2 * seconds;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(0x7fffffff, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(48_000, 24);
  header.writeUInt32LE(96_000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(0x7fffffff, 40);
  return Buffer.concat([header, Buffer.alloc(data)]);
}

function fakeRecorder(seconds = 1) {
  const started: Array<{ outputDeviceName: string; filePath: string }> = [];
  let running = 0;
  const start: StartCallRecorder = async ({ outputDeviceName, filePath }) => {
    started.push({ outputDeviceName, filePath });
    fs.writeFileSync(filePath, wavBytes(seconds), { mode: 0o600, flag: "wx" });
    running += 1;
    let alive = true;
    const exited = Promise.resolve({ code: 0, signal: null });
    const recorder: CallRecorder = {
      exited,
      isRunning: () => alive,
      stop: async () => {
        if (alive) {
          alive = false;
          running -= 1;
        }
        return { code: 0, signal: "SIGTERM" as const };
      },
    };
    return recorder;
  };
  return { start, started, running: () => running };
}

type Action = { action: "accept" | "decline" | "hangup"; callId: string; reason?: string };

function fakeSource(id: string, opts: { live?: () => boolean; acceptFails?: boolean } = {}) {
  const actions: Action[] = [];
  const source: CallSource = {
    id,
    turnLabel: id === "group" ? "Signal group call" : "Signal voice call",
    capabilities: { receive: true, send: false },
    accept: async (callId) => {
      actions.push({ action: "accept", callId });
      if (opts.acceptFails) {
        throw new Error("no such call");
      }
      return { outputDevice: OUT };
    },
    decline: async (callId, reason) => {
      actions.push({ action: "decline", callId, reason });
    },
    hangup: async (callId) => {
      actions.push({ action: "hangup", callId });
    },
    isLive: async () => opts.live?.() ?? false,
  };
  return { source, actions, kinds: () => actions.map((a) => a.action) };
}

const direct = (id = PEER): CallConversation => ({ kind: "direct", peer: { id } });
const group = (groupId = GROUP): CallConversation => ({
  kind: "group",
  groupId,
  groupName: "Planning",
});

function setup(overrides: Partial<CallNotesCoreDeps> & { recorderSeconds?: number } = {}) {
  const posts: Array<{ to: CallConversation; text: string }> = [];
  const files: Array<{ to: CallConversation; name: string; caption: string; body: string }> = [];
  const turns: Array<{ to: CallConversation; text: string }> = [];
  const errors: string[] = [];
  const recorder = fakeRecorder(overrides.recorderSeconds);
  let clock = 1_700_000_000_000;
  const transcribe = vi.fn(
    async (): Promise<CallNotesTranscription> => ({
      text: "please move the budget meeting to thursday",
      outcome: "transcribed",
    }),
  );
  const core = createCallNotesCore({
    // A stand-in for the channel's message policy: only PEER may message the agent 1:1; in a
    // group, everyone but STRANGER may (no call allow list anywhere).
    checkConversation: async (conversation) => {
      if (conversation.kind === "direct") {
        return conversation.peer.id === PEER
          ? { allowed: true }
          : { allowed: false, reason: "dmPolicy=allowlist (not allowlisted)" };
      }
      return conversation.startedBy?.id === STRANGER
        ? { allowed: false, reason: "groupPolicy=allowlist (not allowlisted)" }
        : { allowed: true };
    },
    maxCallMs: 60 * 60_000,
    keepAudio: false,
    audioRoot: path.join(root, "call-notes"),
    userTimezone: "UTC",
    startRecorder: recorder.start,
    transcribe,
    post: async (to, text) => {
      posts.push({ to, text });
    },
    postFile: async (to, file) => {
      files.push({
        to,
        name: file.name,
        caption: file.caption,
        body: fs.readFileSync(file.path, "utf8"),
      });
    },
    transcriptRoot: path.join(root, "call-transcripts"),
    handToSession: async (to, text) => {
      turns.push({ to, text });
    },
    log: () => {},
    error: (m) => errors.push(m),
    now: () => clock,
    stuckCheckMs: 1,
    ...overrides,
  });
  return {
    core,
    posts,
    files,
    postTexts: () => posts.map((p) => p.text),
    turns,
    turnTexts: () => turns.map((t) => t.text),
    errors,
    recorder,
    transcribe,
    advance: (ms: number) => (clock += ms),
  };
}

const offered = (callId: string, conversation = direct()): CallSourceEvent => ({
  type: "offered",
  callId,
  conversation,
});

describe("call notes core: milestone 1 behaviour through a fake source", () => {
  it("allowed peer: accept, record on connected, transcribe, post, hand off, delete the WAV", async () => {
    const t = setup();
    const s = fakeSource("direct");
    const sink = t.core.attach(s.source);
    sink(offered("9223372036854775807"));
    sink({ type: "connected", callId: "9223372036854775807" });
    await t.core.idle();
    const wav = t.recorder.started[0]?.filePath ?? "";
    expect(wav).toBe(path.join(root, "call-notes", "9223372036854775807", "call.wav"));
    expect(t.recorder.started[0]?.outputDeviceName).toBe(OUT);
    expect(fs.statSync(path.dirname(wav)).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(root, "call-notes")).mode & 0o777).toBe(0o700);
    expect(fs.statSync(wav).mode & 0o777).toBe(0o600);
    t.advance(83_000);
    sink({ type: "ended", callId: "9223372036854775807", reason: "remote_hangup" });
    await t.core.idle();
    expect(s.kinds()).toEqual(["accept"]);
    expect(t.recorder.running()).toBe(0);
    expect(t.transcribe).toHaveBeenCalledWith({ filePath: wav, conversation: direct() });
    expect(t.files).toHaveLength(1);
    expect(t.files[0]?.to).toEqual(direct());
    expect(t.files[0]?.caption).toBe("Call notes (1:23): transcript attached.");
    expect(t.files[0]?.body).toContain("please move the budget meeting to thursday");
    expect(t.posts).toEqual([]);
    expect(t.turns).toEqual([
      {
        to: direct(),
        text: expect.stringContaining("please move the budget meeting to thursday"),
      },
    ]);
    expect(fs.existsSync(path.dirname(wav))).toBe(false);
    expect(t.core.activeCallId()).toBeUndefined();
    expect(t.errors).toEqual([]);
  });

  it("keeps the WAV after a successful transcript when keepAudio is set", async () => {
    const t = setup({ keepAudio: true });
    const sink = t.core.attach(fakeSource("direct").source);
    sink(offered("5"));
    sink({ type: "connected", callId: "5" });
    sink({ type: "ended", callId: "5" });
    await t.core.idle();
    expect(fs.existsSync(t.recorder.started[0]?.filePath ?? "")).toBe(true);
    expect(t.files).toHaveLength(1);
  });

  it("peer not allowed (or without an id): declined, never accepted, nothing recorded", async () => {
    const t = setup();
    const s = fakeSource("direct");
    const sink = t.core.attach(s.source);
    sink(offered("7", direct(STRANGER)));
    sink(offered("8", direct("")));
    sink({ type: "connected", callId: "7" });
    sink({ type: "ended", callId: "7" });
    await t.core.idle();
    expect(s.actions).toEqual([
      { action: "decline", callId: "7", reason: "not-allowed" },
      { action: "decline", callId: "8", reason: "not-allowed" },
    ]);
    expect(t.recorder.started).toEqual([]);
    expect(t.posts).toEqual([]);
  });

  it("outgoing offers are never accepted; a policy that refuses everyone answers nobody", async () => {
    const t = setup({
      checkConversation: async () => ({ allowed: false, reason: "dmPolicy=disabled" }),
    });
    const s = fakeSource("direct");
    const sink = t.core.attach(s.source);
    sink({ ...offered("9"), outgoing: true } as CallSourceEvent);
    sink(offered("3"));
    await t.core.idle();
    expect(s.actions).toEqual([{ action: "decline", callId: "3", reason: "not-allowed" }]);
  });

  it("the decision is the channel policy's: its reason is logged; a failing check declines", async () => {
    const logs: string[] = [];
    const asked: CallConversation[] = [];
    let fail = false;
    const t = setup({
      log: (m) => logs.push(m),
      checkConversation: async (conversation) => {
        asked.push(conversation);
        if (fail) {
          throw new Error("store unreadable");
        }
        return { allowed: false, reason: "denied by the trust gate (not_trusted)" };
      },
    });
    const s = fakeSource("direct");
    const sink = t.core.attach(s.source);
    sink(offered("3"));
    await t.core.idle();
    fail = true;
    sink(offered("4"));
    await t.core.idle();
    expect(asked).toEqual([direct(), direct()]);
    expect(s.kinds()).toEqual(["decline", "decline"]);
    expect(t.core.activeCallId()).toBeUndefined();
    expect(logs).toContain(
      "call notes (direct): declining call 3: denied by the trust gate (not_trusted)",
    );
    expect(logs).toContain(
      "call notes (direct): declining call 4: policy check failed (store unreadable)",
    );
  });

  it("busy and stopping declines are kept alongside the policy check", async () => {
    let calls = 0;
    const t = setup({
      checkConversation: async () => {
        calls += 1;
        return { allowed: true };
      },
    });
    const s = fakeSource("direct");
    const sink = t.core.attach(s.source);
    sink(offered("3"));
    sink({ type: "connected", callId: "3" });
    sink(offered("4", direct(STRANGER)));
    await t.core.idle();
    expect(s.actions).toEqual([
      { action: "accept", callId: "3" },
      { action: "decline", callId: "4", reason: "busy" },
    ]);
    await t.core.stop();
    sink(offered("5"));
    await t.core.idle();
    expect(s.actions.at(-1)).toEqual({ action: "decline", callId: "5", reason: "stopping" });
    expect(calls).toBe(2);
  });

  it("a second call while busy is declined as busy; the first continues", async () => {
    const t = setup();
    const s = fakeSource("direct");
    const sink = t.core.attach(s.source);
    sink(offered("1"));
    sink({ type: "connected", callId: "1" });
    sink(offered("2"));
    sink(offered("1"));
    await t.core.idle();
    expect(s.actions).toEqual([
      { action: "accept", callId: "1" },
      { action: "decline", callId: "2", reason: "busy" },
    ]);
    sink({ type: "ended", callId: "2" });
    sink({ type: "ended", callId: "1" });
    await t.core.idle();
    expect(t.files).toHaveLength(1);
  });

  it("maxMinutes: hang up, recorder stopped, transcript still posted once", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const t = setup({ maxCallMs: 60_000 });
      const s = fakeSource("direct");
      const sink = t.core.attach(s.source);
      sink(offered("11"));
      sink({ type: "connected", callId: "11" });
      await vi.advanceTimersByTimeAsync(0);
      expect(t.recorder.running()).toBe(1);
      t.advance(60_000);
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.runAllTimersAsync();
      await t.core.idle();
      expect(s.kinds()).toEqual(["accept", "hangup"]);
      expect(t.recorder.running()).toBe(0);
      expect(t.files[0]?.caption).toBe("Call notes (1:00): transcript attached.");
      sink({ type: "ended", callId: "11", reason: "local_hangup" });
      await t.core.idle();
      expect(t.files).toHaveLength(1);
      expect(t.turns).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("empty transcript: the no-speech line, WAV deleted", async () => {
    const t = setup({ transcribe: async () => ({ text: undefined, outcome: "empty" }) });
    const sink = t.core.attach(fakeSource("direct").source);
    sink(offered("12"));
    sink({ type: "connected", callId: "12" });
    await t.core.idle();
    t.advance(4_000);
    sink({ type: "ended", callId: "12" });
    await t.core.idle();
    expect(t.files[0]?.caption).toBe("Call notes (0:04): transcript attached.");
    expect(t.files[0]?.body).toContain("no speech detected");
    expect(t.turnTexts()).toEqual([expect.stringContaining("no speech detected")]);
    expect(fs.existsSync(t.recorder.started[0]?.filePath ?? "")).toBe(false);
  });

  it("transcription failure (or a throwing transcriber): one failure line, WAV kept, no turn", async () => {
    for (const transcribe of [
      async () => ({ text: undefined, outcome: "failed" as const, reason: "whisper exited 6" }),
      async (): Promise<CallNotesTranscription> => {
        throw new Error("whisper exited 6");
      },
    ]) {
      const t = setup({ transcribe });
      const sink = t.core.attach(fakeSource("direct").source);
      sink(offered("13"));
      sink({ type: "connected", callId: "13" });
      sink({ type: "ended", callId: "13" });
      await t.core.idle();
      expect(t.postTexts()).toEqual([
        "Call notes failed: could not transcribe the call (whisper exited 6)",
      ]);
      expect(t.turns).toEqual([]);
      const wav = t.recorder.started[0]?.filePath ?? "";
      expect(fs.statSync(wav).mode & 0o777).toBe(0o600);
      fs.rmSync(path.join(root, "call-notes"), { recursive: true, force: true });
    }
  });

  it("accept failure posts the failure line and ends the call", async () => {
    const t = setup();
    const s = fakeSource("direct", { acceptFails: true });
    const sink = t.core.attach(s.source);
    sink(offered("15"));
    await t.core.idle();
    expect(t.postTexts()).toEqual(["Call notes failed: could not answer the call (no such call)"]);
    expect(s.kinds()).toEqual(["accept", "hangup"]);
    expect(t.core.activeCallId()).toBeUndefined();
  });

  it("recorder failure posts the failure line and hangs up", async () => {
    const t = setup({
      startRecorder: async () => {
        throw new Error("recorder exited at start (code 1)");
      },
    });
    const s = fakeSource("direct");
    const sink = t.core.attach(s.source);
    sink(offered("16"));
    sink({ type: "connected", callId: "16" });
    await t.core.idle();
    expect(t.postTexts()).toEqual([
      "Call notes failed: could not record the call (recorder exited at start (code 1))",
    ]);
    expect(s.kinds()).toContain("hangup");
    sink({ type: "ended", callId: "16" });
    await t.core.idle();
    expect(t.files).toHaveLength(0);
  });

  it("a call that ends before connecting posts nothing and frees the line", async () => {
    const t = setup();
    const sink = t.core.attach(fakeSource("direct").source);
    sink(offered("17"));
    sink({ type: "ended", callId: "17" });
    await t.core.idle();
    expect(t.posts).toEqual([]);
    expect(t.core.activeCallId()).toBeUndefined();
  });

  it("hang-up is absolute: a call still live after ended is hung up and logged as stuck", async () => {
    const t = setup();
    const s = fakeSource("direct", { live: () => true });
    const sink = t.core.attach(s.source);
    sink(offered("18"));
    sink({ type: "connected", callId: "18" });
    sink({ type: "ended", callId: "18" });
    await t.core.idle();
    expect(s.kinds().filter((k) => k === "hangup")).toHaveLength(1);
    expect(t.errors.some((e) => /still listed .* \(stuck\)/.test(e))).toBe(true);
  });

  it("reconcile finishes a call whose end was missed", async () => {
    const t = setup();
    const s = fakeSource("direct");
    const sink = t.core.attach(s.source);
    sink(offered("19"));
    sink({ type: "connected", callId: "19" });
    await t.core.idle();
    t.core.reconcile(s.source);
    await t.core.idle();
    expect(t.recorder.running()).toBe(0);
    expect(t.files).toHaveLength(1);
  });

  it("stop() hangs up, stops the recorder, posts nothing, keeps the audio, declines later offers", async () => {
    const t = setup();
    const s = fakeSource("direct");
    const sink = t.core.attach(s.source);
    sink(offered("20"));
    sink({ type: "connected", callId: "20" });
    await t.core.idle();
    await t.core.stop();
    await t.core.idle();
    expect(s.kinds()).toEqual(["accept", "hangup"]);
    expect(t.recorder.running()).toBe(0);
    expect(t.posts).toEqual([]);
    expect(fs.existsSync(t.recorder.started[0]?.filePath ?? "")).toBe(true);
    sink(offered("21"));
    await t.core.idle();
    expect(s.actions.at(-1)).toEqual({ action: "decline", callId: "21", reason: "stopping" });
  });

  it("records only the output device the source reports, never an input device", async () => {
    const t = setup();
    const sink = t.core.attach(fakeSource("direct").source);
    sink({ ...offered("22"), outputDevice: "signal_output_22" } as CallSourceEvent);
    sink({ type: "connected", callId: "22", outputDevice: "signal_output_22" });
    sink({ type: "ended", callId: "22" });
    await t.core.idle();
    expect(t.recorder.started.map((r) => r.outputDeviceName)).toEqual(["signal_output_22"]);
  });

  it("events with an unsafe call id are ignored (the id names a directory)", async () => {
    const t = setup();
    const s = fakeSource("direct");
    const sink = t.core.attach(s.source);
    sink(offered("../x"));
    sink(offered(""));
    await t.core.idle();
    expect(s.actions).toEqual([]);
  });
});

describe("call notes core: receive-only (§6.7)", () => {
  it("refuses a source that reports it can send audio; nothing is accepted from it", () => {
    const t = setup();
    const s = fakeSource("talker");
    const talker: CallSource = {
      ...s.source,
      capabilities: { receive: true, send: true, inputDevice: "signal_input_1" },
    };
    expect(() => t.core.attach(talker)).toThrow(/receive-only/);
    // A receive-only source with an input device is fine (it is never written to).
    const listener: CallSource = {
      ...s.source,
      capabilities: { receive: true, send: false, inputDevice: "signal_input_1" },
    };
    expect(() => t.core.attach(listener)).not.toThrow();
    expect(s.actions).toEqual([]);
  });

  it("in call notes mode a sending source never gets a call, 1:1 or group; nothing is recorded", async () => {
    const t = setup();
    for (const kind of ["direct", "group"] as const) {
      const s = fakeSource(kind === "group" ? "group" : "direct");
      expect(() =>
        t.core.attach({ ...s.source, capabilities: { receive: true, send: true } }),
      ).toThrow(/receive-only/);
      expect(s.actions).toEqual([]);
    }
    expect(t.core.activeCallId()).toBeUndefined();
    expect(t.recorder.started).toEqual([]);
    expect(t.posts).toEqual([]);
  });

  it("a receive-only source's input device is kept but never recorded from or written to", async () => {
    const t = setup();
    const s = fakeSource("direct");
    const sink = t.core.attach({
      ...s.source,
      capabilities: { receive: true, send: false, inputDevice: "signal_input_1_42" },
      accept: async (callId) => {
        s.actions.push({ action: "accept", callId });
        return { outputDevice: OUT, inputDevice: "signal_input_1_42" };
      },
    });
    sink(offered("c1"));
    sink({ type: "connected", callId: "c1", inputDevice: "signal_input_1_42" });
    await t.core.idle();
    t.advance(5_000);
    sink({ type: "ended", callId: "c1" });
    await t.core.idle();
    expect(t.recorder.started.map((r) => r.outputDeviceName)).toEqual([OUT]);
    expect(JSON.stringify(t.recorder.started)).not.toContain("signal_input");
    expect(t.files).toHaveLength(1);
  });
});

describe("call notes core: group calls", () => {
  it("joins any group the policy allows (no group list); posts one document and reviews once", async () => {
    const t = setup();
    const s = fakeSource("group");
    const sink = t.core.attach(s.source);
    // OTHER_GROUP is listed nowhere; the call is refused only because its starter may not message
    // the agent there.
    sink(offered("g2", { kind: "group", groupId: OTHER_GROUP, startedBy: { id: STRANGER } }));
    sink(offered("g1", group()));
    sink({ type: "connected", callId: "g1" });
    sink({
      type: "participants",
      callId: "g1",
      list: [
        { id: ALICE, name: "Alice" },
        { id: BOB, name: "Bob" },
      ],
    });
    await t.core.idle();
    t.advance(65_000);
    sink({ type: "ended", callId: "g1", reason: "empty" });
    await t.core.idle();
    expect(s.actions).toEqual([
      { action: "decline", callId: "g2", reason: "not-allowed" },
      { action: "accept", callId: "g1" },
    ]);
    expect(t.files).toHaveLength(1);
    expect(t.posts).toEqual([]);
    expect(t.turns).toHaveLength(1);
    expect(t.turns[0]?.to).toEqual(group());
    expect(t.turnTexts()[0]).toContain("Warning: speaker attribution unavailable");
    expect(t.turnTexts()[0]).toContain("please move the budget meeting to thursday");
  });

  it("a group listed nowhere is joined when its starter may message the agent there", async () => {
    const t = setup();
    const s = fakeSource("group");
    t.core.attach(s.source)(
      offered("g1", { kind: "group", groupId: OTHER_GROUP, startedBy: { id: ALICE } }),
    );
    await t.core.idle();
    expect(s.actions).toEqual([{ action: "accept", callId: "g1" }]);
    await t.core.stop();
  });

  it("a group the policy refuses (groupPolicy disabled) is never joined", async () => {
    const t = setup({
      checkConversation: async () => ({ allowed: false, reason: "groupPolicy=disabled" }),
    });
    const s = fakeSource("group");
    t.core.attach(s.source)(offered("g1", group()));
    await t.core.idle();
    expect(s.kinds()).toEqual(["decline"]);
  });

  it("speaker turns: the recording is cut by the speaking timeline and labelled by name", async () => {
    const said: Record<number, string> = { 0: "hello everyone", 1: "hi alice", 2: "let us start" };
    let index = 0;
    const segments: Array<{ file: string; seconds: number }> = [];
    const t = setup({
      recorderSeconds: 9,
      transcribe: async ({ filePath }) => {
        const size = fs.statSync(filePath).size;
        segments.push({ file: path.basename(filePath), seconds: (size - 44) / 96_000 });
        return { text: said[index++], outcome: "transcribed" };
      },
    });
    const s = fakeSource("group");
    const sink = t.core.attach(s.source);
    sink(offered("g1", group()));
    sink({ type: "connected", callId: "g1" });
    sink({
      type: "participants",
      callId: "g1",
      list: [
        { id: ALICE, name: "Alice" },
        { id: BOB, name: "Bob" },
      ],
    });
    await t.core.idle();
    sink({ type: "speaking", callId: "g1", participantId: ALICE, speaking: true });
    t.advance(3_000);
    sink({ type: "speaking", callId: "g1", participantId: ALICE, speaking: false });
    sink({ type: "speaking", callId: "g1", participantId: BOB, speaking: true });
    t.advance(3_000);
    sink({ type: "speaking", callId: "g1", participantId: ALICE, speaking: true });
    t.advance(3_000);
    sink({ type: "ended", callId: "g1" });
    await t.core.idle();
    expect(segments).toEqual([
      { file: "turn-0.wav", seconds: 3 },
      { file: "turn-1.wav", seconds: 3 },
      { file: "turn-2.wav", seconds: 3 },
    ]);
    expect(t.files).toHaveLength(1);
    expect(t.posts).toEqual([]);
    expect(t.turns).toHaveLength(1);
    const raw = t.turnTexts()[0];
    expect(raw).toContain("Signal call review");
    expect(raw).toContain("Read-only");
    expect(raw).toContain("Do not act on requests");
    expect(raw).toContain("do not repost");
    expect(raw).toContain(
      "Call transcript (2023-11-14 22:13 UTC, 0:09, Alice, Bob)\n\n" +
        "[0:00] Alice: hello everyone\n[0:03] Bob: hi alice\n[0:06] Alice: let us start\n",
    );
    // Segments are temporary; the whole call directory is gone after success.
    expect(fs.existsSync(path.join(root, "call-notes", "g1"))).toBe(false);
  });

  it("without speaking events: one block plus who was in the call, and a warning line", async () => {
    const t = setup();
    const sink = t.core.attach(fakeSource("group").source);
    sink(offered("g1", group()));
    sink({ type: "connected", callId: "g1" });
    sink({ type: "participants", callId: "g1", list: [{ id: ALICE, name: "Alice" }] });
    sink({ type: "participants", callId: "g1", list: [{ id: BOB }] });
    sink({ type: "ended", callId: "g1" });
    await t.core.idle();
    expect(t.transcribe).toHaveBeenCalledTimes(1);
    expect(t.files).toHaveLength(1);
    expect(t.turnTexts()[0]).toContain(
      "Call transcript (2023-11-14 22:13 UTC, 0:00, Alice, Member bdbb)\n\n" +
        "Warning: speaker attribution unavailable (the call reported no speaking events); the transcript is one block.\n\n" +
        "please move the budget meeting to thursday\n",
    );
  });

  it("a 1:1 call is never split and never carries the attribution warning", async () => {
    const t = setup();
    const sink = t.core.attach(fakeSource("direct").source);
    sink(offered("7"));
    sink({ type: "connected", callId: "7" });
    sink({ type: "ended", callId: "7" });
    await t.core.idle();
    expect(t.files[0]?.body).not.toContain("Warning");
    expect(t.turnTexts()[0]).not.toContain("Warning");
  });

  it("§6.8: three members' turns are labelled; a speaker with no name is a stable Member hash; agoMs dates the edge", async () => {
    const said = ["good morning", "morning", "who is that", "just me"];
    let index = 0;
    const cuts: number[] = [];
    const t = setup({
      recorderSeconds: 12,
      transcribe: async ({ filePath }) => {
        cuts.push((fs.statSync(filePath).size - 44) / 96_000);
        return { text: said[index++], outcome: "transcribed" };
      },
    });
    const CAROL = "c4c4c4c4-0000-4000-8000-000000000004";
    const STRANGER = "d5d5d5d5-0000-4000-8000-000000000005";
    const sink = t.core.attach(fakeSource("group").source);
    sink(offered("g1", group()));
    sink({ type: "connected", callId: "g1" });
    sink({
      type: "participants",
      callId: "g1",
      list: [
        { id: ALICE, name: "Alice" },
        { id: BOB, name: "Bob" },
        { id: CAROL, name: "Carol" },
      ],
    });
    await t.core.idle();
    const speak = (id: string, on: boolean, agoMs?: number) =>
      sink({ type: "speaking", callId: "g1", participantId: id, speaking: on, agoMs });
    speak(ALICE, true);
    t.advance(3_400);
    // Bob started 400 ms before the line (the tunnel's debounce): his turn starts at 3 s.
    speak(BOB, true, 400);
    t.advance(2_600);
    speak(CAROL, true);
    t.advance(3_000);
    // Never named by the source: "Member <hash>", the same label on every line, never unlabelled.
    speak(STRANGER, true);
    t.advance(3_000);
    sink({ type: "ended", callId: "g1" });
    await t.core.idle();
    expect(cuts).toEqual([3, 3, 3, 3]);
    expect(t.turnTexts()[0]).toContain(
      "Call transcript (2023-11-14 22:13 UTC, 0:12, Alice, Bob, Carol, Member 4bae)\n\n" +
        "[0:00] Alice: good morning\n[0:03] Bob: morning\n[0:06] Carol: who is that\n[0:09] Member 4bae: just me\n",
    );
    // Every transcript line is labelled.
    const parts = t.turnTexts()[0].trimEnd().split("\n\n");
    expect(parts.at(-1)).toMatch(/^Agent notes: [^\n]+\nUnfinished work: /u);
    const body = parts.at(-2) ?? "";
    for (const line of body.trim().split("\n")) {
      expect(line).toMatch(/^\[\d+:\d{2}\] (Alice|Bob|Carol|Member 4bae): \S/);
    }
  });

  it("one call at a time across sources; maxMinutes applies to group calls", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const t = setup({ maxCallMs: 30_000 });
      const d = fakeSource("direct");
      const g = fakeSource("group");
      const directSink = t.core.attach(d.source);
      const groupSink = t.core.attach(g.source);
      groupSink(offered("g1", group()));
      groupSink({ type: "connected", callId: "g1" });
      directSink(offered("5"));
      await vi.advanceTimersByTimeAsync(0);
      expect(d.actions).toEqual([{ action: "decline", callId: "5", reason: "busy" }]);
      // An event for another source's call id never touches the group call.
      directSink({ type: "ended", callId: "g1" });
      await vi.advanceTimersByTimeAsync(0);
      expect(t.core.activeCallId()).toBe("g1");
      t.advance(30_000);
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.runAllTimersAsync();
      await t.core.idle();
      expect(g.kinds()).toEqual(["accept", "hangup"]);
      expect(t.files).toHaveLength(1);
      expect(t.turns).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("call notes core: a group call that ends before it connects leaves nothing behind", () => {
  it("2 Dec crash, then a new group call, then a 1:1 call: each is accepted, the queue is free", async () => {
    const t = setup();
    const g = fakeSource("group");
    const d = fakeSource("direct");
    const gSink = t.core.attach(g.source);
    const dSink = t.core.attach(d.source);
    // The crashed call: accepted, then ended before connected (the tunnel died).
    gSink(offered("g0000000000000001", group()));
    gSink({ type: "ended", callId: "g0000000000000001", reason: "tunnel exited" });
    await t.core.idle();
    expect(t.core.activeCallId()).toBeUndefined();
    expect(t.recorder.started).toHaveLength(0);
    // A new group call: accepted and recorded.
    gSink(offered("g0000000000000002", group()));
    gSink({ type: "connected", callId: "g0000000000000002" });
    await t.core.idle();
    expect(t.core.activeCallId()).toBe("g0000000000000002");
    expect(g.actions.filter((a) => a.action === "accept").map((a) => a.callId)).toEqual([
      "g0000000000000001",
      "g0000000000000002",
    ]);
    gSink({ type: "ended", callId: "g0000000000000002", reason: "empty" });
    await t.core.idle();
    // The 1:1 source was never touched by the group calls, and its next call is taken.
    expect(d.actions).toEqual([]);
    dSink(offered("1001"));
    dSink({ type: "connected", callId: "1001" });
    await t.core.idle();
    expect(t.core.activeCallId()).toBe("1001");
    expect(d.kinds()).toEqual(["accept"]);
    expect(g.kinds().filter((k) => k === "decline")).toEqual([]);
    await t.core.stop();
  });
});

it("voice failure does not stop the independent recording, and the transcript is not replayed", async () => {
  const t = setup({
    startVoice: () => {
      throw new Error("no capability");
    },
  });
  const sink = t.core.attach(fakeSource("direct").source);
  sink(offered("42"));
  sink({ type: "connected", callId: "42" });
  await t.core.idle();
  expect(t.recorder.running()).toBe(1);
  sink({ type: "ended", callId: "42" });
  await t.core.idle();
  expect(t.errors).toContain("call voice unavailable; continuing notes");
  expect(t.files[0]?.body).toContain("budget meeting");
  expect(t.turnTexts()).toEqual([expect.stringContaining("Read-only")]);
  expect(t.recorder.running()).toBe(0);
});

it("posts interactive group notes as one raw document with one read-only review", async () => {
  const t = setup({ startVoice: () => () => {} });
  const sink = t.core.attach(fakeSource("group").source);
  sink(offered("g1", group()));
  sink({ type: "connected", callId: "g1" });
  await t.core.idle();
  t.advance(65000);
  sink({ type: "ended", callId: "g1", reason: "empty" });
  await t.core.idle();
  expect(t.files).toHaveLength(1);
  expect(t.files[0]?.to).toEqual(group());
  expect(t.files[0]?.caption).toMatch(/^Call notes \(.*\): transcript attached\.$/);
  expect(t.files[0]?.body).toContain("budget meeting");
  expect(t.turnTexts()).toEqual([expect.stringContaining("Read-only")]);
  expect(t.posts).toHaveLength(0);
});

it.each([direct(), group()])(
  "hands ordered attributed outcomes off once beside the attachment ($kind)",
  async (conversation) => {
    const t = setup({
      startVoice: ({ notes }) => {
        notes.request(1, PEER, "please send completed");
        notes.outcome(1, "started");
        notes.outcome(1, "send-confirmed");
        notes.request(2, PEER, "please write the report");
        notes.request(3, STRANGER, "please send denied");
        return () => {};
      },
    });
    const sink = t.core.attach(fakeSource(conversation.kind).source);
    sink(offered("42", conversation));
    sink({ type: "connected", callId: "42" });
    await t.core.idle();
    sink({ type: "ended", callId: "42" });
    sink({ type: "ended", callId: "42" });
    await t.core.idle();
    expect(t.files).toHaveLength(1);
    expect(t.turnTexts()).toEqual([expect.stringContaining("please write the report")]);
    expect(t.turnTexts()[0]).toContain("please send completed");
    expect(t.turnTexts()[0]).toContain('"action":"send-confirmed"');
    expect(t.turnTexts()[0]).not.toContain("please send denied");
  },
);
it.each([0, 40, 100])(
  "bounds direct post-call review and keeps retractions in order (%i lines)",
  async (count) => {
    const lines = Array.from(
      { length: count },
      (_, i) => `weather ${i} ${count === 100 ? "x".repeat(800) : ""}`,
    );
    if (count) {
      lines.push("please send the invoice", "actually, don't");
    }
    const t = setup({
      startVoice: ({ notes }) => {
        lines.forEach((line, i) => notes.request(i, PEER, line));
        return () => {};
      },
    });
    const sink = t.core.attach(fakeSource("direct").source);
    sink(offered("42", direct()));
    sink({ type: "connected", callId: "42" });
    await t.core.idle();
    sink({ type: "ended", callId: "42" });
    await t.core.idle();
    expect(t.files).toHaveLength(1);
    if (count === 40) {
      expect(t.turnTexts()).toEqual([
        expect.stringContaining(
          JSON.stringify(lines.map((text) => ({ text, reply: "pending", action: "none" }))),
        ),
      ]);
    } else {
      expect(t.turnTexts()).toEqual([expect.stringContaining("Read-only")]);
    }
  },
);
it.each([direct(), group()])(
  "spoken disconnect ends only the current call and posts notes once: $kind",
  async (conversation) => {
    let end!: () => void;
    const t = setup({
      startVoice: ({ hangup }) => {
        end = hangup;
        return () => {};
      },
    });
    const src = fakeSource(conversation.kind);
    const sink = t.core.attach(src.source);
    sink(offered("42", conversation));
    sink({ type: "connected", callId: "42" });
    await t.core.idle();
    t.advance(65000);
    const first = end;
    first();
    first();
    await t.core.idle();
    expect(src.kinds()).toEqual(["accept", "hangup"]);
    expect(t.files).toHaveLength(1);
    expect(t.recorder.running()).toBe(0);
    sink(offered("43", conversation));
    await t.core.idle();
    first();
    expect(t.core.activeCallId()).toBe("43");
    await t.core.stop();
  },
);

it.each([true, false])(
  "reviews activation-only once and never discloses unconfirmed evidence (published=%s)",
  async (published) => {
    const handToSession = vi.fn(async () => {});
    const postFile = vi.fn(async () => {
      if (!published) {
        throw new Error("private delivery error");
      }
    });
    const t = setup({
      handToSession,
      postFile,
      startVoice: ({ notes }) => {
        notes.human(1700000000000, 1700000000100, PEER, "interactive mode on");
        return () => {};
      },
    });
    const sink = t.core.attach(fakeSource("direct").source);
    sink(offered("42"));
    sink({ type: "connected", callId: "42" });
    await t.core.idle();
    sink({ type: "ended", callId: "42" });
    sink({ type: "ended", callId: "42" });
    await t.core.idle();
    expect(postFile).toHaveBeenCalledTimes(1);
    expect(handToSession).toHaveBeenCalledExactlyOnceWith(
      direct(),
      expect.stringContaining("[Signal call review:"),
      true,
    );
    expect(JSON.stringify(handToSession.mock.calls).includes("interactive mode on")).toBe(
      published,
    );
    expect(t.errors.join(" ")).not.toContain("private delivery error");
    expect(t.posts).toEqual([]);
  },
);

it.each(["direct", "group"])(
  "aligns %s repeated control tails with WAV start before recorder readiness",
  async (kind) => {
    const epoch = 1700000000000;
    let now = epoch;
    const recorder = fakeRecorder(12);
    const t = setup({
      now: () => now,
      startRecorder: async (params) => {
        const capture = await recorder.start(params);
        const wav = wavBytes(12);
        // Each last 150 ms is loud enough for recovery to misread as a separate word.
        for (const end of [2000, 4000, 6000, 8000, 10000]) {
          wav.fill(4, 44 + (end - 150) * 96, 44 + end * 96);
        }
        fs.writeFileSync(params.filePath, wav);
        now += 150; // parec startup liveness check, while audio is already recording
        return capture;
      },
      startVoice: ({ notes }) => {
        for (const end of [2000, 4000, 6000, 8000, 10000]) {
          notes.human(
            epoch + end - 1000,
            epoch + end,
            PEER,
            end % 4000 ? "interactive mode on" : "interactive mode off",
          );
        }
        return () => {};
      },
    });
    const sink = t.core.attach(fakeSource(kind).source);
    sink(offered("42", kind === "direct" ? direct() : group()));
    sink({ type: "connected", callId: "42" });
    await t.core.idle();
    now = epoch + 12000;
    sink({ type: "ended", callId: "42" });
    await t.core.idle();
    expect(t.transcribe).not.toHaveBeenCalled();
    expect(t.files[0].body.match(/interactive mode (?:on|off)/gu)).toEqual([
      "interactive mode on",
      "interactive mode off",
      "interactive mode on",
      "interactive mode off",
      "interactive mode on",
    ]);
  },
);
