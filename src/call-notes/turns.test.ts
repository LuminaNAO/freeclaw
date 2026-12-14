import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { transcribeCallTurns } from "./turns.js";
import { readWavInfo, readWavRms } from "./wav.js";

// §6.8 polish: turn boundaries move to the nearest pause in the real recording.

const RATE = 48_000;
let dir: string | undefined;

afterEach(() => {
  if (dir) {
    fs.rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  }
});

/** 48 kHz mono s16 WAV: tone where `loud(ms)` is true, silence elsewhere. */
function writeWav(seconds: number, loud: (ms: number) => boolean): string {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "turns-"));
  const file = path.join(dir, "call.wav");
  const frames = seconds * RATE;
  const data = Buffer.alloc(frames * 2);
  for (let i = 0; i < frames; i += 1) {
    const ms = (i / RATE) * 1000;
    data.writeInt16LE(loud(ms) ? Math.round(8_000 * Math.sin(i / 7)) : 0, i * 2);
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVEfmt ", 8, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(RATE, 24);
  header.writeUInt32LE(RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([header, data]));
  return file;
}

describe("speaker turns and pauses", () => {
  it("keeps a sentence across 30 s intact in a 40 s turn and merges overlapping words once", async () => {
    // A pause at 22.0–22.2 s, then a sentence at 26.5–31.3 s. The fake STT
    // recognizes the sentence only if it sees all its samples in one window.
    const file = writeWav(
      40,
      (ms) => ms < 22_000 || (ms >= 22_200 && ms < 24_600) || (ms >= 26_500 && ms < 31_300),
    );
    const pcm = fs.readFileSync(file).subarray(44);
    const sentence = pcm.subarray(26_500 * 96, 31_300 * 96);
    const windows: Buffer[] = [];
    const result = await transcribeCallTurns({
      filePath: file,
      speaking: [{ id: "A", atMs: 0, speaking: true }],
      speakerName: (id) => id,
      log: () => {},
      transcribe: async (segment) => {
        const audio = fs.readFileSync(segment).subarray(44);
        windows.push(audio);
        const final = audio.includes(sentence) ? "the delivery arrives on Friday morning" : "";
        return {
          text: windows.length === 1 ? "Please check the schedule." : `The schedule ${final}`,
        };
      },
    });
    expect(windows.map((w) => w.length / 96)).toEqual([22_600, 18_400]);
    expect(windows[0].subarray(-96_000).equals(windows[1].subarray(0, 96_000))).toBe(true);
    expect(Buffer.concat([windows[0], windows[1].subarray(96_000)]).equals(pcm)).toBe(true);
    expect(result.turns).toEqual([
      {
        speaker: "A",
        startMs: 0,
        text: "Please check the schedule. the delivery arrives on Friday morning",
      },
    ]);
    expect(fs.readdirSync(path.dirname(file))).toEqual(["call.wav"]);
  });

  it("bounds every unlabelled group window and fails the whole recording on a later error", async () => {
    const file = writeWav(62, () => true);
    const lengths: number[] = [];
    const result = await transcribeCallTurns({
      filePath: file,
      group: true,
      speaking: [],
      speakerName: (id) => id,
      log: () => {},
      transcribe: async (segment) => {
        lengths.push(readWavInfo(segment).dataBytes / 96);
        if (lengths.length === 3) {
          throw new Error("STT failure");
        }
        return { text: "partial" };
      },
    });
    expect(lengths).toHaveLength(3);
    expect(Math.max(...lengths)).toBeLessThanOrEqual(25_000);
    expect(result).toMatchObject({ text: undefined, outcome: "failed", reason: "STT failure" });
    expect(fs.readdirSync(path.dirname(file))).toEqual(["call.wav"]);
  });

  it("readWavRms finds the quiet part", () => {
    const file = writeWav(2, (ms) => ms < 1_000);
    const rms = readWavRms(file, readWavInfo(file), 0, 2_000, 20);
    expect(rms).toHaveLength(100);
    expect(rms[10].rms).toBeGreaterThan(1_000);
    expect(rms[60].rms).toBe(0);
  });

  it("a speaking edge 700 ms into the first speaker's sentence is moved to the pause", async () => {
    // A speaks 0-4.6 s, pause 4.6-5.0 s, B speaks 5.0-9 s. B's edge was reported at 3.9 s.
    const file = writeWav(9, (ms) => ms < 4_600 || ms >= 5_000);
    const cuts: Array<{ ms: number }> = [];
    const result = await transcribeCallTurns({
      filePath: file,
      speaking: [
        { atMs: 0, id: "A", speaking: true },
        { atMs: 3_900, id: "B", speaking: true },
      ],
      transcribe: async (segment) => {
        cuts.push({ ms: ((fs.statSync(segment).size - 44) / (RATE * 2)) * 1000 });
        return { text: `turn ${cuts.length}`, outcome: "transcribed" };
      },
      speakerName: (id) => id,
      log: () => {},
    });
    expect(result.turns?.map((t) => t.speaker)).toEqual(["A", "B"]);
    // The boundary is inside the 4.6-5.0 s pause, not at 3.9 s.
    const boundary = result.turns?.[1]?.startMs ?? 0;
    expect(boundary).toBeGreaterThanOrEqual(4_600);
    expect(boundary).toBeLessThanOrEqual(5_000);
    expect(Math.round(cuts[0].ms)).toBe(boundary);
  });

  it("silence skips transcription entirely", async () => {
    const file = writeWav(6, () => false);
    const result = await transcribeCallTurns({
      filePath: file,
      speaking: [
        { atMs: 0, id: "A", speaking: true },
        { atMs: 3_000, id: "B", speaking: true },
      ],
      transcribe: async () => ({ text: "x", outcome: "transcribed" }),
      speakerName: (id) => id,
      log: () => {},
    });
    expect(result.outcome).toBe("empty");
  });

  it("skips near-silent group audio even without speaking events", async () => {
    const file = writeWav(2, () => false);
    const fd = fs.openSync(file, "r+");
    try {
      fs.writeSync(fd, Buffer.from([25, 0]), 0, 2, 44);
    } finally {
      fs.closeSync(fd);
    }
    const result = await transcribeCallTurns({
      filePath: file,
      group: true,
      speaking: [],
      speakerName: (id) => id,
      log: () => {},
      transcribe: async () => ({ text: "should not run" }),
    });
    expect(result.outcome).toBe("empty");
  });

  it("skips quiet turns, preserves speech and removes progress and entire repeating runs", async () => {
    const file = writeWav(7, (ms) => ms >= 6500);
    const files: string[] = [];
    const result = await transcribeCallTurns({
      filePath: file,
      speaking: [
        { id: "A", atMs: 0, speaking: true },
        { id: "B", atMs: 3000, speaking: true },
      ],
      speakerName: (id) => id,
      log: () => {},
      transcribe: async (segment) => {
        files.push(path.basename(segment));
        return {
          text: [
            "Detecting language using up to the first 30 seconds.",
            "Detected language: English",
            " 50%|...",
            "4x8x keen",
            "5x8x keen.",
            "6X8X keen",
            "[00:01.00 --> 00:02.00] Looping sample",
            "Looping samples",
            "Looping sample!",
            "the last sentence",
          ].join("\n"),
        };
      },
    });
    expect(files).toEqual(["turn-1.wav"]);
    expect(result.text).toBe("B: the last sentence");
  });
});
