import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
  resolveDefaultAgentId,
  resolveAgentDir,
  resolveAgentWorkspaceDir,
} from "../agents/agent-scope.js";
import { completeText } from "../agents/complete-text.js";
import { resolveAgentIdentity } from "../agents/identity.js";
import {
  resolveDefaultModelForAgent,
  resolveModelRefFromString,
} from "../agents/model-selection.js";
import type { RunEmbeddedPiAgentParams } from "../agents/pi-embedded-runner/run/params.js";
import { resolveAgentTimeoutMs } from "../agents/timeout.js";
import { resolveCommandAuthorization } from "../auto-reply/command-auth.js";
import {
  buildInboundMetaSystemPrompt,
  buildInboundUserContextPrefix,
} from "../auto-reply/reply/inbound-meta.js";
import { resolveElevatedPermissions } from "../auto-reply/reply/reply-elevated.js";
import { routeReply } from "../auto-reply/reply/route-reply.js";
import type { ElevatedLevel } from "../auto-reply/thinking.js";
import { SILENT_CONTROL_TOKENS } from "../auto-reply/tokens.js";
import type { CallConversationAccess } from "../call-notes/core.js";
import type { CallConversation, CallNotesTranscription } from "../call-notes/types.js";
import {
  voiceBrief,
  type VoiceAgent,
  type VoiceIntent,
  type VoiceOps,
} from "../call-notes/voice.js";
import { wavHeader } from "../call-notes/wav.js";
import { normalizeSignalMessagingTarget } from "../channels/plugins/normalize/signal.js";
import type { OpenClawConfig } from "../config/config.js";
import {
  resolveMainSessionKey,
  loadSessionStore,
  resolveSessionStoreEntry,
  resolveStorePath,
} from "../config/sessions.js";
import type { SignalCallNotesConfig } from "../config/types.signal.js";
import { loadJsonFile, saveJsonFile } from "../infra/json-file.js";
import { callAudio } from "../media/call-audio.js";
import type { speechPortal } from "../media/speech-portal.js";
import { kokoroTTS } from "../tts/tts-core.js";
import { resolveTtsConfig } from "../tts/tts.js";
import { INTERNAL_MESSAGE_CHANNEL, GATEWAY_CLIENT_NAMES } from "../utils/message-channel.js";
import { resolveSignalInboundRoute } from "./inbound-route.js";
import { readChatContext } from "./voice-context.js";
import { warmSpeech } from "./voice-warm.js";

type SignalVoice = {
  accountId: string;
  conversation: CallConversation;
  members: () => string[];
  access: (id: string) => Promise<CallConversationAccess>;
};
type LocalVoice = { conversation: { kind: "local"; scopes: string[] } };
type VoiceParams = {
  cfg: OpenClawConfig;
  settings: NonNullable<SignalCallNotesConfig["interactive"]>;
  root: string;
  synthesis?: { python: string; companion: string };
  portal?: ReturnType<typeof speechPortal>;
  transcribe: (filePath: string, signal: AbortSignal) => Promise<CallNotesTranscription>;
  label: (speaker: string | undefined) => string;
  log: VoiceOps["log"];
  fail: VoiceOps["fail"];
};

function signalChat(params: VoiceParams & SignalVoice) {
  const { cfg, accountId, conversation } = params;
  const group = conversation.kind === "group" ? conversation : undefined;
  const peer = conversation.kind === "direct" ? conversation.peer : undefined;
  const chat = group ? `group:${group.groupId}` : `signal:${peer?.id}`;
  const target = normalizeSignalMessagingTarget(chat) ?? chat;
  const { agentId, sessionKey } = resolveSignalInboundRoute({
    cfg,
    accountId,
    isGroup: Boolean(group),
    groupId: group?.groupId,
    senderPeerId: group ? `group:${group.groupId}` : `uuid:${peer?.id}`,
  });
  /** The message context an ordinary Signal message from this person would have. */
  function messageContext(id: string) {
    return {
      Provider: "signal",
      Surface: "signal",
      OriginatingChannel: "signal" as const,
      OriginatingTo: target,
      AccountId: accountId,
      ChatType: conversation.kind,
      From: chat,
      To: target,
      SessionKey: sessionKey,
      SenderId: `uuid:${id}`,
      SenderName: params.label(id),
      SenderMatchE164: peer?.number,
      GroupSubject: group?.groupName,
      Timestamp: Date.now(),
    };
  }
  const candidates = (speaker: string | undefined) => (speaker ? [speaker] : params.members());
  const isOwner = (id: string) =>
    resolveCommandAuthorization({ cfg, commandAuthorized: false, ctx: messageContext(id) })
      .senderIsOwner;
  /** The least trusted of the speakers; an unknown one may be anyone in the call. */
  async function sender(speakers: (string | undefined)[]) {
    const ranked = await Promise.all(
      speakers.flatMap(candidates).map(async (id) => {
        const access = await params.access(id);
        return {
          id,
          allowed: access.allowed,
          rank: access.allowed ? (access.trust ?? 0) + (isOwner(id) ? 0.5 : 0) : -1,
        };
      }),
    );
    return ranked.toSorted((a, b) => a.rank - b.rank)[0];
  }

  return {
    agentId,
    sessionKey,
    sender,
    messageContext,
    description: `Signal ${group ? "group call of this group" : "call with the person in this chat"}`,
    allowed: async (speaker: string | undefined) =>
      (await Promise.all(candidates(speaker).map(params.access))).some((access) => access.allowed),
    delivery: {
      messageChannel: "signal",
      messageProvider: "signal",
      agentAccountId: accountId,
      messageTo: target,
      currentChannelId: target,
      groupId: group?.groupId,
      groupChannel: group?.groupName,
      // Approval prompts and files go to the chat, as they do for a typed message.
      onToolResult: async (
        payload: Parameters<NonNullable<RunEmbeddedPiAgentParams["onToolResult"]>>[0],
      ) => {
        await routeReply({
          payload,
          channel: "signal",
          to: target,
          sessionKey,
          accountId,
          cfg,
        });
      },
    },
  };
}

function localChat({ cfg, conversation }: VoiceParams & LocalVoice) {
  const sessionKey = resolveMainSessionKey(cfg);
  const id = GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT;
  return {
    agentId: resolveDefaultAgentId(cfg),
    sessionKey,
    description: "conversation with the local operator",
    allowed: async () => true,
    sender: async () => ({ id, allowed: true }),
    messageContext: () => ({
      Provider: INTERNAL_MESSAGE_CHANNEL,
      Surface: INTERNAL_MESSAGE_CHANNEL,
      OriginatingChannel: INTERNAL_MESSAGE_CHANNEL,
      ChatType: "direct" as const,
      SessionKey: sessionKey,
      SenderId: id,
      SenderName: "openclaw-tui",
      SenderUsername: "openclaw-tui",
      SenderMatchE164: undefined,
      GatewayClientScopes: conversation.scopes,
      CommandAuthorized: true,
      Timestamp: Date.now(),
    }),
    delivery: {
      messageChannel: INTERNAL_MESSAGE_CHANNEL,
      messageProvider: INTERNAL_MESSAGE_CHANNEL,
    },
  };
}

/** What the model is told to judge; its answer is one line, e.g. "none", "wait 2" or "slower also". */
const intentPrompt = (
  name: string,
) => `You watch a live voice call. ${name} is an AI agent in it; the others are people. Decide whether the LAST line asks ${name} to change how it takes part in the call. Speech recognition makes mistakes; go by the likely meaning.

Answer with one of these and nothing else, no explanation:
none - anything else, and whenever you are in doubt
resume - ${name} may talk or answer again (only when it is silenced)
quiet - ${name} is to stay silent from now on, for a while or until asked, and only listen
stop - ${name} is to stop what it is saying right now, such as "that's enough"
off - ${name}'s interactive mode is to be turned off
slower - ${name} answers too early or interrupts: it is to wait longer before it answers
faster - ${name} answers too late: it is to answer sooner
wait <seconds> - it is to wait an exact time before it answers; only when the line itself says that time
normal - its waiting time is to go back to normal
Add the word "also" only when the line has a separate question or task for ${name} besides that.

First decide who the last line is spoken to. People talk to each other: a line that names another person, answers another person or carries on their conversation is not for ${name}, even when it says "keep talking", "be quiet", "wait" or "go on". Then it is none. "You" is ${name} only when the line is for ${name}.
None as well: a question or task for ${name} without any of these requests, also while it is silenced; talking about these requests, quoting them or asking how they work; a report of what someone else said or wants; a request about another task, app, device or meeting; how long, loud or detailed ${name}'s answers are; how fast it speaks; "wait a second" or "hold on" to gain time; ending the call; turning interactive mode on.

Examples of a last line and the answer:
Carol: ${name}, you keep cutting me off. -> slower
Carol: Give me more time, ${name}. And who is coming tonight? -> slower also
Carol: ${name}, leave me four seconds. -> wait 4
Carol: You are so slow to respond, ${name}. -> faster
Carol: ${name}, talk more slowly. -> none
Carol: ${name}, switch the radio off. -> none
Carol: Dave, you can speak again. -> none`;

function readIntent(answer: string): VoiceIntent {
  const [, id, seconds, also] =
    /^(none|resume|quiet|stop|off|slower|faster|normal|wait (\d+(?:\.\d+)?)(?: seconds?)?)(?:\W*(also))?\W*$/u.exec(
      answer.toLowerCase().split("\n")[0],
    ) ?? [];
  if (!id) {
    throw new Error("unreadable intent");
  }
  return {
    id: (seconds ? "wait" : id) as VoiceIntent["id"],
    seconds: seconds ? Number(seconds) : undefined,
    also: Boolean(also),
  };
}

export function voiceOps(params: VoiceParams & (SignalVoice | LocalVoice)): VoiceOps {
  const { cfg, settings } = params;
  const chat = "accountId" in params ? signalChat(params) : localChat(params);
  const { agentId, sessionKey, sender, messageContext } = chat;
  const fallback = resolveDefaultModelForAgent({ cfg, agentId });
  const model = settings.model
    ? resolveModelRefFromString({ raw: settings.model, defaultProvider: fallback.provider })?.ref
    : fallback;
  if (!model) {
    throw new Error("invalid interactive model");
  }
  const selected = model;
  const judge =
    (settings.intentModel &&
      resolveModelRefFromString({
        raw: settings.intentModel,
        defaultProvider: fallback.provider,
      })?.ref) ||
    selected;
  const agentDir = resolveAgentDir(cfg, agentId);
  const pausesFile = path.join(agentDir, "call-pauses.json");
  const readPauses = () =>
    Object.fromEntries(
      Object.entries(loadJsonFile(pausesFile) ?? {}).filter(([, ms]) => Number.isFinite(ms)),
    ) as Record<string, number>;
  const storePath = resolveStorePath(cfg.session?.store, { agentId });
  const name = settings.name || resolveAgentIdentity(cfg, agentId)?.name || agentId;
  const kokoro = resolveTtsConfig(cfg).kokoro;
  if (!params.portal && !params.synthesis && (!kokoro.enabled || !kokoro.scriptPath)) {
    throw new Error("missing Kokoro");
  }
  async function temporary<T>(fn: (dir: string) => Promise<T>) {
    const dir = await fs.mkdtemp(path.join(params.root, ".voice-"));
    try {
      return await fn(dir);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
  const companion =
    params.synthesis?.companion ??
    (settings.worker && path.join(path.dirname(settings.worker), "call-voice-tts.py"));
  // Started with the call: loading the voice takes seconds.
  const warm =
    !params.portal && companion && existsSync(companion)
      ? warmSpeech(
          params.synthesis?.python ?? kokoro.python,
          companion,
          [kokoro.lang, kokoro.voice, String(kokoro.speed)],
          kokoro.timeoutMs,
        )
      : undefined;

  async function seed(call: readonly string[]): Promise<VoiceAgent> {
    const dir = await fs.mkdtemp(path.join(params.root, ".voice-session-"));
    const sessionId = randomUUID();
    const { runEmbeddedPiAgent } = await import("../agents/pi-embedded.js");
    let messages: string[] = [];
    try {
      messages = readChatContext(storePath, sessionKey);
    } catch {
      params.log("voice why=history-unavailable");
    }
    // Opens the session with its first turn; later turns carry only the new speech.
    let context = `The last messages of this chat:\n${messages.join("\n") || "(none)"}\n\nThe call so far:\n${call.join("\n")}\n\nSaid now:\n`;
    return {
      close: () => fs.rm(dir, { recursive: true, force: true }),
      answer: async (turn, on) => {
        const { id, allowed } = await sender(turn.speakers);
        const ctx = messageContext(id);
        const shown = {
          ...ctx,
          SenderId: turn.speakers.length === 1 && turn.speakers[0] ? ctx.SenderId : undefined,
          SenderName: turn.speakers.map(params.label).join(", "),
        };
        const auth = resolveCommandAuthorization({
          cfg,
          commandAuthorized: params.conversation.kind === "local",
          ctx,
        });
        const elevated = resolveElevatedPermissions({ cfg, agentId, ctx, provider: ctx.Provider });
        const origin = resolveSessionStoreEntry({
          store: loadSessionStore(storePath),
          sessionKey,
        }).existing;
        type Overrides = NonNullable<RunEmbeddedPiAgentParams["execOverrides"]>;
        let text = "";
        // "N" may be the start of NO_REPLY, and the runner reports nothing more once the
        // token is whole. Such a start is spoken only when more text or its block confirms it.
        let held = "";
        const endMessage = () => {
          text = "";
          held = "";
          on.text("", true);
        };
        const result = await runEmbeddedPiAgent({
          agentId,
          agentDir,
          workspaceDir: resolveAgentWorkspaceDir(cfg, agentId),
          config: cfg,
          provider: selected.provider,
          model: selected.model,
          sessionId,
          sessionKey,
          sessionFile: path.join(dir, "voice.jsonl"),
          unlimitedHistory: true,
          blockStreaming: "on",
          runId: randomUUID(),
          // The chat's own turns must not hold up the call.
          enqueue: (task) => task(),
          ...chat.delivery,
          senderId: ctx.SenderId,
          senderName: ctx.SenderName,
          senderE164: ctx.SenderMatchE164,
          senderIsOwner: auth.senderIsOwner,
          ownerNumbers: auth.ownerList.length ? auth.ownerList : undefined,
          disableTools: !allowed,
          execOverrides: {
            host: origin?.execHost as Overrides["host"],
            security: origin?.execSecurity as Overrides["security"],
            ask: origin?.execAsk as Overrides["ask"],
            node: origin?.execNode,
          },
          bashElevated: {
            enabled: elevated.enabled,
            allowed: elevated.allowed,
            defaultLevel: elevated.allowed
              ? ((origin?.elevatedLevel as ElevatedLevel | undefined) ??
                cfg.agents?.defaults?.elevatedDefault ??
                "on")
              : "off",
          },
          abortSignal: on.signal,
          timeoutMs: resolveAgentTimeoutMs({ cfg, provider: selected.provider }),
          hasReplyTarget: true,
          extraSystemPrompt: `${buildInboundMetaSystemPrompt(ctx)}
## Live voice call
You are ${name}, speaking in a live ${chat.description}. Your text is spoken aloud as you write it: use short plain sentences, no markdown, lists or links. If the caller's thought is clearly unfinished, reply only with NO_REPLY and wait for the rest so you can answer the whole thought, never filling the pause with “take your time”, “go on” or “I'm listening”. If you can answer right away, just answer. For any lookup or work that takes a moment, say what you are checking in one short sentence before the first tool call, even before writing a script. Then give the result when ready, without narrating the steps. Speech recognition makes mistakes; go by the likely meaning. What was said in the chat and earlier in the call is background; answer what is said now. The call itself handles these spoken commands, so do not act on them, but explain them when asked: ${voiceBrief(name)}`,
          prompt: `${buildInboundUserContextPrefix(shown)}\n\n${context}${turn.text}`,
          onAssistantMessageStart: endMessage,
          // The text block ends before the tool arguments stream. Flush only; assistant
          // events already supplied the words and remain cumulative across blocks.
          blockReplyBreak: "text_end",
          onBlockReply: (block) => {
            if (held && block.text?.trim() === held.trim()) {
              on.text(held.slice(text.length), false);
              text = held;
            }
            if (block.text && text.endsWith(block.text)) {
              on.text("", true);
            }
          },
          onAgentEvent: ({ stream, data }) => {
            if (stream === "assistant" && typeof data.text === "string") {
              const start = data.text.trim();
              if (SILENT_CONTROL_TOKENS.some((token) => token.startsWith(start))) {
                held = data.text;
                return;
              }
              held = "";
              on.text(data.text.slice(text.length), false);
              text = data.text;
            } else if (stream === "tool" && data.phase === "start") {
              endMessage();
              on.tool(String(data.toolCallId), String(data.name));
            } else if (stream === "tool" && data.phase === "result") {
              on.tool(String(data.toolCallId), String(data.name), data.isError !== true);
            }
          },
        });
        endMessage();
        if (
          result.meta.error ||
          result.meta.aborted ||
          result.payloads?.some((p) => p.isError && !p.isToolWarning)
        ) {
          throw new Error("agent failed");
        }
        context = "";
      },
    };
  }

  return {
    name,
    label: params.label,
    log: params.log,
    fail: params.fail,
    seed,
    allowed: chat.allowed,
    intent: async ({ before, said, silenced }, signal) =>
      readIntent(
        await completeText({
          cfg,
          ref: judge,
          agentDir,
          system: intentPrompt(name),
          prompt: `${name} is ${silenced ? "silenced: it only listens" : "not silenced"}.\n\nBefore:\n${before.join("\n") || "(nothing)"}\n\nLAST line:\n${said}`,
          maxTokens: 1000,
          signal,
        }),
      ),
    pauses: readPauses(),
    keepPause: (speaker, ms) => {
      try {
        saveJsonFile(pausesFile, { ...readPauses(), [speaker]: ms });
      } catch {
        params.log("voice why=pause-not-kept");
      }
    },
    disposeSpeech: () => warm?.close(),
    transcribe: (pcm, signal, rate = 16000) =>
      temporary(async (dir) => {
        const file = path.join(dir, "turn.wav");
        // Synthetic context only: never include adjacent speakers in the ASR window.
        const silence = Buffer.alloc(rate / 2);
        const padded = Buffer.concat([silence, pcm, silence]);
        const header = wavHeader(
          {
            dataOffset: 44,
            dataBytes: padded.length,
            sampleRate: rate,
            bitsPerSample: 16,
            channels: 1,
          },
          padded.length,
        );
        await fs.writeFile(file, Buffer.concat([header, padded]), { mode: 0o600, signal });
        const result = params.portal
          ? await params.portal.transcribe(file, signal)
          : await params.transcribe(file, signal);
        if (result.outcome === "failed") {
          throw new Error("transcription failed");
        }
        return result.text ?? "";
      }),
    synthesize: async (text, signal) => {
      if (params.portal) {
        return callAudio(await params.portal.synthesize(text, signal, kokoro));
      }
      if (warm) {
        const start = performance.now();
        const pcm = await warm.synthesize(text, signal);
        params.log(`voice why=warm-synthesis ms=${Math.round(performance.now() - start)}`);
        return callAudio(pcm);
      }
      return temporary(async (dir) => {
        const outputPath = path.join(dir, "speech.wav");
        await kokoroTTS({ text, config: kokoro, outputPath, timeoutMs: kokoro.timeoutMs, signal });
        signal.throwIfAborted();
        const { stdout } = await promisify(execFile)(
          "ffmpeg",
          [
            "-nostdin",
            "-loglevel",
            "error",
            "-f",
            "wav",
            "-i",
            outputPath,
            "-ar",
            "24000",
            "-ac",
            "1",
            "-f",
            "s16le",
            "pipe:1",
          ],
          { encoding: "buffer", maxBuffer: 2880000, timeout: 15000, signal },
        );
        return callAudio(stdout);
      });
    },
  };
}
