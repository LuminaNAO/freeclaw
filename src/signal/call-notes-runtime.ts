import fs from "node:fs";
import path from "node:path";
import { resolveDefaultAgentId, resolveAgentDir } from "../agents/agent-scope.js";
import { chunkTextWithMode } from "../auto-reply/chunk.js";
import {
  createCallNotesCore,
  type CallConversationAccess,
  type CallNotesCore,
} from "../call-notes/core.js";
import { startParecRecorder, type StartCallRecorder } from "../call-notes/recorder.js";
import type { CallConversation, CallNotesTranscription } from "../call-notes/types.js";
import { recoveryDetector, startVoiceWorker } from "../call-notes/voice-worker.js";
import type { OpenClawConfig } from "../config/config.js";
import { resolveStateDir } from "../config/paths.js";
import { resolveStorePath } from "../config/sessions.js";
import type { SignalCallNotesConfig } from "../config/types.signal.js";
import { transcribeAudioFile } from "../media-understanding/transcribe-audio.js";
import { speechPortal } from "../media/speech-portal.js";
import type { RuntimeEnv } from "../runtime.js";
import {
  createSignalGroupCallSource,
  type SignalGroupCallSource,
  type SpawnGroupTunnel,
} from "./call-notes-group.js";
import { createCallNotesRpc } from "./call-notes-rpc.js";
import {
  attachSignalDirectSource,
  CALL_NOTES_DIRNAME,
  toCallNotesPeer,
  type CallNotesPeer,
  type SignalCallNotes,
  type SignalCallNotesDeps,
} from "./call-notes.js";
import { callVoiceDefaults } from "./call-voice-defaults.js";
import { signalRpcRequest } from "./client.js";
import { resolveSignalInboundRoute } from "./inbound-route.js";
import type { SignalCallNotesHooks } from "./monitor/event-handler.types.js";
import { sendMessageSignal } from "./send.js";
import type { SignalCallEventsSubscription } from "./socket-client.js";
import { visibleSignalTurns } from "./voice-context.js";
import { directVoice } from "./voice-direct.js";

export const DEFAULT_CALL_NOTES_MAX_MINUTES = 60;

export type SignalCallNotesHandle = {
  subscription: SignalCallEventsSubscription;
  stop: () => Promise<void>;
  notes: SignalCallNotes;
  /** Present when group calls are on (callNotes.groupTunnelBin set). */
  groupHooks?: SignalCallNotesHooks;
};

export type GroupCallTranscriptTarget = {
  readOnly?: boolean;
  groupId: string;
  groupName?: string;
  starter: { uuid: string; name?: string };
  text: string;
};

export type SignalCallNotesOverrides = Partial<
  Pick<
    SignalCallNotesDeps,
    "transcribe" | "startRecorder" | "now" | "stuckCheckMs" | "postToChat" | "handToSession"
  >
> & {
  startRecorder?: StartCallRecorder;
  maxCallMs?: number;
  audioRoot?: string;
  /** Where transcript files are written (default: beside the audio root). */
  transcriptRoot?: string;
  /** Post the transcript as a file with a short caption (operator, 12 Dec 2026). */
  postFileToChat?: (
    peer: CallNotesPeer,
    file: { path: string; name: string; caption: string },
  ) => Promise<void>;
  /** Group calls: transcriber for group recordings (default: the configured audio model). */
  transcribeGroup?: (params: {
    filePath: string;
    groupId: string;
  }) => Promise<CallNotesTranscription>;
  spawnGroupTunnel?: SpawnGroupTunnel;
};

const WAV_HEADER_BYTES = 44;
const CALL_AUDIO_BYTES_PER_SECOND = 48_000 * 2;
const DEFAULT_AUDIO_MAX_BYTES = 20 * 1024 * 1024;
const DEFAULT_AUDIO_TIMEOUT_SECONDS = 60;

/**
 * The call recording is the gateway's own file (not inbound media), and a 48 kHz mono s16 call
 * is ~5.8 MB per minute: the audio section's size and time limits are raised to fit this
 * recording only (never lowered). Per-model limits set by the operator still apply.
 */
export function withCallRecordingLimits(
  cfg: OpenClawConfig,
  fileBytes: number,
  language = "en",
): OpenClawConfig {
  const audio = cfg.tools?.media?.audio ?? {};
  const seconds = Math.max(0, fileBytes - WAV_HEADER_BYTES) / CALL_AUDIO_BYTES_PER_SECOND;
  const maxBytes = Math.max(audio.maxBytes ?? DEFAULT_AUDIO_MAX_BYTES, fileBytes);
  const timeoutSeconds = Math.max(
    audio.timeoutSeconds ?? DEFAULT_AUDIO_TIMEOUT_SECONDS,
    Math.ceil(seconds) + DEFAULT_AUDIO_TIMEOUT_SECONDS,
  );
  return {
    ...cfg,
    tools: {
      ...cfg.tools,
      media: {
        ...cfg.tools?.media,
        audio: { ...audio, maxBytes, timeoutSeconds, language: language.toLowerCase() },
      },
    },
  };
}

/** Keys callNotes no longer has (operator, 13 Dec 2026); old configs keep loading. */
const REMOVED_CALL_NOTES_KEYS = ["allowFrom", "groups"] as const;

/**
 * The removed call allow lists still present in a config, for the one deprecation line. Who may
 * call is the channel's own message policy now (dmPolicy/allowFrom, groupPolicy/groupAllowFrom,
 * trust gate); these keys are accepted and ignored.
 */
export function findRemovedCallNotesKeys(config: object | undefined): string[] {
  if (!config) {
    return [];
  }
  return REMOVED_CALL_NOTES_KEYS.filter((key) => Object.hasOwn(config, key)).map(
    (key) => `callNotes.${key}`,
  );
}

export function formatRemovedCallNotesKeysWarning(keys: readonly string[]): string {
  return `signal call notes: ${keys.join(" and ")} ${keys.length === 1 ? "is" : "are"} deprecated and ignored; a 1:1 call is answered when the caller may message the agent (dmPolicy/allowFrom, trust gate), and a group call is joined in any group the agent is in when the member who started it may message the agent there (groupPolicy/groupAllowFrom, trust gate)`;
}

export function resolveCallNotesAudioRoot(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveStateDir(env), CALL_NOTES_DIRNAME);
}

export function startSignalCallNotes(params: {
  cfg: OpenClawConfig;
  config: SignalCallNotesConfig;
  accountId: string;
  baseUrl: string;
  account?: string;
  runtime: RuntimeEnv;
  textLimit: number;
  chunkMode: "length" | "newline";
  mediaMaxBytes: number;
  /**
   * May the other side of this call message the agent? The channel's own policy (dmPolicy /
   * allowFrom or groupPolicy / groupAllowFrom, and the trust gate), the same check that decides
   * whether the transcript reaches the session. No call allow list (operator, 13 Dec 2026).
   */
  visible?: (
    key: string,
    chat: string,
    storePath: string,
    partial?: () => void,
  ) => readonly string[];
  checkCallConversation: (conversation: CallConversation) => Promise<CallConversationAccess>;
  injectCallTranscript: (p: {
    peer: CallNotesPeer;
    text: string;
    readOnly?: boolean;
  }) => Promise<boolean>;
  injectGroupCallTranscript?: (p: GroupCallTranscriptTarget) => Promise<boolean>;
  /** Our own ACI (never listed as a call participant). */
  accountUuid?: string;
  overrides?: SignalCallNotesOverrides;
}): SignalCallNotesHandle {
  const { cfg, config, runtime, overrides } = params;
  const log = (message: string) => runtime.log?.(message);
  const error = (message: string) => runtime.error?.(message);
  const audioRoot = overrides?.audioRoot ?? resolveCallNotesAudioRoot();
  const maxMinutes = config.maxMinutes ?? DEFAULT_CALL_NOTES_MAX_MINUTES;
  // Group calls are on whenever the group tunnel is configured; any group the agent is in.
  const groupTunnelBin = config.groupTunnelBin?.trim() || undefined;

  // §6.12: every call RPC uses the normal call RPC timeout; a join-path failure names the RPC,
  // the elapsed time and the kit's cause.
  const rpc = createCallNotesRpc({
    request: async (method, rpcParams, timeoutMs) =>
      await signalRpcRequest(
        method,
        params.account ? { ...rpcParams, account: params.account } : rpcParams,
        { baseUrl: params.baseUrl, timeoutMs },
      ),
    ...(overrides?.now ? { now: overrides.now } : {}),
  });

  const postToChat = async (peer: CallNotesPeer, text: string) => {
    for (const chunk of chunkTextWithMode(text, params.textLimit, params.chunkMode)) {
      await sendMessageSignal(`signal:${peer.uuid}`, chunk, {
        cfg,
        baseUrl: params.baseUrl,
        account: params.account,
        accountId: params.accountId,
        maxBytes: params.mediaMaxBytes,
      });
    }
  };

  // Operator (12 Dec 2026): the transcript goes out as a file, not as a raw chat dump.
  const postFileToChat = async (
    peer: CallNotesPeer | string,
    file: { path: string; name: string; caption: string },
  ) => {
    const groupId = typeof peer === "string" ? peer : undefined;
    const target = typeof peer === "string" ? `group:${peer}` : `uuid:${peer.uuid}`;
    const route = resolveSignalInboundRoute({
      cfg,
      accountId: params.accountId,
      isGroup: typeof peer === "string",
      groupId,
      senderPeerId: target,
    });
    const observe = await visibleSignalTurns(params.accountId, params.account, params.accountUuid)
      .bindNotes(
        resolveStorePath(cfg.session?.store, { agentId: route.agentId }),
        route.sessionKey,
        target,
      )
      .catch(() => undefined);
    const result = await sendMessageSignal(
      typeof peer === "string" ? `group:${peer}` : `signal:${peer.uuid}`,
      file.caption,
      {
        cfg,
        baseUrl: params.baseUrl,
        account: params.account,
        accountId: params.accountId,
        maxBytes: params.mediaMaxBytes,
        mediaUrl: `file://${file.path}`,
        mediaLocalRoots: [path.dirname(file.path)],
      },
    );
    if (!result.timestamp || !Number.isSafeInteger(result.timestamp) || result.timestamp < 1) {
      throw new Error("unconfirmed transcript delivery");
    }
    if (observe) {
      try {
        observe(result.timestamp, fs.readFileSync(file.path, "utf8"));
      } catch {
        log("signal call notes: index unavailable");
      }
    }
  };

  const { settings, transcription, synthesis } = callVoiceDefaults(cfg, config);
  const portal = config.speechPortal ? speechPortal(cfg, config.speechPortal, log) : undefined;
  const transcribe: SignalCallNotesDeps["transcribe"] = async ({ filePath, peer }) => {
    if (portal) {
      return portal.transcribe(filePath);
    }
    const route = resolveSignalInboundRoute({
      cfg,
      accountId: params.accountId,
      isGroup: false,
      senderPeerId: `uuid:${peer.uuid}`,
    });
    const agentId = route.agentId || resolveDefaultAgentId(cfg);
    const fileBytes = (await fs.promises.stat(filePath)).size;
    return await transcribeAudioFile({
      filePath,
      cfg: withCallRecordingLimits(transcription, fileBytes, config.language),
      agentDir: resolveAgentDir(cfg, agentId),
      mime: "audio/wav",
      localPathRoots: [audioRoot],
      context: { sessionKey: route.sessionKey, channel: "signal", chatType: "direct" },
    });
  };

  const postToGroup = async (groupId: string, text: string) => {
    for (const chunk of chunkTextWithMode(text, params.textLimit, params.chunkMode)) {
      await sendMessageSignal(`group:${groupId}`, chunk, {
        cfg,
        baseUrl: params.baseUrl,
        account: params.account,
        accountId: params.accountId,
        maxBytes: params.mediaMaxBytes,
      });
    }
  };

  const transcribeGroup = async ({ filePath, groupId }: { filePath: string; groupId: string }) => {
    if (portal) {
      return portal.transcribe(filePath);
    }
    const route = resolveSignalInboundRoute({
      cfg,
      accountId: params.accountId,
      isGroup: true,
      groupId,
      senderPeerId: `group:${groupId}`,
    });
    const agentId = route.agentId || resolveDefaultAgentId(cfg);
    const fileBytes = (await fs.promises.stat(filePath)).size;
    return await transcribeAudioFile({
      filePath,
      cfg: withCallRecordingLimits(transcription, fileBytes, config.language),
      agentDir: resolveAgentDir(cfg, agentId),
      mime: "audio/wav",
      localPathRoots: [audioRoot],
      context: { sessionKey: route.sessionKey, channel: "signal", chatType: "group" },
    });
  };

  const transcriptRoot =
    overrides?.transcriptRoot ?? path.join(audioRoot, "..", "call-transcripts");
  const direct = {
    transcribe: overrides?.transcribe ?? transcribe,
    postToChat: overrides?.postToChat ?? postToChat,
    postFileToChat: overrides?.postFileToChat ?? postFileToChat,
    transcriptRoot,
    handToSession:
      overrides?.handToSession ??
      (async (peer: CallNotesPeer, text: string, readOnly?: boolean) => {
        if (!(await params.injectCallTranscript({ peer, text, readOnly }))) {
          error(
            "signal call notes: transcript not handed to the session (caller is not allowed to message the agent: dmPolicy/allowFrom or trust gate)",
          );
        }
      }),
  };
  const group = {
    transcribe: overrides?.transcribeGroup ?? transcribeGroup,
    handToSession: async (
      conversation: Extract<CallConversation, { kind: "group" }>,
      text: string,
      readOnly?: boolean,
    ) => {
      const starter = conversation.startedBy;
      const delivered =
        starter && params.injectGroupCallTranscript
          ? await params.injectGroupCallTranscript({
              groupId: conversation.groupId,
              ...(conversation.groupName ? { groupName: conversation.groupName } : {}),
              starter: { uuid: starter.id },
              readOnly,
              text,
            })
          : false;
      if (!delivered) {
        error(
          "signal call notes: group transcript not handed to the group session (the member who started the call may not message the agent in this group: groupPolicy/groupAllowFrom or trust gate)",
        );
      }
    },
  };

  const requirePeer = (conversation: CallConversation): CallNotesPeer => {
    const peer = toCallNotesPeer(conversation);
    if (!peer) {
      throw new Error("expected a 1:1 conversation");
    }
    return peer;
  };

  const self = params.accountUuid?.toLowerCase();
  const configured = Boolean(
    self &&
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(self) &&
    path.isAbsolute(settings.python) &&
    path.isAbsolute(settings.worker) &&
    fs.existsSync(settings.python) &&
    fs.existsSync(settings.worker) &&
    (portal || synthesis || cfg.messages?.tts?.kokoro?.enabled),
  );
  if (!configured) {
    log(
      "call voice unavailable: check accountUuid, speech provider and installed worker (openclaw signal call-notes setup); continuing silent notes",
    );
  }
  const core: CallNotesCore = createCallNotesCore({
    recoveryDetector: configured
      ? () => recoveryDetector(settings.python, settings.worker)
      : undefined,
    startVoice: !configured
      ? undefined
      : ({ callId, conversation, outputDevice, inputDevice, notes, hangup }) => {
          let stopped = false;
          let close: (() => Promise<void>) | undefined;
          const stop = () => {
            stopped = true;
            return close?.();
          };
          const fail = (reason: string) => {
            if (!stopped) {
              error(`call voice unavailable: ${reason}; continuing notes`);
            }
            void stop();
          };
          void import("./voice-ops.js")
            .then(({ voiceOps }) => {
              if (stopped) {
                return;
              }
              const port =
                conversation.kind === "group"
                  ? groupSource?.voicePort(callId)
                  : directVoice(inputDevice ?? "", conversation.peer.id, () =>
                      fail("private input"),
                    );
              if (!port) {
                fail("missing group voice port");
                return;
              }
              const ops = voiceOps({
                portal,
                synthesis,
                cfg,
                accountId: params.accountId,
                settings,
                conversation,
                root: audioRoot,
                visible: params.visible,
                log: (line) => log(`${new Date().toISOString()} ${line}`),
                fail,
                allowed: async (id) =>
                  Boolean(
                    id &&
                    id !== self &&
                    (
                      await params.checkCallConversation(
                        conversation.kind === "group"
                          ? { ...conversation, startedBy: { id } }
                          : conversation,
                      )
                    ).allowed,
                  ),
                transcribe: (filePath) =>
                  conversation.kind === "group"
                    ? group.transcribe({ filePath, groupId: conversation.groupId })
                    : direct.transcribe({ filePath, peer: requirePeer(conversation) }),
              });
              close = startVoiceWorker({
                python: settings.python,
                worker: settings.worker,
                outputDevice,
                port,
                ops: {
                  ...ops,
                  hangup,
                  request: notes.request,
                  observeAnswer: notes.observeAnswer,
                  emittedClause: notes.emittedClause,
                  outcome: notes.outcome,
                  human: notes.human,
                  played: (at, pcm, text) =>
                    notes.played(at, pcm, text, (audio) =>
                      ops.transcribe(audio, new AbortController().signal, 48000),
                    ),
                },
              });
            })
            .catch(() => fail("check voice configuration and private devices"));
          return stop;
        },
    checkConversation: params.checkCallConversation,
    maxCallMs: overrides?.maxCallMs ?? maxMinutes * 60_000,
    keepAudio: config.keepAudio === true,
    audioRoot,
    userTimezone: cfg.agents?.defaults?.userTimezone,
    startRecorder: overrides?.startRecorder ?? startParecRecorder,
    transcribe: async ({ filePath, conversation }) =>
      conversation.kind === "group"
        ? await group.transcribe({ filePath, groupId: conversation.groupId })
        : await direct.transcribe({ filePath, peer: requirePeer(conversation) }),
    post: async (conversation, text) =>
      conversation.kind === "group"
        ? await postToGroup(conversation.groupId, text)
        : await direct.postToChat(requirePeer(conversation), text),
    postFile: async (conversation, file) =>
      conversation.kind === "group"
        ? await postFileToChat(conversation.groupId, file)
        : await direct.postFileToChat(requirePeer(conversation), file),
    transcriptRoot,
    handToSession: async (conversation, text, readOnly) =>
      conversation.kind === "group"
        ? await group.handToSession(conversation, text, readOnly)
        : await direct.handToSession(requirePeer(conversation), text, readOnly),
    log,
    error,
    ...(overrides?.now ? { now: overrides.now } : {}),
    ...(overrides?.stuckCheckMs !== undefined ? { stuckCheckMs: overrides.stuckCheckMs } : {}),
  });
  const directSource = attachSignalDirectSource(core, rpc);
  const notes: SignalCallNotes = {
    onCallEvent: directSource.onCallEvent,
    onSubscribed: () => core.reconcile(directSource),
    stop: core.stop,
    activeCallId: core.activeCallId,
    idle: core.idle,
  };

  let groupSource: SignalGroupCallSource | undefined;
  if (groupTunnelBin) {
    let groupSink: ReturnType<CallNotesCore["attach"]> | undefined;
    groupSource = createSignalGroupCallSource({
      groupTunnelBin,
      interactive: configured,
      rpc,
      sink: () => groupSink,
      ...(params.accountUuid ? { selfAci: params.accountUuid } : {}),
      ...(overrides?.spawnGroupTunnel ? { spawnTunnel: overrides.spawnGroupTunnel } : {}),
      log,
      error,
      ...(overrides?.now ? { now: overrides.now } : {}),
    });
    groupSink = core.attach(groupSource);
  }
  const groupHooks: SignalCallNotesHooks | undefined = groupSource
    ? {
        onGroupCallUpdate: groupSource.onGroupCallUpdate,
        onOpaqueCallMessage: groupSource.onOpaqueCallMessage,
        noteName: groupSource.noteName,
      }
    : undefined;

  log(
    `signal call notes: on (1:1 calls from anyone who may message the agent; group calls ${groupSource ? "on in any group the agent is in" : "off (no groupTunnelBin)"}; max ${maxMinutes} min, audio ${config.keepAudio ? "kept" : "deleted after transcript"})`,
  );

  return {
    notes,
    ...(groupHooks ? { groupHooks } : {}),
    subscription: {
      onEvent: notes.onCallEvent,
      onSubscribed: () => {
        log("signal call notes: subscribed to call events");
        notes.onSubscribed();
      },
      onError: (err) => {
        error(`signal call notes: ${err.message}; incoming calls are not answered`);
      },
    },
    stop: async () => {
      await notes.stop();
      await groupSource?.dispose();
    },
  };
}
