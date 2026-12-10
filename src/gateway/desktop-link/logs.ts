import crypto from "node:crypto";
import type { DesktopLogsFetchMessage } from "./protocol.js";

/**
 * docs/design/desktop-link.md §13 (gateway half): the agent pulls the app's client log.
 * Wire (shared with the app, fixed): gateway -> app `logs.fetch`; app -> gateway one or more
 * `logs.chunk` { id, seq (from 0), last, data } (the final one carries `meta`) or one
 * `logs.error` { id, message }. Unknown fields are ignored.
 *
 * One pull at a time per device, a bounded total, an inactivity timeout, and byte-identical
 * reassembly. Nothing here ever logs chunk data or an error text from the app.
 */

export const DESKTOP_LOGS_MAX_CHUNK_BYTES = 256 * 1024;
export const DESKTOP_LOGS_MAX_TOTAL_BYTES = 50 * 1024 * 1024;
export const DESKTOP_LOGS_TIMEOUT_MS = 60_000;
/** A chunk frame may carry escaped data: allow headroom over the 256 KiB of data. */
export const DESKTOP_LOGS_MAX_FRAME_BYTES = 2 * 1024 * 1024;
const LEVELS = new Set(["debug", "trace", "info", "warn", "warning", "error"]);
const MAX_TAIL = 10_000_000;
const MAX_ERROR_CHARS = 500;

export type DesktopLogsMeta = {
  path: string | null;
  size: number | null;
  lines: number | null;
  version: string | null;
  posture: string | null;
};

export type DesktopLogsResult = {
  id: string;
  data: Buffer;
  chunks: number;
  meta: DesktopLogsMeta;
};

export type DesktopLogsQuery = {
  since?: string;
  until?: string;
  tail?: number;
  session?: string;
  level?: string;
};

export class DesktopLogsError extends Error {
  constructor(
    readonly code:
      | "busy"
      | "invalid"
      | "too-large"
      | "timeout"
      | "disconnected"
      | "protocol"
      | "app-error",
    message: string,
  ) {
    super(message);
    this.name = "DesktopLogsError";
  }
}

/** Validate the optional filters before anything is sent (the app re-checks them). */
export function checkDesktopLogsQuery(query: DesktopLogsQuery): string | null {
  for (const key of ["since", "until"] as const) {
    const value = query[key];
    if (value === undefined) {
      continue;
    }
    if (typeof value !== "string" || !value.trim() || Number.isNaN(Date.parse(value))) {
      return `${key} must be an ISO-8601 time`;
    }
  }
  if (
    query.tail !== undefined &&
    (!Number.isInteger(query.tail) || query.tail < 1 || query.tail > MAX_TAIL)
  ) {
    return "tail must be a whole number of lines (1 or more)";
  }
  if (
    query.level !== undefined &&
    (typeof query.level !== "string" || !LEVELS.has(query.level.trim().toLowerCase()))
  ) {
    return "level must be debug, info, warn or error";
  }
  if (
    query.session !== undefined &&
    (typeof query.session !== "string" || !query.session.trim() || query.session.length > 512)
  ) {
    return "session must be a session key";
  }
  return null;
}

function str(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseMeta(raw: unknown): DesktopLogsMeta {
  const m =
    raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  return {
    path: str(m.path),
    size: num(m.size),
    lines: num(m.lines),
    version: str(m.version) ?? (typeof m.version === "number" ? String(m.version) : null),
    posture: str(m.posture),
  };
}

type Pull = {
  id: string;
  deviceId: string;
  owner: object;
  parts: Buffer[];
  total: number;
  nextSeq: number;
  timer: ReturnType<typeof setTimeout> | null;
  resolve: (value: DesktopLogsResult) => void;
  reject: (err: DesktopLogsError) => void;
};

export function createDesktopLogPulls(
  opts: {
    timeoutMs?: number;
    maxTotalBytes?: number;
    maxChunkBytes?: number;
    log?: (line: string) => void;
  } = {},
) {
  const timeoutMs = opts.timeoutMs ?? DESKTOP_LOGS_TIMEOUT_MS;
  const maxTotal = opts.maxTotalBytes ?? DESKTOP_LOGS_MAX_TOTAL_BYTES;
  const maxChunk = opts.maxChunkBytes ?? DESKTOP_LOGS_MAX_CHUNK_BYTES;
  const byDevice = new Map<string, Pull>();
  const byId = new Map<string, Pull>();

  const finish = (pull: Pull) => {
    if (pull.timer) {
      clearTimeout(pull.timer);
      pull.timer = null;
    }
    if (byDevice.get(pull.deviceId) === pull) {
      byDevice.delete(pull.deviceId);
    }
    byId.delete(pull.id);
    pull.parts = [];
  };
  const fail = (pull: Pull, err: DesktopLogsError) => {
    finish(pull);
    opts.log?.(
      `desktop link: logs.fetch failed id=${pull.id} device=${pull.deviceId.slice(0, 12)} reason=${err.code}`,
    );
    pull.reject(err);
  };
  const arm = (pull: Pull) => {
    if (pull.timer) {
      clearTimeout(pull.timer);
    }
    pull.timer = setTimeout(() => {
      pull.timer = null;
      fail(pull, new DesktopLogsError("timeout", "the desktop did not send its log in time"));
    }, timeoutMs);
    pull.timer.unref?.();
  };

  return {
    /** Whether a pull is running for the device. */
    busy: (deviceId: string) => byDevice.has(deviceId),
    /**
     * Send `logs.fetch` through `send` and resolve with the reassembled log. `owner` is the
     * connection: chunks from any other connection are ignored.
     */
    start(params: {
      deviceId: string;
      owner: object;
      send: (msg: DesktopLogsFetchMessage) => void;
      query: DesktopLogsQuery;
    }): Promise<DesktopLogsResult> {
      if (byDevice.has(params.deviceId)) {
        return Promise.reject(
          new DesktopLogsError("busy", "a log pull from this desktop is already running"),
        );
      }
      const problem = checkDesktopLogsQuery(params.query);
      if (problem) {
        return Promise.reject(new DesktopLogsError("invalid", problem));
      }
      const id = crypto.randomUUID();
      return new Promise<DesktopLogsResult>((resolve, reject) => {
        const pull: Pull = {
          id,
          deviceId: params.deviceId,
          owner: params.owner,
          parts: [],
          total: 0,
          nextSeq: 0,
          timer: null,
          resolve,
          reject,
        };
        byDevice.set(params.deviceId, pull);
        byId.set(id, pull);
        arm(pull);
        const q = params.query;
        const msg: DesktopLogsFetchMessage = {
          type: "logs.fetch",
          id,
          ...(q.since !== undefined ? { since: q.since } : {}),
          ...(q.until !== undefined ? { until: q.until } : {}),
          ...(q.tail !== undefined ? { tail: q.tail } : {}),
          ...(q.session !== undefined ? { session: q.session.trim() } : {}),
          ...(q.level !== undefined ? { level: q.level.trim().toLowerCase() } : {}),
        };
        opts.log?.(`desktop link: logs.fetch sent id=${id} device=${params.deviceId.slice(0, 12)}`);
        try {
          params.send(msg);
        } catch {
          fail(pull, new DesktopLogsError("disconnected", "the desktop is not connected"));
        }
      });
    },
    /** An app -> gateway `logs.chunk`. Returns false when it belongs to no running pull. */
    chunk(owner: object, msg: Record<string, unknown>): boolean {
      const pull = typeof msg.id === "string" ? byId.get(msg.id) : undefined;
      if (!pull || pull.owner !== owner) {
        return false;
      }
      if (msg.seq !== pull.nextSeq) {
        fail(
          pull,
          new DesktopLogsError("protocol", `log chunk out of order (expected ${pull.nextSeq})`),
        );
        return true;
      }
      if (typeof msg.data !== "string" || typeof msg.last !== "boolean") {
        fail(pull, new DesktopLogsError("protocol", "log chunk without data"));
        return true;
      }
      const part = Buffer.from(msg.data, "utf8");
      if (part.byteLength > maxChunk) {
        fail(pull, new DesktopLogsError("protocol", "log chunk larger than 256 KiB"));
        return true;
      }
      if (pull.total + part.byteLength > maxTotal) {
        fail(
          pull,
          new DesktopLogsError(
            "too-large",
            `the log is larger than ${Math.round(maxTotal / (1024 * 1024))} MiB; ask for a window (since/until), a tail or a level`,
          ),
        );
        return true;
      }
      pull.parts.push(part);
      pull.total += part.byteLength;
      pull.nextSeq += 1;
      if (!msg.last) {
        arm(pull);
        return true;
      }
      const data = Buffer.concat(pull.parts, pull.total);
      const chunks = pull.nextSeq;
      finish(pull);
      opts.log?.(
        `desktop link: logs.fetch done id=${pull.id} device=${pull.deviceId.slice(0, 12)} bytes=${data.byteLength} chunks=${chunks}`,
      );
      pull.resolve({ id: pull.id, data, chunks, meta: parseMeta(msg.meta) });
      return true;
    },
    /** An app -> gateway `logs.error`. Its text goes to the caller only, never the log. */
    error(owner: object, msg: Record<string, unknown>): boolean {
      const pull = typeof msg.id === "string" ? byId.get(msg.id) : undefined;
      if (!pull || pull.owner !== owner) {
        return false;
      }
      const text =
        typeof msg.message === "string" && msg.message.trim()
          ? msg.message.trim().slice(0, MAX_ERROR_CHARS)
          : "the desktop could not read its log";
      fail(pull, new DesktopLogsError("app-error", text));
      return true;
    },
    /** The connection closed: its pull fails at once. */
    drop(owner: object) {
      for (const pull of Array.from(byId.values())) {
        if (pull.owner === owner) {
          fail(
            pull,
            new DesktopLogsError("disconnected", "the desktop disconnected during the pull"),
          );
        }
      }
    },
    closeAll() {
      for (const pull of Array.from(byId.values())) {
        fail(pull, new DesktopLogsError("disconnected", "the desktop link closed"));
      }
    },
  };
}

export type DesktopLogPulls = ReturnType<typeof createDesktopLogPulls>;
