import type { HistoryEntry } from "../../auto-reply/reply/history.js";
import type { ReplyPayload } from "../../auto-reply/types.js";
import type { OpenClawConfig } from "../../config/config.js";
import type { DmPolicy, GroupPolicy, SignalReactionNotificationMode } from "../../config/types.js";
import type { RuntimeEnv } from "../../runtime.js";
import type { SignalSender } from "../identity.js";
import type { SignalAgentPeers } from "../trust/agent-peers.js";
import type { SignalTrustGate } from "../trust/gate.js";

export type SignalEnvelope = {
  sourceNumber?: string | null;
  sourceUuid?: string | null;
  sourceName?: string | null;
  sourceDevice?: number | null;
  timestamp?: number | null;
  dataMessage?: SignalDataMessage | null;
  editMessage?: { dataMessage?: SignalDataMessage | null } | null;
  syncMessage?: unknown;
  reactionMessage?: SignalReactionMessage | null;
  /** signal-call-notes §6.6: read-only RingRTC opaque call messages (group call media keys). */
  callMessage?: {
    opaqueMessage?: { opaque?: string | null; urgency?: string | null } | null;
  } | null;
};

/** signal-call-notes §6: group call triggers and media keys, after the trust gate. */
export type SignalCallNotesHooks = {
  onGroupCallUpdate: (params: {
    groupId: string;
    groupName?: string;
    eraId?: string;
    starter: { uuid: string; name?: string };
  }) => void;
  onOpaqueCallMessage: (params: {
    senderAci: string;
    senderDeviceId: number;
    opaque: string;
    sentAt?: number;
  }) => void;
  noteName: (aci: string, name: string) => void;
};

export type SignalMention = {
  name?: string | null;
  number?: string | null;
  uuid?: string | null;
  start?: number | null;
  length?: number | null;
};

export type SignalDataMessage = {
  timestamp?: number;
  message?: string | null;
  attachments?: Array<SignalAttachment>;
  mentions?: Array<SignalMention> | null;
  groupInfo?: {
    type?: string | null;
    groupId?: string | null;
    groupName?: string | null;
  } | null;
  quote?: { text?: string | null } | null;
  reaction?: SignalReactionMessage | null;
  groupCallUpdate?: { eraId?: string | null } | null;
};

export type SignalReactionMessage = {
  emoji?: string | null;
  targetAuthor?: string | null;
  targetAuthorUuid?: string | null;
  targetSentTimestamp?: number | null;
  isRemove?: boolean | null;
  groupInfo?: {
    type?: string | null;
    groupId?: string | null;
    groupName?: string | null;
  } | null;
};

export type SignalAttachment = {
  id?: string | null;
  contentType?: string | null;
  filename?: string | null;
  size?: number | null;
};

export type SignalReactionTarget = {
  kind: "phone" | "uuid";
  id: string;
  display: string;
};

export type SignalReceivePayload = {
  account?: string;
  envelope?: SignalEnvelope | null;
  exception?: { message?: string } | null;
};

export type SignalEventHandlerDeps = {
  voiceContext?: boolean;
  runtime: RuntimeEnv;
  /** Ingress trust gate (ARCH §4.4); runs before every other access or sink decision. */
  trustGate: SignalTrustGate;
  /**
   * Agent peers ARCH §2.2: operator-marked agent identities. Group messages from a marked agent
   * only run a turn when they mention us. Absent or nothing marked: no-op.
   */
  agentPeers?: SignalAgentPeers;
  cfg: OpenClawConfig;
  baseUrl: string;
  account?: string;
  accountUuid?: string;
  accountId: string;
  blockStreaming?: boolean;
  historyLimit: number;
  groupHistories: Map<string, HistoryEntry[]>;
  textLimit: number;
  dmPolicy: DmPolicy;
  allowFrom: string[];
  groupAllowFrom: string[];
  groupPolicy: GroupPolicy;
  reactionMode: SignalReactionNotificationMode;
  reactionAllowlist: string[];
  mediaMaxBytes: number;
  ignoreAttachments: boolean;
  sendReadReceipts: boolean;
  readReceiptsViaDaemon: boolean;
  fetchAttachment: (params: {
    baseUrl: string;
    account?: string;
    attachment: SignalAttachment;
    sender?: string;
    groupId?: string;
    maxBytes: number;
  }) => Promise<{ path: string; contentType?: string } | null>;
  deliverReplies: (params: {
    mediaScope?: import("../../media/reply-attachment.js").ReplyMediaScope;
    replies: ReplyPayload[];
    target: string;
    baseUrl: string;
    account?: string;
    accountId?: string;
    /** The session of the turn these replies belong to (message_sent hook context). */
    sessionKey?: string;
    runtime: RuntimeEnv;
    maxBytes: number;
    textLimit: number;
    /** desktop-link §4 `delivered`: told the Signal timestamp of each successful send. */
    onVisible?: (text: string) => void;
    onSent?: (messageTimestamp: number) => void;
  }) => Promise<void>;
  resolveSignalReactionTargets: (reaction: SignalReactionMessage) => SignalReactionTarget[];
  isSignalReactionMessage: (
    reaction: SignalReactionMessage | null | undefined,
  ) => reaction is SignalReactionMessage;
  shouldEmitSignalReactionNotification: (params: {
    mode?: SignalReactionNotificationMode;
    account?: string | null;
    targets?: SignalReactionTarget[];
    sender?: SignalSender | null;
    allowlist?: string[];
    accountId?: string;
  }) => boolean;
  buildSignalReactionSystemEventText: (params: {
    emojiLabel: string;
    actorLabel: string;
    messageId: string;
    targetLabel?: string;
    groupLabel?: string;
  }) => string;
};
