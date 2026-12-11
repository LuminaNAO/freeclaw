import type { DesktopCanvasItem } from "./canvas.js";
import type { DesktopCommandStatus } from "./commands.js";

/**
 * docs/design/desktop-link.md §2, §4 and §6: the plain-JSON messages on `/desktop`.
 * The challenge signature covers DESKTOP_CHALLENGE_PREFIX + nonce (UTF-8), see docs/gateway/desktop-link.md.
 */
export const DESKTOP_PROTOCOL_VERSION = 1;
export const DESKTOP_CHALLENGE_PREFIX = "freeclaw-desktop-link/v1\n";

export function desktopChallengePayload(nonce: string): string {
  return `${DESKTOP_CHALLENGE_PREFIX}${nonce}`;
}

/**
 * §6 blob route, signed-challenge variant: the device signs
 * DESKTOP_CHALLENGE_PREFIX + "blob\n" + sha256 + "\n" + nonce (UTF-8). The "blob" line keeps
 * these signatures apart from login signatures; the sha256 binds one signature to one blob.
 */
export function desktopBlobChallengePayload(nonce: string, sha256: string): string {
  return `${DESKTOP_CHALLENGE_PREFIX}blob\n${sha256}\n${nonce}`;
}

export type DesktopRunMessage = {
  type: "run";
  runId: string;
  sessionKey: string;
  phase: "start" | "end" | "error";
  model: string | null;
  thinking: string | null;
};

export type DesktopAssistantMessage = {
  type: "assistant";
  runId: string;
  sessionKey: string;
  seq: number;
  text: string;
  delta?: string;
};

/**
 * docs/design/desktop-link.md §14: the run's answer turned out to be a silent control token
 * (`NO_REPLY`, `ANNOUNCE_SKIP`, `REPLY_SKIP`, `HEARTBEAT_OK`): drop the text streamed for this
 * run. Sent at most once per run, before its `run` end (or error).
 */
export type DesktopAssistantRetractMessage = {
  type: "assistant-retract";
  runId: string;
  sessionKey: string;
};

export type DesktopToolMessage = {
  type: "tool";
  runId: string;
  sessionKey: string;
  seq: number;
  phase: string;
  toolCallId?: string;
  name?: string;
  args?: unknown;
  result?: unknown;
  partialResult?: unknown;
  durationMs?: number;
  error?: string;
};

export type DesktopStatus = {
  sessionKey: string;
  model: string | null;
  /** collaboration-mode §2: the configured alias of `model` (first match), else null. */
  modelAlias: string | null;
  thinking: string | null;
  contextUsed: number | null;
  contextLimit: number | null;
  compactions: number;
  queueDepth: number;
  /** collaboration-mode §1: the session's collaboration watch (the app shows a chip when on). */
  collaboration: DesktopCollaborationStatus;
  /**
   * Working state (same name and meaning as the §8 command status): true from a run's start
   * until its end or error, re-asserted by its streamed text and tool calls.
   */
  runInProgress: boolean;
};

/** What the session store knows; the hub adds the working state (`runInProgress`). */
export type DesktopStoredStatus = Omit<DesktopStatus, "runInProgress">;

export type DesktopCollaborationStatus = {
  on: boolean;
  /** `{ kind: "desk", desk? }` or `{ kind: "file", path }` (workspace-relative); null when off. */
  source: { kind: "desk"; desk?: string } | { kind: "file"; path: string } | null;
  /** Epoch ms when it was turned on; null when off. */
  since: number | null;
};

export type DesktopStatusMessage = {
  type: "status";
  rev: number;
  full?: true;
  sessionKey: string;
} & Partial<DesktopStatus>;

export type DesktopDeliveredMessage = {
  type: "delivered";
  runId: string;
  sessionKey: string;
  channel: "signal";
  messageTimestamp: number;
};

/** §6 `canvas`: `item` is omitted for `clear` (the whole canvas of the session is cleared). */
export type DesktopCanvasMessage = {
  type: "canvas";
  sessionKey: string;
  op: "show" | "clear";
  item?: DesktopCanvasItem;
};

/** §7 `desk`: the agentdesk web viewer link opened (or closed) for that session. */
export type DesktopDeskMessage = {
  type: "desk";
  sessionKey: string;
  op: "open" | "close";
  /** The checked, normalized viewer link (§7 host and port rules); null on a close without one. */
  url: string | null;
  reason: string | null;
  /**
   * §7.1: the SHA-256 of the desk's self-signed certificate (lowercase hex, no colons), which the
   * app pins for an https link; null for http links and closes without one.
   */
  certSha256: string | null;
  /** Unix milliseconds when the gateway sent it. */
  at: number;
};

/**
 * §8: the answer to a client `{ type: "command", id, sessionKey, command }`. `status` is set for
 * a successful `status` or `set-model` command. `models` carries `current` and `choices`.
 */
export type DesktopCommandResultMessage = {
  type: "command-result";
  id: string;
  sessionKey: string;
  ok: boolean;
  text: string;
  status?: DesktopCommandStatus;
  current?: string;
  choices?: Array<{ key: string; alias?: string; name?: string }>;
};

/**
 * §10: one chat in the device's scope, announced whether or not its session exists yet.
 * `status` (the `status` event body) is present only when the session exists.
 */
export type DesktopScopeEntry = {
  sessionKey: string;
  kind: "dm" | "group";
  /** The Signal group id as signal-cli lists it (groups only). */
  groupId?: string;
  status?: DesktopStatus;
};

/**
 * §4 + §10: the answer to `subscribe`, sent again (at most once a minute) when a group enters or
 * leaves the device's scope. `sessions` keeps its earlier meaning for compatibility.
 */
export type DesktopSubscribedMessage = {
  type: "subscribed";
  agent: string;
  mode: "list" | "all-mine";
  sessions: string[];
  refused: string[];
  scope: DesktopScopeEntry[];
};

export type DesktopServerMessage =
  | {
      type: "paired";
      agent: string;
      signalId: string;
      deviceId: string;
      sessionToken: string;
    }
  | { type: "challenge"; nonce: string }
  | {
      type: "ready";
      agent: string;
      signalId: string;
      deviceId: string;
      v: number;
      sessionToken: string;
    }
  | (Partial<DesktopSubscribedMessage> & { type: "subscribed"; rev: number; full?: true })
  | { type: "revoked" }
  | { type: "error"; code: string; message: string }
  | DesktopRunMessage
  | DesktopAssistantMessage
  | DesktopAssistantRetractMessage
  | DesktopToolMessage
  | DesktopStatusMessage
  | DesktopDeliveredMessage
  | DesktopCanvasMessage
  | DesktopDeskMessage
  | DesktopCommandResultMessage
  | {
      type: "uploaded";
      sessionKey: string;
      name: string;
      mime: string;
      size: number;
      sha256: string;
    }
  | {
      type: "upload-refused";
      sessionKey: string | null;
      code: string;
      message: string;
    }
  | DesktopLogsFetchMessage;

/** §13: the agent pulls the app's client log (wire shared with the app; do not change). */
export type DesktopLogsFetchMessage = {
  type: "logs.fetch";
  id: string;
  /** ISO-8601. */
  since?: string;
  /** ISO-8601. */
  until?: string;
  /** The last N lines. */
  tail?: number;
  session?: string;
  /** Minimum level. */
  level?: string;
};
