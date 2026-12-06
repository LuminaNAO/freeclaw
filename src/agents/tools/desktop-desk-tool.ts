import { Type } from "@sinclair/typebox";
import type { OpenClawConfig } from "../../config/config.js";
import { resolveDesktopLinkConfig } from "../../config/desktop-link.js";
import { checkDeskUrl, normalizeDeskReason } from "../../gateway/desktop-link/desk.js";
import { getActiveDesktopLinkServer } from "../../gateway/desktop-link/runtime.js";
import { parseDesktopSessionTarget } from "../../gateway/desktop-link/scope.js";
import type { PublishDeskParams } from "../../gateway/desktop-link/server.js";
import type { AnyAgentTool } from "./common.js";
import { jsonResult, ToolInputError } from "./common.js";
import { DESKTOP_CANVAS_NOT_CONNECTED } from "./desktop-canvas-tool.js";

/** docs/design/desktop-link.md §7: show the agentdesk web viewer on FreeClaw Desktop. */
export const DESKTOP_DESK_TOOL_NAME = "desktop_desk";

const DesktopDeskToolSchema = Type.Object({
  action: Type.Union([Type.Literal("show"), Type.Literal("close")]),
  url: Type.Optional(
    Type.String({ description: "The web viewer link `agentdesk open` printed (show)." }),
  ),
  reason: Type.Optional(
    Type.String({ description: "Why the human is needed, e.g. 'log in to the supplier portal'." }),
  ),
});

type Publisher = (params: PublishDeskParams) => Promise<{ devices: number }>;

export type DesktopDeskToolOptions = {
  config?: OpenClawConfig;
  agentSessionKey?: string;
  /** Injectable for tests. */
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

/** Offered only when the link is enabled and this is a Signal DM or group session (as §6). */
export function shouldOfferDesktopDeskTool(opts: DesktopDeskToolOptions): boolean {
  if (!resolveDesktopLinkConfig(opts.config?.gateway?.desktopLink)) {
    return false;
  }
  return parseDesktopSessionTarget(opts.agentSessionKey) !== null;
}

export function createDesktopDeskTool(opts: DesktopDeskToolOptions): AnyAgentTool {
  const publish: Publisher =
    opts.publish ??
    (async (params) => {
      const server = getActiveDesktopLinkServer();
      return server ? await server.publishDesk(params) : { devices: 0 };
    });
  const hasAudience =
    opts.hasAudience ??
    (async (sessionKey: string) => {
      const server = getActiveDesktopLinkServer();
      if (!server) {
        return false;
      }
      // Group scope comes from the roster cache: refresh it when stale before counting.
      await server.rosters.refreshIfStale();
      return server.hub.audienceDevices(sessionKey).length > 0;
    });

  return {
    label: "Desktop desk",
    name: DESKTOP_DESK_TOOL_NAME,
    description:
      'Show your agent desk on the person\'s FreeClaw Desktop next to this chat. After `agentdesk open`, call action "show" with the printed web viewer link as `url` and a short `reason`; after `agentdesk close`, call action "close". The link must be the agentdesk web viewer on this gateway (its desktop link address and an agentdesk web port); anything else is refused. Works only when a FreeClaw Desktop is connected for this chat.',
    parameters: DesktopDeskToolSchema,
    execute: async (_toolCallId, args) => {
      const params = (args ?? {}) as Record<string, unknown>;
      const resolved = resolveDesktopLinkConfig(opts.config?.gateway?.desktopLink);
      if (!resolved) {
        return notConnected();
      }
      const sessionKey = (opts.agentSessionKey ?? "").trim().toLowerCase();
      if (!parseDesktopSessionTarget(sessionKey) || !(await hasAudience(sessionKey))) {
        return notConnected();
      }
      const action = params.action;
      if (action !== "show" && action !== "close") {
        throw new ToolInputError('action must be "show" or "close"');
      }
      const reason = normalizeDeskReason(params.reason);
      let url: string | null = null;
      // A close may name the desk it closes; when it does, the same rules apply.
      if (action === "show" || (typeof params.url === "string" && params.url.trim())) {
        const checked = checkDeskUrl(params.url, resolved);
        if (!checked.ok) {
          return jsonResult({ status: "refused", reason: "url", message: checked.reason });
        }
        url = checked.url;
      }
      const op = action === "show" ? "open" : "close";
      const { devices } = await publish({ sessionKey, op, url, reason });
      if (devices === 0) {
        return notConnected();
      }
      return jsonResult({ status: "ok", action, url, devices });
    },
  };
}
