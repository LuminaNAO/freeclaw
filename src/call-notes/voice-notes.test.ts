import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it, expect, vi } from "vitest";
import { recordStream } from "./recorder.js";
import { voiceNotes } from "./voice-notes.js";
import { recoveryDetector } from "./voice-worker.js";
import { readWavInfo, wavDurationMs, wavHeader } from "./wav.js";
it.each([true, false])(
  "reconciles only uncovered audio including the final turn (direct=%s)",
  async (direct) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "notes-"));
    try {
      const file = path.join(dir, "audio.wav");
      const data = Buffer.concat([1, 2, 3].map((n) => Buffer.alloc(32000, n)));
      fs.writeFileSync(
        file,
        Buffer.concat([
          wavHeader(
            {
              sampleRate: 16000,
              channels: 1,
              bitsPerSample: 16,
              dataBytes: data.length,
              dataOffset: 44,
            },
            data.length,
          ),
          data,
        ]),
      );
      const notes = voiceNotes(5000, () => "Peer");
      notes.human(6000, 7000, "peer", "middle");
      const prefix = vi.fn(async () => "partial");
      notes.played(6100, Buffer.alloc(1920), "I’m listening", prefix);
      notes.played(6600, Buffer.alloc(1920), undefined, prefix);
      const result = await notes.finish(
        [{ file, stream: 0, startMs: 0, utterances: !direct }],
        async (segment) => {
          const pcm = fs.readFileSync(segment).subarray(44);
          expect(pcm).toHaveLength(32000);
          return pcm[0] === 1 ? { text: undefined, outcome: "failed" } : { text: `turn ${pcm[0]}` };
        },
      );
      expect(result.partial).toBe(true);
      expect(result.turns.map((t) => [t.startMs, t.text])).toEqual([
        [0, "[transcript gap]"],
        [1000, "middle"],
        [1100, "I’m listening"],
        [1600, "partial [interrupted]"],
        [2000, "turn 3"],
      ]);
      expect(prefix).toHaveBeenCalledTimes(1);
      expect(fs.readdirSync(dir)).toEqual(["audio.wav"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);
it.skipIf(!process.env.CALL_VOICE_PYTHON).each([true, false])(
  "Silero rejects silence and hiss before hallucinating ASR but keeps quiet final words (direct=%s)",
  async (direct) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "gap-"));
    try {
      const file = path.join(root, "audio.wav");
      const quiet = execFileSync(
        "ffmpeg",
        [
          "-loglevel",
          "error",
          "-i",
          "-",
          "-af",
          "volume=0.004",
          "-ar",
          "48000",
          "-ac",
          "1",
          "-f",
          "s16le",
          "-",
        ],
        { input: execFileSync("espeak", ["--stdout", "see you tomorrow"]) },
      );
      const hiss = Buffer.alloc(96000);
      let seed = 123;
      for (let i = 0; i < hiss.length; i += 2) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        hiss.writeInt16LE((seed >>> 23) - 256, i);
      }
      const data = Buffer.concat([Buffer.alloc(192000), hiss, Buffer.alloc(96000), quiet]);
      fs.writeFileSync(
        file,
        Buffer.concat([
          wavHeader(
            {
              dataBytes: data.length,
              dataOffset: 44,
              sampleRate: 48000,
              channels: 1,
              bitsPerSample: 16,
            },
            data.length,
          ),
          data,
        ]),
      );
      const notes = voiceNotes(
        0,
        () => "Peer",
        (rate) =>
          recoveryDetector(
            process.env.CALL_VOICE_PYTHON!,
            path.resolve("scripts/call-voice.py"),
            rate,
          ),
      );
      notes.human(1000, 2000, "peer", "first");
      notes.human(3000, 4000, "peer", "second");
      const asr = vi.fn(async (segment: string) => ({
        text: fs.readFileSync(segment).subarray(44, 1044).equals(quiet.subarray(0, 1000))
          ? "quiet words"
          : "invented",
      }));
      const result = await notes.finish(
        [{ file, stream: 0, startMs: 0, utterances: !direct }],
        asr,
      );
      expect(result.text).toBe("first\nsecond\nquiet words");
      expect(asr).toHaveBeenCalledTimes(1);
      expect(result.text).not.toContain("invented");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
  40000,
);

// TestClaw 86631418: live speech covered to ~80 s, "interactive mode off", then a quiet
// mic-noise tail until hangup. The tail is not speech and must never become a gap.
function quietTailCall(rate = 48000) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tail-"));
  const file = path.join(dir, "audio.wav");
  const bytesPerMs = (rate * 2) / 1000;
  const speech = Buffer.alloc(80000 * bytesPerMs);
  for (let i = 0; i < speech.length; i += 2) {
    speech.writeInt16LE(Math.round(6000 * Math.sin(i / 7)), i);
  }
  // 40 s of low mic noise, amplitude +-24 (RMS ~14, below quiet speech in practice).
  const tail = Buffer.alloc(40000 * bytesPerMs);
  let seed = 7;
  for (let i = 0; i < tail.length; i += 2) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    tail.writeInt16LE((seed >>> 26) - 32, i);
  }
  const data = Buffer.concat([speech, tail]);
  fs.writeFileSync(
    file,
    Buffer.concat([
      wavHeader(
        {
          sampleRate: rate,
          channels: 1,
          bitsPerSample: 16,
          dataBytes: data.length,
          dataOffset: 44,
        },
        data.length,
      ),
      data,
    ]),
  );
  const notes = (detector?: Parameters<typeof voiceNotes>[2]) => {
    const n = voiceNotes(0, () => "Caller", detector);
    for (let s = 0; s < 76000; s += 4000) {
      n.human(s, s + 4000, "peer", `said ${s / 1000}`);
    }
    n.human(76000, 80000, "peer", "interactive mode off");
    return n;
  };
  return { dir, file, notes };
}

it.each([
  ["silero says silence", "ok", () => ({ detect: async () => false, close: () => {} })],
  ["silero says silence", "throw", () => ({ detect: async () => false, close: () => {} })],
  ["silero says silence", "failed", () => ({ detect: async () => false, close: () => {} })],
  ["no detector", "empty", undefined],
  ["no detector", "failed", undefined],
  ["no detector", "throw", undefined],
  [
    "detector cannot start",
    "failed",
    () => {
      throw new Error("python missing");
    },
  ],
  [
    "detector dies",
    "throw",
    () => ({
      detect: async () => {
        throw new Error("speech detection unavailable");
      },
      close: () => {},
    }),
  ],
] as const)("quiet tail after mode off is never a gap (%s, asr %s)", async (_, asr, detector) => {
  const { dir, file, notes } = quietTailCall();
  try {
    const transcribe = vi.fn(async () => {
      if (asr === "throw") {
        throw new Error("no speech");
      }
      return asr === "ok"
        ? { text: "invented", outcome: "transcribed" as const }
        : { text: undefined, outcome: asr };
    });
    for (const direct of [true, false]) {
      const result = await notes(detector).finish(
        [{ file, stream: 0, startMs: 0, utterances: !direct }],
        transcribe,
      );
      expect(result.text).not.toContain("[transcript gap]");
      expect(result.text).not.toContain("invented");
      expect(result.turns.at(-1)?.text).toBe("interactive mode off");
      expect(result.partial).toBe(false);
    }
    expect(fs.readdirSync(dir)).toEqual(["audio.wav"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// §6.7 honest gap: uncovered real speech that recovery cannot transcribe is still labelled,
// and a broken VAD degrades once to the loudness judgement instead of dropping speech.
it.each([
  ["silero hears speech", () => ({ detect: async () => true, close: () => {} })],
  ["no detector", undefined],
  [
    "detector cannot start",
    () => {
      throw new Error("python missing");
    },
  ],
  [
    "detector dies",
    () => ({
      detect: async () => {
        throw new Error("speech detection unavailable");
      },
      close: () => {},
    }),
  ],
] as const)("uncovered loud speech still becomes a gap when ASR fails (%s)", async (_, det) => {
  const { dir, file } = quietTailCall();
  try {
    const made = vi.fn(det ?? (() => ({ detect: async () => false, close: () => {} })));
    const notes = voiceNotes(0, () => "Caller", det ? made : undefined);
    // Live ASR missed 40-80 s of loud speech; the quiet tail is still not a gap.
    for (let s = 0; s < 40000; s += 4000) {
      notes.human(s, s + 4000, "peer", `said ${s / 1000}`);
    }
    const transcribe = vi.fn(async (segment: string) => {
      const pcm = fs.readFileSync(segment).subarray(44);
      if (pcm.readInt16LE(200) === 0 || Math.abs(pcm.readInt16LE(200)) < 100) {
        return { text: undefined, outcome: "empty" as const };
      }
      throw new Error("recogniser down");
    });
    const result = await notes.finish([{ file, stream: 0, startMs: 0 }], transcribe);
    const gaps = result.turns.filter((t) => t.text === "[transcript gap]");
    expect(gaps.map((t) => t.startMs)).toEqual([40000, 60000]);
    expect(result.partial).toBe(true);
    if (det) {
      expect(made).toHaveBeenCalledTimes(1);
    }
    expect(fs.readdirSync(dir)).toEqual(["audio.wav"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("recovers loud speech through the loudness fallback when the VAD cannot start", async () => {
  const { dir, file } = quietTailCall();
  try {
    const notes = voiceNotes(
      0,
      () => "Caller",
      () => {
        throw new Error("python missing");
      },
    );
    notes.human(0, 70000, "peer", "earlier");
    const transcribe = vi.fn(async () => ({ text: "late words", outcome: "transcribed" as const }));
    const result = await notes.finish([{ file, stream: 0, startMs: 0 }], transcribe);
    expect(result.turns.map((t) => [t.startMs, t.text])).toEqual([
      [0, "earlier"],
      [70000, "late words"],
    ]);
    expect(result.partial).toBe(false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
it.each([0, 2])(
  "does not decode a trailing consonant alone as a second caller turn (noise amplitude %i)",
  async (noise) => {
    const { dir, file } = quietTailCall();
    try {
      const wav = fs.readFileSync(file);
      wav.fill(0, 44 + 1080 * 96);
      // Simulate 400 ms of low residual noise after the last consonant.
      for (let i = 44 + 1080 * 96; i < 44 + 1480 * 96; i += 2) {
        wav.writeInt16LE(Math.round(noise * Math.sin(i / 7)), i);
      }
      fs.writeFileSync(file, wav);
      const notes = voiceNotes(
        0,
        () => "Caller",
        () => ({ detect: async () => true, close: () => {} }),
      );
      notes.human(0, 1000, "peer", "When is the launch?");
      const asr = vi.fn(async () => ({ text: "Much." }));
      const result = await notes.finish([{ file, stream: 0, startMs: 0 }], asr);
      expect(result.text).toBe("When is the launch?");
      expect(asr).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

// Synthetic passive group call pas2: Silero admitted the clipped question tail
// and the recogniser reported a second turn, "the". Replay the exact captured PCM.
it.each([false, true])(
  "rejects captured boundary decay unless quiet speech follows (later=%s)",
  async (later) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pas2-"));
    try {
      const file = path.join(dir, "audio.wav");
      const tail = fs
        .readFileSync(new URL("./fixtures/recovery-tail.wav", import.meta.url))
        .subarray(44);
      const data = Buffer.concat([Buffer.alloc(96000), tail]);
      if (later) {
        for (let i = 2 * 96000; i < 2.5 * 96000; i += 2) {
          data.writeInt16LE(Math.round(20 * Math.sin(i / 7)), i);
        }
      }
      fs.writeFileSync(
        file,
        Buffer.concat([
          wavHeader(
            {
              sampleRate: 48000,
              channels: 1,
              bitsPerSample: 16,
              dataOffset: 44,
              dataBytes: data.length,
            },
            data.length,
          ),
          data,
        ]),
      );
      const notes = voiceNotes(
        0,
        () => "Alice",
        () => ({ detect: async () => true, close: () => {} }),
      );
      notes.human(0, 1000, "alice", "Question?");
      const asr = vi.fn(async () => ({ text: later ? "quiet answer" : "the" }));
      const result = await notes.finish([{ file, stream: 0, startMs: 0, utterances: true }], asr);
      expect(result.text).toBe(later ? "Question?\nquiet answer" : "Question?");
      expect(asr).toHaveBeenCalledTimes(later ? 1 : 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

it("rebuilds a group call from each speaker's own stream, in spoken order", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "streams-"));
  try {
    const epoch = 1_700_000_000_000;
    const loud = (ms: number) => {
      const pcm = Buffer.alloc(ms * 32);
      for (let i = 0; i < pcm.length; i += 2) {
        pcm.writeInt16LE(Math.round(6000 * Math.sin(i / 7)), i);
      }
      return pcm;
    };
    const record = (stream: number, speaker: string | undefined, from: number, at: number[]) => {
      const file = path.join(dir, `stream-${stream}.wav`);
      const out = recordStream(file, epoch + from);
      for (const start of at) {
        out.write(epoch + start, loud(1000));
      }
      out.close();
      return { file, stream, speaker, startMs: from, utterances: true };
    };
    // Ann speaks at 0 and 8 s, Bob at 0.5 s (over Ann) and 4 s; an unknown device at 6 s.
    const recordings = [
      record(32, "ann", 0, [0, 8000]),
      record(64, "bob", 500, [500, 4000]),
      record(96, undefined, 6000, [6000]),
    ];
    const notes = voiceNotes(epoch, (id) => id ?? "Unknown");
    // Bob's first words were recognised live, before the tunnel knew who he was.
    notes.human(epoch + 500, epoch + 1500, undefined, "live words", 64);
    const result = await notes.finish(recordings, async (segment) => ({
      text: `${Math.round(wavDurationMs(readWavInfo(segment)) / 100) / 10} s`,
    }));
    const lines = result.turns.map((t) => [Math.round(t.startMs! / 500) / 2, t.speaker, t.text]);
    expect(lines.map(([at, who]) => [at, who])).toEqual([
      [0, "ann"],
      [0.5, "bob"],
      [3.5, "bob"],
      [6, "Unknown"],
      [7.5, "ann"],
    ]);
    expect(lines[1][2]).toBe("live words");
    expect(notes.speakers).toEqual(new Set(["ann", "bob", undefined]));
    expect(result.partial).toBe(false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
