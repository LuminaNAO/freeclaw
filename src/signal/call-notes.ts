import fs from "node:fs";
import path from "node:path";
import { formatZonedTimestamp } from "../infra/format-time/format-datetime.js";
import {
  ensurePrivateDir,
  type CallRecorder,
  type StartCallRecorder,
} from "./call-notes-recorder.js";
import type { SignalCallEventPayload } from "./socket-client.js";

/**
 * signal-call-notes design, milestone 1: a 1:1 voice call from an allowed peer is answered,
 * the remote voice is recorded from the tunnel's output device, transcribed after the call, and
 * the transcript is posted to the same 1:1 chat and handed to its session as an inbound turn.
 *
 * Invariants (audited):
 * - only peers in callNotes.allowFrom (stable uuids) are accepted; everyone else is rejected;
 * - one call at a time; a second call is rejected as busy;
 * - the agent never starts a call and never writes to the tunnel's input device;
 * - hang-up (ENDED) and maxMinutes always stop the recorder and end the call;
 * - audio lives in <stateDir>/call-notes/<callId>/ (dir 0700, file 0600) and is deleted after a
 *   successful transcript unless keepAudio is set; it is kept when transcription fails.
 */

export const CALL_NOTES_DIRNAME = "call-notes";
export const CALL_NOTES_STUCK_CHECK_MS = 5_000;
const CALL_ID_RE = /^-?\d{1,20}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type CallNotesTranscription = {
  text: string | undefined;
  outcome?: "transcribed" | "empty" | "failed";
  reason?: string;
};

export type CallNotesPeer = { uuid: string; number?: string };

export type SignalCallNotesDeps = {
  /** Lower-case peer uuids allowed to call (callNotes.allowFrom). */
  allowFrom: ReadonlySet<string>;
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
  /** Hand text to the peer's 1:1 session as an inbound turn. */
  handToSession: (peer: CallNotesPeer, text: string) => Promise<void>;
  /** Optional extra gate (the Signal trust gate); false = reject. */
  isPeerTrusted?: (peer: CallNotesPeer) => Promise<boolean>;
  log: (message: string) => void;
  error: (message: string) => void;
  now?: () => number;
  stuckCheckMs?: number;
};

type ActiveCall = {
  callId: string;
  peer: CallNotesPeer;
  outputDeviceName?: string;
  acceptedAt: number;
  connectedAt?: number;
  recorder?: CallRecorder;
  recorderStarting?: Promise<void>;
  filePath?: string;
  failed: boolean;
  maxTimer?: ReturnType<typeof setTimeout>;
  hungUpByUs: boolean;
  finishing?: Promise<void>;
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

/** `m:ss` (minutes are not capped at 59). */
export function formatCallDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

export function formatCallTranscriptPost(params: {
  text: string | undefined;
  startedAt: Date;
  durationMs: number;
  timeZone?: string;
}): string {
  const duration = formatCallDuration(params.durationMs);
  const text = params.text?.trim();
  if (!text) {
    return `Call transcript: no speech detected (${duration})`;
  }
  const when =
    formatZonedTimestamp(params.startedAt, { timeZone: params.timeZone }) ??
    params.startedAt.toISOString();
  return `Call transcript (${when}, ${duration}):\n${text}`;
}

export function formatCallSessionTurn(text: string | undefined, durationMs: number): string {
  const body = text?.trim() || "no speech detected";
  return `[Signal voice call, ${formatCallDuration(durationMs)}] ${body}`;
}

/** signal-cli call ids are Java longs: send them as the exact JSON number. */
function callIdParam(callId: string): unknown {
  const rawJSON = (JSON as unknown as { rawJSON?: (text: string) => unknown }).rawJSON;
  if (rawJSON) {
    return rawJSON(callId);
  }
  const asNumber = Number(callId);
  if (!Number.isSafeInteger(asNumber)) {
    throw new Error("this Node.js cannot send a 64-bit call id exactly (needs JSON.rawJSON)");
  }
  return asNumber;
}

function normalizeCallId(value: unknown): string | undefined {
  if (typeof value === "string" && CALL_ID_RE.test(value)) {
    return value;
  }
  if (typeof value === "number" && Number.isSafeInteger(value)) {
    return String(value);
  }
  return undefined;
}

function readString(event: SignalCallEventPayload, key: string): string | undefined {
  const value = event[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function createSignalCallNotes(deps: SignalCallNotesDeps): SignalCallNotes {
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

  const rpc = async (method: string, callId: string): Promise<boolean> => {
    try {
      await deps.rpc(method, { callId: callIdParam(callId) });
      return true;
    } catch (err) {
      deps.error(`signal call notes: ${method} failed for call ${callId}: ${errorText(err)}`);
      return false;
    }
  };

  const postFailure = async (peer: CallNotesPeer, reason: string) => {
    deps.error(`signal call notes: ${reason}`);
    try {
      await deps.postToChat(peer, `Call notes failed: ${reason}`);
    } catch (err) {
      deps.error(`signal call notes: could not post the failure line: ${errorText(err)}`);
    }
  };

  const listsCall = async (callId: string): Promise<boolean | undefined> => {
    try {
      const calls = await deps.rpc("listCalls", {});
      if (!Array.isArray(calls)) {
        return undefined;
      }
      return calls.some(
        (call) =>
          call &&
          typeof call === "object" &&
          normalizeCallId((call as Record<string, unknown>).callId) === callId,
      );
    } catch (err) {
      deps.error(`signal call notes: listCalls failed: ${errorText(err)}`);
      return undefined;
    }
  };

  // §3 "Hang-up is absolute": end any tunnel left, then log the call as stuck if it is
  // still listed after the check delay.
  const ensureCallGone = async (callId: string, alreadyHungUp: boolean) => {
    if (!alreadyHungUp && (await listsCall(callId)) !== false) {
      await rpc("hangupCall", callId);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, stuckCheckMs));
    if (await listsCall(callId)) {
      deps.error(
        `signal call notes: call ${callId} is still listed ${Math.round(stuckCheckMs / 1000)}s after hang-up (stuck)`,
      );
    }
  };

  const callDir = (callId: string) => path.join(deps.audioRoot, callId);

  const removeAudio = (call: ActiveCall) => {
    if (!call.filePath) {
      return;
    }
    try {
      fs.rmSync(callDir(call.callId), { recursive: true, force: true });
    } catch (err) {
      deps.error(`signal call notes: could not delete call audio: ${errorText(err)}`);
    }
  };

  const startRecording = async (call: ActiveCall) => {
    if (!call.outputDeviceName) {
      call.failed = true;
      await postFailure(call.peer, "the call tunnel reported no output device to record");
      if (await rpc("hangupCall", call.callId)) {
        call.hungUpByUs = true;
      }
      return;
    }
    const filePath = path.join(callDir(call.callId), "call.wav");
    try {
      ensurePrivateDir(deps.audioRoot);
      ensurePrivateDir(callDir(call.callId));
      call.filePath = filePath;
      const recorder = await deps.startRecorder({
        outputDeviceName: call.outputDeviceName,
        filePath,
        log: deps.log,
      });
      call.recorder = recorder;
      call.connectedAt = now();
      deps.log(`signal call notes: recording call ${call.callId}`);
      if (active !== call || call.finishing) {
        // Ended while the recorder was starting.
        await recorder.stop();
      }
    } catch (err) {
      call.failed = true;
      await postFailure(call.peer, `could not record the call (${errorText(err)})`);
      if (await rpc("hangupCall", call.callId)) {
        call.hungUpByUs = true;
      }
    }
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
        const endedAt = now();
        deps.log(`signal call notes: call ${call.callId} ended (${why})`);
        try {
          await call.recorderStarting;
          if (call.recorder) {
            await call.recorder.stop();
          }
          if (stopped) {
            return;
          }
          // The tunnel is ended in the background; transcription does not wait for it.
          void track(ensureCallGone(call.callId, call.hungUpByUs));
          if (call.failed) {
            // Accept or record failed: the line was posted; a partial file is not useful.
            removeAudio(call);
            return;
          }
          if (!call.recorder || !call.filePath || call.connectedAt === undefined) {
            // The caller hung up before the call connected: nothing was said, nothing to post.
            deps.log(`signal call notes: call ${call.callId} ended before it connected`);
            removeAudio(call);
            return;
          }
          const durationMs = endedAt - call.connectedAt;
          let result: CallNotesTranscription;
          try {
            result = await deps.transcribe({ filePath: call.filePath, peer: call.peer });
          } catch (err) {
            result = { text: undefined, outcome: "failed", reason: errorText(err) };
          }
          const text = result.text?.trim();
          const outcome = text ? "transcribed" : (result.outcome ?? "failed");
          if (outcome === "failed") {
            await postFailure(
              call.peer,
              `could not transcribe the call (${result.reason ?? "no transcript"})`,
            );
            deps.log(`signal call notes: audio kept at ${call.filePath}`);
            return;
          }
          const post = formatCallTranscriptPost({
            text,
            startedAt: new Date(call.connectedAt),
            durationMs,
            timeZone: deps.userTimezone,
          });
          try {
            await deps.postToChat(call.peer, post);
          } catch (err) {
            deps.error(`signal call notes: could not post the transcript: ${errorText(err)}`);
          }
          if (!deps.keepAudio) {
            removeAudio(call);
          }
          // The line is free again before the agent's turn runs (it may take a while).
          if (active === call) {
            active = undefined;
          }
          try {
            await deps.handToSession(call.peer, formatCallSessionTurn(text, durationMs));
          } catch (err) {
            deps.error(`signal call notes: session hand-off failed: ${errorText(err)}`);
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

  const onRinging = async (event: SignalCallEventPayload, callId: string) => {
    const uuid = readString(event, "uuid")?.toLowerCase();
    const number = readString(event, "number");
    const reject = async (reason: string) => {
      deps.log(`signal call notes: rejecting call ${callId}: ${reason}`);
      await rpc("rejectCall", callId);
    };
    if (stopped) {
      await reject("channel stopping");
      return;
    }
    if (event.isOutgoing === true) {
      return;
    }
    if (!uuid || !UUID_RE.test(uuid) || !deps.allowFrom.has(uuid)) {
      await reject("caller not in callNotes.allowFrom");
      return;
    }
    const peer: CallNotesPeer = number ? { uuid, number } : { uuid };
    if (active) {
      if (active.callId !== callId) {
        await reject("busy with another call");
      }
      return;
    }
    const call: ActiveCall = {
      callId,
      peer,
      outputDeviceName: readString(event, "outputDeviceName"),
      acceptedAt: now(),
      failed: false,
      hungUpByUs: false,
    };
    // Claim the slot before any await so a concurrent ring is busy.
    active = call;
    if (deps.isPeerTrusted && !(await deps.isPeerTrusted(peer))) {
      active = undefined;
      await reject("caller denied by the trust gate");
      return;
    }
    let accepted: unknown;
    try {
      accepted = await deps.rpc("acceptCall", { callId: callIdParam(callId) });
    } catch (err) {
      call.failed = true;
      await postFailure(peer, `could not answer the call (${errorText(err)})`);
      call.hungUpByUs = await rpc("hangupCall", callId);
      void finishCall(call, "accept failed");
      return;
    }
    if (accepted && typeof accepted === "object") {
      const device = (accepted as Record<string, unknown>).outputDeviceName;
      if (typeof device === "string" && device.trim()) {
        call.outputDeviceName = device.trim();
      }
    }
    deps.log(`signal call notes: answered call ${callId}`);
    call.maxTimer = setTimeout(() => {
      if (active !== call || call.finishing) {
        return;
      }
      deps.log(`signal call notes: call ${callId} reached maxMinutes; hanging up`);
      void (async () => {
        call.hungUpByUs = await rpc("hangupCall", callId);
        await finishCall(call, "maxMinutes");
      })();
    }, deps.maxCallMs);
    call.maxTimer.unref?.();
  };

  const handle = async (event: SignalCallEventPayload) => {
    const callId = normalizeCallId(event.callId);
    const state = readString(event, "state");
    if (!callId || !state) {
      return;
    }
    switch (state) {
      case "RINGING_INCOMING":
        await onRinging(event, callId);
        return;
      case "CONNECTED": {
        const call = active;
        if (!call || call.callId !== callId || call.failed || call.finishing) {
          return;
        }
        const device = readString(event, "outputDeviceName");
        if (device) {
          call.outputDeviceName = device;
        }
        if (!call.recorder && !call.recorderStarting) {
          call.recorderStarting = startRecording(call);
          await call.recorderStarting;
        }
        return;
      }
      case "ENDED": {
        const call = active;
        if (call && call.callId === callId) {
          const reason = readString(event, "reason");
          await finishCall(call, reason ?? "ended");
        }
        return;
      }
      default:
        return;
    }
  };

  // Call events are handled in order, one at a time.
  let chain: Promise<void> = Promise.resolve();

  return {
    onCallEvent: (event) => {
      chain = chain
        .then(() => handle(event))
        .catch((err) => deps.error(`signal call notes: event failed: ${errorText(err)}`));
      void track(chain);
    },
    onSubscribed: () => {
      const call = active;
      if (!call || call.finishing) {
        return;
      }
      void track(
        (async () => {
          if ((await listsCall(call.callId)) === false) {
            await finishCall(call, "not listed after reconnect");
          }
        })(),
      );
    },
    stop: async () => {
      stopped = true;
      const call = active;
      if (call && !call.finishing) {
        call.hungUpByUs = await rpc("hangupCall", call.callId);
        await finishCall(call, "channel stopping");
        if (call.filePath && fs.existsSync(call.filePath)) {
          deps.log(`signal call notes: audio kept at ${call.filePath}`);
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
