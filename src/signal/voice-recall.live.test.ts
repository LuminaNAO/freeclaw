import { execFileSync } from "node:child_process";
// Operator only. Export VOICE_CHAT_URL and VOICE_SPEECH_URL (trusted provider /v1 bases),
// VOICE_CHAT_KEY and VOICE_SPEECH_KEY via the secret environment, then from the repo:
// TMPDIR=/path/to/disk pnpm exec vitest run --config vitest.live.config.ts src/signal/voice-recall.live.test.ts
// Supply VOICE_KOKORO_VOICE, VOICE_KOKORO_LANG and VOICE_KOKORO_SPEED from the actual operator configuration.
// Requires espeak and ffmpeg. Synthetic direct call only: no Signal connection or existing sessions.
import fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it } from "vitest";
import {
  cleanupEmbeddedPiRunnerTestWorkspace,
  createEmbeddedPiRunnerTestWorkspace,
} from "../agents/test-helpers/pi-embedded-runner-e2e-fixtures.js";
import { createVoiceSession } from "../call-notes/voice.js";
import type { OpenClawConfig } from "../config/config.js";
import { speechPortal } from "../media/speech-portal.js";
import { visibleSignalTurns } from "./voice-context.js";
import { voiceOps } from "./voice-ops.js";

function required(name: string) {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing ${name}`);
  }
  return value;
}
function audio(text: string) {
  const input = execFileSync("espeak", ["--stdout", "-s", "140", text]);
  return execFileSync(
    "ffmpeg",
    [
      "-nostdin",
      "-loglevel",
      "error",
      "-i",
      "pipe:0",
      "-ar",
      "16000",
      "-ac",
      "1",
      "-f",
      "s16le",
      "pipe:1",
    ],
    { input },
  );
}

it.each([false, true])(
  "speaks call facts, recalls written facts after a tool turn and says goodbye, chat: %s",
  async (withChat) => {
    const providers = {
      "cloudburst-deepseek-flash": {
        baseUrl: required("VOICE_CHAT_URL"),
        apiKey: required("VOICE_CHAT_KEY"),
        api: "openai-completions" as const,
        models: [
          {
            id: "deepseek-flash",
            name: "deepseek-flash",
            reasoning: true,
            input: ["text" as const],
            contextWindow: 32000,
            maxTokens: 2048,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          },
        ],
      },
      speech: {
        baseUrl: required("VOICE_SPEECH_URL"),
        apiKey: required("VOICE_SPEECH_KEY"),
        models: [],
      },
    };
    const ws = await createEmbeddedPiRunnerTestWorkspace("direct-recall-");
    const cfg: OpenClawConfig = {
      models: { providers },
      tools: { allow: ["read"], fs: { workspaceOnly: true } },
      messages: {
        tts: {
          kokoro: {
            voice: required("VOICE_KOKORO_VOICE"),
            lang: required("VOICE_KOKORO_LANG"),
            speed: Number(required("VOICE_KOKORO_SPEED")),
          },
        },
      },
      channels: { signal: { dmHistoryLimit: 1 } },
      session: { store: `${ws.tempRoot}/sessions.json` },
      agents: { list: [{ id: "main", workspace: ws.workspaceDir, agentDir: ws.agentDir }] },
    };
    fs.writeFileSync(`${ws.workspaceDir}/sample.txt`, "The sample animal is a dolphin.");
    const peer = "11111111-1111-4111-8111-111111111111";
    const store = `${ws.tempRoot}/sessions.json`;
    const key = `agent:main:signal:direct:uuid:${peer}`;
    if (withChat) {
      fs.writeFileSync(
        store,
        JSON.stringify({ [key]: { sessionId: "original", updatedAt: Date.now() } }),
      );
      const index = visibleSignalTurns("fixture");
      index.append(store, key, `uuid:${peer}`, "sender", "Let us plan the picnic for Friday.");
      index.append(store, key, `uuid:${peer}`, "assistant", "What fruit should we bring?");
      index.append(store, key, `uuid:${peer}`, "sender", "Please bring mango for our picnic.");
      fs.writeFileSync(
        store,
        JSON.stringify({
          [key]: {
            sessionId: "rotated",
            updatedAt: Date.now(),
            signalVisibleEpoch: { sessionId: "rotated", id: "original" },
          },
        }),
      );
    }
    const stages = new Set<string>();
    const log = (line: string) => {
      stages.add(line);
    };
    const played: string[] = [];
    const heard: string[] = [];
    const frames: Buffer[] = [];
    const ops = voiceOps({
      cfg,
      root: ws.tempRoot,
      accountId: "fixture",
      visible: visibleSignalTurns("fixture").read,
      conversation: { kind: "direct", peer: { id: peer } },
      settings: { model: "cloudburst-deepseek-flash/deepseek-flash", name: "TestClaw" },
      log,
      fail: () => log("failed"),
      allowed: async (id) => id === peer,
      portal: speechPortal(cfg, "speech", log),
      transcribe: async () => {
        throw new Error("expected speech portal");
      },
    });
    const session = createVoiceSession(
      { speaker: () => peer, settleMs: 0, frame: (_id, pcm) => frames.push(pcm), stop: () => {} },
      {
        ...ops,
        human: (_from, _to, _speaker, text) => heard.push(text),
        played: (_at, pcm, text) => {
          if (text && pcm.some(Boolean)) {
            played.push(text);
          }
        },
      },
    );
    let at = 0;
    async function say(text: string) {
      frames.length = 0;
      stages.delete("voice why=playback-complete");
      const pcm = audio(text);
      session.interrupt();
      session.turn(pcm, at, at + pcm.length / 32);
      at += pcm.length / 32 + 1000;
      await session.drain();
    }
    async function wait(stage: string) {
      const until = Date.now() + 95000;
      while (!stages.has(`voice why=${stage}`)) {
        if (
          Date.now() > until ||
          stages.has("failed") ||
          stages.has("voice why=response-failed") ||
          [...stages].some((s) => s.includes("context-failed"))
        ) {
          throw new Error(`Failed awaiting ${stage}`);
        }
        await delay(50);
      }
    }
    // Verify what was actually emitted at the transport, not just the model or TTS input.
    async function listen() {
      const pcm = Buffer.concat(frames);
      expect(pcm.some(Boolean)).toBe(true);
      return ops.transcribe(pcm, new AbortController().signal, 48000);
    }
    try {
      await say("The test word is violet. Okay, interactive mode on.");
      expect(heard).toHaveLength(1);
      expect(heard[0]).toMatch(/\bviolet\b/i);
      expect(stages.has("voice why=mode-on")).toBe(true);
      await wait("ready");
      expect(played).toEqual([
        "Interactive mode enabled, building context",
        withChat ? "I’m listening" : "Chat history is unavailable. I’m listening",
      ]);
      await say("What test word did I say before activation? Say only the word.");
      await wait("playback-complete");
      expect(await listen()).toMatch(/\bviolet\b/i);
      if (withChat) {
        await say("Read the file sample dot text in your workspace. Say only the animal in it.");
        await wait("playback-complete");
        expect(await listen()).toMatch(/\bdolphin\b/i);
        await say(
          "Summarize our written direct messages before this call. Include the day and fruit.",
        );
        await wait("playback-complete");
        expect(heard.join(" ")).not.toMatch(/mango|friday|dolphin/i);
        const summary = await listen();
        expect(summary).toMatch(/\bmango(es|s)?\b/i);
        expect(summary).toMatch(/\bfriday\b/i);
        expect(summary).not.toMatch(/group|unavailable|no access/i);
      }
      await say("Okay, interactive mode off.");
      await wait("goodbye-complete");
      expect(played.at(-1)).toBe("Goodbye");
      expect(await listen()).toMatch(/\bgood[ -]?bye\b/i);
    } finally {
      session.close();
      await cleanupEmbeddedPiRunnerTestWorkspace(ws);
    }
  },
  540000,
);
