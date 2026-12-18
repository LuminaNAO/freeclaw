import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { startVoiceWorker } from "../call-notes/voice-worker.js";
import { directVoice } from "./voice-direct.js";

it("plays only to the private direct input and rejects stopped frames", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "voice-"));
  try {
    const file = path.join(root, "output");
    const command = path.join(root, "pacat");
    fs.writeFileSync(
      command,
      `#!/usr/bin/env node\nconst fs=require('node:fs');fs.writeFileSync(${JSON.stringify(file + ".args")},process.argv.join(' '));process.stdin.pipe(fs.createWriteStream(${JSON.stringify(file)}));`,
      { mode: 0o700 },
    );
    const fail = vi.fn();
    expect(() => directVoice("default", "peer", fail)).toThrow();
    const port = directVoice("signal_input_1", "peer", fail, command);
    const frame = Buffer.alloc(1920, 7);
    port.frame(1, frame);
    port.drain?.();
    await vi.waitFor(() => expect(fs.readFileSync(file)).toEqual(frame));
    expect(fs.readFileSync(file + ".args", "utf8")).toContain("--device=signal_input_1");
    port.stop(1);
    expect(() => port.frame(1, frame)).toThrow();
    expect(fail).not.toHaveBeenCalled();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it.skipIf(!process.env.CALL_VOICE_PYTHON)(
  "real Pipecat speech starts playback and spoken interruption stops it",
  async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "voice-"));
    let close: (() => void) | undefined;
    try {
      const raw = (line: string, rate: number) =>
        execFileSync(
          "ffmpeg",
          ["-loglevel", "error", "-i", "-", "-ar", String(rate), "-ac", "1", "-f", "s16le", "-"],
          { input: execFileSync("espeak", ["--stdout", line]) },
        );
      const pcm = Buffer.concat([
        Buffer.alloc(16000),
        raw("interactive mode on", 16000),
        Buffer.alloc(40000),
        raw("interactive mode off", 16000),
        Buffer.alloc(32000),
      ]);
      const capture = path.join(root, "capture");
      fs.writeFileSync(capture + ".raw", pcm);
      fs.writeFileSync(
        capture,
        `#!/usr/bin/env node\nconst b=require('node:fs').readFileSync(__filename+'.raw');let i=0;setInterval(()=>{process.stdout.write(b.subarray(i,i+640));i+=640;},20);`,
        { mode: 0o700 },
      );
      const frame = vi.fn(),
        stop = vi.fn(),
        fail = vi.fn();
      let count = 0;
      const speech = raw(
        "I am listening. This is a long reply that should be interrupted by another speaker before it ends.",
        48000,
      );
      close = startVoiceWorker({
        python: process.env.CALL_VOICE_PYTHON!,
        worker: path.resolve("scripts/call-voice.py"),
        captureCommand: capture,
        outputDevice: "signal_output_1",
        port: { frame, stop, speaker: () => "peer", settleMs: 0 },
        ops: {
          name: "Sam",
          fail,
          log: vi.fn(),
          allowed: async () => true,
          transcribe: async (b) => {
            expect(b.length).toBeGreaterThan(8000);
            return ++count === 1 ? "interactive mode on" : "interactive mode off";
          },
          addressed: async () => false,
          answer: vi.fn(),
          synthesize: async () => speech,
        },
      });
      await vi.waitFor(() => expect(count, JSON.stringify(fail.mock.calls)).toBe(2), {
        timeout: 20000,
      });
      expect(stop).toHaveBeenCalledWith(1);
      expect(frame.mock.calls.length).toBeGreaterThan(0);
      expect(frame.mock.calls.length * 1920).toBeLessThan(speech.length);
      expect(fail).not.toHaveBeenCalled();
    } finally {
      close?.();
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
  30000,
);
