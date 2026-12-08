import {
  resolveAgentDir,
  resolveAgentWorkspaceDir,
  resolveSessionAgentId,
} from "../../agents/agent-scope.js";
import { resolveThinkingDefault } from "../../agents/model-selection.js";
import { isEmbeddedPiRunActive, resolveEmbeddedSessionLane } from "../../agents/pi-embedded.js";
import { resolveCommandAuthorization } from "../../auto-reply/command-auth.js";
import { runManualCompaction } from "../../auto-reply/reply/commands-compact.js";
import { getFollowupQueueDepth, resolveQueueSettings } from "../../auto-reply/reply/queue.js";
import { buildStatusMessage } from "../../auto-reply/status.js";
import type { MsgContext } from "../../auto-reply/templating.js";
import { normalizeThinkLevel } from "../../auto-reply/thinking.js";
import { readCollaborationStatus } from "../../collaboration/manager.js";
import type { OpenClawConfig } from "../../config/config.js";
import { toAgentModelListLike } from "../../config/model-input.js";
import { resolveFreshSessionTotalTokens, type SessionEntry } from "../../config/sessions.js";
import { resolveSessionCompactionModel } from "../../infra/heartbeat-compaction.js";
import { getQueueSize } from "../../process/command-queue.js";
import { resolveSessionContextWindowSummary } from "../../sessions/context-limit-summary.js";
import { loadSessionEntry } from "../session-utils.js";
import type { DesktopCollaborationStatus } from "./protocol.js";
import { parseDesktopSessionTarget } from "./scope.js";
import { resolveDesktopModelAlias } from "./session-status.js";

/**
 * docs/design/desktop-link.md §8: the Compact and Status buttons of FreeClaw Desktop. Both run
 * the chat commands' own code paths for one session, as if its paired human sent them, and post
 * nothing to the Signal chat: the answer goes back to the device only.
 */

export const DESKTOP_COMMANDS = ["compact", "status"] as const;
export type DesktopCommand = (typeof DESKTOP_COMMANDS)[number];

export const DESKTOP_COMMAND_BUSY_TEXT = "busy, try again when it finishes";

export function isDesktopCommand(value: unknown): value is DesktopCommand {
  return typeof value === "string" && (DESKTOP_COMMANDS as readonly string[]).includes(value);
}

/** §8 `status`: the `/status` data for one session, structured. */
export type DesktopCommandStatus = {
  sessionKey: string;
  model: string | null;
  modelAlias: string | null;
  thinking: string | null;
  contextUsed: number | null;
  contextLimit: number | null;
  compactions: number;
  queueDepth: number;
  /** Epoch ms of the session's last activity (the `/status` "updated" time); null if none. */
  lastRunAt: number | null;
  runInProgress: boolean;
  collaboration: DesktopCollaborationStatus;
};

export type DesktopCommandResult = {
  ok: boolean;
  text: string;
  status?: DesktopCommandStatus;
};

export type DesktopCommandRequest = {
  sessionKey: string;
  command: DesktopCommand;
  /** The paired human (the device's Signal id); the command runs as if they sent it. */
  signalId: string;
};

export type DesktopCommandRunner = (req: DesktopCommandRequest) => Promise<DesktopCommandResult>;

type LoadedSession = {
  cfg: OpenClawConfig;
  storePath: string;
  store: Record<string, SessionEntry>;
  entry: SessionEntry;
  sessionKey: string;
  agentId: string;
};

function loadSession(sessionKey: string): LoadedSession | null {
  const loaded = loadSessionEntry(sessionKey);
  if (!loaded.entry?.sessionId) {
    return null;
  }
  return {
    cfg: loaded.cfg,
    storePath: loaded.storePath,
    store: loaded.store,
    entry: loaded.entry,
    sessionKey: loaded.legacyKey ?? loaded.canonicalKey,
    agentId: resolveSessionAgentId({ sessionKey: loaded.canonicalKey, config: loaded.cfg }),
  };
}

/** A run of the session is in progress: an active embedded run, or work on its session lane. */
export function isDesktopSessionRunInProgress(sessionKey: string, entry?: SessionEntry): boolean {
  if (entry?.sessionId && isEmbeddedPiRunActive(entry.sessionId)) {
    return true;
  }
  const lanes = new Set([resolveEmbeddedSessionLane(sessionKey)]);
  if (entry?.sessionId) {
    lanes.add(resolveEmbeddedSessionLane(entry.sessionId));
  }
  for (const lane of lanes) {
    if (getQueueSize(lane) > 0) {
      return true;
    }
  }
  return false;
}

/**
 * The command authorization the paired human gets for a text command in this chat (the same
 * rules as when they send `/compact` or `/status` over Signal).
 */
function authorizeAsHuman(params: {
  cfg: OpenClawConfig;
  session: LoadedSession;
  signalId: string;
}) {
  const target = parseDesktopSessionTarget(params.session.sessionKey);
  const isGroup = target?.kind === "group";
  const ctx: MsgContext = {
    Provider: "signal",
    Surface: "signal",
    From: isGroup ? `group:${target.groupId}` : `signal:${params.signalId}`,
    To: isGroup ? `group:${target.groupId}` : `signal:${params.signalId}`,
    SenderId: params.signalId,
    ChatType: isGroup ? "group" : "direct",
    AccountId: params.session.entry.lastAccountId,
    CommandAuthorized: true,
  };
  return resolveCommandAuthorization({ ctx, cfg: params.cfg, commandAuthorized: true });
}

function sessionModel(session: LoadedSession) {
  return resolveSessionCompactionModel({
    cfg: session.cfg,
    agentId: session.agentId,
    sessionKey: session.sessionKey,
    entry: session.entry,
    store: session.store,
  });
}

function thinkLevelFor(session: LoadedSession, model: { provider: string; model: string }) {
  return (
    normalizeThinkLevel(session.entry.thinkingLevel) ??
    resolveThinkingDefault({ cfg: session.cfg, provider: model.provider, model: model.model })
  );
}

async function runCompact(session: LoadedSession, signalId: string): Promise<DesktopCommandResult> {
  if (isDesktopSessionRunInProgress(session.sessionKey, session.entry)) {
    return { ok: false, text: DESKTOP_COMMAND_BUSY_TEXT };
  }
  const auth = authorizeAsHuman({ cfg: session.cfg, session, signalId });
  if (!auth.isAuthorizedSender) {
    return { ok: false, text: "you may not run commands in this chat" };
  }
  const model = sessionModel(session);
  const window = resolveSessionContextWindowSummary({
    cfg: session.cfg,
    provider: model.provider,
    model: model.model,
    entry: session.entry,
  });
  return await runManualCompaction({
    sessionId: session.entry.sessionId,
    sessionKey: session.sessionKey,
    sessionEntry: session.entry,
    sessionStore: session.store,
    storePath: session.storePath,
    agentId: session.agentId,
    agentDir: resolveAgentDir(session.cfg, session.agentId),
    workspaceDir: resolveAgentWorkspaceDir(session.cfg, session.agentId),
    cfg: session.cfg,
    messageChannel: "signal",
    provider: model.provider,
    model: model.model,
    thinkLevel: thinkLevelFor(session, model),
    contextTokens: window.tokens,
    senderIsOwner: auth.senderIsOwner,
    ownerList: auth.ownerList,
  });
}

function collaborationLine(collab: DesktopCollaborationStatus): string {
  if (!collab.on) {
    return "🤝 Collaboration: off";
  }
  const source =
    collab.source?.kind === "file"
      ? `file ${collab.source.path}`
      : collab.source?.kind === "desk"
        ? `desk${collab.source.desk ? ` ${collab.source.desk}` : ""}`
        : "on";
  return `🤝 Collaboration: on (${source})`;
}

function runStatus(session: LoadedSession, signalId: string): DesktopCommandResult {
  const auth = authorizeAsHuman({ cfg: session.cfg, session, signalId });
  if (!auth.isAuthorizedSender) {
    return { ok: false, text: "you may not run commands in this chat" };
  }
  const { cfg, entry, sessionKey } = session;
  const model = sessionModel(session);
  const window = resolveSessionContextWindowSummary({
    cfg,
    provider: model.provider,
    model: model.model,
    entry,
  });
  const queueSettings = resolveQueueSettings({ cfg, channel: "signal", sessionEntry: entry });
  const queueDepth = getFollowupQueueDepth(sessionKey);
  const thinking = thinkLevelFor(session, model);
  const runInProgress = isDesktopSessionRunInProgress(sessionKey, entry);
  const collaboration = readCollaborationStatus(sessionKey);
  const agentDefaults = cfg.agents?.defaults ?? {};
  const isGroup = parseDesktopSessionTarget(sessionKey)?.kind === "group";
  const statusText = buildStatusMessage({
    config: cfg,
    agent: {
      ...agentDefaults,
      model: {
        ...toAgentModelListLike(agentDefaults.model),
        primary: `${model.provider}/${model.model}`,
      },
      contextTokens: window.tokens,
    },
    agentId: session.agentId,
    sessionEntry: entry,
    sessionKey,
    sessionStorePath: session.storePath,
    groupActivation: isGroup ? (entry.groupActivation ?? "mention") : undefined,
    resolvedThink: thinking,
    queue: {
      mode: queueSettings.mode,
      depth: queueDepth,
      debounceMs: queueSettings.debounceMs,
      cap: queueSettings.cap,
      dropPolicy: queueSettings.dropPolicy,
      showDetails: false,
    },
    includeTranscriptUsage: false,
  });
  const status: DesktopCommandStatus = {
    sessionKey,
    model: `${model.provider}/${model.model}`,
    modelAlias: resolveDesktopModelAlias(cfg, model.provider, model.model),
    thinking: thinking ?? null,
    contextUsed: resolveFreshSessionTotalTokens(entry) ?? null,
    contextLimit: window.tokens ?? null,
    compactions: entry.compactionCount ?? 0,
    queueDepth,
    lastRunAt: typeof entry.updatedAt === "number" ? entry.updatedAt : null,
    runInProgress,
    collaboration,
  };
  const text = [
    statusText,
    `⏳ Run in progress: ${runInProgress ? "yes" : "no"}`,
    collaborationLine(collaboration),
  ].join("\n");
  return { ok: true, text, status };
}

/** §8: run one desktop command. The caller has already checked the device's scope (§3). */
export const runDesktopCommand: DesktopCommandRunner = async (req) => {
  const session = loadSession(req.sessionKey);
  if (!session) {
    return { ok: false, text: "this chat has no session yet" };
  }
  if (req.command === "compact") {
    return await runCompact(session, req.signalId);
  }
  return runStatus(session, req.signalId);
};
