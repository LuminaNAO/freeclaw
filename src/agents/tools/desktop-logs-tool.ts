import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { Type } from "@sinclair/typebox";
import type { OpenClawConfig } from "../../config/config.js";
import { resolveDesktopLinkConfig } from "../../config/desktop-link.js";
import {
  DesktopLogsError,
  checkDesktopLogsQuery,
  type DesktopLogsQuery,
  type DesktopLogsResult,
} from "../../gateway/desktop-link/logs.js";
import { getActiveDesktopLinkServer } from "../../gateway/desktop-link/runtime.js";
import { parseDesktopSessionTarget } from "../../gateway/desktop-link/scope.js";
import { getMediaDir } from "../../media/store.js";
import type { AnyAgentTool } from "./common.js";
import { jsonResult, ToolInputError } from "./common.js";
import { DESKTOP_CANVAS_NOT_CONNECTED } from "./desktop-canvas-tool.js";

/**
 * docs/design/desktop-link.md §13: pull the FreeClaw Desktop client log of this chat's device
 * over the link and save it to the media directory. Offered where `desktop_canvas` is.
 */
export const DESKTOP_LOGS_TOOL_NAME = "desktop_logs";
const MEDIA_SUBDIR = "desktop-logs";

const DesktopLogsToolSchema = Type.Object({
  since: Type.Optional(
    Type.String({
      description: "Only lines at or after this time (ISO-8601, e.g. 2026-12-10T09:00:00Z).",
    }),
  ),
  until: Type.Optional(Type.String({ description: "Only lines before this time (ISO-8601)." })),
  tail: Type.Optional(Type.Integer({ minimum: 1, description: "Only the last N lines." })),
  session: Type.Optional(
    Type.String({ description: "Only lines about this session key (default: all chats)." }),
  ),
  level: Type.Optional(
    Type.Union(
      [Type.Literal("debug"), Type.Literal("info"), Type.Literal("warn"), Type.Literal("error")],
      { description: "Minimum level." },
    ),
  ),
});

export type DesktopLogsFetcher = (params: {
  sessionKey: string;
  query: DesktopLogsQuery;
}) => Promise<DesktopLogsResult & { deviceId: string }>;

export type DesktopLogsToolOptions = {
  config?: OpenClawConfig;
  agentSessionKey?: string;
  /** Injectable for tests. */
  fetchLogs?: DesktopLogsFetcher;
  mediaDir?: string;
};

function notConnected() {
  return jsonResult({
    status: "refused",
    reason: "no-desktop",
    message: DESKTOP_CANVAS_NOT_CONNECTED,
  });
}

/** Offered only when the link is enabled and this is a Signal DM or group session (as §6). */
export function shouldOfferDesktopLogsTool(opts: DesktopLogsToolOptions): boolean {
  if (!resolveDesktopLinkConfig(opts.config?.gateway?.desktopLink)) {
    return false;
  }
  return parseDesktopSessionTarget(opts.agentSessionKey) !== null;
}

/** Lines in the reassembled log (a last line without a newline counts too). */
function countLines(data: Buffer): number {
  if (data.byteLength === 0) {
    return 0;
  }
  let n = 0;
  for (const byte of data) {
    if (byte === 0x0a) {
      n += 1;
    }
  }
  return data[data.byteLength - 1] === 0x0a ? n : n + 1;
}

function readQuery(args: Record<string, unknown>): DesktopLogsQuery {
  const query: DesktopLogsQuery = {};
  for (const key of ["since", "until", "session", "level"] as const) {
    const value = args[key];
    if (value === undefined || value === null) {
      continue;
    }
    if (typeof value !== "string") {
      throw new ToolInputError(`${key} must be text`);
    }
    query[key] = value.trim();
  }
  if (args.tail !== undefined && args.tail !== null) {
    query.tail = typeof args.tail === "number" ? args.tail : Number.NaN;
  }
  const problem = checkDesktopLogsQuery(query);
  if (problem) {
    throw new ToolInputError(problem);
  }
  return query;
}

export function createDesktopLogsTool(opts: DesktopLogsToolOptions): AnyAgentTool {
  const fetchLogs: DesktopLogsFetcher =
    opts.fetchLogs ??
    (async (params) => {
      const server = getActiveDesktopLinkServer();
      if (!server) {
        throw new DesktopLogsError("disconnected", DESKTOP_CANVAS_NOT_CONNECTED);
      }
      return await server.fetchLogs(params);
    });

  return {
    label: "Desktop logs",
    name: DESKTOP_LOGS_TOOL_NAME,
    description:
      "Pull the FreeClaw Desktop client log from the desktop connected for this chat (no human step) and save it as a file in your media directory. Optional filters: since/until (ISO-8601), tail (last N lines), session (one chat) and level (minimum). Returns the saved path, size, line count and the app's meta (its log path, version, posture). Read the saved file to diagnose slow starts, reconnects or lost sends. Works only when a FreeClaw Desktop is connected for this chat; a log over 50 MiB is refused (narrow the window).",
    parameters: DesktopLogsToolSchema,
    execute: async (_toolCallId, args) => {
      if (!resolveDesktopLinkConfig(opts.config?.gateway?.desktopLink)) {
        return notConnected();
      }
      const sessionKey = (opts.agentSessionKey ?? "").trim().toLowerCase();
      if (!parseDesktopSessionTarget(sessionKey)) {
        return notConnected();
      }
      const query = readQuery((args ?? {}) as Record<string, unknown>);
      let pulled: DesktopLogsResult & { deviceId: string };
      try {
        pulled = await fetchLogs({ sessionKey, query });
      } catch (err) {
        if (err instanceof DesktopLogsError) {
          if (err.code === "disconnected") {
            return jsonResult({ status: "refused", reason: "no-desktop", message: err.message });
          }
          return jsonResult({ status: "error", reason: err.code, message: err.message });
        }
        throw err;
      }
      const dir = path.join(opts.mediaDir ?? getMediaDir(), MEDIA_SUBDIR);
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const file = path.join(
        dir,
        `freeclaw-desktop-${stamp}-${crypto.randomUUID().slice(0, 8)}.ndjson`,
      );
      await fs.writeFile(file, pulled.data, { mode: 0o600, flag: "wx" });
      return jsonResult({
        status: "ok",
        path: file,
        size: pulled.data.byteLength,
        lines: countLines(pulled.data),
        chunks: pulled.chunks,
        device: pulled.deviceId.slice(0, 12),
        meta: pulled.meta,
      });
    },
  };
}
