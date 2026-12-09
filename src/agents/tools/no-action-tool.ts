import { Type } from "@sinclair/typebox";
import type { AnyAgentTool } from "./common.js";
import { jsonResult } from "./common.js";

/**
 * docs/design/collaboration-mode.md §1: `no_action` (any channel, always available).
 * "Nothing needs doing right now." Ends the turn with no message and no delivery, through the same
 * run-end path as `no_reply` (no-reply-tool §4), but offered in every run.
 */
export const NO_ACTION_TOOL_NAME = "no_action";
export const NO_ACTION_TOOL_DESCRIPTION =
  "Nothing needs doing right now. Ends this turn with no message and no delivery. Call it alone, when an " +
  "update (for example a collaboration change) needs no response from you.";

const NoActionToolSchema = Type.Object({});

export function createNoActionTool(opts: { onNoAction: () => void }): AnyAgentTool {
  return {
    label: "No action",
    name: NO_ACTION_TOOL_NAME,
    description: NO_ACTION_TOOL_DESCRIPTION,
    parameters: NoActionToolSchema,
    execute: async () => {
      opts.onNoAction();
      return jsonResult({ status: "no_action" });
    },
  };
}
