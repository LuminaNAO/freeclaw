import type { AgentEventPayload } from "../../infra/agent-events.js";
import { getAgentRunContext } from "../../infra/agent-events.js";
import type { DesktopDeliveryEvent } from "../../infra/desktop-delivery-events.js";
import type { RawToolPayload } from "../../infra/tool-raw-events.js";
import type {
  DesktopCanvasMessage,
  DesktopDeskMessage,
  DesktopServerMessage,
  DesktopScopeEntry,
  DesktopStatus,
  DesktopToolMessage,
} from "./protocol.js";
import { redactDesktopValue } from "./redact.js";
import { isDesktopSessionAllowed, type GroupRosterLookup } from "./scope.js";

/**
 * docs/design/desktop-link.md §3 + §4: fans the existing agent events out to authenticated
 * desktop connections, per allowed session. A pure subscriber: it reads events and the session
 * store and never touches a run.
 */

export type DesktopSubscriber = {
  deviceId: string;
  signalId: string;
  /** null until the device subscribes. */
  subscription: { mode: "all-mine" } | { mode: "list"; keys: Set<string> } | null;
  send: (msg: DesktopServerMessage) => void;
  close: (code: number, reason: string) => void;
};

type RunState = {
  sessionKey: string;
  toolStarts: Map<string, number>;
};

export type DesktopLinkHubDeps = {
  rosters: GroupRosterLookup;
  readStatus: (sessionKey: string) => DesktopStatus;
  /** Redaction patterns (logging.redactPatterns); default patterns when undefined. */
  redactPatterns?: () => string[] | undefined;
  now?: () => number;
};

const MAX_TRACKED_RUNS = 2048;

function normalizeKey(key: string): string {
  return key.trim().toLowerCase();
}

export function createDesktopLinkHub(deps: DesktopLinkHubDeps) {
  const now = deps.now ?? (() => Date.now());
  const subscribers = new Set<DesktopSubscriber>();
  const runs = new Map<string, RunState>();
  const excludedRuns = new Set<string>();
  const lastStatus = new Map<string, string>();
  // Auto compaction precedes end-of-run persistence. Keep its fresh estimate until the
  // store catches up, rather than sending the old context bar again on the next poll.
  const compactedStatus = new Map<
    string,
    { beforeUsed: number | null; beforeCount: number; used: number; count: number }
  >();
  const readStatus = (sessionKey: string): DesktopStatus => {
    const status = deps.readStatus(sessionKey);
    const key = normalizeKey(sessionKey);
    const compacted = compactedStatus.get(key);
    if (!compacted) {
      return status;
    }
    if (
      status.contextUsed !== compacted.beforeUsed ||
      status.compactions !== compacted.beforeCount
    ) {
      compactedStatus.delete(key);
      return status;
    }
    return { ...status, contextUsed: compacted.used, compactions: compacted.count };
  };
  // Raw tool values handed over right before their (sanitized) agent event; consumed by it.
  const pendingRaw = new Map<string, unknown>();
  const rawKey = (runId: string, toolCallId: string, phase: string) =>
    `${runId}\u0000${toolCallId}\u0000${phase}`;

  const inConnectedScope = (sub: DesktopSubscriber, sessionKey: string) =>
    sub.subscription !== null &&
    isDesktopSessionAllowed({ signalId: sub.signalId, sessionKey, rosters: deps.rosters });

  const wants = (sub: DesktopSubscriber, sessionKey: string): boolean => {
    if (!sub.subscription) {
      return false;
    }
    if (!isDesktopSessionAllowed({ signalId: sub.signalId, sessionKey, rosters: deps.rosters })) {
      return false;
    }
    return (
      sub.subscription.mode === "all-mine" || sub.subscription.keys.has(normalizeKey(sessionKey))
    );
  };

  const fanOut = (sessionKey: string, msg: DesktopServerMessage) => {
    for (const sub of subscribers) {
      if (wants(sub, sessionKey)) {
        try {
          sub.send(msg);
        } catch {
          /* a broken socket never affects the others */
        }
      }
    }
  };

  const hasAudience = (sessionKey: string) => {
    for (const sub of subscribers) {
      if (wants(sub, sessionKey)) {
        return true;
      }
    }
    return false;
  };

  const redact = (value: unknown) => redactDesktopValue(value, deps.redactPatterns?.());

  const sendStatus = (sessionKey: string, opts?: { onlyOnChange?: boolean }) => {
    if (!hasAudience(sessionKey)) {
      return;
    }
    const status = readStatus(sessionKey);
    const fingerprint = JSON.stringify(status);
    const key = normalizeKey(sessionKey);
    if (opts?.onlyOnChange && lastStatus.get(key) === fingerprint) {
      return;
    }
    lastStatus.set(key, fingerprint);
    fanOut(sessionKey, { type: "status", ...status });
  };

  /** Runs that belong to no person (cron/hooks, heartbeats) are never streamed (§3). */
  const isExcludedRun = (runId: string): boolean => {
    if (excludedRuns.has(runId)) {
      return true;
    }
    const ctx = getAgentRunContext(runId);
    if (ctx?.isCronRun || ctx?.isHeartbeat) {
      excludedRuns.add(runId);
      return true;
    }
    return false;
  };

  const resolveRun = (evt: AgentEventPayload): RunState | null => {
    const known = runs.get(evt.runId);
    if (known) {
      return known;
    }
    const sessionKey = getAgentRunContext(evt.runId)?.sessionKey ?? evt.sessionKey;
    if (!sessionKey) {
      return null;
    }
    if (runs.size >= MAX_TRACKED_RUNS) {
      const oldest = runs.keys().next().value;
      if (oldest !== undefined) {
        runs.delete(oldest);
      }
    }
    const state: RunState = { sessionKey, toolStarts: new Map() };
    runs.set(evt.runId, state);
    return state;
  };

  const finishRun = (runId: string) => {
    runs.delete(runId);
    excludedRuns.delete(runId);
  };

  const takeRaw = (
    runId: string,
    toolCallId: string,
    phase: string,
  ): { found: true; value: unknown } | { found: false } => {
    const key = rawKey(runId, toolCallId, phase);
    if (!pendingRaw.has(key)) {
      return { found: false };
    }
    const value = pendingRaw.get(key);
    pendingRaw.delete(key);
    return { found: true, value };
  };

  const handleRawTool = (payload: RawToolPayload) => {
    if (subscribers.size === 0) {
      return;
    }
    // Bounded: the matching agent event follows synchronously and consumes the entry.
    if (pendingRaw.size >= 64) {
      pendingRaw.clear();
    }
    pendingRaw.set(rawKey(payload.runId, payload.toolCallId, payload.phase), payload.value);
  };

  const handleAgentEvent = (evt: AgentEventPayload) => {
    // Consume the raw tool value first, so it never outlives its event (excluded runs too).
    const raw =
      evt.stream === "tool" && typeof evt.data?.toolCallId === "string"
        ? takeRaw(
            evt.runId,
            evt.data.toolCallId,
            typeof evt.data.phase === "string" ? evt.data.phase : "unknown",
          )
        : ({ found: false } as const);
    // Runs are tracked even with nobody connected: the run context (session key, cron/heartbeat
    // marks) is cleared at lifecycle end, so a device that connects mid-run still needs it.
    if (isExcludedRun(evt.runId)) {
      if (
        evt.stream === "lifecycle" &&
        (evt.data?.phase === "end" || evt.data?.phase === "error")
      ) {
        finishRun(evt.runId);
      }
      return;
    }
    const run = resolveRun(evt);
    if (!run) {
      return;
    }
    const { sessionKey } = run;
    const data = evt.data ?? {};
    if (evt.stream === "lifecycle") {
      const phase = data.phase;
      if (phase === "start" || phase === "end" || phase === "error") {
        if (hasAudience(sessionKey)) {
          const status = readStatus(sessionKey);
          fanOut(sessionKey, {
            type: "run",
            runId: evt.runId,
            sessionKey,
            phase,
            model: status.model,
            thinking: status.thinking,
          });
          lastStatus.set(normalizeKey(sessionKey), JSON.stringify(status));
          fanOut(sessionKey, { type: "status", ...status });
        }
        if (phase !== "start") {
          finishRun(evt.runId);
        }
      }
      return;
    }
    if (evt.stream === "assistant") {
      if (typeof data.text !== "string" || !hasAudience(sessionKey)) {
        return;
      }
      fanOut(sessionKey, {
        type: "assistant",
        runId: evt.runId,
        sessionKey,
        seq: evt.seq,
        text: redact(data.text) as string,
        ...(typeof data.delta === "string" ? { delta: redact(data.delta) as string } : {}),
      });
      return;
    }
    if (evt.stream === "tool") {
      const phase = typeof data.phase === "string" ? data.phase : "unknown";
      const toolCallId = typeof data.toolCallId === "string" ? data.toolCallId : undefined;
      if (toolCallId && phase === "start") {
        run.toolStarts.set(toolCallId, evt.ts ?? now());
      }
      let durationMs: number | undefined;
      if (toolCallId && phase === "result") {
        const startedAt = run.toolStarts.get(toolCallId);
        run.toolStarts.delete(toolCallId);
        if (startedAt !== undefined) {
          durationMs = Math.max(0, (evt.ts ?? now()) - startedAt);
        }
      }
      if (!hasAudience(sessionKey)) {
        return;
      }
      const msg: DesktopToolMessage = {
        type: "tool",
        runId: evt.runId,
        sessionKey,
        seq: evt.seq,
        phase,
        ...(toolCallId ? { toolCallId } : {}),
        ...(typeof data.name === "string" ? { name: data.name } : {}),
      };
      if ("args" in data) {
        msg.args = redact(data.args);
      }
      // §4: the complete raw value when the tool handler handed it over, else the event's.
      if ("result" in data || (phase === "result" && raw.found)) {
        msg.result = redact(raw.found ? raw.value : data.result);
      }
      if ("partialResult" in data || (phase === "update" && raw.found)) {
        msg.partialResult = redact(raw.found ? raw.value : data.partialResult);
      }
      if (durationMs !== undefined) {
        msg.durationMs = durationMs;
      }
      if (phase === "result" && data.isError === true) {
        msg.error = redact(extractErrorText(data.result) ?? "tool error") as string;
      }
      fanOut(sessionKey, msg);
      return;
    }
    if (evt.stream === "compaction" && data.phase === "end") {
      if (
        hasAudience(sessionKey) &&
        typeof data.contextUsed === "number" &&
        Number.isFinite(data.contextUsed) &&
        data.contextUsed >= 0
      ) {
        const key = normalizeKey(sessionKey);
        const before = deps.readStatus(sessionKey);
        const count = (compactedStatus.get(key)?.count ?? before.compactions) + 1;
        compactedStatus.set(key, {
          beforeUsed: before.contextUsed,
          beforeCount: before.compactions,
          used: data.contextUsed,
          count,
        });
      }
      sendStatus(sessionKey, { onlyOnChange: true });
    }
  };

  const handleDelivery = (evt: DesktopDeliveryEvent) => {
    if (subscribers.size === 0 || isExcludedRun(evt.runId)) {
      return;
    }
    fanOut(evt.sessionKey, {
      type: "delivered",
      runId: evt.runId,
      sessionKey: evt.sessionKey,
      channel: "signal",
      messageTimestamp: evt.messageTimestamp,
    });
    sendStatus(evt.sessionKey, { onlyOnChange: true });
  };

  return {
    /**
     * §6: device ids of the connected, subscribed devices that may see `sessionKey` (the
     * section 3 scope). Empty when no FreeClaw Desktop is connected for that chat.
     */
    audienceDevices(sessionKey: string, opts?: { entireScope?: boolean }): string[] {
      const ids = new Set<string>();
      for (const sub of subscribers) {
        if (opts?.entireScope ? inConnectedScope(sub, sessionKey) : wants(sub, sessionKey)) {
          ids.add(sub.deviceId);
        }
      }
      return [...ids];
    },
    /**
     * §6 `canvas` and §7 `desk`: send to the subscribed devices of that session's human
     * (the §3 scope, checked again here), limited to `deviceIds` (for a canvas item, the
     * devices its blob was announced to). Returns how many got it.
     */
    sendScoped(
      msg: DesktopCanvasMessage | DesktopDeskMessage,
      deviceIds: readonly string[],
    ): number {
      const allowed = new Set(deviceIds);
      let sent = 0;
      for (const sub of subscribers) {
        if (
          !allowed.has(sub.deviceId) ||
          !(msg.type === "canvas"
            ? inConnectedScope(sub, msg.sessionKey)
            : wants(sub, msg.sessionKey))
        ) {
          continue;
        }
        try {
          sub.send(msg);
          sent += 1;
        } catch {
          /* a broken socket never affects the others */
        }
      }
      return sent;
    },
    add(sub: DesktopSubscriber) {
      subscribers.add(sub);
      return () => subscribers.delete(sub);
    },
    remove(sub: DesktopSubscriber) {
      subscribers.delete(sub);
    },
    subscribers: () => [...subscribers],
    /** Whether `sub` may see `sessionKey` right now (§3). */
    isAllowed(sub: Pick<DesktopSubscriber, "signalId">, sessionKey: string) {
      return isDesktopSessionAllowed({
        signalId: sub.signalId,
        sessionKey,
        rosters: deps.rosters,
      });
    },
    /** Scope status is an initial status too: all-mine must poll these sessions before a run. */
    trackScopeStatus(scope: readonly DesktopScopeEntry[]) {
      for (const entry of scope) {
        if (!lastStatus.has(normalizeKey(entry.sessionKey))) {
          lastStatus.set(
            normalizeKey(entry.sessionKey),
            entry.status ? JSON.stringify(entry.status) : "",
          );
        }
      }
    },
    /** Send the current status of every session `sub` sees (on subscribe). */
    sendInitialStatus(sub: DesktopSubscriber, sessionKeys: string[]) {
      for (const key of sessionKeys) {
        if (wants(sub, key)) {
          const status = readStatus(key);
          lastStatus.set(normalizeKey(key), JSON.stringify(status));
          sub.send({ type: "status", ...status });
        }
      }
    },
    /** §2 revoke: close every live connection of the device. */
    dropDevice(deviceId: string): number {
      let dropped = 0;
      // Snapshot: the loop deletes from the set.
      for (const sub of Array.from(subscribers)) {
        if (sub.deviceId !== deviceId) {
          continue;
        }
        subscribers.delete(sub);
        dropped += 1;
        try {
          sub.send({ type: "revoked" });
        } catch {
          /* ignore */
        }
        sub.close(4401, "device revoked");
      }
      return dropped;
    },
    handleAgentEvent,
    handleDelivery,
    handleRawTool,
    /**
     * §4 status "on change": re-read every session a device has seen status for and send it
     * only when something changed (queue depth, model/thinking switch, compactions, usage).
     */
    pollStatusChanges() {
      for (const key of lastStatus.keys()) {
        if (!hasAudience(key)) {
          compactedStatus.delete(key);
          lastStatus.delete(key);
          continue;
        }
        sendStatus(key, { onlyOnChange: true });
      }
    },
    /**
     * Send one session's status now (collaboration on/off). collaboration-mode §4: every stop is
     * pushed even when the last status sent already looked the same, so the app always clears
     * its chip; a start is sent when it changed.
     */
    statusChanged(sessionKey: string, opts?: { force?: boolean }) {
      sendStatus(sessionKey, { onlyOnChange: opts?.force !== true });
    },
    /** Test/inspection: runs currently tracked. */
    trackedRuns: () => runs.size,
  };
}

export type DesktopLinkHub = ReturnType<typeof createDesktopLinkHub>;

function extractErrorText(result: unknown): string | undefined {
  if (!result || typeof result !== "object") {
    return typeof result === "string" ? result : undefined;
  }
  const record = result as Record<string, unknown>;
  const details = record.details as Record<string, unknown> | undefined;
  if (details && typeof details.error === "string") {
    return details.error;
  }
  if (typeof record.error === "string") {
    return record.error;
  }
  const content = Array.isArray(record.content) ? record.content : [];
  for (const item of content) {
    if (item && typeof item === "object" && typeof (item as { text?: unknown }).text === "string") {
      return (item as { text: string }).text;
    }
  }
  return undefined;
}
