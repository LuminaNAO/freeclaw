import {
  resolveAgentDir,
  resolveAgentWorkspaceDir,
  resolveSessionAgentId,
} from "../../agents/agent-scope.js";
import { loadModelCatalog } from "../../agents/model-catalog.js";
import {
  buildAllowedModelSet,
  buildModelAliasIndex,
  resolveDefaultModelForAgent,
  resolveThinkingDefault,
} from "../../agents/model-selection.js";
import { isEmbeddedPiRunActive, resolveEmbeddedSessionLane } from "../../agents/pi-embedded.js";
import { resolveCommandAuthorization } from "../../auto-reply/command-auth.js";
import { extractModelDirective } from "../../auto-reply/model.js";
import { runManualCompaction } from "../../auto-reply/reply/commands-compact.js";
import { handleDirectiveOnly } from "../../auto-reply/reply/directive-handling.impl.js";
import { resolveModelSelectionFromDirective } from "../../auto-reply/reply/directive-handling.model.js";
import { parseInlineDirectives } from "../../auto-reply/reply/directive-handling.parse.js";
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

export const DESKTOP_COMMANDS = ["compact", "status", "models", "set-model"] as const;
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
  current?: string;
  choices?: Array<{ key: string; alias?: string; name?: string }>;
};

export type DesktopCommandRequest = {
  sessionKey: string;
  command: DesktopCommand;
  model?: string;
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

async function runModels(
  session: LoadedSession,
  req: DesktopCommandRequest,
): Promise<DesktopCommandResult> {
  const auth = authorizeAsHuman({ cfg: session.cfg, session, signalId: req.signalId });
  if (!auth.isAuthorizedSender) {
    return { ok: false, text: "you may not run commands in this chat" };
  }
  const defaults = resolveDefaultModelForAgent({ cfg: session.cfg, agentId: session.agentId });
  const catalog = await loadModelCatalog({ config: session.cfg });
  const allowed = buildAllowedModelSet({
    cfg: session.cfg,
    catalog,
    defaultProvider: defaults.provider,
    defaultModel: defaults.model,
    agentId: session.agentId,
  });
  const aliasIndex = buildModelAliasIndex({ cfg: session.cfg, defaultProvider: defaults.provider });
  const selected = sessionModel(session);
  const current = `${selected.provider}/${selected.model}`;
  if (req.command === "models") {
    const names = new Map(
      allowed.allowedCatalog.map((entry) => [`${entry.provider}/${entry.id}`, entry.name]),
    );
    return {
      ok: true,
      text: `Current: ${current}`,
      current,
      choices: [...allowed.allowedKeys].toSorted().map((key) => ({
        key,
        ...(aliasIndex.byKey.get(key)?.[0] ? { alias: aliasIndex.byKey.get(key)![0] } : {}),
        ...(names.get(key) ? { name: names.get(key) } : {}),
      })),
    };
  }
  if (isDesktopSessionRunInProgress(session.sessionKey, session.entry)) {
    return { ok: false, text: DESKTOP_COMMAND_BUSY_TEXT };
  }
  const raw = req.model?.trim();
  if (!raw || raw.length > 256 || /[\r\n]/.test(raw)) {
    return { ok: false, text: "set-model needs a model" };
  }
  // Construct only a model directive: a client cannot smuggle other slash commands into it.
  const parsed = extractModelDirective(`/model ${raw}`);
  if (parsed.cleaned || !parsed.rawModel) {
    return { ok: false, text: "invalid model" };
  }
  const directives = {
    ...parseInlineDirectives(""),
    hasModelDirective: true,
    rawModelDirective: parsed.rawModel,
    rawModelProfile: parsed.rawProfile,
  };
  const resolution = resolveModelSelectionFromDirective({
    directives,
    cfg: session.cfg,
    agentDir: resolveAgentDir(session.cfg, session.agentId),
    defaultProvider: defaults.provider,
    defaultModel: defaults.model,
    aliasIndex,
    allowedModelKeys: allowed.allowedKeys,
    allowedModelCatalog: allowed.allowedCatalog,
    provider: selected.provider,
  });
  if (resolution.errorText || !resolution.modelSelection) {
    return { ok: false, text: resolution.errorText ?? "invalid model" };
  }
  // The exact bare /model path: override persistence, hooks, and system event all stay shared.
  const reply = await handleDirectiveOnly({
    cfg: session.cfg,
    directives,
    sessionEntry: session.entry,
    sessionStore: session.store,
    sessionKey: session.sessionKey,
    storePath: session.storePath,
    elevatedEnabled: false,
    elevatedAllowed: false,
    defaultProvider: defaults.provider,
    defaultModel: defaults.model,
    aliasIndex,
    allowedModelKeys: allowed.allowedKeys,
    allowedModelCatalog: allowed.allowedCatalog,
    resetModelOverride: false,
    provider: selected.provider,
    model: selected.model,
    initialModelLabel: current,
    formatModelSwitchEvent: (label) => `Model switched to ${label}.`,
    surface: "desktop",
  });
  const status = runStatus(session, req.signalId).status;
  return { ok: true, text: reply?.text ?? `Current: ${status?.model}`, status };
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
  if (req.command === "models" || req.command === "set-model") {
    return await runModels(session, req);
  }
  return runStatus(session, req.signalId);
};
