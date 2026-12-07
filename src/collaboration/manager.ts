import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { getAgentRunContext, onAgentEvent, type AgentEventPayload } from "../infra/agent-events.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  CollaborationSourceError,
  describeCollaborationSource,
  normalizeDeskName,
  resolveFileSource,
  snapshotDesk,
  snapshotFile,
  type CollaborationSnapshot,
  type CollaborationSource,
  type ResolvedFileSource,
} from "./sources.js";
import { capText, COLLABORATION_DIFF_MAX_CHARS, compactTextDiff } from "./text-diff.js";

/**
 * docs/design/collaboration-mode.md §1: collaboration mode.
 *
 * The watcher is not the model. Every `intervalSec` the gateway reads the source (agentdesk
 * snapshot or file stat + sha256). A human change wakes the session once, after the source has
 * been stable for 1.5 s, with `[collaboration] <source> changed:` and a compact diff.
 *
 * Who changed it: a change observed while one of the session's tool calls is in flight (a snapshot
 * is taken at every tool start and end of the session's runs), or at the end of a run, is the
 * agent's own edit and only moves the baseline ("the baseline is refreshed at the end of each of
 * its runs"). Any other change is the human's. A human change seen during a run never wakes the
 * session then; it is coalesced into one wake after the run.
 */

export const COLLABORATION_SETTLE_MS = 1500;
export const COLLABORATION_DEFAULT_INTERVAL_SEC = 5;
export const COLLABORATION_MIN_INTERVAL_SEC = 2;
export const COLLABORATION_MAX_INTERVAL_SEC = 60;
export const COLLABORATION_DEFAULT_IDLE_OFF_MIN = 15;
/** Sane bounds of our own for idleOffMin (not in the design). */
export const COLLABORATION_MIN_IDLE_OFF_MIN = 1;
export const COLLABORATION_MAX_IDLE_OFF_MIN = 24 * 60;
export const COLLABORATION_MAX_WAKES_PER_HOUR = 120;
export const COLLABORATION_WAKE_PREFIX = "[collaboration]";
export const COLLABORATION_PAUSED_NOTICE =
  "Collaboration mode paused: more than 120 changes in the last hour. Ask me to turn it on again when you want.";
const HOUR_MS = 60 * 60 * 1000;
const KEEP_SCREENSHOTS = 5;
export const COLLABORATION_SCREENSHOT_DIR = path.join(".collaboration", "screens");

const log = createSubsystemLogger("collaboration");

export type CollaborationStatus = {
  on: boolean;
  source: CollaborationSource | null;
  since: number | null;
};

export type CollaborationWatchInfo = CollaborationStatus & {
  intervalSec?: number;
  idleOffMin?: number;
  wakesLastHour?: number;
};

export type CollaborationWake = {
  sessionKey: string;
  text: string;
  runId: string;
};

export type CollaborationDeps = {
  now?: () => number;
  /** Run one agent turn in the session with `text`; resolves when the run is over. */
  runAgent?: (wake: CollaborationWake) => Promise<void>;
  /** Send one plain line to the session's chat (cost guard). */
  notify?: (sessionKey: string, text: string) => Promise<void>;
  /** Desk snapshot (tests inject a fake; default runs `agentdesk snapshot`). */
  snapshotDesk?: typeof snapshotDesk;
  /** Called when a session's collaboration status changes (desktop link). */
  onStatusChange?: (sessionKey: string) => void;
  /** Subscribe to agent events (default: the process-wide agent event bus). */
  subscribeAgentEvents?: (listener: (evt: AgentEventPayload) => void) => () => void;
};

export type CollaborationOnParams = {
  sessionKey: string;
  source: unknown;
  intervalSec?: unknown;
  idleOffMin?: unknown;
  /** The workspace that confines a file source (sandbox root when sandboxed). */
  workspaceDir?: string;
  /** The run that turned it on (its edits are the agent's own). */
  runId?: string;
};

type Attribution = "agent" | "human";

type Watch = {
  id: string;
  sessionKey: string;
  source: CollaborationSource;
  label: string;
  intervalMs: number;
  idleOffMs: number;
  since: number;
  workspaceDir?: string;
  read: () => Promise<CollaborationSnapshot>;
  /** State the agent last saw (after its last wake or run). */
  baseline: CollaborationSnapshot;
  /** Last observed state. */
  latest: CollaborationSnapshot;
  latestChangedAt: number;
  pendingHuman: boolean;
  lastHumanChangeAt: number;
  wakes: number[];
  pollTimer?: NodeJS.Timeout;
  settleTimer?: NodeJS.Timeout;
  chain: Promise<void>;
  stopped: boolean;
  /** A wake run started by us and not finished yet. */
  wakeInFlight: boolean;
  lastError?: string;
};

function clampInt(raw: unknown, fallback: number, min: number, max: number, name: string): number {
  if (raw === undefined || raw === null) {
    return fallback;
  }
  const n = typeof raw === "string" && raw.trim() ? Number(raw) : raw;
  if (typeof n !== "number" || !Number.isFinite(n)) {
    throw new CollaborationSourceError(`${name} must be a number`);
  }
  return Math.min(max, Math.max(min, Math.round(n)));
}

function normalizeKey(sessionKey: string): string {
  return sessionKey.trim().toLowerCase();
}

export function parseCollaborationSource(raw: unknown): CollaborationSource {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new CollaborationSourceError(
      'source must be { kind: "desk", desk? } or { kind: "file", path }',
    );
  }
  const rec = raw as Record<string, unknown>;
  if (rec.kind === "desk") {
    const desk = normalizeDeskName(rec.desk);
    return desk ? { kind: "desk", desk } : { kind: "desk" };
  }
  if (rec.kind === "file") {
    if (typeof rec.path !== "string" || !rec.path.trim()) {
      throw new CollaborationSourceError("a file source needs a path");
    }
    return { kind: "file", path: rec.path.trim() };
  }
  throw new CollaborationSourceError('source.kind must be "desk" or "file"');
}

export function buildCollaborationWakeText(params: {
  label: string;
  body: string;
  url?: string | null;
  title?: string | null;
}): string {
  const lines = [`${COLLABORATION_WAKE_PREFIX} ${params.label} changed:`];
  if (params.title || params.url) {
    lines.push(`(page: ${[params.title, params.url].filter(Boolean).join(" — ")})`);
  }
  lines.push(params.body);
  lines.push(
    "",
    "Collaboration mode is on: the person is working on this with you. React only when it makes sense; " +
      "if this change needs no response from you, call the `no_action` tool and do nothing else.",
  );
  return lines.join("\n");
}

export function createCollaborationManager(deps: CollaborationDeps = {}) {
  const now = deps.now ?? (() => Date.now());
  const watches = new Map<string, Watch>();
  /** sessionKey -> run ids in progress. */
  const activeRuns = new Map<string, Set<string>>();
  /** sessionKey -> tool calls in flight. */
  const toolsInFlight = new Map<string, Set<string>>();
  /** sessionKey -> number of tool starts seen (a read that overlaps a tool start is the agent's). */
  const toolEpochs = new Map<string, number>();
  let unsubscribe: (() => void) | null = null;

  const statusChanged = (sessionKey: string) => {
    try {
      (deps.onStatusChange ?? emitCollaborationStatusChange)(sessionKey);
    } catch {
      /* status listeners never affect the watcher */
    }
  };

  const isRunActive = (key: string) => (activeRuns.get(key)?.size ?? 0) > 0;
  const isToolActive = (key: string) => (toolsInFlight.get(key)?.size ?? 0) > 0;
  const isBusy = (w: Watch) => w.wakeInFlight || isRunActive(w.sessionKey);

  const enqueue = (w: Watch, task: () => Promise<void>) => {
    w.chain = w.chain
      .then(async () => {
        if (!w.stopped) {
          await task();
        }
      })
      .catch((err) => {
        w.lastError = err instanceof Error ? err.message : String(err);
        log.warn(`collaboration ${w.sessionKey}: ${w.lastError}`);
      });
    return w.chain;
  };

  const clearSettle = (w: Watch) => {
    if (w.settleTimer) {
      clearTimeout(w.settleTimer);
      w.settleTimer = undefined;
    }
  };

  const scheduleSettle = (w: Watch) => {
    clearSettle(w);
    w.settleTimer = setTimeout(() => {
      w.settleTimer = undefined;
      void check(w, "settle");
    }, COLLABORATION_SETTLE_MS);
    w.settleTimer.unref?.();
  };

  /** Apply one observation. */
  const observe = (w: Watch, snap: CollaborationSnapshot, attribution: Attribution) => {
    if (snap.fingerprint !== w.latest.fingerprint) {
      w.latest = snap;
      w.latestChangedAt = now();
      if (attribution === "agent") {
        if (!w.pendingHuman) {
          w.baseline = snap;
        }
      } else {
        w.pendingHuman = true;
        w.lastHumanChangeAt = now();
      }
    }
    if (w.pendingHuman && w.latest.fingerprint === w.baseline.fingerprint) {
      // Changed and changed back: nothing to tell.
      w.pendingHuman = false;
    }
  };

  const maybeWake = async (w: Watch) => {
    if (!w.pendingHuman || isBusy(w)) {
      return;
    }
    const stableFor = now() - w.latestChangedAt;
    if (stableFor < COLLABORATION_SETTLE_MS) {
      if (!w.settleTimer) {
        scheduleSettle(w);
      }
      return;
    }
    await wake(w);
  };

  const check = (w: Watch, kind: "poll" | "settle" | "tool-end" | "run-end") =>
    enqueue(w, async () => {
      // A tool in flight, a tool that just ended or a run that just ended means the change may be
      // the agent's own; so does a tool that started while this read was running.
      const key = normalizeKey(w.sessionKey);
      const epochBefore = toolEpochs.get(key) ?? 0;
      let attribution: Attribution =
        kind === "tool-end" || kind === "run-end" || isToolActive(key) ? "agent" : "human";
      let snap: CollaborationSnapshot;
      try {
        snap = await w.read();
      } catch (err) {
        w.lastError = err instanceof Error ? err.message : String(err);
        log.warn(`collaboration ${w.sessionKey}: read failed: ${w.lastError}`);
        return;
      }
      if (w.stopped) {
        return;
      }
      if ((toolEpochs.get(key) ?? 0) !== epochBefore || isToolActive(key)) {
        attribution = "agent";
      }
      w.lastError = undefined;
      observe(w, snap, attribution);
      if (
        kind === "poll" &&
        !w.pendingHuman &&
        !isBusy(w) &&
        now() - w.lastHumanChangeAt >= w.idleOffMs
      ) {
        stopWatch(w, "idle");
        return;
      }
      if (kind === "tool-end") {
        return;
      }
      await maybeWake(w);
    });

  const screenshotPath = async (w: Watch): Promise<string | undefined> => {
    if (!w.workspaceDir) {
      return undefined;
    }
    const dir = path.join(w.workspaceDir, COLLABORATION_SCREENSHOT_DIR);
    try {
      await fs.mkdir(dir, { recursive: true });
      const names = (await fs.readdir(dir)).filter((n) => n.endsWith(".png")).toSorted();
      for (const old of names.slice(0, Math.max(0, names.length - (KEEP_SCREENSHOTS - 1)))) {
        await fs.rm(path.join(dir, old), { force: true });
      }
    } catch {
      return undefined;
    }
    return path.join(dir, `screen-${now()}.png`);
  };

  const buildBody = async (w: Watch): Promise<string> => {
    const before = w.baseline;
    const after = w.latest;
    if (w.source.kind === "file") {
      if (after.missing) {
        return "the file was removed";
      }
      if (before.missing) {
        return after.binary
          ? "the file was created (not text)"
          : capText(
              compactTextDiff("", after.text ?? "") || "the file was created (empty)",
              COLLABORATION_DIFF_MAX_CHARS,
            );
      }
      if (after.binary || before.binary) {
        return "the file changed (not text, no diff)";
      }
      return compactTextDiff(before.text, after.text) || "the file changed (whitespace only)";
    }
    const diff = compactTextDiff(before.text, after.text);
    if (diff) {
      return diff;
    }
    if (
      (before.url ?? null) !== (after.url ?? null) ||
      (before.title ?? null) !== (after.title ?? null)
    ) {
      return `the page changed: ${after.title ?? ""} ${after.url ?? ""}`.trim();
    }
    // Text unchanged, screen changed: say so with a fresh screenshot.
    const file = await screenshotPath(w);
    if (file) {
      try {
        await (deps.snapshotDesk ?? snapshotDesk)({
          desk: w.source.desk,
          screenshotPath: file,
        });
        await fs.access(file);
        return `the screen changed\nscreenshot: ${file}`;
      } catch {
        // fall through without a screenshot
      }
    }
    return "the screen changed";
  };

  const wake = async (w: Watch) => {
    clearSettle(w);
    const at = now();
    w.wakes = w.wakes.filter((t) => at - t < HOUR_MS);
    if (w.wakes.length >= COLLABORATION_MAX_WAKES_PER_HOUR) {
      stopWatch(w, "cost-guard");
      try {
        await (deps.notify ?? defaultNotify)(w.sessionKey, COLLABORATION_PAUSED_NOTICE);
      } catch (err) {
        log.warn(`collaboration ${w.sessionKey}: pause notice failed: ${String(err)}`);
      }
      return;
    }
    const body = await buildBody(w);
    const text = buildCollaborationWakeText({
      label: w.label,
      body,
      url: w.source.kind === "desk" ? w.latest.url : undefined,
      title: w.source.kind === "desk" ? w.latest.title : undefined,
    });
    w.baseline = w.latest;
    w.pendingHuman = false;
    w.wakes.push(at);
    w.wakeInFlight = true;
    const runId = `collab-${crypto.randomUUID()}`;
    log.info(`collaboration wake: sessionKey=${w.sessionKey} runId=${runId} source=${w.label}`);
    const run = deps.runAgent ?? defaultRunAgent;
    // Not awaited inside the chain: the run's own tool events need the chain to snapshot.
    void run({ sessionKey: w.sessionKey, text, runId })
      .catch((err) => log.warn(`collaboration ${w.sessionKey}: wake run failed: ${String(err)}`))
      .finally(() => {
        w.wakeInFlight = false;
        if (!w.stopped && watches.get(normalizeKey(w.sessionKey)) === w) {
          // The wake run is over: its edits are its own; then anything the human did meanwhile.
          void check(w, "run-end");
        }
      });
  };

  const stopWatch = (w: Watch, reason: string) => {
    if (w.stopped) {
      return;
    }
    w.stopped = true;
    clearSettle(w);
    if (w.pollTimer) {
      clearInterval(w.pollTimer);
      w.pollTimer = undefined;
    }
    const key = normalizeKey(w.sessionKey);
    if (watches.get(key) === w) {
      watches.delete(key);
    }
    log.info(`collaboration off: sessionKey=${w.sessionKey} reason=${reason}`);
    statusChanged(w.sessionKey);
    if (watches.size === 0 && unsubscribe) {
      unsubscribe();
      unsubscribe = null;
      activeRuns.clear();
      toolsInFlight.clear();
      toolEpochs.clear();
    }
  };

  const handleAgentEvent = (evt: AgentEventPayload) => {
    const raw = getAgentRunContext(evt.runId)?.sessionKey ?? evt.sessionKey;
    if (!raw) {
      return;
    }
    const key = normalizeKey(raw);
    const data = evt.data ?? {};
    if (evt.stream === "lifecycle") {
      const phase = data.phase;
      if (phase === "start") {
        const set = activeRuns.get(key) ?? new Set<string>();
        set.add(evt.runId);
        activeRuns.set(key, set);
      } else if (phase === "end" || phase === "error") {
        noteRunEnded(key, evt.runId);
      }
      return;
    }
    if (evt.stream === "tool" && typeof data.toolCallId === "string") {
      const w = watches.get(key);
      const callKey = `${evt.runId}:${data.toolCallId}`;
      if (data.phase === "start") {
        toolEpochs.set(key, (toolEpochs.get(key) ?? 0) + 1);
        const set = toolsInFlight.get(key) ?? new Set<string>();
        set.add(callKey);
        toolsInFlight.set(key, set);
      } else if (data.phase === "result") {
        if (w) {
          // Read while the call still counts as in flight, then release it.
          void check(w, "tool-end").finally(() => toolsInFlight.get(key)?.delete(callKey));
        } else {
          toolsInFlight.get(key)?.delete(callKey);
        }
      }
    }
  };

  const noteRunEnded = (key: string, runId: string) => {
    const set = activeRuns.get(key);
    set?.delete(runId);
    if (set && set.size === 0) {
      activeRuns.delete(key);
    }
    const tools = toolsInFlight.get(key);
    if (tools) {
      for (const callKey of tools) {
        if (callKey.startsWith(`${runId}:`)) {
          tools.delete(callKey);
        }
      }
    }
    const w = watches.get(key);
    if (w) {
      void check(w, "run-end");
    }
  };

  const ensureSubscribed = () => {
    if (!unsubscribe) {
      unsubscribe = (deps.subscribeAgentEvents ?? onAgentEvent)(handleAgentEvent);
    }
  };

  return {
    async on(params: CollaborationOnParams): Promise<CollaborationWatchInfo> {
      const sessionKey = params.sessionKey.trim();
      if (!sessionKey) {
        throw new CollaborationSourceError("collaboration needs a session");
      }
      const key = normalizeKey(sessionKey);
      const source = parseCollaborationSource(params.source);
      const intervalSec = clampInt(
        params.intervalSec,
        COLLABORATION_DEFAULT_INTERVAL_SEC,
        COLLABORATION_MIN_INTERVAL_SEC,
        COLLABORATION_MAX_INTERVAL_SEC,
        "intervalSec",
      );
      const idleOffMin = clampInt(
        params.idleOffMin,
        COLLABORATION_DEFAULT_IDLE_OFF_MIN,
        COLLABORATION_MIN_IDLE_OFF_MIN,
        COLLABORATION_MAX_IDLE_OFF_MIN,
        "idleOffMin",
      );
      let read: () => Promise<CollaborationSnapshot>;
      let normalizedSource: CollaborationSource = source;
      if (source.kind === "file") {
        const resolved: ResolvedFileSource = await resolveFileSource(
          source.path,
          params.workspaceDir,
        );
        normalizedSource = { kind: "file", path: resolved.relativePath };
        let prev: Awaited<ReturnType<typeof snapshotFile>> | undefined;
        read = async () => {
          prev = await snapshotFile(resolved, prev);
          return prev.snapshot;
        };
      } else {
        const desk = source.desk;
        const snap = deps.snapshotDesk ?? snapshotDesk;
        read = async () => await snap({ desk });
      }
      // The first read must work: a source that cannot be read is refused now.
      const first = await read();
      if (normalizedSource.kind === "file" && first.missing) {
        throw new CollaborationSourceError("file not found in your workspace");
      }
      const existing = watches.get(key);
      if (existing) {
        stopWatch(existing, "replaced");
      }
      ensureSubscribed();
      if (params.runId) {
        // The run that turns it on is in progress (its start may predate our subscription).
        const set = activeRuns.get(key) ?? new Set<string>();
        set.add(params.runId);
        activeRuns.set(key, set);
      }
      const at = now();
      const w: Watch = {
        id: crypto.randomUUID(),
        sessionKey,
        source: normalizedSource,
        label: describeCollaborationSource(normalizedSource),
        intervalMs: intervalSec * 1000,
        idleOffMs: idleOffMin * 60 * 1000,
        since: at,
        workspaceDir: params.workspaceDir,
        read,
        baseline: first,
        latest: first,
        latestChangedAt: at,
        pendingHuman: false,
        lastHumanChangeAt: at,
        wakes: [],
        chain: Promise.resolve(),
        stopped: false,
        wakeInFlight: false,
      };
      w.pollTimer = setInterval(() => void check(w, "poll"), w.intervalMs);
      w.pollTimer.unref?.();
      watches.set(key, w);
      log.info(
        `collaboration on: sessionKey=${sessionKey} source=${w.label} intervalSec=${intervalSec} idleOffMin=${idleOffMin}`,
      );
      statusChanged(sessionKey);
      return {
        on: true,
        source: w.source,
        since: w.since,
        intervalSec,
        idleOffMin,
        wakesLastHour: 0,
      };
    },

    off(sessionKey: string): boolean {
      const w = watches.get(normalizeKey(sessionKey));
      if (!w) {
        return false;
      }
      stopWatch(w, "off");
      return true;
    },

    status(sessionKey: string): CollaborationStatus {
      const w = watches.get(normalizeKey(sessionKey));
      return w
        ? { on: true, source: w.source, since: w.since }
        : { on: false, source: null, since: null };
    },

    info(sessionKey: string): CollaborationWatchInfo & { lastError?: string } {
      const w = watches.get(normalizeKey(sessionKey));
      if (!w) {
        return { on: false, source: null, since: null };
      }
      const at = now();
      return {
        on: true,
        source: w.source,
        since: w.since,
        intervalSec: w.intervalMs / 1000,
        idleOffMin: w.idleOffMs / 60_000,
        wakesLastHour: w.wakes.filter((t) => at - t < HOUR_MS).length,
        ...(w.lastError ? { lastError: w.lastError } : {}),
      };
    },

    /** Mark a run of `sessionKey` as in progress (the run that calls `collaborate`). */
    noteRunStarted(sessionKey: string, runId: string) {
      const key = normalizeKey(sessionKey);
      const set = activeRuns.get(key) ?? new Set<string>();
      set.add(runId);
      activeRuns.set(key, set);
    },

    stopAll() {
      for (const w of Array.from(watches.values())) {
        stopWatch(w, "shutdown");
      }
    },

    /** Tests: wait for pending reads of a session. */
    async idle(sessionKey: string) {
      await watches.get(normalizeKey(sessionKey))?.chain;
    },

    size: () => watches.size,
  };
}

export type CollaborationManager = ReturnType<typeof createCollaborationManager>;

// ---------- defaults (gateway process) ----------

async function defaultRunAgent(wake: CollaborationWake): Promise<void> {
  const { agentCommandFromIngress } = await import("../commands/agent.js");
  await agentCommandFromIngress(
    {
      message: wake.text,
      sessionKey: wake.sessionKey,
      // The watched source can hold third-party content (web pages): no owner-only tools.
      senderIsOwner: false,
      deliver: true,
      bestEffortDeliver: true,
      inputProvenance: { kind: "internal_system", sourceTool: "collaborate" },
      runId: wake.runId,
    },
    {
      log: () => {},
      error: (...args: unknown[]) =>
        log.warn(`collaboration wake: ${args.map(String).join(" ").slice(0, 200)}`),
      exit: (code: number) => {
        throw new Error(`collaboration wake run exited with code ${code}`);
      },
    },
  );
}

async function defaultNotify(sessionKey: string, text: string): Promise<void> {
  const [{ loadSessionEntry }, { resolveSessionDeliveryTarget }, { buildOutboundSessionContext }] =
    await Promise.all([
      import("../gateway/session-utils.js"),
      import("../infra/outbound/targets.js"),
      import("../infra/outbound/session-context.js"),
    ]);
  const { cfg, entry } = loadSessionEntry(sessionKey);
  const target = resolveSessionDeliveryTarget({ entry, requestedChannel: "last" });
  if (!target.channel || !target.to) {
    return;
  }
  const { deliverOutboundPayloads } = await import("../infra/outbound/deliver-runtime.js");
  await deliverOutboundPayloads({
    cfg,
    channel: target.channel,
    to: target.to,
    accountId: target.accountId,
    threadId: target.threadId,
    payloads: [{ text }],
    session: buildOutboundSessionContext({ cfg, sessionKey }),
  });
}

let active: CollaborationManager | null = null;
const statusListeners = new Set<(sessionKey: string) => void>();

/** The process-wide manager (created on first use). */
export function getCollaborationManager(): CollaborationManager {
  active ??= createCollaborationManager();
  return active;
}

/** Tell status listeners (the desktop link) that a session's collaboration status changed. */
export function emitCollaborationStatusChange(sessionKey: string) {
  for (const listener of statusListeners) {
    try {
      listener(sessionKey);
    } catch {
      /* a listener never affects the watcher */
    }
  }
}

/** Status for the desktop link without creating a manager. */
export function readCollaborationStatus(sessionKey: string): CollaborationStatus {
  return active ? active.status(sessionKey) : { on: false, source: null, since: null };
}

export function onCollaborationStatusChange(listener: (sessionKey: string) => void): () => void {
  statusListeners.add(listener);
  return () => statusListeners.delete(listener);
}

/** Gateway shutdown: stop every watch (no manager is created when none exists). */
export function stopCollaborationWatches() {
  active?.stopAll();
}

/** Tests: replace or reset the process-wide manager. */
export function setCollaborationManagerForTest(manager: CollaborationManager | null) {
  active?.stopAll();
  active = manager;
}
