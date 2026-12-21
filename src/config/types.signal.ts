import type { CommonChannelMessagingConfig } from "./types.channel-messaging-common.js";
import type { GroupToolPolicyBySenderConfig, GroupToolPolicyConfig } from "./types.tools.js";

export type SignalReactionNotificationMode = "off" | "own" | "all" | "allowlist";
export type SignalReactionLevel = "off" | "ack" | "minimal" | "extensive";

/**
 * Configuration for the signalcli-archive-raw integration. When enabled,
 * freeclaw spawns the archive supervisor (which spawns signal-cli and runs
 * a tee proxy) and attaches to the proxy's randomised port, enabling
 * lossless raw archival of all signal-cli HTTP traffic.
 */
export type SignalArchiveRawConfig =
  | boolean
  | {
      enabled?: boolean;
      /** Path to the signalcli-archive-raw binary (default: "signalcli-archive-raw" on PATH). */
      binary?: string;
      /** Path to the discovery JSON file the supervisor writes (default: ~/.signal-archive/endpoint.json). */
      endpointFile?: string;
      /** Path to the raw log file the supervisor appends to (default: archive-raw's own default). */
      log?: string;
      /** Lower bound for random port selection (forwarded to archive-raw). */
      portMin?: number;
      /** Upper bound for random port selection (forwarded to archive-raw). */
      portMax?: number;
    };

/**
 * Call notes (signal-call-notes design): the agent answers a 1:1 voice call, or joins a group call,
 * records what is said, and posts the transcript to the same chat. Who may call is the channel's
 * own message policy: a 1:1 call is answered when the caller may message the agent (dmPolicy /
 * allowFrom, numeric graph); a group call is joined in any group the agent is in when the member who
 * started it may message the agent there (groupPolicy / groupAllowFrom, numeric graph). There is no
 * separate call allow list. Silent unless interactive voice is armed and activated. Never starts a call. On by default once
 * Signal is set up and the call kit is installed (§6.8.4); an explicit `enabled: false` stays off.
 */
export type SignalCallNotesConfig = {
  /** Trusted models.providers key for Signal call speech only. */
  speechPortal?: string;
  /** Optional local interactive listener. Off unless explicitly enabled. */
  interactive?: {
    enabled?: boolean;
    python?: string;
    worker?: string;
    /** @deprecated Ignored; accepted for migration only. */
    classifierModel?: string;
    name?: string;
  };
  /** Answer and transcribe calls. Written true by the call kit setup; false = off, never overwritten. */
  enabled?: boolean;
  /** Transcription language code (default: en). */
  language?: string;
  /** Hard cap on a call; the agent hangs up when it is reached (default: 60). */
  maxMinutes?: number;
  /** Keep the recording after a successful transcript (default: false). */
  keepAudio?: boolean;
  /** Absolute path of signal-call-tunnel (RingRTC >= 2.72.0). Required when enabled. */
  tunnelBin?: string;
  /** Absolute path of signal-group-call-tunnel. Set = group calls on; absent = 1:1 calls only. */
  groupTunnelBin?: string;
  /** @deprecated Removed (13 Dec 2026): accepted and ignored, logged once at channel start. */
  allowFrom?: unknown;
  /** @deprecated Removed (13 Dec 2026): accepted and ignored, logged once at channel start. */
  groups?: unknown;
};

export type SignalGroupConfig = {
  requireMention?: boolean;
  tools?: GroupToolPolicyConfig;
  toolsBySender?: GroupToolPolicyBySenderConfig;
};

export type SignalAccountConfig = CommonChannelMessagingConfig & {
  /** Optional explicit E.164 account for signal-cli. */
  account?: string;
  /** Optional account UUID for signal-cli (used for loop protection). */
  accountUuid?: string;
  /** Optional full base URL for signal-cli HTTP daemon. */
  httpUrl?: string;
  /**
   * Optional path to a discovery JSON file produced by an external supervisor
   * (e.g. signalcli-archive-raw) that publishes a randomly chosen proxy port.
   * The file must contain `{ "baseUrl": "http://host:port", ... }`. When set,
   * autoStart defaults to false and the daemon is not spawned by freeclaw.
   * Leading `~/` is expanded to $HOME.
   */
  httpEndpointFile?: string;
  /** HTTP host for signal-cli daemon (default 127.0.0.1). */
  httpHost?: string;
  /**
   * HTTP port for signal-cli daemon.
   * FreeClaw auto-selects and persists a free loopback port on local auto-start.
   */
  httpPort?: number;
  /**
   * Daemon transport. Default: "socket" for daemons freeclaw spawns (unix socket in a
   * per-uid 0700 directory). "http" keeps the legacy loopback HTTP daemon (no auth; any
   * local user can read and send as this account).
   */
  transport?: "socket" | "http";
  /** Absolute unix socket path for the signal-cli daemon (managed or external). Leading `~/` is expanded. */
  socketPath?: string;
  /** Optional consumer group (name or gid) granted access to the socket (dir 0710, socket 0660). */
  socketGroup?: string;
  /** signal-cli binary path (default: signal-cli). */
  cliPath?: string;
  /** Auto-start signal-cli daemon (default: true if httpUrl not set). */
  autoStart?: boolean;
  /** Max time to wait for signal-cli daemon startup (ms, cap 120000). */
  startupTimeoutMs?: number;
  receiveMode?: "on-start" | "manual";
  ignoreAttachments?: boolean;
  ignoreStories?: boolean;
  sendReadReceipts?: boolean;
  /**
   * Link previews on outgoing messages with an http(s) URL (desktop-link §9): the gateway reads
   * the page head (title, description, og:image) and sends the card with the message. Default:
   * true.
   */
  linkPreviews?: boolean;
  /**
   * When set, freeclaw spawns signalcli-archive-raw as a managed child
   * instead of signal-cli directly, attaching to the supervisor's tee
   * proxy via the discovery JSON it publishes. See SignalArchiveRawConfig.
   */
  archiveRaw?: SignalArchiveRawConfig;
  /** Per-group overrides keyed by Signal group id (or "*"). */
  groups?: Record<string, SignalGroupConfig>;
  /** Outbound text chunk size (chars). Default: 4000. */
  textChunkLimit?: number;
  /** Reaction notification mode (off|own|all|allowlist). Default: own. */
  reactionNotifications?: SignalReactionNotificationMode;
  /** Allowlist for reaction notifications when mode is allowlist. */
  reactionAllowlist?: Array<string | number>;
  /** Action toggles for message tool capabilities. */
  actions?: {
    /** Enable/disable sending reactions via message tool (default: true). */
    reactions?: boolean;
  };
  /**
   * Controls agent reaction behavior:
   * - "off": No reactions
   * - "ack": Only automatic ack reactions (👀 when processing)
   * - "minimal": Agent can react sparingly (default)
   * - "extensive": Agent can react liberally
   */
  reactionLevel?: SignalReactionLevel;
  /** Answer 1:1 voice calls from allowed peers and post the transcript (default: off). */
  callNotes?: SignalCallNotesConfig;
};

export type SignalConfig = {
  /** Optional per-account Signal configuration (multi-account). */
  accounts?: Record<string, SignalAccountConfig>;
  /** Optional default account id when multiple accounts are configured. */
  defaultAccount?: string;
} & SignalAccountConfig;
