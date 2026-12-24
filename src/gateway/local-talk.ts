import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { createInterface } from "node:readline";
import { resolveAgentDir, resolveDefaultAgentId } from "../agents/agent-scope.js";
import { formatCallTranscriptBody } from "../call-notes/format.js";
import { agentNotes, callPrompt } from "../call-notes/review.js";
import { voiceNotes } from "../call-notes/voice-notes.js";
import { startVoiceWorker } from "../call-notes/voice-worker.js";
import { loadConfig } from "../config/config.js";
import { resolveStateDir } from "../config/paths.js";
import { resolveMainSessionKey } from "../config/sessions.js";
import { resolveOpenClawPackageRootSync } from "../infra/openclaw-root.js";
import { transcribeAudioFile } from "../media-understanding/transcribe-audio.js";
import { speechPortal } from "../media/speech-portal.js";
import { callVoiceDefaults } from "../signal/call-voice-defaults.js";
import { voiceOps } from "../signal/voice-ops.js";
import { GATEWAY_CLIENT_NAMES, INTERNAL_MESSAGE_CHANNEL } from "../utils/message-channel.js";
import { chatHandlers } from "./server-methods/chat.js";
import type { GatewayRequestHandlerOptions } from "./server-methods/types.js";

export function openTalk(
  opts: GatewayRequestHandlerOptions,
  live: () => void,
  ended: (error?: string) => void,
) {
  const { context, client } = opts;
  if (!client) {
    throw new Error("Missing operator");
  }
  const connect = client.connect;
  const cfg = loadConfig();
  const sessionKey = resolveMainSessionKey(cfg);
  const config = cfg.channels?.signal?.callNotes ?? {};
  const { settings, transcription, synthesis } = callVoiceDefaults(cfg, config);
  const pkg = resolveOpenClawPackageRootSync({ moduleUrl: import.meta.url });
  if (!pkg) {
    throw new Error("Missing voice scripts");
  }
  const log = (line: string) => context.logGateway.info(line);
  const notes = voiceNotes(Date.now(), () => "Operator");
  let listener: ReturnType<typeof startVoiceWorker> | undefined;
  let capture: ChildProcess | undefined;
  let player: ReturnType<typeof play> | undefined;
  let closing: Promise<void> | undefined;
  let stopping = false;
  let started = false;
  let listening: (() => void) | undefined;
  let input = "",
    output = "";
  const owner = spawn(
    settings.python,
    ["-I", path.join(pkg, "scripts/talk-audio.py"), resolveStateDir()],
    { stdio: ["pipe", "pipe", "ignore"] },
  );
  const gone = new Promise<void>((resolve) => owner.once("close", () => resolve()));
  const lines = createInterface({ input: owner.stdout });
  owner.on("error", () => fail("Voice kit missing"));
  owner.stdin.on("error", () => fail("Audio unavailable"));
  owner.on("exit", () => fail("Audio unavailable"));
  lines.on("line", (line) => {
    if (closing) {
      return;
    }
    try {
      if (!listener) {
        setup(line);
      } else if (line === "ready") {
        record();
      }
    } catch {
      fail("Check voice setup");
    }
  });
  function setup(root: string) {
    input = path.basename(root) + "_in";
    output = path.basename(root) + "_out";
    const ops = voiceOps({
      cfg,
      root,
      settings,
      synthesis,
      log,
      fail: (reason) => {
        log(reason);
        fail(listening ? "Audio unavailable" : "Voice worker failed");
      },
      conversation: { kind: "local", scopes: connect.scopes ?? [] },
      label: notes.name,
      portal: config.speechPortal ? speechPortal(cfg, config.speechPortal, log) : undefined,
      transcribe: (filePath, signal) =>
        transcribeAudioFile({
          filePath,
          signal,
          cfg: transcription,
          agentDir: resolveAgentDir(cfg, resolveDefaultAgentId(cfg)),
          mime: "audio/wav",
          localPathRoots: [root],
          context: { sessionKey, channel: INTERNAL_MESSAGE_CHANNEL, chatType: "direct" },
        }),
    });
    listener = startVoiceWorker({
      ...settings,
      ready: (done) => {
        listening = done;
        owner.stdin.write("start\n");
      },
      port: {
        frame: (_, pcm) => {
          if (!player || player.stdin.writableEnded) {
            player = play();
          }
          if (!player.stdin.write(pcm)) {
            fail("Speaker unavailable");
          }
        },
        stop: () => {
          player?.kill();
          player = undefined;
        },
        drain: () => player?.stdin.end(),
      },
      ops: {
        ...ops,
        hangup: () => void close(),
        onOff: () => finishPlayback(),
        onError: fail,
        request: notes.request,
        tool: notes.tool,
        outcome: notes.outcome,
        human: notes.human,
        played: (at, pcm, text) =>
          notes.played(at, pcm, text, (audio) =>
            ops.transcribe(audio, new AbortController().signal, 48000),
          ),
      },
    });
  }
  function args(target: string, rate: number) {
    return [
      "--target",
      target,
      "-P",
      // Never a volume or mute the audio server remembers from another stream.
      "{ node.dont-fallback = true node.dont-reconnect = true state.restore-props = false }",
      "--raw",
      "--rate",
      String(rate),
      "--channels",
      "1",
      "--format",
      "s16",
      "--latency",
      "20ms",
      "-",
    ];
  }
  function record() {
    const child = spawn("pw-cat", ["-r", ...args(input, 16000)], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    capture = child;
    child.on("error", () => fail("Microphone unavailable"));
    child.on("exit", () => {
      if (capture === child) {
        fail("Microphone unavailable");
      }
    });
    child.stdout.on("data", (pcm: Buffer) => {
      if (stopping || closing) {
        return;
      }
      if (!started) {
        started = true;
        listening?.();
        live();
        void listener?.activate();
      }
      listener?.hear(0, "operator", Date.now() - pcm.length / 32, pcm);
    });
  }
  function play() {
    const child = spawn("pw-cat", ["-p", ...args(output, 48000)], {
      stdio: ["pipe", "ignore", "ignore"],
    });
    const error = () => {
      if (player === child) {
        fail("Speaker unavailable");
      }
    };
    child.stdin.on("error", error);
    child.on("error", error);
    child.on("exit", (code) => {
      if (code !== 0) {
        error();
      }
      if (player === child) {
        player = undefined;
      }
    });
    return child;
  }
  function finishPlayback() {
    if (player) {
      player.once("close", () => void close());
    } else {
      void close();
    }
  }
  function fail(reason: string) {
    void close(reason);
  }
  function close(error?: string) {
    return (closing ??= Promise.resolve().then(async () => {
      capture?.kill();
      player?.kill();
      try {
        await listener?.close();
        if (notes.used) {
          const { text, turns } = await notes.finish([], async () => ({ text: undefined }));
          // Start and end announcements alone are not a conversation.
          if (!turns.some((turn) => turn.speaker === "Operator" && turn.text.trim())) {
            return;
          }
          const document =
            formatCallTranscriptBody(text, turns, { timestamps: true }) +
            "\n\n" +
            agentNotes(notes.agentTurns());
          await chatHandlers["chat.send"]({
            ...opts,
            client: {
              connect: {
                ...connect,
                client: {
                  ...connect.client,
                  id: GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT,
                  displayName: "openclaw-tui",
                  mode: "ui",
                },
              },
            },
            params: {
              sessionKey,
              message: callPrompt(document, "local", []),
              idempotencyKey: randomUUID(),
            },
            respond: (ok) => {
              if (!ok) {
                log("Talk handover rejected");
              }
            },
          });
        }
      } catch {
        log("Talk handover failed");
      } finally {
        owner.stdin.end();
        await gone;
        ended(error);
      }
    }));
  }
  return {
    close,
    stop: () => {
      if (stopping || closing) {
        return;
      }
      stopping = true;
      if (!started) {
        void close();
        return;
      }
      capture?.kill();
      capture = undefined;
      listener?.off();
    },
  };
}
