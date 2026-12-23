import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { transcribeRecording } from "./turns.js";
import { readWavInfo, readWavRms } from "./wav.js";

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

describe("pauses", () => {
  it("readWavRms finds the quiet part", () => {
    const file = writeWav(2, (ms) => ms < 1_000);
    const rms = readWavRms(file, readWavInfo(file), 0, 2_000, 20);
    expect(rms).toHaveLength(100);
    expect(rms[10].rms).toBeGreaterThan(1_000);
    expect(rms[60].rms).toBe(0);
  });
});

it("keeps later questions after activation and never delivers partial notes on failure", async () => {
  const filePath = writeWav(95, () => false);
  const sizes: number[] = [];
  const opts = {
    filePath,
    log: () => {},
    transcribe: async (file: string) => {
      sizes.push(readWavInfo(file).dataBytes);
      return { text: `part ${sizes.length}` };
    },
  };
  const result = await transcribeRecording(opts);
  expect(result.text).toBe("part 1\npart 2\npart 3\npart 4");
  expect(sizes.reduce((a, b) => a + b, 0)).toBe(readWavInfo(filePath).dataBytes);
  let n = 0;
  const failed = await transcribeRecording({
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
