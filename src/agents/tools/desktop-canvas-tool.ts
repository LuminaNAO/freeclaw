import crypto from "node:crypto";
import path from "node:path";
import { Type } from "@sinclair/typebox";
import type { OpenClawConfig } from "../../config/config.js";
import { resolveDesktopLinkConfig } from "../../config/desktop-link.js";
import {
  DESKTOP_CANVAS_MAX_FILE_BYTES,
  DESKTOP_CANVAS_MAX_INLINE_BYTES,
  DESKTOP_CANVAS_MAX_MARKDOWN_BYTES,
  desktopCanvasKindForMime,
  parseDesktopCsv,
  validateDesktopCanvasTable,
  type DesktopCanvasItem,
} from "../../gateway/desktop-link/canvas.js";
import { getActiveDesktopLinkServer } from "../../gateway/desktop-link/runtime.js";
import { parseDesktopSessionTarget } from "../../gateway/desktop-link/scope.js";
import type { PublishCanvasParams } from "../../gateway/desktop-link/server.js";
import { readFileWithinRoot, SafeOpenError } from "../../infra/fs-safe.js";
import { isPathInside } from "../../infra/path-guards.js";
import { detectMime } from "../../media/mime.js";
import { getMediaDir } from "../../media/store.js";
import type { AnyAgentTool } from "./common.js";
import { jsonResult, ToolInputError } from "./common.js";

/** docs/design/desktop-link.md §6: show a file, markdown or a table on FreeClaw Desktop. */
export const DESKTOP_CANVAS_TOOL_NAME = "desktop_canvas";
export const DESKTOP_CANVAS_NOT_CONNECTED = "no FreeClaw Desktop is connected for this chat";

const DesktopCanvasToolSchema = Type.Object({
  action: Type.Union([Type.Literal("show"), Type.Literal("clear")]),
  title: Type.Optional(Type.String({ description: "Heading shown above the item." })),
  path: Type.Optional(Type.String({ description: "A file in your workspace or media directory." })),
  markdown: Type.Optional(Type.String({ description: "Markdown text, up to 200 kB." })),
  table: Type.Optional(
    Type.Object(
      {
        columns: Type.Array(Type.String()),
        rows: Type.Array(Type.Array(Type.Any())),
      },
      { description: "{ columns: [...], rows: [[...]] }, up to 5,000 rows." },
    ),
  ),
});

type Publisher = (params: PublishCanvasParams) => Promise<{ devices: number }>;

export type DesktopCanvasToolOptions = {
  config?: OpenClawConfig;
  agentSessionKey?: string;
  /** The agent's workspace (unsandboxed sessions). */
  workspaceDir?: string;
  /**
   * The sandbox workspace of a sandboxed session. When set it is the only root: the host media
   * directory is never readable (the sandbox's media is its staged copy, `<root>/media`).
   */
  sandboxRoot?: string;
  /** Injectable for tests. */
  mediaDir?: string;
  publish?: Publisher;
  hasAudience?: (sessionKey: string) => boolean | Promise<boolean>;
};

function notConnected() {
  return jsonResult({
    status: "refused",
    reason: "no-desktop",
    message: DESKTOP_CANVAS_NOT_CONNECTED,
  });
}

function refuse(reason: string, message: string) {
  return jsonResult({ status: "refused", reason, message });
}

/** Offered only when the link is enabled and this is a Signal DM or group session. */
export function shouldOfferDesktopCanvasTool(opts: DesktopCanvasToolOptions): boolean {
  if (!resolveDesktopLinkConfig(opts.config?.gateway?.desktopLink)) {
    return false;
  }
  return parseDesktopSessionTarget(opts.agentSessionKey) !== null;
}

/**
 * Resolve `raw` to a file inside the workspace or the media directory and read it (max 50 MB).
 * Relative paths are taken from the workspace. Symlinks, hard links and `..` escapes are refused
 * (the read is confined by the real path of the opened file).
 */
export async function readConfinedCanvasFile(params: {
  raw: string;
  roots: string[];
  maxBytes: number;
}): Promise<{ buffer: Buffer; realPath: string }> {
  const raw = params.raw.trim();
  if (!raw || raw.includes("\0")) {
    throw new ToolInputError("path is empty");
  }
  if (raw.startsWith("~")) {
    throw new ToolInputError("path must be in your workspace or media directory");
  }
  const roots = params.roots.filter(Boolean).map((r) => path.resolve(r));
  const candidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(roots[0] ?? "/", raw);
  for (const root of roots) {
    if (candidate !== root && !isPathInside(root, candidate)) {
      continue;
    }
    try {
      const read = await readFileWithinRoot({
        rootDir: root,
        relativePath: path.relative(root, candidate),
        rejectHardlinks: true,
        maxBytes: params.maxBytes,
      });
      return { buffer: read.buffer, realPath: read.realPath };
    } catch (err) {
      if (err instanceof SafeOpenError) {
        if (err.code === "too-large") {
          throw new ToolInputError(`file is larger than ${params.maxBytes} bytes`);
        }
        if (err.code === "not-found") {
          throw new ToolInputError("file not found");
        }
        throw new ToolInputError(
          "path must be a regular file in your workspace or media directory",
        );
      }
      throw err;
    }
  }
  throw new ToolInputError("path must be in your workspace or media directory");
}

async function buildFileItem(
  raw: string,
  title: string | undefined,
  roots: string[],
): Promise<{ item: Omit<DesktopCanvasItem, "sha256" | "size">; blob: Buffer }> {
  const { buffer, realPath } = await readConfinedCanvasFile({
    raw,
    roots,
    maxBytes: DESKTOP_CANVAS_MAX_FILE_BYTES,
  });
  const name = path.basename(realPath);
  const mime = (await detectMime({ buffer, filePath: realPath })) ?? "application/octet-stream";
  const kind = desktopCanvasKindForMime(mime);
  const item: Omit<DesktopCanvasItem, "sha256" | "size"> = {
    id: crypto.randomUUID(),
    kind,
    title: title ?? name,
    name,
    mime,
  };
  if (buffer.byteLength <= DESKTOP_CANVAS_MAX_INLINE_BYTES) {
    if (kind === "text" || kind === "markdown") {
      item.text = buffer.toString("utf8");
    } else if (kind === "table") {
      const table = parseDesktopCsv(buffer.toString("utf8"));
      if (table) {
        item.table = table;
      }
    }
  }
  return { item, blob: buffer };
}

export function createDesktopCanvasTool(opts: DesktopCanvasToolOptions): AnyAgentTool {
  const publish: Publisher =
    opts.publish ??
    (async (params) => {
      const server = getActiveDesktopLinkServer();
      return server ? await server.publishCanvas(params) : { devices: 0 };
    });
  const hasAudience =
    opts.hasAudience ??
    (async (sessionKey: string) => {
      const server = getActiveDesktopLinkServer();
      if (!server) {
        return false;
      }
      // Every chat in a connected device's scope, including a group the roster cache does
      // not list yet (its session started after the device connected).
      return (await server.audienceFor(sessionKey)).length > 0;
    });

  return {
    label: "Desktop canvas",
    name: DESKTOP_CANVAS_TOOL_NAME,
    description:
      'Show something on the person\'s FreeClaw Desktop canvas next to this chat. action "show" with exactly one of: `path` (a file in your workspace or media directory, max 50 MB; images, PDFs, text, markdown and CSV render, anything else is offered as a file), `markdown` (up to 200 kB) or `table` ({ columns, rows }, up to 5,000 rows). action "clear" empties the canvas. Works only when a FreeClaw Desktop is connected for this chat.',
    parameters: DesktopCanvasToolSchema,
    execute: async (_toolCallId, args) => {
      const params = (args ?? {}) as Record<string, unknown>;
      if (!resolveDesktopLinkConfig(opts.config?.gateway?.desktopLink)) {
        return notConnected();
      }
      const sessionKey = (opts.agentSessionKey ?? "").trim().toLowerCase();
      if (!parseDesktopSessionTarget(sessionKey)) {
        return notConnected();
      }
      // Checked before any file is read: without a connected desktop the tool does nothing.
      if (!(await hasAudience(sessionKey))) {
        return notConnected();
      }
      const action = params.action;
      if (action === "clear") {
        const { devices } = await publish({ sessionKey, op: "clear" });
        return devices > 0
          ? jsonResult({ status: "ok", action: "clear", devices })
          : notConnected();
      }
      if (action !== "show") {
        throw new ToolInputError('action must be "show" or "clear"');
      }
      const title =
        typeof params.title === "string" && params.title.trim()
          ? params.title.trim().slice(0, 200)
          : undefined;
      const sources = ["path", "markdown", "table"].filter((k) => params[k] !== undefined);
      if (sources.length !== 1) {
        throw new ToolInputError("show needs exactly one of path, markdown or table");
      }
      let item: Omit<DesktopCanvasItem, "sha256" | "size">;
      let blob: Buffer;
      if (typeof params.path === "string") {
        const roots = opts.sandboxRoot
          ? [opts.sandboxRoot]
          : [opts.workspaceDir ?? "", opts.mediaDir ?? getMediaDir()];
        ({ item, blob } = await buildFileItem(params.path, title, roots));
      } else if (params.markdown !== undefined) {
        if (typeof params.markdown !== "string") {
          throw new ToolInputError("markdown must be text");
        }
        blob = Buffer.from(params.markdown, "utf8");
        if (blob.byteLength > DESKTOP_CANVAS_MAX_MARKDOWN_BYTES) {
          return refuse("too-large", "markdown is limited to 200 kB");
        }
        item = {
          id: crypto.randomUUID(),
          kind: "markdown",
          title: title ?? "Markdown",
          name: "canvas.md",
          mime: "text/markdown",
          text: params.markdown,
        };
      } else {
        const checked = validateDesktopCanvasTable(params.table);
        if (!checked.ok) {
          return refuse("invalid-table", checked.reason);
        }
        blob = Buffer.from(JSON.stringify(checked.table), "utf8");
        item = {
          id: crypto.randomUUID(),
          kind: "table",
          title: title ?? "Table",
          name: "canvas-table.json",
          mime: "application/json",
          table: checked.table,
        };
      }
      const { devices } = await publish({ sessionKey, op: "show", item, blob });
      if (devices === 0) {
        return notConnected();
      }
      return jsonResult({
        status: "ok",
        action: "show",
        id: item.id,
        kind: item.kind,
        title: item.title,
        devices,
      });
    },
  };
}
