import fs from "node:fs";
import path from "node:path";
import {
  formatCallNotesNotice,
  formatCallTranscriptDocument,
  memberLabel,
  UNKNOWN_SPEAKER,
} from "./format.js";
import {
  ensurePrivateDir,
  recordStream,
  type CallRecorder,
  type StartCallRecorder,
} from "./recorder.js";
import { agentNotes, callPrompt } from "./review.js";
import { transcribeRecording } from "./turns.js";
import type {
  CallConversation,
  CallNotesTranscription,
  CallSource,
  CallSourceEvent,
  CallSourceSink,
} from "./types.js";
import { voiceNotes, type CallRecording } from "./voice-notes.js";

/**
 * signal-call-notes §6.1: the call notes core. It knows nothing about Signal: call sources feed
 * it `offered / connected / participants / audio / ended` and carry out `accept / decline /
 * hangup`. The core owns everything else.
 *
 * Invariants (audited):
 * - a conversation is answered or joined only when the channel's own policy lets the other side
 *   message the agent (1:1: the caller; group: the member who started the call); there is no
 *   separate call allow list (operator, 13 Dec 2026); everything else is declined;
 * - one call at a time across every source; a second call is declined as busy;
 * - the core never starts a call and never writes to an input device: it only records the
 *   output device (1:1) or the speakers' own streams (group) the source reports; only an explicitly armed listener can attach a send-capable source;
 * - who may be in a call with the agent is decided here, in one place (checkConversation);
 * - ended, maxMinutes and stop always stop the recorder and end the call (hang up / leave);
 * - audio lives in <audioRoot>/<callId>/ (dir 0700, files 0600) and is deleted after a
 *   successful transcript unless keepAudio is set; it is kept when transcription fails.
 */

export const CALL_NOTES_DIRNAME = "call-notes";
export const CALL_NOTES_STUCK_CHECK_MS = 5_000;
/** Call ids name the audio directory: decimal (Signal 1:1) or a source-made token. */
const CALL_ID_RE = /^-?[A-Za-z0-9_]{1,64}$/;

/** The channel's answer to "may the other side of this call message the agent?". */
export type CallConversationAccess =
  | { allowed: true; trust?: number }
  | { allowed: false; reason: string };

/** What a settings change may alter. Taken when a call is offered; that call keeps it to the end. */
export type CallSettings = Pick<
  CallNotesCoreDeps,
  "maxCallMs" | "keepAudio" | "userTimezone" | "recoveryDetector" | "startVoice" | "transcribe"
>;

export type CallNotesCoreDeps = {
  /** The settings for a new call; absent, every call uses the ones given here. */
  forCall?: () => CallSettings;
  /**
   * Who may be in a call with the agent: the channel's own message policy (for Signal: dmPolicy /
   * allowFrom for a 1:1 caller, groupPolicy / groupAllowFrom for the member who started a group
   * call, and the trust gate). The same check decides whether the transcript reaches the session.
   */
  checkConversation: (conversation: CallConversation) => Promise<CallConversationAccess>;
  maxCallMs: number;
  keepAudio: boolean;
  /** <stateDir>/call-notes */
  audioRoot: string;
  userTimezone?: string;
  /**
   * §6.7 the audio-in stage: today it writes the call to a WAV that is transcribed at the end.
   * The core only starts and stops it, so a stage that also delivers short chunks while the
   * call runs (streaming speech-to-text) can replace it without touching the sources.
   */
  startRecorder: StartCallRecorder;
  recoveryDetector?: Parameters<typeof voiceNotes>[2];
  startVoice?: (params: {
    hangup: () => void;
    notes: ReturnType<typeof voiceNotes>;
    callId: string;
    conversation: CallConversation;
    /** Everyone seen in a group call. */
    members: () => string[];
    /** A 1:1 call only; a group call is heard through `hear`. */
    outputDevice?: string;
    inputDevice?: string;
  }) => CallVoice;
  transcribe: (params: {
    filePath: string;
    conversation: CallConversation;
  }) => Promise<CallNotesTranscription>;
  /** Post text to the conversation (channel chunking applies). */
  post: (conversation: CallConversation, text: string) => Promise<void>;
  /**
   * Post a text file as an attachment with a short caption (operator, 12 Dec 2026: the transcript goes
   * out as a file, never as a raw chat dump). Absent = fall back to the header line only.
   */
  postFile?: (
    conversation: CallConversation,
    file: { path: string; name: string; caption: string },
  ) => Promise<void>;
  /** Directory the transcript files are written to (private, under the agent state dir). */
  transcriptRoot?: string;
  /** Hand text to the conversation's session as an inbound turn. */
  handToSession: (conversation: CallConversation, text: string) => Promise<void>;
  log: (message: string) => void;
  error: (message: string) => void;
  now?: () => number;
  stuckCheckMs?: number;
};

export type CallVoice = {
  stop: () => void | Promise<void>;
  /** One speaker's audio; `at` is when its first sample was heard. */
  hear: (stream: number, speaker: string | undefined, at: number, pcm: Buffer) => void;
  gone: (stream: number) => void;
};

type ActiveCall = {
  settings: CallSettings;
  source: CallSource;
  callId: string;
  conversation: CallConversation;
  outputDevice?: string;
  voice?: CallVoice;
  notes?: ReturnType<typeof voiceNotes>;
  inputDevice?: string;
  acceptedAt: number;
  connectedAt?: number;
  recorder?: CallRecorder;
  recorderStarting?: Promise<void>;
  /** Where the audio is: the recording (1:1) or the directory of the streams (group). */
  audioPath?: string;
  failed: boolean;
  maxTimer?: ReturnType<typeof setTimeout>;
  hungUpByUs: boolean;
  finishing?: Promise<void>;
  /** Everyone seen in the call, in order of first appearance (id -> name). */
  participants: Map<string, string | undefined>;
  /** Group calls: one recording per device, in order of first sound. */
  streams: Map<number, CallRecording & ReturnType<typeof recordStream> & { startedAt: number }>;
};

export type CallNotesCore = {
  /** Register a source; returns the sink its events go to (handled in order, one at a time). */
  attach: (source: CallSource) => CallSourceSink;
  /** The source's event stream was (re)established: reconcile a call whose end was missed. */
  reconcile: (source: CallSource) => void;
  /** Channel stopping: end any call and stop the recorder (audio kept, nothing posted). */
  stop: () => Promise<void>;
  activeCallId: () => string | undefined;
  /** Resolves once no event, call end or hang-up check is pending. */
  idle: () => Promise<void>;
};

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function createCallNotesCore(deps: CallNotesCoreDeps): CallNotesCore {
  const now = deps.now ?? Date.now;
  const stuckCheckMs = deps.stuckCheckMs ?? CALL_NOTES_STUCK_CHECK_MS;
  let active: ActiveCall | undefined;
  let stopped = false;
  const pending = new Set<Promise<unknown>>();

  const track = <T>(promise: Promise<T>): Promise<T> => {
    pending.add(promise);
    void promise.finally(() => pending.delete(promise)).catch(() => {});
    return promise;
  };

  const tag = (source: CallSource) => `call notes (${source.id})`;

  const hangup = async (call: ActiveCall): Promise<boolean> => {
    try {
      void call.voice?.stop();
      await call.source.hangup(call.callId);
      return true;
    } catch (err) {
      deps.error(`${tag(call.source)}: hang-up failed for call ${call.callId}: ${errorText(err)}`);
      return false;
    }
  };

  const isLive = async (source: CallSource, callId: string): Promise<boolean | undefined> => {
    if (!source.isLive) {
      return undefined;
    }
    try {
      return await source.isLive(callId);
    } catch (err) {
      deps.error(`${tag(source)}: could not check call ${callId}: ${errorText(err)}`);
      return undefined;
    }
  };

  const postFailure = async (
    source: CallSource,
    conversation: CallConversation,
    reason: string,
  ) => {
    deps.error(`${tag(source)}: ${reason}`);
    try {
      await deps.post(conversation, `Call notes failed: ${reason}`);
    } catch (err) {
      deps.error(`${tag(source)}: could not post the failure line: ${errorText(err)}`);
    }
  };

  // §3 "Hang-up is absolute": end any call left, then log it as stuck if it is still up after
  // the check delay.
  const ensureCallGone = async (call: ActiveCall) => {
    if (!call.hungUpByUs && (await isLive(call.source, call.callId)) !== false) {
      await hangup(call);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, stuckCheckMs));
    if (await isLive(call.source, call.callId)) {
      deps.error(
        `${tag(call.source)}: call ${call.callId} is still listed ${Math.round(stuckCheckMs / 1000)}s after hang-up (stuck)`,
      );
    }
  };

  /**
   * Write the transcript file and post it with a one-line caption (operator, 12 Dec 2026). Returns false
   * when no file could be written or posted, so the caller can fall back to the header line.
   */
  const postTranscriptFile = async (
    call: ActiveCall,
    params: { document: string; names: string[] | undefined; durationMs: number },
  ): Promise<boolean> => {
    const root = deps.transcriptRoot;
    const postFile = deps.postFile;
    if (!root || !postFile) {
      return false;
    }
    ensurePrivateDir(root);
    const stamp = new Date(call.connectedAt ?? now())
      .toISOString()
      .replace(/[:.]/g, "-")
      .replace("T", "_")
      .slice(0, 19);
    const name = `call-transcript-${stamp}.txt`;
    const folder = fs.mkdtempSync(path.join(root, ".call-"));
    const filePath = path.join(folder, name);
    fs.writeFileSync(filePath, params.document, { encoding: "utf8", mode: 0o600 });
    try {
      await postFile(call.conversation, {
        path: filePath,
        name,
        caption: formatCallNotesNotice({ durationMs: params.durationMs, names: params.names }),
      });
      return true;
    } finally {
      try {
        fs.rmSync(filePath, { force: true });
        fs.rmdirSync(folder);
      } catch (err) {
        deps.error(`${tag(call.source)}: could not remove the transcript file: ${errorText(err)}`);
      }
    }
  };

  const callDir = (callId: string) => path.join(deps.audioRoot, callId);

  const removeAudio = (call: ActiveCall) => {
    if (!call.audioPath) {
      return;
    }
    try {
      fs.rmSync(callDir(call.callId), { recursive: true, force: true });
    } catch (err) {
      deps.error(`${tag(call.source)}: could not delete call audio: ${errorText(err)}`);
    }
  };

  const startVoice = (call: ActiveCall) => {
    call.notes = voiceNotes(
      call.connectedAt!,
      (id) =>
        call.conversation.kind === "direct"
          ? "Caller"
          : id
            ? participantName(call, id)
            : UNKNOWN_SPEAKER,
      call.settings.recoveryDetector,
    );
    if (!call.settings.startVoice || stopped || active !== call || call.finishing) {
      return;
    }
    try {
      call.voice = call.settings.startVoice({
        hangup: () => {
          if (stopped || active !== call || call.finishing) {
            return;
          }
          void finishCall(call, "spoken hangup");
        },
        notes: call.notes,
        callId: call.callId,
        conversation: call.conversation,
        members: () => [...call.participants.keys()],
        outputDevice: call.outputDevice,
        inputDevice: call.inputDevice,
      });
    } catch {
      deps.error("call voice unavailable; continuing notes");
    }
  };

  const startRecording = async (call: ActiveCall) => {
    if (!call.outputDevice) {
      call.failed = true;
      await postFailure(
        call.source,
        call.conversation,
        "the call tunnel reported no output device to record",
      );
      call.hungUpByUs = await hangup(call);
      return;
    }
    const filePath = path.join(callDir(call.callId), "call.wav");
    try {
      ensurePrivateDir(deps.audioRoot);
      ensurePrivateDir(callDir(call.callId));
      call.audioPath = filePath;
      // The WAV already accumulates samples during the recorder's 150 ms
      // liveness check. Dating it from readiness shifts live coverage earlier
      // in the file, leaving the end of each word exposed to recovery ASR.
      const recordingStartedAt = now();
      const recorder = await deps.startRecorder({
        outputDeviceName: call.outputDevice,
        filePath,
        log: deps.log,
      });
      call.recorder = recorder;
      call.connectedAt = recordingStartedAt;
      deps.log(`${tag(call.source)}: recording call ${call.callId}`);
      if (active !== call || call.finishing) {
        // Ended while the recorder was starting.
        await recorder.stop();
      } else {
        startVoice(call);
        void recorder.exited.then(() => {
          if (!recorder.isRunning()) {
            void call.voice?.stop();
          }
        });
      }
    } catch (err) {
      call.failed = true;
      await postFailure(
        call.source,
        call.conversation,
        `could not record the call (${errorText(err)})`,
      );
      call.hungUpByUs = await hangup(call);
    }
  };

  /** Group calls: every device is recorded and heard on its own stream. */
  const onAudio = (
    source: CallSource,
    event: Extract<CallSourceEvent, { type: "audio" | "audioEnd" }>,
  ) => {
    const call = active;
    if (!call || call.source !== source || call.callId !== event.callId || call.finishing) {
      return;
    }
    if (event.type === "audioEnd") {
      call.voice?.gone(event.stream);
      return;
    }
    const { stream, participantId, at, pcm } = event;
    try {
      let recording = call.streams.get(stream);
      if (!recording) {
        ensurePrivateDir(deps.audioRoot);
        const file = path.join(callDir(call.callId), `stream-${stream}.wav`);
        recording = {
          ...recordStream(file, at),
          file,
          stream,
          startedAt: at,
          startMs: 0,
          utterances: true,
        };
        call.streams.set(stream, recording);
        call.audioPath = callDir(call.callId);
      }
      if (participantId) {
        recording.speaker = participantId;
        if (!call.participants.has(participantId)) {
          call.participants.set(participantId, undefined);
        }
      }
      recording.write(at, pcm);
    } catch (err) {
      deps.error(`${tag(source)}: could not record a speaker: ${errorText(err)}`);
    }
    call.voice?.hear(stream, participantId, at, pcm);
  };

  const participantName = (call: ActiveCall, id: string) =>
    call.participants.get(id)?.trim() || memberLabel(id);

  const transcribeCall = async (call: ActiveCall) => {
    const transcribe = (filePath: string) =>
      call.settings.transcribe({ filePath, conversation: call.conversation });
    if (call.conversation.kind === "group") {
      const recordings = [...call.streams.values()].map((r) => ({
        ...r,
        startMs: r.startedAt - call.connectedAt!,
      }));
      return await call.notes!.finish(recordings, transcribe);
    }
    const file = call.audioPath!;
    if (call.notes && (call.notes.used || call.settings.recoveryDetector)) {
      const speaker = call.conversation.peer.id;
      return await call.notes.finish([{ file, stream: 0, startMs: 0, speaker }], transcribe);
    }
    return await transcribeRecording({
      filePath: file,
      transcribe,
      log: (message) => deps.log(`${tag(call.source)}: ${message}`),
    });
  };

  const finishCall = (call: ActiveCall, why: string): Promise<void> => {
    if (call.finishing) {
      return call.finishing;
    }
    call.finishing = track(
      (async () => {
        if (call.maxTimer) {
          clearTimeout(call.maxTimer);
          call.maxTimer = undefined;
        }
        if (why === "spoken hangup") {
          call.hungUpByUs = await hangup(call);
        }
        const drain = call.voice?.stop();
        const endedAt = now();
        deps.log(`${tag(call.source)}: call ${call.callId} ended (${why})`);
        try {
          await call.recorderStarting;
          if (call.recorder) {
            await call.recorder.stop();
          }
          call.streams.forEach((stream) => stream.close());
          if (stopped) {
            return;
          }
          // The call is ended in the background; transcription does not wait for it.
          void track(ensureCallGone(call));
          if (call.failed) {
            // Accept or record failed: the line was posted; a partial file is not useful.
            removeAudio(call);
            return;
          }
          if (call.connectedAt === undefined) {
            // Ended before it connected: nothing was said, nothing to post.
            deps.log(`${tag(call.source)}: call ${call.callId} ended before it connected`);
            removeAudio(call);
            return;
          }
          const durationMs = endedAt - call.connectedAt;
          await drain;
          const result = await transcribeCall(call);
          const text = result.text?.trim();
          const recovered = "turns" in result ? result : undefined;
          const outcome = text
            ? "transcribed"
            : recovered
              ? "empty"
              : "outcome" in result && result.outcome
                ? result.outcome
                : "failed";
          if (outcome === "failed") {
            await postFailure(
              call.source,
              call.conversation,
              `could not transcribe the call (${("reason" in result && result.reason) || "no transcript"})`,
            );
            deps.log(`${tag(call.source)}: audio kept at ${call.audioPath}`);
            return;
          }
          const names =
            call.conversation.kind === "group"
              ? [...call.participants.keys()].map((id) => participantName(call, id))
              : undefined;
          const transcript = {
            text,
            turns: recovered?.turns,
            names,
            startedAt: new Date(call.connectedAt),
            durationMs,
            timeZone: call.settings.userTimezone,
          };
          if (await isConversationAllowed(call.conversation)) {
            return;
          }
          const document = `${formatCallTranscriptDocument(transcript).trimEnd()}\n\n${agentNotes(call.notes?.agentTurns() ?? [])}\n`;
          let published = false;
          try {
            if (!(await postTranscriptFile(call, { document, names, durationMs }))) {
              await deps.post(call.conversation, document);
            }
            published = true;
          } catch {
            // Do not resend on an uncertain delivery.
            deps.error(`${tag(call.source)}: transcript delivery unconfirmed; retaining audio`);
          }
          if (published && !call.settings.keepAudio && !recovered?.partial) {
            removeAudio(call);
          }
          if (active === call) {
            active = undefined;
          }
          try {
            const { sender, denied } = await promptSender(call);
            await deps.handToSession(sender, callPrompt(document, published, denied));
          } catch {
            deps.error(`${tag(call.source)}: session hand-off uncertain; not retrying`);
          }
        } finally {
          if (active === call) {
            active = undefined;
          }
        }
      })(),
    );
    return call.finishing;
  };

  /**
   * One prompt has one sender. A group transcript runs with the permissions of the least trusted
   * member who spoke, or of everyone in the call when a speaker is unknown. Members who may not
   * message the agent never lend or borrow permissions: they are named in the prompt instead.
   */
  const promptSender = async (
    call: ActiveCall,
  ): Promise<{ sender: CallConversation; denied: string[] }> => {
    const { conversation } = call;
    const denied: string[] = [];
    if (conversation.kind === "direct") {
      return { sender: conversation, denied };
    }
    const heard = [...(call.notes?.speakers ?? [])].filter((id) => id !== undefined);
    const unknown = !heard.length || call.notes?.speakers.has(undefined);
    let least: { sender: CallConversation; trust: number } | undefined;
    for (const id of unknown ? call.participants.keys() : heard) {
      const sender = { ...conversation, startedBy: { id } };
      const access = await deps.checkConversation(sender);
      if (!access.allowed) {
        denied.push(participantName(call, id));
      } else if (!least || (access.trust ?? 0) < least.trust) {
        least = { sender, trust: access.trust ?? 0 };
      }
    }
    if (unknown && denied.length) {
      denied.push(UNKNOWN_SPEAKER);
    }
    return { sender: least?.sender ?? conversation, denied };
  };

  /** Undefined when the channel's policy allows the conversation, else the reason to decline. */
  const isConversationAllowed = async (
    conversation: CallConversation,
  ): Promise<string | undefined> => {
    if (conversation.kind === "direct" ? !conversation.peer.id.trim() : !conversation.groupId) {
      return "no caller or group id";
    }
    try {
      const access = await deps.checkConversation(conversation);
      return access.allowed ? undefined : access.reason;
    } catch (err) {
      return `policy check failed (${errorText(err)})`;
    }
  };

  const onOffered = async (
    source: CallSource,
    event: Extract<CallSourceEvent, { type: "offered" }>,
  ) => {
    const { callId, conversation } = event;
    const decline = async (reason: "not-allowed" | "busy" | "stopping", text: string) => {
      deps.log(`${tag(source)}: declining call ${callId}: ${text}`);
      try {
        await source.decline(callId, reason);
      } catch (err) {
        deps.error(`${tag(source)}: decline failed for call ${callId}: ${errorText(err)}`);
      }
    };
    deps.log(`${tag(source)}: call ${callId} offered (${conversation.kind})`);
    if (stopped) {
      await decline("stopping", "channel stopping");
      return;
    }
    if (event.outgoing === true) {
      deps.log(`${tag(source)}: ignoring call ${callId}: outgoing (never answered by call notes)`);
      return;
    }
    const notAllowed = await isConversationAllowed(conversation);
    if (stopped) {
      await decline("stopping", "channel stopping");
      return;
    }
    if (notAllowed) {
      await decline("not-allowed", notAllowed);
      return;
    }
    if (active) {
      // A repeated offer of the call we are on is not a second call.
      if (!(active.source === source && active.callId === callId)) {
        await decline(
          "busy",
          `busy with another call (${active.callId}${active.finishing ? ", still finishing" : ""})`,
        );
      } else {
        deps.log(`${tag(source)}: ignoring repeated offer of call ${callId}: already on it`);
      }
      return;
    }
    const call: ActiveCall = {
      settings: deps.forCall?.() ?? deps,
      source,
      callId,
      conversation,
      outputDevice: event.outputDevice,
      acceptedAt: now(),
      failed: false,
      hungUpByUs: false,
      participants: new Map(),
      streams: new Map(),
    };
    // Claim the slot before any await so a concurrent offer is busy.
    active = call;
    let accepted: { outputDevice?: string; inputDevice?: string } | void;
    try {
      accepted = await source.accept(callId);
    } catch (err) {
      call.failed = true;
      await postFailure(source, conversation, `could not answer the call (${errorText(err)})`);
      call.hungUpByUs = await hangup(call);
      void finishCall(call, "accept failed");
      return;
    }
    if (accepted?.outputDevice?.trim()) {
      call.outputDevice = accepted.outputDevice.trim();
    }
    call.inputDevice = accepted?.inputDevice?.trim() || undefined;
    deps.log(`${tag(source)}: answered call ${callId}`);
    call.maxTimer = setTimeout(() => {
      if (active !== call || call.finishing) {
        return;
      }
      deps.log(`${tag(source)}: call ${callId} reached maxMinutes; hanging up`);
      void (async () => {
        call.hungUpByUs = await hangup(call);
        await finishCall(call, "maxMinutes");
      })();
    }, call.settings.maxCallMs);
    call.maxTimer.unref?.();
  };

  /** `receivedAt`: when the source delivered the event (queueing must not skew the timeline). */
  const handle = async (source: CallSource, event: CallSourceEvent, receivedAt: number) => {
    if (!CALL_ID_RE.test(event.callId)) {
      return;
    }
    if (event.type === "offered") {
      await onOffered(source, event);
      return;
    }
    const call = active;
    if (!call || call.source !== source || call.callId !== event.callId) {
      return;
    }
    switch (event.type) {
      case "connected": {
        if (call.failed || call.finishing) {
          return;
        }
        if (event.outputDevice?.trim()) {
          call.outputDevice = event.outputDevice.trim();
        }
        call.inputDevice = event.inputDevice?.trim() || call.inputDevice;
        if (call.conversation.kind === "group") {
          if (call.connectedAt === undefined) {
            call.connectedAt = receivedAt;
            deps.log(`${tag(source)}: recording call ${call.callId}`);
            startVoice(call);
          }
          return;
        }
        if (!call.recorder && !call.recorderStarting) {
          call.recorderStarting = startRecording(call);
          await call.recorderStarting;
        }
        return;
      }
      case "participants":
        for (const participant of event.list) {
          const known = call.participants.get(participant.id);
          call.participants.set(participant.id, participant.name?.trim() || known);
        }
        return;
      case "ended":
        // Not awaited: transcription and the agent's turn can take minutes and must not hold
        // up later events (a new call in any source). finishCall is tracked and frees the
        // slot itself; until then a new call is declined as busy, and that is logged.
        void finishCall(call, event.reason ?? "ended");
        return;
      default:
        return;
    }
  };

  // Events are handled in order, one at a time, across all sources.
  let chain: Promise<void> = Promise.resolve();

  return {
    attach: (source) => {
      // §6.7: Silent notes reject send capability unless the listener was explicitly armed.
      if (
        (source.capabilities?.send && !deps.startVoice && !deps.forCall) ||
        !source.capabilities?.receive
      ) {
        throw new Error(
          `call notes: source ${source.id} reports send capability; call notes are receive-only`,
        );
      }
      return (event) => {
        if (event.type === "audio" || event.type === "audioEnd") {
          // Live audio does not wait behind other events.
          onAudio(source, event);
          return;
        }
        const receivedAt = now();
        chain = chain
          .then(() => handle(source, event, receivedAt))
          .catch((err) => deps.error(`${tag(source)}: event failed: ${errorText(err)}`));
        void track(chain);
      };
    },
    reconcile: (source) => {
      const call = active;
      if (!call || call.source !== source || call.finishing) {
        return;
      }
      void track(
        (async () => {
          if ((await isLive(source, call.callId)) === false) {
            await finishCall(call, "not listed after reconnect");
          }
        })(),
      );
    },
    stop: async () => {
      stopped = true;
      const call = active;
      if (call && !call.finishing) {
        call.hungUpByUs = await hangup(call);
        await finishCall(call, "channel stopping");
        if (call.audioPath && fs.existsSync(call.audioPath)) {
          deps.log(`${tag(call.source)}: audio kept at ${call.audioPath}`);
        }
      }
    },
    activeCallId: () => active?.callId,
    idle: async () => {
      while (pending.size > 0) {
        await Promise.allSettled(pending);
      }
    },
  };
}
