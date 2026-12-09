import { Type } from "@sinclair/typebox";
import {
  COLLABORATION_DEFAULT_IDLE_OFF_MIN,
  COLLABORATION_DEFAULT_INTERVAL_SEC,
  getCollaborationManager,
  type CollaborationManager,
} from "../../collaboration/manager.js";
import { CollaborationSourceError } from "../../collaboration/sources.js";
import type { AnyAgentTool } from "./common.js";
import { jsonResult, ToolInputError } from "./common.js";

/** docs/design/collaboration-mode.md §1: the `collaborate` tool (any channel). */
export const COLLABORATE_TOOL_NAME = "collaborate";

export const COLLABORATE_TOOL_DESCRIPTION =
  "Collaboration mode: keep seeing the person's changes to a shared thing while you work on it together. " +
  'Turn it on by yourself (action "on") when the person is clearly working with you on a shared thing: ' +
  'a desk page, a spreadsheet, a document or a file. Source { kind: "desk", desk? } watches your agent desk ' +
  '(the desk name, default desk when omitted); { kind: "file", path } watches a file in your workspace. ' +
  "The gateway then checks the source every intervalSec seconds without you and wakes you with " +
  "`[collaboration] <source> changed:` and a diff when the person changed it; your own edits do not wake you. " +
  'Turn it off (action "off") when the work is done; it also goes off by itself after idleOffMin minutes ' +
  'without a change. The person may also say "collaboration mode on/off". One watch per chat; "on" again ' +
  'replaces it. action "status" shows the current watch.';

const CollaborateToolSchema = Type.Object({
  action: Type.Union([Type.Literal("on"), Type.Literal("off"), Type.Literal("status")]),
  source: Type.Optional(
    Type.Object(
      {
        kind: Type.Union([Type.Literal("desk"), Type.Literal("file")]),
        desk: Type.Optional(
          Type.String({ description: "Desk name (desk source); default desk when omitted." }),
        ),
        path: Type.Optional(
          Type.String({ description: "A file in your workspace (file source)." }),
        ),
      },
      {
        description:
          'What to watch: { kind: "desk", desk? } or { kind: "file", path }. Needed for "on".',
      },
    ),
  ),
  intervalSec: Type.Optional(
    Type.Number({
      description: `Seconds between checks, 2..60 (default ${COLLABORATION_DEFAULT_INTERVAL_SEC}).`,
    }),
  ),
  idleOffMin: Type.Optional(
    Type.Number({
      description: `Minutes without a change before it goes off by itself (default ${COLLABORATION_DEFAULT_IDLE_OFF_MIN}).`,
    }),
  ),
});

export type CollaborateToolOptions = {
  agentSessionKey?: string;
  runId?: string;
  /** The workspace a file source must be in (the sandbox root when sandboxed). */
  workspaceDir?: string;
  /** Injectable for tests. */
  manager?: CollaborationManager;
};

export function createCollaborateTool(opts: CollaborateToolOptions): AnyAgentTool {
  return {
    label: "Collaborate",
    name: COLLABORATE_TOOL_NAME,
    description: COLLABORATE_TOOL_DESCRIPTION,
    parameters: CollaborateToolSchema,
    execute: async (_toolCallId, args) => {
      const params = (args ?? {}) as Record<string, unknown>;
      const sessionKey = opts.agentSessionKey?.trim();
      if (!sessionKey) {
        return jsonResult({
          status: "refused",
          reason: "no-session",
          message: "collaboration mode needs a chat session",
        });
      }
      const manager = opts.manager ?? getCollaborationManager();
      const action = params.action;
      if (action === "status") {
        return jsonResult({ status: "ok", action, ...manager.info(sessionKey) });
      }
      if (action === "off") {
        const was = manager.off(sessionKey);
        return jsonResult({ status: "ok", action, on: false, wasOn: was });
      }
      if (action !== "on") {
        throw new ToolInputError('action must be "on", "off" or "status"');
      }
      if (params.source === undefined) {
        throw new ToolInputError(
          '"on" needs a source: { kind: "desk", desk? } or { kind: "file", path }',
        );
      }
      try {
        const info = await manager.on({
          sessionKey,
          source: params.source,
          intervalSec: params.intervalSec,
          idleOffMin: params.idleOffMin,
          workspaceDir: opts.workspaceDir,
          runId: opts.runId,
        });
        return jsonResult({ status: "ok", action, ...info });
      } catch (err) {
        if (err instanceof CollaborationSourceError) {
          return jsonResult({ status: "refused", reason: "source", message: err.message });
        }
        throw err;
      }
    },
  };
}
