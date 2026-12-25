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
import type { CallConversationAccess } from "../call-notes/core.js";
import type { CallConversation, CallNotesTranscription } from "../call-notes/types.js";
import { voiceBrief, type VoiceAgent, type VoiceOps } from "../call-notes/voice.js";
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
        const endMessage = () => {
          text = "";
          on.text("", true);
        };
        const result = await runEmbeddedPiAgent({
          agentId,
          agentDir: resolveAgentDir(cfg, agentId),
          workspaceDir: resolveAgentWorkspaceDir(cfg, agentId),
          config: cfg,
          provider: selected.provider,
          model: selected.model,
          sessionId,
          sessionKey,
          sessionFile: path.join(dir, "voice.jsonl"),
          unlimitedHistory: true,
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
You are ${name}, speaking in a live ${chat.description}. Your text is spoken aloud as you write it: use short plain sentences, no markdown, lists or links. Speech recognition makes mistakes; go by the likely meaning. What was said in the chat and earlier in the call is background; answer what is said now. The call itself handles these spoken commands, so do not act on them, but explain them when asked: ${voiceBrief(name)}`,
          prompt: `${buildInboundUserContextPrefix(shown)}\n\n${context}${turn.text}`,
          onAssistantMessageStart: endMessage,
          onAgentEvent: ({ stream, data }) => {
            if (stream === "assistant" && typeof data.text === "string") {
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
