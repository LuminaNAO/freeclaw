import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { startVoiceWorker } from "../call-notes/voice-worker.js";
import type { VoiceOps } from "../call-notes/voice.js";
import { transcribeAudioFile } from "../media-understanding/transcribe-audio.js";
import { callVoiceDefaults } from "./call-voice-defaults.js";
import { groupVoice } from "./voice-group.js";
import { voiceOps } from "./voice-ops.js";

// Real espeak audio -> real Pipecat/Silero -> real Whisper base (installed default path).
// Only the answering model, context preparation and TTS output are stubbed.
it
  .skipIf(!process.env.CALL_VOICE_PYTHON || !process.env.CALL_VOICE_WHISPER)
  .each(["direct", "group"] as const)(
  "%s: on/off/on/off/on by real recognised speech",
  async (kind) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cycles-audio-"));
    const env = { XDG_DATA_HOME: root };
    const { python } = callVoiceDefaults({}, {}, env).settings;
    fs.mkdirSync(path.dirname(python), { recursive: true });
    fs.writeFileSync(python, `#!/bin/sh\nexec "${process.env.CALL_VOICE_PYTHON}" "$@"`, {
      mode: 0o700,
    });
    fs.symlinkSync(process.env.CALL_VOICE_WHISPER!, path.join(path.dirname(python), "whisper"));
    const { settings, transcription } = callVoiceDefaults({}, {}, env);
    const fail = vi.fn(),
      log = vi.fn();
    const frames: { gen: number; at: number }[] = [];
    const heard: string[] = [];
    const send = (msg: Record<string, unknown>) => {
      if (msg.type === "voiceAudio") {
        frames.push({ gen: Number(msg.generation), at: Date.now() });
      }
      return true;
    };
    const group =
      kind === "group"
        ? groupVoice({
            members: new Set(["peer"]),
            self: "self",
            rpc: async () => {},
            send,
            error: fail,
          })
        : undefined;
    group?.observe({ type: "participants", participants: [{ aci: "peer", demuxId: 1 }] }, 10);
    group?.observe({ type: "voiceReady" }, 20);
    group?.observe({ type: "speaking", state: "start", aci: "peer", demuxId: 1, agoMs: 0 }, 30);
    const base = voiceOps({
      cfg: { messages: { tts: { kokoro: { enabled: true, scriptPath: "/fixture" } } } },
      settings: { ...settings, name: "Sam" },
      accountId: "default",
      conversation:
        kind === "direct"
          ? { kind, peer: { id: "peer" } }
          : { kind, groupId: "fixture", startedBy: { id: "peer" } },
      root,
      allowed: async () => true,
      log,
      fail,
      transcribe: (filePath) =>
        transcribeAudioFile({
          filePath,
          cfg: {
            ...transcription,
            tools: { media: { audio: { ...transcription.tools?.media?.audio, language: "en" } } },
          },
          localPathRoots: [root],
          mime: "audio/wav",
        }),
    } as Parameters<typeof voiceOps>[0]);
    const answer = vi.fn<VoiceOps["answer"]>(async (q, say) =>
      say(/story/i.test(q.text) ? "Long reply." : "Short."),
    );
    const prepare = vi.fn(async () => true);
    const capture = path.join(root, "capture");
    fs.writeFileSync(
      capture,
      `#!/usr/bin/env node
const fs=require('node:fs');let i=0,b=Buffer.alloc(0),on=false;setInterval(()=>{const f=__filename+i;if(!b.length&&!on&&fs.existsSync(f)){b=fs.readFileSync(f);on=true}
if(b.length){let c=b.subarray(0,640);b=b.subarray(640);if(c.length<640)c=Buffer.concat([c,Buffer.alloc(640-c.length)]);process.stdout.write(c);if(!b.length){fs.writeFileSync(f+'.tmp',String(Date.now()));fs.renameSync(f+'.tmp',f+'.end');on=false;i++}}else process.stdout.write(Buffer.alloc(640))},20);`,
      { mode: 0o700 },
    );
    const close = startVoiceWorker({
      ...settings,
      captureCommand: capture,
      outputDevice: "signal_output_1",
      port: group?.port ?? {
        frame: (gen) => void frames.push({ gen, at: Date.now() }),
        stop: () => {},
        speaker: () => "peer",
        settleMs: 0,
      },
      ops: {
        ...base,
        name: "Sam",
        conversationKind: kind,
        prepare,
        catchUp: async () => {},
        answer,
        human: (_f, _t, _s, text) => void heard.push(text),
        synthesize: async (text) => Buffer.alloc(text === "Long reply." ? 5760000 : 1920, 1),
      },
    });
    let n = 0;
    const speak = async (line: string) => {
      const pcm = execFileSync(
        "ffmpeg",
        [
          "-loglevel",
          "error",
          "-i",
          "-",
          "-af",
          "areverse,silenceremove=start_periods=1:start_threshold=-50dB,areverse",
          "-ar",
          "16000",
          "-ac",
          "1",
          "-f",
          "s16le",
          "-",
        ],
        { input: execFileSync("espeak", ["--stdout", "-s", "140", line]) },
      );
      const f = capture + n++;
      const before = heard.length;
      fs.writeFileSync(f + ".part", pcm);
      fs.renameSync(f + ".part", f);
      await vi.waitFor(() => expect(fs.existsSync(f + ".end")).toBe(true), { timeout: 20000 });
      const end = Number(fs.readFileSync(f + ".end", "utf8"));
      await vi.waitFor(() => expect(heard.length, `unheard: ${line}`).toBeGreaterThan(before), {
        timeout: 30000,
      });
      return end;
    };
    const count = (why: string) => log.mock.calls.filter(([m]) => m === `voice why=${why}`).length;
    const playing = async () => {
      const c = frames.length;
      await delay(300);
      return frames.length > c;
    };
    const report: Record<string, unknown>[] = [];
    try {
      for (const cycle of [1, 2, 3]) {
        const onEnd = await speak("Okay, interactive mode on.");
        await vi.waitFor(() => expect(count("ready")).toBe(cycle), { timeout: 20000 });
        const readyMs = Date.now() - onEnd;
        await speak("Sam, please tell me a long story about the sea.");
        await vi.waitFor(async () => expect(await playing()).toBe(true), { timeout: 10000 });
        const gen = frames.at(-1)!.gen;
        const of = () => frames.filter((f) => f.gen === gen);
        await speak("Interrupt.");
        const c0 = of().length;
        await delay(300);
        const oldKeywordCuts = of().length === c0;
        const interrupts = count("interrupt");
        const cutEnd = await speak("Stop speaking.");
        expect(count("interrupt"), `cut recognition: ${heard.at(-1)}`).toBe(interrupts + 1);
        await delay(500);
        const c1 = of().length;
        await delay(500);
        const stopped = of().length === c1;
        const cutMs = of().at(-1)!.at - cutEnd;
        const laterFrames = frames.filter((f) => f.gen > gen).length;
        report.push({ kind, cycle, readyMs, cutMs, oldKeywordCuts, stopped, laterFrames });
        expect(oldKeywordCuts).toBe(false);
        expect(stopped).toBe(true);
        if (cycle < 3) {
          await speak("Okay, interactive mode off.");
          expect(heard.at(-1), "off recognition").toMatch(/mode off/iu);
          await vi.waitFor(() => expect(count("goodbye-complete")).toBe(cycle), { timeout: 10000 });
          const c = frames.length;
          await speak("This is an ordinary note.");
          await delay(500);
          expect(frames.length).toBe(c);
        }
      }
      expect(prepare).toHaveBeenCalledTimes(3);
      expect(fail).not.toHaveBeenCalled();
    } finally {
      if (process.env.PROBE_OUT) {
        fs.writeFileSync(
          path.join(process.env.PROBE_OUT, `${kind}.json`),
          JSON.stringify(
            {
              report,
              asked: answer.mock.calls.map(([q]) => q.text),
              heard,
              fails: fail.mock.calls,
            },
            null,
            1,
          ),
        );
      }
      await close();
      group?.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
  400000,
);
