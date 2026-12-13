/**
 * signal-call-notes §6.1: the call notes core talks to call sources through this interface only.
 * A source (Signal 1:1, Signal group, a future calling system) turns its own protocol into these
 * events and carries out the actions; it never records or transcribes. The core never imports a
 * channel.
 */

/** A person on the other end, by the source's stable id (for Signal: the ACI uuid). */
export type CallPeer = { id: string; number?: string };

export type CallConversation =
  | { kind: "direct"; peer: CallPeer }
  | {
      kind: "group";
      groupId: string;
      groupName?: string;
      /** Who started the call (the group turn is attributed to them). */
      startedBy?: CallPeer;
    };

export type CallParticipant = { id: string; name?: string };

export type CallSourceEvent =
  | {
      type: "offered";
      callId: string;
      conversation: CallConversation;
      /** Set when the source already knows the device to record (Signal 1:1 rings carry it). */
      outputDevice?: string;
      /** A call we placed ourselves: never answered (the core never starts calls). */
      outgoing?: boolean;
    }
  | {
      type: "connected";
      callId: string;
      outputDevice?: string;
      /** §6.7: the source's input device, when it has one. Reported only; never written to. */
      inputDevice?: string;
    }
  | { type: "participants"; callId: string; list: CallParticipant[] }
  | {
      type: "speaking";
      callId: string;
      participantId: string;
      speaking: boolean;
      /** How long before delivery the edge really happened (a debounced detector's delay). */
      agoMs?: number;
    }
  | { type: "ended"; callId: string; reason?: string };

export type CallDeclineReason = "not-allowed" | "busy" | "stopping";

/**
 * §6.7: what a source can do with audio. Call notes only ever receive; a source that reports
 * `send: true` is refused by the core in call notes mode (nothing may speak by accident).
 * `inputDevice` is reported for a later two-way mode and is never written to by call notes.
 */
export type CallSourceCapabilities = {
  receive: true;
  send: boolean;
  inputDevice?: string;
};

export interface CallSource {
  /** Stable source name for logs ("signal-direct", "signal-group"). */
  readonly id: string;
  readonly capabilities: CallSourceCapabilities;
  /** Label for the session turn, e.g. "Signal voice call". */
  readonly turnLabel: string;
  /** Answer or join. Resolves with the output device when the source knows it by then. */
  accept(callId: string): Promise<{ outputDevice?: string; inputDevice?: string } | void>;
  /** Refuse an offered call (a no-op for sources where nothing rings). */
  decline(callId: string, reason: CallDeclineReason): Promise<void>;
  /** End the call (hang up / leave). Throws when the request could not be made. */
  hangup(callId: string): Promise<void>;
  /** Whether the call is still up on the source side; undefined = unknown. */
  isLive?(callId: string): Promise<boolean | undefined>;
}

/** What the core hands to a source: push events here, in order. */
export type CallSourceSink = (event: CallSourceEvent) => void;

export type CallNotesTranscription = {
  text: string | undefined;
  outcome?: "transcribed" | "empty" | "failed";
  reason?: string;
};
