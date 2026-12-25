import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it, vi, expect } from "vitest";
import { startVoiceWorker } from "../call-notes/voice-worker.js";
import { transcribeAudioFile } from "../media-understanding/transcribe-audio.js";
import { callVoiceDefaults, setupCallVoice } from "./call-voice-defaults.js";
import { voiceOps } from "./voice-ops.js";

it("resolves installed defaults independent of cwd and retains explicit transport", () => {
  const env = { XDG_DATA_HOME: "/fixture" };
  const { settings } = callVoiceDefaults({}, {}, env);
  expect(settings.python).toBe("/fixture/freeclaw/signal-call-kit/voice-v1/bin/python");
  expect(fs.existsSync(settings.worker)).toBe(true);
  const interactive = { python: "/override/python", worker: "/override/worker", name: "Sam" };
  const cfg = { tools: { media: { audio: { enabled: false } } } };
  const result = callVoiceDefaults(cfg, { speechPortal: "speech", interactive }, env);
  expect(result.settings).toEqual(interactive);
  expect(result.transcription).toBe(cfg);
  expect(result.synthesis).toBeUndefined();
});

it("names the failed step and its real cause, without secrets", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "setup-voice-"));
  try {
    fs.writeFileSync(
      path.join(root, "uv"),
      "#!/bin/sh\necho 'no route to https://user:hidden@index.example/simple' >&2\nexit 2\n",
      { mode: 0o700 },
    );
    const failed = await setupCallVoice(
      { channels: { signal: { callNotes: { enabled: true } } } },
      { PATH: `${root}:${process.env.PATH}`, XDG_DATA_HOME: root },
    ).catch((err: unknown) => err);
    expect(failed).toMatchObject({
      step: "speech: Python 3.12",
      message: "no route to https://***@index.example/simple",
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("installs no local speech when a portal speaks", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "setup-voice-"));
  try {
    const env = { XDG_DATA_HOME: root, PATH: root + ":" + process.env.PATH };
    const { python } = callVoiceDefaults({}, {}, env).settings;
    fs.writeFileSync(
      path.join(root, "uv"),
      `#!/bin/sh\necho "$@" >> "${root}/actions"\nmkdir -p "${path.dirname(python)}"\nln -sf /bin/true "${python}"`,
      { mode: 0o700 },
    );
    const callNotes = { enabled: true, tunnelBin: "/kit/direct", speechPortal: "speech" };
    await setupCallVoice({ channels: { signal: { callNotes } } }, env);
    const actions = fs.readFileSync(path.join(root, "actions"), "utf8");
    expect(actions).toContain("requirements-call-voice.txt");
    expect(actions).not.toMatch(/whisper|kokoro/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Offline: installed Pipecat interpreter, Whisper executable and cached base.pt.
it.skipIf(!process.env.CALL_VOICE_PYTHON || !process.env.CALL_VOICE_WHISPER)(
  "recognizes real spoken activation and off with no interactive settings",
  async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "default-speech-"));
    const env = { XDG_DATA_HOME: root };
    const { python } = callVoiceDefaults({}, {}, env).settings;
    fs.mkdirSync(path.dirname(python), { recursive: true });
    fs.writeFileSync(
      python,
      `#!/bin/sh
exec "${process.env.CALL_VOICE_PYTHON}" "$@"`,
      { mode: 0o700 },
    );
    fs.symlinkSync(process.env.CALL_VOICE_WHISPER!, path.join(path.dirname(python), "whisper"));
    const { settings, transcription } = callVoiceDefaults({}, {}, env);
    const log = vi.fn(),
      fail = vi.fn(),
      synthesize = vi.fn(async (_text: string) => Buffer.alloc(1920));
    const ops = voiceOps({
      cfg: { messages: { tts: { kokoro: { enabled: true, scriptPath: "/fixture" } } } },
      settings,
      accountId: "default",
      conversation: { kind: "direct", peer: { id: "peer" } },
      root,
      members: () => [],
      access: async () => ({ allowed: true }),
      label: () => "Caller",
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
    });
    const capture = path.join(root, "capture");
    fs.writeFileSync(
      capture,
      `#!/usr/bin/env node
const fs=require('node:fs');let i=0,b=Buffer.alloc(0);setInterval(()=>{const f=__filename+i;if(!b.length&&fs.existsSync(f)){b=fs.readFileSync(f);i++}process.stdout.write(b.subarray(0,640));b=b.subarray(640)},20);`,
      { mode: 0o700 },
    );
    const listener = startVoiceWorker({
      ...settings,
      monitor: { outputDevice: "signal_output_1", speaker: "peer", command: capture },
      port: {
        frame: () => {},
        stop: () => {},
      },
      ops: {
        ...ops,
        seed: async () => ({ answer: async () => {}, close: async () => {} }),
        synthesize,
      },
    });
    try {
      for (const [i, mode] of ["on", "off"].entries()) {
        const wav = execFileSync("espeak", [
          "--stdout",
          "-s",
          "140",
          `Okay, interactive mode ${mode}.`,
        ]);
        const pcm = execFileSync(
          "ffmpeg",
          ["-loglevel", "error", "-i", "-", "-ar", "16000", "-ac", "1", "-f", "s16le", "-"],
          { input: wav },
        );
        fs.writeFileSync(
          capture + i,
          Buffer.concat([Buffer.alloc(16000), pcm, Buffer.alloc(64000)]),
        );
        await vi.waitFor(
          () =>
            expect(
              synthesize.mock.calls.map(([line]) => line),
              JSON.stringify([log.mock.calls, fail.mock.calls]),
            ).toContain(i ? "Goodbye" : "I'm listening"),
          { timeout: 30000 },
        );
      }
      expect(fail).not.toHaveBeenCalled();
    } finally {
      await listener.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
  75000,
);

it("provisions both local speech dependencies and the worker without writing interactive config", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "setup-voice-"));
  try {
    const env = { XDG_DATA_HOME: root, PATH: root + ":" + process.env.PATH };
    const cfg = {
      channels: { signal: { callNotes: { enabled: true, tunnelBin: "/kit/direct" } } },
    };
    const { settings } = callVoiceDefaults(cfg, {}, env);
    const bin = path.dirname(settings.python);
    fs.writeFileSync(
      path.join(root, "uv"),
      `#!/bin/sh
echo "$@" >> "${root}/actions"
mkdir -p "${bin}"
ln -sf /bin/true "${settings.python}"
ln -sf /bin/true "${bin}/whisper"`,
      { mode: 0o700 },
    );
    await setupCallVoice(cfg, env);
    const actions = fs.readFileSync(path.join(root, "actions"), "utf8");
    for (const dep of ["requirements-call-voice.txt", "openai-whisper", "kokoro=="]) {
      expect(actions).toContain(dep);
    }
    const installed = callVoiceDefaults(cfg, {}, env);
    expect(installed.synthesis?.python).toBe(settings.python);
    expect(installed.transcription.tools?.media?.audio?.models?.[0].command).toBe(
      path.join(bin, "whisper"),
    );
    expect(cfg.channels.signal.callNotes).toEqual({ enabled: true, tunnelBin: "/kit/direct" });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
