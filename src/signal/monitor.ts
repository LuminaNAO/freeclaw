import path from "node:path";
import { chunkTextWithMode, resolveChunkMode, resolveTextChunkLimit } from "../auto-reply/chunk.js";
import { DEFAULT_GROUP_HISTORY_LIMIT, type HistoryEntry } from "../auto-reply/reply/history.js";
import type { ReplyPayload } from "../auto-reply/types.js";
import type { OpenClawConfig } from "../config/config.js";
import { loadConfig } from "../config/config.js";
import {
  resolveAllowlistProviderRuntimeGroupPolicy,
  resolveDefaultGroupPolicy,
  warnMissingProviderGroupPolicyFallbackOnce,
} from "../config/runtime-group-policy.js";
import type { SignalReactionNotificationMode } from "../config/types.js";
import { logVerbose } from "../globals.js";
import { fireAndForgetHook } from "../hooks/fire-and-forget.js";
import type { BackoffPolicy } from "../infra/backoff.js";
import { formatErrorMessage } from "../infra/errors.js";
import { waitForTransportReady } from "../infra/transport-ready.js";
import { generatedVoice } from "../media/generated-voice.js";
import { ReplyAttachmentRejected, type ReplyMediaScope } from "../media/reply-attachment.js";
import { saveMediaBuffer } from "../media/store.js";
import { getGlobalHookRunner } from "../plugins/hook-runner-global.js";
import { createNonExitingRuntime, type RuntimeEnv } from "../runtime.js";
import { normalizeStringEntries } from "../shared/string-normalization.js";
import { normalizeE164 } from "../utils.js";
import { resolveSignalAccount } from "./accounts.js";
import {
  resolveArchiveRawSettings,
  spawnArchiveSupervisor,
  waitForEndpointFile,
} from "./archive-supervisor.js";
import {
  findRemovedCallNotesKeys,
  formatRemovedCallNotesKeysWarning,
  startSignalCallNotes,
  type SignalCallNotesHandle,
} from "./call-notes-runtime.js";
import { signalCheck, signalRpcRequest } from "./client.js";
import { formatSignalDaemonExit, spawnSignalDaemon, type SignalDaemonHandle } from "./daemon.js";
import { acceptPendingGroupInvites } from "./group-invites.js";
import {
  isPreferredSignalHttpPort,
  persistSignalHttpPort,
  pickSignalHttpPort,
} from "./http-port.js";
import { isSignalSenderAllowed, type resolveSignalSender } from "./identity.js";
import { createSignalEventHandler } from "./monitor/event-handler.js";
import type {
  SignalAttachment,
  SignalReactionMessage,
  SignalReactionTarget,
} from "./monitor/event-handler.types.js";
import { createLinuxProcTable } from "./proc-table.js";
import { sendMessageSignal } from "./send.js";
import {
  assertExternalSocketDirSafe,
  assertSocketPathLength,
  clearStaleSignalSocket,
  enforceSignalSocketMode,
  ensureSignalSocketDir,
  resolveGroupId,
} from "./socket-dir.js";
import { runSignalSseLoop } from "./sse-reconnect.js";
import { parseSignalUnixEndpoint } from "./transport.js";
import { createSignalAgentPeers } from "./trust/agent-peers.js";

export type MonitorSignalOpts = {
  runtime?: RuntimeEnv;
  abortSignal?: AbortSignal;
  account?: string;
  accountId?: string;
  config?: OpenClawConfig;
  baseUrl?: string;
  autoStart?: boolean;
  startupTimeoutMs?: number;
  cliPath?: string;
  httpHost?: string;
  httpPort?: number;
  receiveMode?: "on-start" | "manual";
  ignoreAttachments?: boolean;
  ignoreStories?: boolean;
  sendReadReceipts?: boolean;
  allowFrom?: Array<string | number>;
  groupAllowFrom?: Array<string | number>;
  mediaMaxMb?: number;
  reconnectPolicy?: Partial<BackoffPolicy>;
  /** Test seams for call notes (fake recorder / transcriber). */
  callNotesDeps?: Parameters<typeof startSignalCallNotes>[0]["overrides"];
  /**
   * fresh-install ARCH §1.4: after the daemon is ready, accept pending group
   * invites addressed to our own ACI from inviters allowed by groupAllowFrom.
   * Default true; tests and one-shot tooling can turn it off.
   */
  acceptGroupInvites?: boolean;
};

function resolveRuntime(opts: MonitorSignalOpts): RuntimeEnv {
  return opts.runtime ?? createNonExitingRuntime();
}

function mergeAbortSignals(
  a?: AbortSignal,
  b?: AbortSignal,
): { signal?: AbortSignal; dispose: () => void } {
  if (!a && !b) {
    return { signal: undefined, dispose: () => {} };
  }
  if (!a) {
    return { signal: b, dispose: () => {} };
  }
  if (!b) {
    return { signal: a, dispose: () => {} };
  }
  const controller = new AbortController();
  const abortFrom = (source: AbortSignal) => {
    if (!controller.signal.aborted) {
      controller.abort(source.reason);
    }
  };
  if (a.aborted) {
    abortFrom(a);
    return { signal: controller.signal, dispose: () => {} };
  }
  if (b.aborted) {
    abortFrom(b);
    return { signal: controller.signal, dispose: () => {} };
  }
  const onAbortA = () => abortFrom(a);
  const onAbortB = () => abortFrom(b);
  a.addEventListener("abort", onAbortA, { once: true });
  b.addEventListener("abort", onAbortB, { once: true });
  return {
    signal: controller.signal,
    dispose: () => {
      a.removeEventListener("abort", onAbortA);
      b.removeEventListener("abort", onAbortB);
    },
  };
}

function createSignalDaemonLifecycle(params: { abortSignal?: AbortSignal }) {
  let daemonHandle: SignalDaemonHandle | null = null;
  let daemonStopRequested = false;
  let daemonExitError: Error | undefined;
  const daemonAbortController = new AbortController();
  const mergedAbort = mergeAbortSignals(params.abortSignal, daemonAbortController.signal);
  const stop = () => {
    daemonStopRequested = true;
    daemonHandle?.stop();
  };
  const attach = (handle: SignalDaemonHandle) => {
    daemonHandle = handle;
    void handle.exited.then((exit) => {
      if (daemonStopRequested || params.abortSignal?.aborted) {
        return;
      }
      daemonExitError = new Error(formatSignalDaemonExit(exit));
      if (!daemonAbortController.signal.aborted) {
        daemonAbortController.abort(daemonExitError);
      }
    });
  };
  const getExitError = () => daemonExitError;
  return {
    attach,
    stop,
    getExitError,
    abortSignal: mergedAbort.signal,
    dispose: mergedAbort.dispose,
  };
}

// The trust gate trusts sender ids reported by the daemon endpoint, so it needs to know
// whether that endpoint is local. A unix socket is local by construction (and, unlike
// loopback TCP, reachable only through file permissions).
export function classifySignalEndpoint(baseUrl: string): "unix-socket" | "loopback" | "remote" {
  try {
    if (parseSignalUnixEndpoint(baseUrl) !== undefined) {
      return "unix-socket";
    }
    const host = new URL(/^https?:\/\//i.test(baseUrl) ? baseUrl : `http://${baseUrl}`).hostname
      .replace(/^\[|\]$/g, "")
      .toLowerCase();
    return host === "localhost" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host)
      ? "loopback"
      : "remote";
  } catch {
    return "remote";
  }
}

function normalizeAllowList(raw?: Array<string | number>): string[] {
  return normalizeStringEntries(raw);
}

function resolveSignalReactionTargets(reaction: SignalReactionMessage): SignalReactionTarget[] {
  const targets: SignalReactionTarget[] = [];
  const uuid = reaction.targetAuthorUuid?.trim();
  if (uuid) {
    targets.push({ kind: "uuid", id: uuid, display: `uuid:${uuid}` });
  }
  const author = reaction.targetAuthor?.trim();
  if (author) {
    const normalized = normalizeE164(author);
    targets.push({ kind: "phone", id: normalized, display: normalized });
  }
  return targets;
}

function isSignalReactionMessage(
  reaction: SignalReactionMessage | null | undefined,
): reaction is SignalReactionMessage {
  if (!reaction) {
    return false;
  }
  const emoji = reaction.emoji?.trim();
  const timestamp = reaction.targetSentTimestamp;
  const hasTarget = Boolean(reaction.targetAuthor?.trim() || reaction.targetAuthorUuid?.trim());
  return Boolean(emoji && typeof timestamp === "number" && timestamp > 0 && hasTarget);
}

function shouldEmitSignalReactionNotification(params: {
  mode?: SignalReactionNotificationMode;
  account?: string | null;
  targets?: SignalReactionTarget[];
  sender?: ReturnType<typeof resolveSignalSender> | null;
  allowlist?: string[];
  accountId?: string;
}) {
  const { mode, account, targets, sender, allowlist } = params;
  const effectiveMode = mode ?? "own";
  if (effectiveMode === "off") {
    return false;
  }
  if (effectiveMode === "own") {
    const accountId = account?.trim();
    if (!accountId || !targets || targets.length === 0) {
      return false;
    }
    const normalizedAccount = normalizeE164(accountId);
    return targets.some((target) => {
      if (target.kind === "uuid") {
        return accountId === target.id || accountId === `uuid:${target.id}`;
      }
      return normalizedAccount === target.id;
    });
  }
  if (effectiveMode === "allowlist") {
    if (!sender || !allowlist || allowlist.length === 0) {
      return false;
    }
    return isSignalSenderAllowed(sender, allowlist, { accountId: params.accountId });
  }
  return true;
}

function buildSignalReactionSystemEventText(params: {
  emojiLabel: string;
  actorLabel: string;
  messageId: string;
  targetLabel?: string;
  groupLabel?: string;
}) {
  const base = `Signal reaction added: ${params.emojiLabel} by ${params.actorLabel} msg ${params.messageId}`;
  const withTarget = params.targetLabel ? `${base} from ${params.targetLabel}` : base;
  return params.groupLabel ? `${withTarget} in ${params.groupLabel}` : withTarget;
}

async function waitForSignalDaemonReady(params: {
  baseUrl: string;
  abortSignal?: AbortSignal;
  timeoutMs: number;
  logAfterMs: number;
  logIntervalMs?: number;
  runtime: RuntimeEnv;
}): Promise<void> {
  await waitForTransportReady({
    label: "signal daemon",
    timeoutMs: params.timeoutMs,
    logAfterMs: params.logAfterMs,
    logIntervalMs: params.logIntervalMs,
    pollIntervalMs: 150,
    abortSignal: params.abortSignal,
    runtime: params.runtime,
    check: async () => {
      const res = await signalCheck(params.baseUrl, 1000);
      if (res.ok) {
        return { ok: true };
      }
      return {
        ok: false,
        error: res.error ?? (res.status ? `HTTP ${res.status}` : "unreachable"),
      };
    },
  });
}

async function fetchAttachment(params: {
  baseUrl: string;
  account?: string;
  attachment: SignalAttachment;
  sender?: string;
  groupId?: string;
  maxBytes: number;
}): Promise<{ path: string; contentType?: string } | null> {
  const { attachment } = params;
  if (!attachment?.id) {
    return null;
  }
  if (attachment.size && attachment.size > params.maxBytes) {
    throw new Error(
      `Signal attachment ${attachment.id} exceeds ${(params.maxBytes / (1024 * 1024)).toFixed(0)}MB limit`,
    );
  }
  const rpcParams: Record<string, unknown> = {
    id: attachment.id,
  };
  if (params.account) {
    rpcParams.account = params.account;
  }
  if (params.groupId) {
    rpcParams.groupId = params.groupId;
  } else if (params.sender) {
    rpcParams.recipient = params.sender;
  } else {
    return null;
  }

  const result = await signalRpcRequest<{ data?: string }>("getAttachment", rpcParams, {
    baseUrl: params.baseUrl,
  });
  if (!result?.data) {
    return null;
  }
  const buffer = Buffer.from(result.data, "base64");
  const saved = await saveMediaBuffer(
    buffer,
    attachment.contentType ?? undefined,
    "inbound",
    params.maxBytes,
  );
  return { path: saved.path, contentType: saved.contentType };
}

/**
 * The `message_sent` plugin hook for one send of Signal's reply path (model-badge ARCH
 * §2c.14), the way src/infra/outbound/deliver.ts and Telegram fire it. Fire-and-forget:
 * nothing is done when no plugin registered the hook, the handlers start on a later
 * microtask, and a failing or slow handler never affects delivery.
 */
function emitSignalMessageSent(params: {
  target: string;
  accountId?: string;
  sessionKey?: string;
  content: string;
  success: boolean;
  error?: unknown;
}): void {
  try {
    const hookRunner = getGlobalHookRunner();
    if (!hookRunner?.hasHooks("message_sent")) {
      return;
    }
    const event = {
      to: params.target,
      content: params.content,
      success: params.success,
      ...(params.success
        ? {}
        : {
            error: formatErrorMessage(params.error),
          }),
    };
    const ctx = {
      channelId: "signal",
      ...(params.accountId ? { accountId: params.accountId } : {}),
      conversationId: params.target,
      ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
    };
    fireAndForgetHook(
      Promise.resolve().then(() => hookRunner.runMessageSent(event, ctx)),
      "signal: message_sent plugin hook failed",
    );
  } catch (err) {
    logVerbose(`signal: message_sent plugin hook failed: ${String(err)}`);
  }
}

export async function deliverReplies(params: {
  mediaScope?: ReplyMediaScope;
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
  chunkMode: "length" | "newline";
  /** desktop-link §4 `delivered`: told the signal-cli timestamp of each successful send. */
  onCallNoteSent?: (timestamp: number, text: string) => void;
  onVisible?: (text: string, receipt: number) => void;
  onSent?: (messageTimestamp: number) => void;
}) {
  const { replies, target, baseUrl, account, accountId, runtime, maxBytes, textLimit, chunkMode } =
    params;
  // Each send fires message_sent after it returned (success) or threw (failure); the
  // error propagates exactly as before.
  const sendAndReport = async (...args: Parameters<typeof sendMessageSignal>) => {
    const content = args[1];
    try {
      const result = await sendMessageSignal(...args);
      if (result?.timestamp && Number.isSafeInteger(result.timestamp) && result.timestamp > 0) {
        params.onVisible?.(content, result.timestamp);
      }
      if (typeof result?.timestamp === "number" && Number.isFinite(result.timestamp)) {
        try {
          params.onSent?.(result.timestamp);
        } catch {
          /* observation only: never affects delivery */
        }
      }
      emitSignalMessageSent({
        target,
        accountId,
        sessionKey: params.sessionKey,
        content,
        success: true,
      });
      return result;
    } catch (err) {
      emitSignalMessageSent({
        target,
        accountId,
        sessionKey: params.sessionKey,
        content,
        success: false,
        error: err,
      });
      throw err;
    }
  };
  for (const payload of replies) {
    const mediaList = payload.mediaUrls ?? (payload.mediaUrl ? [payload.mediaUrl] : []);
    const text = payload.text ?? "";
    if (!text && mediaList.length === 0) {
      continue;
    }
    if (mediaList.length === 0) {
      for (const chunk of chunkTextWithMode(text, textLimit, chunkMode)) {
        await sendAndReport(target, chunk, {
          baseUrl,
          account,
          maxBytes,
          accountId,
        });
      }
    } else {
      // voice ARCH §2.5: a caption longer than the text limit goes out as its first chunk with
      // the media; the rest follows as plain text messages after the media.
      const captionChunks = text ? chunkTextWithMode(text, textLimit, chunkMode) : [];
      const [captionText = "", ...followUpChunks] =
        captionChunks.length > 0 ? captionChunks : [text];
      let first = true;
      for (const url of mediaList) {
        const caption = first ? captionText : "";
        first = false;
        try {
          await sendAndReport(target, caption, {
            onCallNoteSent: params.onCallNoteSent,
            replyMediaScope: params.mediaScope
              ? {
                  ...params.mediaScope,
                  generatedVoicePath:
                    generatedVoice in payload && typeof payload[generatedVoice] === "string"
                      ? payload[generatedVoice]
                      : undefined,
                }
              : undefined,
            baseUrl,
            account,
            mediaUrl: url,
            maxBytes,
            accountId,
            // voice ARCH §2.3: `[[audio_as_voice]]` audio goes out as a Signal voice note.
            ...(payload.audioAsVoice ? { voiceNote: true } : {}),
          });
        } catch (err) {
          if (!(err instanceof ReplyAttachmentRejected) || !text.trim()) {
            throw err;
          }
          if (caption.trim()) {
            await sendAndReport(target, caption, {
              baseUrl,
              account,
              maxBytes,
              accountId,
              linkPreview: false,
            });
          }
        }
      }
      for (const chunk of followUpChunks) {
        await sendAndReport(target, chunk, {
          baseUrl,
          account,
          maxBytes,
          accountId,
        });
      }
    }
    runtime.log?.(`delivered reply to ${target}`);
  }
}

export async function monitorSignalProvider(opts: MonitorSignalOpts = {}): Promise<void> {
  const runtime = resolveRuntime(opts);
  const cfg = opts.config ?? loadConfig();
  const accountInfo = resolveSignalAccount({
    cfg,
    accountId: opts.accountId,
  });
  if (accountInfo.transportError) {
    throw new Error(accountInfo.transportError);
  }
  // Explicit HTTP endpoint opts from a programmatic caller are HTTP intent: never combine them
  // with the socket default (that would silently ignore them) and never widen a socket config.
  const explicitHttpOpts = [
    opts.baseUrl?.trim() ? "baseUrl" : undefined,
    opts.httpHost !== undefined ? "httpHost" : undefined,
    opts.httpPort !== undefined ? "httpPort" : undefined,
  ].filter((key): key is string => Boolean(key));
  if (explicitHttpOpts.length > 0 && accountInfo.config.transport === "socket") {
    throw new Error(
      `signal: monitor options ${explicitHttpOpts.join(", ")} conflict with channels.signal.transport="socket"`,
    );
  }
  if (
    explicitHttpOpts.length > 0 &&
    accountInfo.transport?.kind === "socket" &&
    accountInfo.config.socketPath?.trim()
  ) {
    throw new Error(
      `signal: monitor options ${explicitHttpOpts.join(", ")} conflict with channels.signal.socketPath`,
    );
  }
  const socketTransport =
    explicitHttpOpts.length === 0 && accountInfo.transport?.kind === "socket"
      ? accountInfo.transport
      : undefined;
  const historyLimit = Math.max(
    0,
    accountInfo.config.historyLimit ??
      cfg.messages?.groupChat?.historyLimit ??
      DEFAULT_GROUP_HISTORY_LIMIT,
  );
  const groupHistories = new Map<string, HistoryEntry[]>();
  const textLimit = resolveTextChunkLimit(cfg, "signal", accountInfo.accountId);
  const chunkMode = resolveChunkMode(cfg, "signal", accountInfo.accountId);
  let baseUrl =
    opts.baseUrl?.trim() ||
    (socketTransport || accountInfo.transport?.kind !== "socket"
      ? accountInfo.baseUrl
      : `http://${opts.httpHost ?? accountInfo.config.httpHost ?? "127.0.0.1"}:${opts.httpPort ?? accountInfo.config.httpPort ?? 8080}`);
  const account = opts.account?.trim() || accountInfo.config.account?.trim();
  const dmPolicy = accountInfo.config.dmPolicy ?? "pairing";
  const allowFrom = normalizeAllowList(opts.allowFrom ?? accountInfo.config.allowFrom);
  const groupAllowFrom = normalizeAllowList(
    opts.groupAllowFrom ??
      accountInfo.config.groupAllowFrom ??
      (accountInfo.config.allowFrom && accountInfo.config.allowFrom.length > 0
        ? accountInfo.config.allowFrom
        : []),
  );
  const defaultGroupPolicy = resolveDefaultGroupPolicy(cfg);
  const { groupPolicy, providerMissingFallbackApplied } =
    resolveAllowlistProviderRuntimeGroupPolicy({
      providerConfigPresent: cfg.channels?.signal !== undefined,
      groupPolicy: accountInfo.config.groupPolicy,
      defaultGroupPolicy,
    });
  warnMissingProviderGroupPolicyFallbackOnce({
    providerMissingFallbackApplied,
    providerKey: "signal",
    accountId: accountInfo.accountId,
    log: (message) => runtime.log?.(message),
  });
  const reactionMode = accountInfo.config.reactionNotifications ?? "own";
  const reactionAllowlist = normalizeAllowList(accountInfo.config.reactionAllowlist);
  const mediaMaxBytes = (opts.mediaMaxMb ?? accountInfo.config.mediaMaxMb ?? 8) * 1024 * 1024;
  const ignoreAttachments = opts.ignoreAttachments ?? accountInfo.config.ignoreAttachments ?? false;
  const sendReadReceipts = Boolean(opts.sendReadReceipts ?? accountInfo.config.sendReadReceipts);

  const archiveRawSettings = resolveArchiveRawSettings(accountInfo.config.archiveRaw);
  const autoStart =
    opts.autoStart ??
    accountInfo.config.autoStart ??
    (socketTransport ? true : !(accountInfo.config.httpUrl || accountInfo.config.httpEndpointFile));
  const startupTimeoutMs = Math.min(
    120_000,
    Math.max(1_000, opts.startupTimeoutMs ?? accountInfo.config.startupTimeoutMs ?? 30_000),
  );
  const readReceiptsViaDaemon = autoStart && sendReadReceipts;
  // signal-call-notes §3: off unless enabled; needs the socket transport (call events).
  const callNotesConfig =
    accountInfo.config.callNotes?.enabled === true ? accountInfo.config.callNotes : undefined;
  const callTunnelBin = callNotesConfig?.tunnelBin?.trim() || undefined;
  // Operator (13 Dec 2026): the call allow lists are gone; old configs still load (one line).
  const removedCallNotesKeys = findRemovedCallNotesKeys(accountInfo.config.callNotes);
  if (removedCallNotesKeys.length > 0) {
    runtime.log?.(formatRemovedCallNotesKeysWarning(removedCallNotesKeys));
  }
  if (callNotesConfig && !socketTransport) {
    runtime.error?.(
      "signal call notes: needs the socket transport (call events are not available over HTTP); call notes are off",
    );
  } else if (callNotesConfig && !callTunnelBin) {
    runtime.error?.("signal call notes: enabled without tunnelBin; call notes are off");
  }
  const callNotesActive = Boolean(callNotesConfig && socketTransport && callTunnelBin);
  const daemonLifecycle = createSignalDaemonLifecycle({ abortSignal: opts.abortSignal });
  let daemonHandle: SignalDaemonHandle | null = null;
  let socketGid: number | undefined;
  const socketPath = socketTransport ? accountInfo.socketPath : undefined;
  if (socketTransport?.ignoredHttpKeys) {
    runtime.log?.(
      `signal[${accountInfo.accountId}]: ignoring httpHost/httpPort; socket is the default transport (set channels.signal.transport="http" to keep HTTP)`,
    );
  }
  // Auto-started daemons must always receive in "manual" mode: with
  // "on-start" signal-cli drains the server-side queue the moment the JVM
  // boots — before our SSE listener attaches — and --no-receive-stdout sends
  // those messages nowhere, permanently losing anything queued while the
  // channel was disabled. Receiving starts when the SSE subscriber attaches.
  const configuredReceiveMode = opts.receiveMode ?? accountInfo.config.receiveMode;
  if (configuredReceiveMode === "on-start") {
    runtime.error?.(
      'signal: ignoring receiveMode "on-start" — it drops messages queued while the channel was down; using "manual" (remove channels.signal.receiveMode from config to silence this)',
    );
  }

  if (socketTransport && socketPath) {
    assertSocketPathLength(socketPath, process.platform);
    if (autoStart) {
      const prepared = await ensureSignalSocketDir({
        dir: path.dirname(socketPath),
        group: socketTransport.socketGroup,
        deps: { resolveGid: resolveGroupId, log: (m) => runtime.log?.(m) },
      });
      socketGid = prepared.gid;
      // signal-daemon-lifecycle ARCH §3.3/§3.5: a live socket held by our own orphan (left by
      // a crashed or killed gateway) is reaped and the start proceeds at once; a foreign
      // daemon still throws, and the channel manager retries as before.
      await clearStaleSignalSocket({
        socketPath,
        accountId: accountInfo.accountId,
        account,
        deps: {
          log: (m) => runtime.log?.(m),
          proc: process.platform === "linux" ? createLinuxProcTable() : undefined,
        },
      });
      daemonHandle = spawnSignalDaemon({
        cliPath: opts.cliPath ?? accountInfo.config.cliPath ?? "signal-cli",
        account,
        listener: { kind: "socket", path: socketPath },
        receiveMode: "manual",
        ignoreAttachments: opts.ignoreAttachments ?? accountInfo.config.ignoreAttachments,
        ignoreStories: opts.ignoreStories ?? accountInfo.config.ignoreStories,
        sendReadReceipts,
        runtime,
        ...(callNotesActive && callTunnelBin ? { callTunnelBin } : {}),
      });
      daemonLifecycle.attach(daemonHandle);
      runtime.log?.(`signal: auto-started local daemon on unix socket ${socketPath}`);
      if (callNotesActive) {
        runtime.log?.(
          "signal call notes: gateway-owned daemon started with SIGNAL_CALL_TUNNEL_BIN=<callNotes.tunnelBin>",
        );
      }
    } else {
      await assertExternalSocketDirSafe(socketPath);
      if (callNotesActive) {
        runtime.log?.(
          "signal call notes: external daemon; it must be started with SIGNAL_CALL_TUNNEL_BIN set to the call tunnel (the gateway cannot set it)",
        );
      }
    }
  } else if (autoStart) {
    if (archiveRawSettings.enabled) {
      // Spawn signalcli-archive-raw, which itself spawns signal-cli on a
      // randomised backend port and exposes the tee proxy at another
      // randomised port. Discover the proxy URL from its endpoint file.
      daemonHandle = spawnArchiveSupervisor({ settings: archiveRawSettings, account, runtime });
      daemonLifecycle.attach(daemonHandle);
      baseUrl = await waitForEndpointFile({
        path: archiveRawSettings.endpointFile,
        timeoutMs: startupTimeoutMs,
        abortSignal: daemonLifecycle.abortSignal,
      });
      runtime.log?.(`signal: archive-raw proxy attached at ${baseUrl}`);
    } else {
      const cliPath = opts.cliPath ?? accountInfo.config.cliPath ?? "signal-cli";
      const httpHost = opts.httpHost ?? accountInfo.config.httpHost ?? "127.0.0.1";
      const managedLocalHttp =
        !opts.baseUrl?.trim() &&
        !accountInfo.config.httpUrl?.trim() &&
        !accountInfo.config.httpEndpointFile?.trim();
      const savedHttpPort = accountInfo.config.httpPort;
      const hasExplicitHttpPort = opts.httpPort !== undefined;
      const shouldMigrateSavedHttpPort =
        managedLocalHttp &&
        !hasExplicitHttpPort &&
        (savedHttpPort === undefined ||
          savedHttpPort === 8080 ||
          !isPreferredSignalHttpPort(savedHttpPort));
      let httpPort: number;
      if (hasExplicitHttpPort) {
        httpPort = opts.httpPort as number;
      } else if (managedLocalHttp && !shouldMigrateSavedHttpPort && savedHttpPort !== undefined) {
        httpPort = savedHttpPort;
      } else if (managedLocalHttp) {
        httpPort = await pickSignalHttpPort({ host: httpHost });
      } else {
        httpPort = savedHttpPort ?? 8080;
      }
      baseUrl = `http://${httpHost}:${httpPort}`;
      if (shouldMigrateSavedHttpPort) {
        await persistSignalHttpPort({
          cfg,
          accountId: accountInfo.accountId,
          port: httpPort,
        });
        runtime.log?.(`signal: auto-started local daemon on ${httpHost}:${httpPort}`);
      } else if (managedLocalHttp && !hasExplicitHttpPort) {
        runtime.log?.(`signal: using persisted local daemon port ${httpHost}:${httpPort}`);
      }
      runtime.error?.(
        `signal[${accountInfo.accountId}]: HTTP transport has no authentication; any local user can read and send as this account`,
      );
      daemonHandle = spawnSignalDaemon({
        cliPath,
        account,
        listener: { kind: "http", host: httpHost, port: httpPort },
        receiveMode: "manual",
        ignoreAttachments: opts.ignoreAttachments ?? accountInfo.config.ignoreAttachments,
        ignoreStories: opts.ignoreStories ?? accountInfo.config.ignoreStories,
        sendReadReceipts,
        runtime,
      });
      daemonLifecycle.attach(daemonHandle);
    }
  }

  let callNotes: SignalCallNotesHandle | undefined;
  const onAbort = () => {
    if (callNotes) {
      // End the call first; the daemon is stopped once the hang-up went out (finally below).
      return;
    }
    daemonLifecycle.stop();
  };
  opts.abortSignal?.addEventListener("abort", onAbort, { once: true });

  try {
    if (daemonHandle) {
      await waitForSignalDaemonReady({
        baseUrl,
        abortSignal: daemonLifecycle.abortSignal,
        timeoutMs: startupTimeoutMs,
        logAfterMs: 10_000,
        logIntervalMs: 10_000,
        runtime,
      });
      const daemonExitError = daemonLifecycle.getExitError();
      if (daemonExitError) {
        throw daemonExitError;
      }
      if (socketTransport && socketPath) {
        await enforceSignalSocketMode({ socketPath, gid: socketGid });
      }
      // fresh-install ARCH §1.4: accept pending group invites addressed to our
      // own ACI, but only when the inviter is allowed by groupAllowFrom;
      // invites from anyone else stay pending and are logged.
      if (opts.acceptGroupInvites !== false && account) {
        try {
          await acceptPendingGroupInvites({
            baseUrl,
            account,
            accountUuid: accountInfo.config.accountUuid,
            accountId: accountInfo.accountId,
            groupAllowFrom,
            log: (message) => runtime.log?.(message),
          });
        } catch (err) {
          runtime.error?.(`signal: group invite acceptance failed: ${String(err)}`);
        }
      }
    }

    {
      const endpointKind = classifySignalEndpoint(baseUrl);
      runtime.log?.(`signal admission: endpoint=${endpointKind}`);
      if (endpointKind === "remote") {
        runtime.error?.(
          "signal admission: daemon endpoint is not loopback; the gate trusts sender ids reported by that endpoint, so anything able to serve it can impersonate trusted senders",
        );
      }
    }

    const agentPeers = createSignalAgentPeers({ accountId: accountInfo.accountId, runtime });

    const handleEvent = createSignalEventHandler({
      // Persist scoped channel evidence even before calls are enabled.
      voiceContext: true,
      runtime,

      agentPeers,
      cfg,
      baseUrl,
      account,
      accountUuid: accountInfo.config.accountUuid,
      accountId: accountInfo.accountId,
      blockStreaming: accountInfo.config.blockStreaming,
      historyLimit,
      groupHistories,
      textLimit,
      dmPolicy,
      allowFrom,
      groupAllowFrom,
      groupPolicy,
      reactionMode,
      reactionAllowlist,
      mediaMaxBytes,
      ignoreAttachments,
      sendReadReceipts,
      readReceiptsViaDaemon,
      fetchAttachment,
      deliverReplies: (params) => deliverReplies({ ...params, chunkMode }),
      resolveSignalReactionTargets,
      isSignalReactionMessage,
      shouldEmitSignalReactionNotification,
      buildSignalReactionSystemEventText,
    });

    if (callNotesActive && callNotesConfig) {
      callNotes = startSignalCallNotes({
        cfg,
        config: callNotesConfig,
        accountId: accountInfo.accountId,
        baseUrl,
        account,
        runtime,
        textLimit,
        chunkMode,
        mediaMaxBytes,
        visible: handleEvent.visible,
        checkCallConversation: handleEvent.checkCallConversation,
        injectCallTranscript: handleEvent.injectCallTranscript,
        injectGroupCallTranscript: handleEvent.injectGroupCallTranscript,
        ...(accountInfo.config.accountUuid ? { accountUuid: accountInfo.config.accountUuid } : {}),
        overrides: opts.callNotesDeps,
      });
      // signal-call-notes §6: group call triggers and media keys (only with callNotes.groupTunnelBin).
      handleEvent.setCallNotesHooks(callNotes.groupHooks);
    }

    // Attaching to the daemon's SSE events endpoint is what starts message
    // receiving in manual mode (signal-cli adds a receive handler per
    // subscriber), which also flushes messages queued server-side while the
    // channel was down. Never trigger the `receive` RPC here: it races the
    // SSE subscription ("already being received" errors), and its response —
    // which would contain the queued messages — is not consumed, so winning
    // the race would silently drop them.
    await runSignalSseLoop({
      baseUrl,
      account,
      abortSignal: daemonLifecycle.abortSignal,
      runtime,
      policy: opts.reconnectPolicy,
      onEvent: (event) => {
        void handleEvent(event).catch((err) => {
          runtime.error?.(`event handler failed: ${String(err)}`);
        });
      },
      ...(callNotes ? { callEvents: callNotes.subscription } : {}),
    });
    const daemonExitError = daemonLifecycle.getExitError();
    if (daemonExitError) {
      throw daemonExitError;
    }
  } catch (err) {
    const daemonExitError = daemonLifecycle.getExitError();
    if (opts.abortSignal?.aborted && !daemonExitError) {
      return;
    }
    throw err;
  } finally {
    if (callNotes) {
      // Hang up and stop the recorder while the daemon can still take the hangupCall.
      await callNotes.stop().catch((err) => {
        runtime.error?.(`signal call notes: stop failed: ${String(err)}`);
      });
    }
    daemonLifecycle.dispose();
    opts.abortSignal?.removeEventListener("abort", onAbort);
    daemonLifecycle.stop();
  }
}
