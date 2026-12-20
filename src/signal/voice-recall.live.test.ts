import { execFileSync } from "node:child_process";
// Operator only. Export VOICE_CHAT_URL and VOICE_SPEECH_URL (trusted provider /v1 bases),
// VOICE_CHAT_KEY and VOICE_SPEECH_KEY via the secret environment, then from the repo:
// TMPDIR=/path/to/disk pnpm exec vitest run --config vitest.live.config.ts src/signal/voice-recall.live.test.ts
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
  "recalls first direct answer with written chat: %s",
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
      tools: { deny: ["*"] },
      session: { store: `${ws.tempRoot}/sessions.json` },
      agents: { list: [{ id: "main", workspace: ws.workspaceDir, agentDir: ws.agentDir }] },
    };
    const peer = "11111111-1111-4111-8111-111111111111";
    const store = `${ws.tempRoot}/sessions.json`;
    const key = `agent:main:signal:direct:uuid:${peer}`;
    if (withChat) {
      fs.writeFileSync(
        store,
        JSON.stringify({ [key]: { sessionId: "original", updatedAt: Date.now() } }),
      );
      visibleSignalTurns("fixture").append(
        store,
        key,
        `uuid:${peer}`,
        "sender",
        "The chat fruit is mango.",
      );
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
    const ops = voiceOps({
      cfg,
      root: ws.tempRoot,
      accountId: "fixture",
      visible: visibleSignalTurns("fixture").read,
      conversation: { kind: "direct", peer: { id: peer } },
      settings: { name: "TestClaw" },
      log,
      fail: () => log("failed"),
      allowed: async (id) => id === peer,
      portal: speechPortal(cfg, "speech", log),
      transcribe: async () => {
        throw new Error("expected speech portal");
      },
    });
    const session = createVoiceSession(
      { speaker: () => peer, settleMs: 0, frame: () => {}, stop: () => {} },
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
    try {
      await say("The secret color for this call is blue.");
      expect(heard[0]).toMatch(/\bblue\b/i);
      expect(played).toHaveLength(0);
      await say("Interactive mode on.");
      await wait("ready");
      expect(played).toEqual([
        "Interactive mode enabled, building context",
        withChat ? "I’m listening" : "Chat history is unavailable. I’m listening",
      ]);
      await say(
        withChat
          ? "What fruit did I mention in our written chat? Say only the fruit."
          : "What was the secret color I said before activation? Say only the color.",
      );
      expect(heard[2]).not.toMatch(/\bblue\b/i);
      await wait("playback-complete");
      expect(played.slice(2).join(" ").trim()).toMatch(withChat ? /^mango[.!]?$/i : /^blue[.!]?$/i);
      await say("Interactive mode off.");
      expect(stages.has("voice why=mode-off")).toBe(true);
    } finally {
      session.close();
      await cleanupEmbeddedPiRunnerTestWorkspace(ws);
    }
  },
  270000,
);
