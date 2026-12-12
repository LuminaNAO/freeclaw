import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createParecRecorder, CALL_RECORDER_COMMAND } from "../call-notes/recorder.js";
import type { OpenClawConfig } from "../config/config.js";
import { transcribeAudioFile } from "../media-understanding/transcribe-audio.js";
import { createSignalCallNotes } from "./call-notes.js";

// signal-call-notes §4, the one real-audio test: a sentence synthesized with local TTS is played
// into a PulseAudio null sink, recorded from its .monitor with the real recorder command (parec),
// and transcribed through freeclaw's own transcribeAudioFile with the host's local STT as the
// tools.media.audio CLI model. Driven through the call-notes manager (fake signal-cli RPC), so
// the posted transcript is what a caller would see. Skips, saying why, where the host lacks
// PulseAudio, TTS or a local STT. Nothing leaves the box.
//
// Local STT discovery: CALL_NOTES_STT_BIN + CALL_NOTES_STT_MODEL, else `fe-stt` on PATH or
// /opt/whisper-cpp/*/fe-stt with a ggml model next to it (usage: fe-stt -m <model> -l <lang>
// <media> <outdir>).

const SENTENCE = "The quarterly budget meeting moves to Thursday afternoon.";
const KEY_WORDS = ["budget", "meeting", "thursday"];

function have(cmd: string): boolean {
  return spawnSync("sh", ["-c", 'command -v "$1" >/dev/null 2>&1', "sh", cmd]).status === 0;
}

function findLocalStt(): { bin: string; model: string } | undefined {
  const envBin = process.env.CALL_NOTES_STT_BIN?.trim();
  const envModel = process.env.CALL_NOTES_STT_MODEL?.trim();
  if (envBin && envModel) {
    return { bin: envBin, model: envModel };
  }
  const candidates: string[] = [];
  const onPath = spawnSync("sh", ["-c", "command -v fe-stt"], { encoding: "utf8" }).stdout?.trim();
  if (onPath) {
    candidates.push(fs.realpathSync(onPath));
  }
  const base = "/opt/whisper-cpp";
  if (fs.existsSync(base)) {
    for (const entry of fs.readdirSync(base)) {
      candidates.push(path.join(base, entry, "fe-stt"));
    }
  }
  for (const bin of candidates) {
    const modelsDir = path.join(path.dirname(bin), "models");
    if (!fs.existsSync(bin) || !fs.existsSync(modelsDir)) {
      continue;
    }
    const models = fs
      .readdirSync(modelsDir)
      .filter((name) => /^ggml-.*\.bin$/.test(name))
      .toSorted((a, b) => Number(b.includes("turbo")) - Number(a.includes("turbo")));
    if (models[0]) {
      return { bin, model: path.join(modelsDir, models[0]) };
    }
  }
  return undefined;
}

function pulseUp(): boolean {
  return have("pactl") && spawnSync("pactl", ["info"], { stdio: "ignore" }).status === 0;
}

const stt = findLocalStt();
const missing = [
  !pulseUp() ? "a running PulseAudio/PipeWire-Pulse server (pactl info)" : undefined,
  !have(CALL_RECORDER_COMMAND) ? CALL_RECORDER_COMMAND : undefined,
  !have("paplay") ? "paplay" : undefined,
  !have("espeak-ng") ? "espeak-ng" : undefined,
  !stt ? "a local STT (fe-stt or CALL_NOTES_STT_BIN/CALL_NOTES_STT_MODEL)" : undefined,
].filter(Boolean);
const skipReason = missing.length > 0 ? `real-audio test skipped: needs ${missing.join(", ")}` : "";
if (skipReason) {
  console.warn(skipReason);
}

describe.skipIf(Boolean(skipReason))("signal call notes real audio", () => {
  const sinkName = `fc_callnotes_test_${process.pid}`;
  let moduleId: string | undefined;
  let root: string;

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "callnotes-audio-"));
    moduleId = execFileSync(
      "pactl",
      [
        "load-module",
        "module-null-sink",
        `sink_name=${sinkName}`,
        "rate=48000",
        "channels=1",
        `sink_properties=device.description=${sinkName}`,
      ],
      { encoding: "utf8" },
    ).trim();
  });

  afterAll(() => {
    if (moduleId) {
      spawnSync("pactl", ["unload-module", moduleId], { stdio: "ignore" });
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("records a spoken sentence from the sink monitor and the local STT hears the key words", async () => {
    const speech = path.join(root, "speech.wav");
    execFileSync("espeak-ng", ["-s", "150", "-w", speech, SENTENCE]);
    const posts: string[] = [];
    const files: Array<{ caption: string; body: string }> = [];
    const turns: string[] = [];
    const errors: string[] = [];
    const rpcMethods: string[] = [];
    const audioRoot = path.join(root, "state", "call-notes");
    const cfg = {
      tools: {
        media: {
          audio: {
            models: [
              {
                type: "cli",
                command: stt?.bin,
                args: ["-m", stt?.model, "-l", "en", "{{MediaPath}}", "{{OutputDir}}"],
                timeoutSeconds: 180,
              },
            ],
          },
        },
      },
    } as unknown as OpenClawConfig;
    let recordedPath = "";
    const notes = createSignalCallNotes({
      allowFrom: new Set(["aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"]),
      maxCallMs: 5 * 60_000,
      keepAudio: false,
      audioRoot,
      rpc: async (method) => {
        rpcMethods.push(method);
        return method === "listCalls" ? [] : {};
      },
      startRecorder: async (params) => {
        recordedPath = params.filePath;
        return await createParecRecorder()(params);
      },
      transcribe: async ({ filePath }) =>
        await transcribeAudioFile({
          filePath,
          cfg,
          mime: "audio/wav",
          localPathRoots: [audioRoot],
        }),
      postToChat: async (_peer, text) => {
        posts.push(text);
      },
      postFileToChat: async (_peer, file) => {
        files.push({ caption: file.caption, body: fs.readFileSync(file.path, "utf8") });
      },
      transcriptRoot: path.join(root, "call-transcripts"),
      handToSession: async (_peer, text) => {
        turns.push(text);
      },
      log: () => {},
      error: (m) => errors.push(m),
      stuckCheckMs: 1,
    });

    notes.onCallEvent({
      callId: "4242",
      state: "RINGING_INCOMING",
      uuid: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      isOutgoing: false,
    });
    notes.onCallEvent({ callId: "4242", state: "CONNECTED", outputDeviceName: sinkName });
    await notes.idle();
    expect(errors).toEqual([]);
    expect(fs.statSync(recordedPath).mode & 0o777).toBe(0o600);

    // The remote voice: played into the tunnel's (here: the null sink's) output device.
    await new Promise<void>((resolve, reject) => {
      const play = spawn("paplay", [`--device=${sinkName}`, speech], { stdio: "ignore" });
      play.once("error", reject);
      play.once("exit", (code) =>
        code === 0 ? resolve() : reject(new Error(`paplay exited ${code}`)),
      );
    });
    await new Promise((r) => setTimeout(r, 400));
    notes.onCallEvent({ callId: "4242", state: "ENDED", reason: "remote_hangup" });
    await notes.idle();

    expect(errors).toEqual([]);
    expect(rpcMethods).toEqual(["acceptCall", "listCalls", "listCalls"]);
    expect(posts).toHaveLength(0);
    expect(files).toHaveLength(1);
    expect(files[0]?.caption).toMatch(/^Call notes \(0:0\d\): transcript attached\.$/);
    const heard = (files[0]?.body ?? "").toLowerCase();
    for (const word of KEY_WORDS) {
      expect(heard).toContain(word);
    }
    expect(turns[0]).toMatch(/^\[Signal voice call, 0:0\d\] /);
    // Deleted after a successful transcript.
    expect(fs.existsSync(recordedPath)).toBe(false);
  }, 240_000);
});
