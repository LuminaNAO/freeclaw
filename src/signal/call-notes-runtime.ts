import fs from "node:fs";
import path from "node:path";
import { resolveDefaultAgentId, resolveAgentDir } from "../agents/agent-scope.js";
import { chunkTextWithMode } from "../auto-reply/chunk.js";
import { startParecRecorder, type StartCallRecorder } from "../call-notes/recorder.js";
import type { OpenClawConfig } from "../config/config.js";
import { resolveStateDir } from "../config/paths.js";
import type { SignalCallNotesConfig } from "../config/types.signal.js";
import { transcribeAudioFile } from "../media-understanding/transcribe-audio.js";
import type { RuntimeEnv } from "../runtime.js";
import {
  CALL_NOTES_DIRNAME,
  createSignalCallNotes,
  type CallNotesPeer,
  type SignalCallNotes,
  type SignalCallNotesDeps,
} from "./call-notes.js";
import { signalRpcRequest } from "./client.js";
import { resolveSignalInboundRoute } from "./inbound-route.js";
import { sendMessageSignal } from "./send.js";
import type { SignalCallEventsSubscription } from "./socket-client.js";
import type { SignalTrustGate } from "./trust/gate.js";

export const DEFAULT_CALL_NOTES_MAX_MINUTES = 60;
const CALL_RPC_TIMEOUT_MS = 15_000;

export type SignalCallNotesHandle = {
  subscription: SignalCallEventsSubscription;
  stop: () => Promise<void>;
  notes: SignalCallNotes;
};

export type SignalCallNotesOverrides = Partial<
  Pick<
    SignalCallNotesDeps,
    "transcribe" | "startRecorder" | "now" | "stuckCheckMs" | "postToChat" | "handToSession"
  >
> & { startRecorder?: StartCallRecorder; maxCallMs?: number; audioRoot?: string };

const WAV_HEADER_BYTES = 44;
const CALL_AUDIO_BYTES_PER_SECOND = 48_000 * 2;
const DEFAULT_AUDIO_MAX_BYTES = 20 * 1024 * 1024;
const DEFAULT_AUDIO_TIMEOUT_SECONDS = 60;

/**
 * The call recording is the gateway's own file (not inbound media), and a 48 kHz mono s16 call
 * is ~5.8 MB per minute: the audio section's size and time limits are raised to fit this
 * recording only (never lowered). Per-model limits set by the operator still apply.
 */
export function withCallRecordingLimits(cfg: OpenClawConfig, fileBytes: number): OpenClawConfig {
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
      media: { ...cfg.tools?.media, audio: { ...audio, maxBytes, timeoutSeconds } },
    },
  };
}

export function normalizeCallNotesAllowFrom(entries: readonly string[] | undefined): Set<string> {
  const out = new Set<string>();
  for (const entry of entries ?? []) {
    const value = entry
      .trim()
      .replace(/^uuid:/i, "")
      .toLowerCase();
    if (value) {
      out.add(value);
    }
  }
  return out;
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
  trustGate: SignalTrustGate;
  injectCallTranscript: (p: { peer: CallNotesPeer; text: string }) => Promise<boolean>;
  overrides?: SignalCallNotesOverrides;
}): SignalCallNotesHandle {
  const { cfg, config, runtime, overrides } = params;
  const log = (message: string) => runtime.log?.(message);
  const error = (message: string) => runtime.error?.(message);
  const audioRoot = overrides?.audioRoot ?? resolveCallNotesAudioRoot();
  const maxMinutes = config.maxMinutes ?? DEFAULT_CALL_NOTES_MAX_MINUTES;
  const allowFrom = normalizeCallNotesAllowFrom(config.allowFrom);

  const rpc = async (method: string, rpcParams: Record<string, unknown>) =>
    await signalRpcRequest(
      method,
      params.account ? { ...rpcParams, account: params.account } : rpcParams,
      { baseUrl: params.baseUrl, timeoutMs: CALL_RPC_TIMEOUT_MS },
    );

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

  const transcribe: SignalCallNotesDeps["transcribe"] = async ({ filePath, peer }) => {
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
      cfg: withCallRecordingLimits(cfg, fileBytes),
      agentDir: resolveAgentDir(cfg, agentId),
      mime: "audio/wav",
      localPathRoots: [audioRoot],
      context: { sessionKey: route.sessionKey, channel: "signal", chatType: "direct" },
    });
  };

  const notes = createSignalCallNotes({
    allowFrom,
    maxCallMs: overrides?.maxCallMs ?? maxMinutes * 60_000,
    keepAudio: config.keepAudio === true,
    audioRoot,
    userTimezone: cfg.agents?.defaults?.userTimezone,
    rpc,
    startRecorder: overrides?.startRecorder ?? startParecRecorder,
    transcribe: overrides?.transcribe ?? transcribe,
    postToChat: overrides?.postToChat ?? postToChat,
    handToSession:
      overrides?.handToSession ??
      (async (peer, text) => {
        if (!(await params.injectCallTranscript({ peer, text }))) {
          error(
            "signal call notes: transcript not handed to the session (caller is not allowed to message the agent: dmPolicy/allowFrom or trust gate)",
          );
        }
      }),
    isPeerTrusted: params.trustGate.enforced
      ? async (peer) =>
          (
            await params.trustGate.evaluate({
              envelope: { sourceUuid: peer.uuid, sourceNumber: peer.number },
              kind: "dm",
            })
          ).allow
      : undefined,
    log,
    error,
    ...(overrides?.now ? { now: overrides.now } : {}),
    ...(overrides?.stuckCheckMs !== undefined ? { stuckCheckMs: overrides.stuckCheckMs } : {}),
  });

  log(
    `signal call notes: on (${allowFrom.size} allowed caller${allowFrom.size === 1 ? "" : "s"}, max ${maxMinutes} min, audio ${config.keepAudio ? "kept" : "deleted after transcript"})`,
  );

  return {
    notes,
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
    },
  };
}
