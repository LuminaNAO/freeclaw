import type { AgentEventPayload } from "../../infra/agent-events.js";
import { getAgentRunContext } from "../../infra/agent-events.js";
import type { DesktopDeliveryEvent } from "../../infra/desktop-delivery-events.js";
import type { RawToolPayload } from "../../infra/tool-raw-events.js";
import type {
  DesktopCanvasMessage,
  DesktopDeskMessage,
  DesktopServerMessage,
  DesktopSubscribedMessage,
  DesktopStatus,
  DesktopStoredStatus,
  DesktopToolMessage,
} from "./protocol.js";
import { redactDesktopValue } from "./redact.js";
import { isDesktopSessionAllowed, type GroupRosterLookup } from "./scope.js";
import { desktopReplyText } from "./silent.js";
import { createStateFrames } from "./state-frames.js";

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
  congested?: () => boolean;
  close: (code: number, reason: string) => void;
};

type RunState = {
  sessionKey: string;
  toolStarts: Map<string, number>;
  /** §14: the run's raw streamed answer so far (the newest `assistant` event's text). */
  rawText?: string;
  /** §14: the answer text last sent to devices ("" when none, or after a retract). */
  shown: string;
};

export type DesktopLinkHubDeps = {
  rosters: GroupRosterLookup;
  /** The stored status; the hub adds the working state. */
  readStatus: (sessionKey: string) => DesktopStoredStatus;
  /** Redaction patterns (logging.redactPatterns); default patterns when undefined. */
  redactPatterns?: () => string[] | undefined;
  now?: () => number;
  statusMinMs?: number;
  /** Debug trace of every state frame sent (type, key, rev, size); never the payload. */
  debug?: (line: string) => void;
  /**
   * A status change for a chat no subscribed device may see right now while devices are
   * subscribed (a group the cached roster does not list, or a stale roster). The server may
   * refresh the roster and call `statusChanged` again.
   */
  audienceMiss?: (sessionKey: string) => void;
};

const MAX_TRACKED_RUNS = 2048;

function normalizeKey(key: string): string {
  return key.trim().toLowerCase();
}

export function createDesktopLinkHub(deps: DesktopLinkHubDeps) {
  const now = deps.now ?? (() => Date.now());
  const subscribers = new Set<DesktopSubscriber>();
  const runs = new Map<string, RunState>();
  // Working state: the runs in progress per session (normalized key). Tracked with nobody
  // connected too, so a device that subscribes mid-run sees the chat as working.
  const working = new Map<string, Set<string>>();
  const excludedRuns = new Set<string>();
  const frames = new Map<DesktopSubscriber, ReturnType<typeof createStateFrames>>();
  const slots = new Map<string, { at: number; timer?: NodeJS.Timeout }>();
  // Auto compaction precedes end-of-run persistence. Keep its fresh estimate until the
  // store catches up, rather than sending the old context bar again on the next poll.
  const compactedStatus = new Map<
    string,
    { beforeUsed: number | null; beforeCount: number; used: number; count: number }
  >();
  const readStoredStatus = (sessionKey: string): DesktopStoredStatus => {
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
  const readStatus = (sessionKey: string): DesktopStatus => ({
    ...readStoredStatus(sessionKey),
    runInProgress: (working.get(normalizeKey(sessionKey))?.size ?? 0) > 0,
  });
  /** Returns true when the session's working state changed. */
  const markWorking = (runId: string, sessionKey: string, on: boolean): boolean => {
    const key = normalizeKey(sessionKey);
    const runsOfKey = working.get(key);
    if (on) {
      if (runsOfKey?.has(runId)) {
        return false;
      }
      const next = runsOfKey ?? new Set<string>();
      next.add(runId);
      working.set(key, next);
      return !runsOfKey?.size;
    }
    if (!runsOfKey?.size) {
      return false;
    }
    // A run of this chat ended: any older run still marked open was cut off (as the app does).
    working.delete(key);
    return true;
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

  const flushStatus = (key: string) => {
    const slot = slots.get(key);
    if (!slot) {
      return;
    }
    slot.timer = undefined;
    if (!hasAudience(key)) {
      slots.delete(key);
      compactedStatus.delete(key);
      return;
    }
    slot.at = now();
    let status: DesktopStatus | undefined;
    for (const sub of subscribers) {
      if (!wants(sub, key) || sub.congested?.()) {
        continue;
      }
      try {
        frames.get(sub)?.status((status ??= readStatus(key)));
      } catch {
        /* isolated socket */
      }
    }
  };
  const sendStatus = (sessionKey: string) => {
    const key = normalizeKey(sessionKey);
    if (!hasAudience(key)) {
      if (subscribers.size > 0) {
        try {
          deps.audienceMiss?.(key);
        } catch {
          /* a roster hint never breaks status delivery */
        }
      }
      return;
    }
    const slot = slots.get(key) ?? { at: -Infinity };
    slots.set(key, slot);
    if (slot.timer) {
      return;
    }
    const wait = slot.at + (deps.statusMinMs ?? 1000) - now();
    if (wait <= 0) {
      flushStatus(key);
    } else {
      slot.timer = setTimeout(() => flushStatus(key), wait);
      slot.timer.unref();
    }
  };
  const prune = () => {
    for (const [key, slot] of slots) {
      if (!hasAudience(key)) {
        clearTimeout(slot.timer);
        slots.delete(key);
        compactedStatus.delete(key);
      }
    }
  };
  const remove = (sub: DesktopSubscriber) => {
    subscribers.delete(sub);
    frames.delete(sub);
    prune();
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
        const evicted = runs.get(oldest);
        runs.delete(oldest);
        if (evicted) {
          working.get(normalizeKey(evicted.sessionKey))?.delete(oldest);
        }
      }
    }
    const state: RunState = { sessionKey, toolStarts: new Map(), shown: "" };
    runs.set(evt.runId, state);
    return state;
  };

  /**
   * §14: send the run's answer as the desktop may show it. Control tokens at either edge are
   * stripped as for Signal; a whole-reply token (or, while streaming, the start of one) is held
   * back. `delta` is sent only when the shown text grows; a corrected text goes as `text` alone.
   */
  const sendAssistantText = (runId: string, run: RunState, seq: number, streaming: boolean) => {
    if (run.rawText === undefined) {
      return;
    }
    const visible = desktopReplyText(run.rawText, { streaming });
    if (visible.kind !== "text" || visible.text === run.shown) {
      return;
    }
    const delta = visible.text.startsWith(run.shown)
      ? visible.text.slice(run.shown.length)
      : undefined;
    run.shown = visible.text;
    fanOut(run.sessionKey, {
      type: "assistant",
      runId,
      sessionKey: run.sessionKey,
      seq,
      text: redact(visible.text) as string,
      ...(delta !== undefined ? { delta: redact(delta) as string } : {}),
    });
  };

  /**
   * §14 at run end: a final answer that is a control token shows nothing, so text already
   * streamed for it is retracted; otherwise any held-back or corrected text goes out now.
   */
  const settleAssistantText = (runId: string, run: RunState, seq: number, endedSilent: boolean) => {
    if (run.rawText === undefined || !hasAudience(run.sessionKey)) {
      return;
    }
    // `silent` on the end: the run ended with the no_reply tool, which webchat shows as nothing too.
    if (endedSilent || desktopReplyText(run.rawText).kind === "silent") {
      if (run.shown) {
        run.shown = "";
        fanOut(run.sessionKey, { type: "assistant-retract", runId, sessionKey: run.sessionKey });
      }
      return;
    }
    sendAssistantText(runId, run, seq, false);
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
        // Working state first, so the status read below already carries it.
        const changed = markWorking(evt.runId, sessionKey, phase === "start");
        if (phase !== "start") {
          settleAssistantText(evt.runId, run, evt.seq, data.silent === true);
        }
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
        }
        if (changed || hasAudience(sessionKey)) {
          sendStatus(sessionKey);
        }
        if (phase !== "start") {
          finishRun(evt.runId);
        }
      }
      return;
    }
    // Streamed text and tool calls re-assert the working state (a device that connected
    // mid-run, or a start that was missed).
    if (
      (evt.stream === "assistant" || evt.stream === "tool") &&
      markWorking(evt.runId, sessionKey, true)
    ) {
      sendStatus(sessionKey);
    }
    if (evt.stream === "assistant") {
      if (typeof data.text !== "string") {
        return;
      }
      // Kept with nobody connected too: the run end decides on the whole answer (§14).
      run.rawText = data.text;
      if (hasAudience(sessionKey)) {
        sendAssistantText(evt.runId, run, evt.seq, true);
      }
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
      sendStatus(sessionKey);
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
    sendStatus(evt.sessionKey);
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
      const device = sub.deviceId.slice(0, 12);
      frames.set(
        sub,
        createStateFrames((frame) => {
          if (deps.debug) {
            const key = "sessionKey" in frame && frame.sessionKey ? frame.sessionKey : "-";
            const rev = "rev" in frame ? frame.rev : "-";
            const size = Buffer.byteLength(JSON.stringify(frame), "utf8");
            deps.debug(
              `desktop link: sent type=${frame.type} key=${key} rev=${rev} size=${size} device=${device}`,
            );
          }
          sub.send(frame);
        }),
      );
      return () => remove(sub);
    },
    /** The newest live connection of a device (one per device; a new one replaces the old). */
    subscriberFor(deviceId: string): DesktopSubscriber | undefined {
      let found: DesktopSubscriber | undefined;
      for (const sub of subscribers) {
        if (sub.deviceId === deviceId) {
          found = sub;
        }
      }
      return found;
    },
    remove,
    subscribers: () => [...subscribers],
    /** Whether `sub` may see `sessionKey` right now (§3). */
    isAllowed(sub: Pick<DesktopSubscriber, "signalId">, sessionKey: string) {
      return isDesktopSessionAllowed({
        signalId: sub.signalId,
        sessionKey,
        rosters: deps.rosters,
      });
    },
    sendSubscribed(sub: DesktopSubscriber, value: DesktopSubscribedMessage, full: boolean) {
      frames.get(sub)?.subscribed(value, full);
      prune();
    },
    readStatus,
    /** §2 revoke: close every live connection of the device. */
    dropDevice(deviceId: string): number {
      let dropped = 0;
      // Snapshot: the loop deletes from the set.
      for (const sub of Array.from(subscribers)) {
        if (sub.deviceId !== deviceId) {
          continue;
        }
        remove(sub);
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
    statusChanged: sendStatus,
    /** Test/inspection: runs currently tracked. */
    trackedRuns: () => runs.size,
    /** Whether a run of `sessionKey` is in progress (the status `runInProgress`). */
    isWorking: (sessionKey: string) => (working.get(normalizeKey(sessionKey))?.size ?? 0) > 0,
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
