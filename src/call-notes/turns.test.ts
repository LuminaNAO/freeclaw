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

  it("silence everywhere keeps the reported boundary", async () => {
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
    expect(result.turns?.[1]?.startMs).toBe(3_000);
  });
});

it("keeps later questions after activation and never delivers partial notes on failure", async () => {
  const filePath = writeWav(95, () => false);
  const sizes: number[] = [];
  const opts = {
    filePath,
    direct: true,
    speaking: [],
    speakerName: () => "peer",
    log: () => {},
    transcribe: async (file: string) => {
      sizes.push(readWavInfo(file).dataBytes);
      return { text: `part ${sizes.length}` };
    },
  };
  const result = await transcribeCallTurns(opts);
  expect(result.text).toBe("part 1\npart 2\npart 3\npart 4");
  expect(sizes.reduce((a, b) => a + b, 0)).toBe(readWavInfo(filePath).dataBytes);
  let n = 0;
  const failed = await transcribeCallTurns({
    ...opts,
    transcribe: async () => {
      if (++n === 3) {
        throw Error("failed");
      }
      return { text: "early" };
    },
  });
  expect(failed.outcome).toBe("failed");
  expect(failed.text).toBeUndefined();
  expect(fs.readdirSync(path.dirname(filePath))).toEqual(["call.wav"]);
});
