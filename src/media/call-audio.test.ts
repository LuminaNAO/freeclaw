import { expect, it } from "vitest";
import { callAudio } from "./call-audio.js";

const RATE = 24000;
function tone(hz: number, amplitude: number, seconds = 0.5) {
  const pcm = Buffer.alloc(RATE * seconds * 2);
  for (let i = 0; i < pcm.length / 2; i++) {
    pcm.writeInt16LE(Math.round(amplitude * Math.sin((2 * Math.PI * hz * i) / RATE)), i * 2);
  }
  return pcm;
}
/** Amplitude of one frequency in the middle of a 48 kHz signal. */
function level(pcm: Buffer, hz: number) {
  let re = 0,
    im = 0;
  const from = 4800,
    count = 9600;
  for (let i = from; i < from + count; i++) {
    const v = pcm.readInt16LE(i * 2);
    re += v * Math.cos((2 * Math.PI * hz * i) / 48000);
    im += v * Math.sin((2 * Math.PI * hz * i) / 48000);
  }
  return (2 * Math.hypot(re, im)) / count;
}

it.each([200, 1000, 8000, 11000])("keeps %i Hz and adds no false sound above 12 kHz", (hz) => {
  const out = callAudio(tone(hz, 4000));
  expect(out.length).toBe(RATE * 2);
  expect(20 * Math.log10(level(out, hz) / 8000)).toBeCloseTo(0, 1);
  expect(20 * Math.log10(level(out, RATE - hz) / 8000)).toBeLessThan(-60);
});

it("limits loud speech smoothly instead of clipping it, and keeps silence silent", () => {
  const out = callAudio(Buffer.concat([tone(300, 3000), tone(300, 32767), Buffer.alloc(4800)]));
  let peak = 0;
  for (let i = 0; i < out.length; i += 2) {
    peak = Math.max(peak, Math.abs(out.readInt16LE(i)));
  }
  expect(peak).toBeLessThanOrEqual(Math.ceil(0.84 * 32768));
  const loud = out.subarray(48000);
  expect(level(loud, 300)).toBeGreaterThan(27000);
  expect(level(loud, 900) / level(loud, 300)).toBeLessThan(0.001);
  expect(level(out, 300)).toBeCloseTo(6000, -2);
  expect(out.subarray(-8000).every((byte) => byte === 0)).toBe(true);
  expect(callAudio(Buffer.alloc(0)).length).toBe(0);
});
