import {
  createCallNotesCore,
  type CallConversationAccess,
  type CallNotesCore,
} from "../call-notes/core.js";
import type { StartCallRecorder } from "../call-notes/recorder.js";
import type {
  CallConversation,
  CallNotesTranscription,
  CallSourceSink,
} from "../call-notes/types.js";
import { createSignalDirectCallSource, type SignalDirectCallSource } from "./call-notes-direct.js";
import type { SignalCallEventPayload } from "./socket-client.js";

/**
 * signal-call-notes milestone 1 on the §6.1 split: the call notes core with the `signal-direct`
 * source. A 1:1 voice call from a peer who may message the agent is answered, the remote voice
 * is recorded from the tunnel's output device, transcribed after the call, and the transcript is
 * posted to the same 1:1 chat and handed to its session as an inbound turn.
 */

export {
  formatCallDuration,
  formatCallSessionTurn,
  formatCallTranscriptPost,
} from "../call-notes/format.js";
export { CALL_NOTES_DIRNAME, CALL_NOTES_STUCK_CHECK_MS } from "../call-notes/core.js";
export type { CallNotesTranscription } from "../call-notes/types.js";

export type CallNotesPeer = { uuid: string; number?: string };

export type SignalCallNotesDeps = {
  /**
   * May this peer message the agent (the channel's dmPolicy/allowFrom and trust gate)? A call is
   * answered only when it may; there is no separate call allow list (operator, 13 Dec 2026).
   */
  checkPeer: (peer: CallNotesPeer) => Promise<CallConversationAccess>;
  maxCallMs: number;
  keepAudio: boolean;
  /** <stateDir>/call-notes */
  audioRoot: string;
  userTimezone?: string;
  /** signal-cli JSON-RPC on the channel's daemon (account already bound). */
  rpc: (method: string, params: Record<string, unknown>) => Promise<unknown>;
  startRecorder: StartCallRecorder;
  transcribe: (params: {
    filePath: string;
    peer: CallNotesPeer;
  }) => Promise<CallNotesTranscription>;
  /** Post text to the peer's 1:1 chat (channel chunking applies). */
  postToChat: (peer: CallNotesPeer, text: string) => Promise<void>;
  /** Post the transcript as a file with a short caption (operator, 12 Dec 2026). */
  postFileToChat?: (
    peer: CallNotesPeer,
    file: { path: string; name: string; caption: string },
  ) => Promise<void>;
  /** Where transcript files are written (private, agent state dir). */
  transcriptRoot?: string;
  /** Hand text to the peer's 1:1 session as an inbound turn. */
  handToSession: (peer: CallNotesPeer, text: string) => Promise<void>;
  log: (message: string) => void;
  error: (message: string) => void;
  now?: () => number;
  stuckCheckMs?: number;
};

export type SignalCallNotes = {
  onCallEvent: (event: SignalCallEventPayload) => void;
  /** Call events (re)subscribed: reconcile an active call whose ENDED may have been missed. */
  onSubscribed: () => void;
  /** Channel stopping: end any call and stop the recorder (audio kept). */
  stop: () => Promise<void>;
  /** Test/diagnostic view. */
  activeCallId: () => string | undefined;
  /** Resolves once no call is active or being finished. */
  idle: () => Promise<void>;
};

export function toCallNotesPeer(conversation: CallConversation): CallNotesPeer | undefined {
  if (conversation.kind !== "direct") {
    return undefined;
  }
  const { id, number } = conversation.peer;
  return number ? { uuid: id, number } : { uuid: id };
}

const requirePeer = (conversation: CallConversation): CallNotesPeer => {
  const peer = toCallNotesPeer(conversation);
  if (!peer) {
    throw new Error("signal-direct call notes got a group conversation");
  }
  return peer;
};

/** Wire the `signal-direct` source into a core (shared with other sources when given). */
export function attachSignalDirectSource(
  core: CallNotesCore,
  rpc: SignalCallNotesDeps["rpc"],
): SignalDirectCallSource {
  let sink: CallSourceSink | undefined;
  const source = createSignalDirectCallSource({ rpc, sink: () => sink });
  sink = core.attach(source);
  return source;
}

/** Milestone 1 on its own: one core with only the `signal-direct` source. */
export function createSignalCallNotes(deps: SignalCallNotesDeps): SignalCallNotes {
  const core = createCallNotesCore({
    checkConversation: async (conversation) =>
      conversation.kind === "direct"
        ? await deps.checkPeer(requirePeer(conversation))
        : { allowed: false, reason: "group calls are not handled by this source" },
    maxCallMs: deps.maxCallMs,
    keepAudio: deps.keepAudio,
    audioRoot: deps.audioRoot,
    userTimezone: deps.userTimezone,
    startRecorder: deps.startRecorder,
    transcribe: async ({ filePath, conversation }) =>
      await deps.transcribe({ filePath, peer: requirePeer(conversation) }),
    post: async (conversation, text) => await deps.postToChat(requirePeer(conversation), text),
    ...(deps.postFileToChat
      ? {
          postFile: async (conversation, file) =>
            await deps.postFileToChat!(requirePeer(conversation), file),
        }
      : {}),
    transcriptRoot: deps.transcriptRoot,
    handToSession: async (conversation, text) =>
      await deps.handToSession(requirePeer(conversation), text),
    log: deps.log,
    error: deps.error,
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.stuckCheckMs !== undefined ? { stuckCheckMs: deps.stuckCheckMs } : {}),
  });
  const source = attachSignalDirectSource(core, deps.rpc);
  return {
    onCallEvent: source.onCallEvent,
    onSubscribed: () => core.reconcile(source),
    stop: core.stop,
    activeCallId: core.activeCallId,
    idle: core.idle,
  };
}
