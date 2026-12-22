import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { startVoiceWorker } from "../call-notes/voice-worker.js";
import { directVoice } from "./voice-direct.js";
import { groupVoice } from "./voice-group.js";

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

it.skipIf(!process.env.CALL_VOICE_PYTHON).each(["direct", "group"])(
  "%s real Pipecat speech starts playback and spoken interruption stops it",
  async (kind) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "voice-"));
    let group: ReturnType<typeof groupVoice> | undefined;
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
        raw("What is two plus three?", 16000),
        Buffer.alloc(40000),
        raw("stop speaking", 16000),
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
      const log = vi.fn();
      const answer = vi.fn(async (_q: unknown, say: (value: string) => void) => say("Five."));
      const synthesize = vi.fn(async (text: string) => {
        if (text === "Interactive mode enabled, building context") {
          await delay(100);
        }
        return text === "Five." ? speech : speech.subarray(0, 1920);
      });
      if (kind === "group") {
        group = groupVoice({
          members: new Set(["peer"]),
          self: "self",
          rpc: async () => {},
          send: (msg) => {
            if (msg.type === "voiceAudio") {
              frame(msg.generation);
            }
            if (msg.type === "voiceStop") {
              stop(msg.generation);
            }
            return true;
          },
          error: fail,
        });
        group.observe({ type: "participants", participants: [{ aci: "peer", demuxId: 1 }] }, 10);
        group.observe({ type: "voiceReady" }, 20);
        group.observe({ type: "speaking", state: "start", aci: "peer", demuxId: 1, agoMs: 0 }, 30);
      }
      close = startVoiceWorker({
        python: process.env.CALL_VOICE_PYTHON!,
        worker: path.resolve("scripts/call-voice.py"),
        captureCommand: capture,
        outputDevice: "signal_output_1",
        port: group?.port ?? { frame, stop, speaker: () => "peer", settleMs: 0 },
        ops: {
          name: "Sam",
          fail,
          log,
          allowed: async () => true,
          transcribe: async (b) => {
            expect(b.length).toBeGreaterThan(8000);
            return [
              "interactive mode on",
              "What is two plus three?",
              "stop speaking",
              "interactive mode off",
            ][count++];
          },
          answer,
          synthesize,
        },
      });
      await vi.waitFor(() => expect(count, JSON.stringify(fail.mock.calls)).toBe(4), {
        timeout: 20000,
      });
      await vi.waitFor(() => expect(log).toHaveBeenCalledWith("voice why=goodbye-complete"), {
        timeout: 8000,
      });
      expect(log).toHaveBeenCalledWith("voice why=mode-off");
      expect(synthesize.mock.calls.map(([text]) => text)).toEqual([
        "Interactive mode enabled, building context",
        "I’m listening",
        "Five.",
        "Goodbye",
      ]);
      expect(answer).toHaveBeenCalledTimes(1);
      expect(stop).toHaveBeenCalledWith(1);
      expect(stop).toHaveBeenCalledWith(0);
      expect(stop).toHaveBeenCalledTimes(2);
      expect(frame.mock.calls.every(([generation]) => [0, 2].includes(generation))).toBe(true);
      expect(frame.mock.calls.some(([generation]) => generation === 2)).toBe(true);
      expect(frame.mock.calls.length).toBeGreaterThan(0);
      expect(frame.mock.calls.length * 1920).toBeLessThan(speech.length);
      expect(fail).not.toHaveBeenCalled();
    } finally {
      close?.();
      group?.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
  30000,
);
