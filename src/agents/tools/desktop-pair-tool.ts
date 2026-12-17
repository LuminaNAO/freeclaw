import { Type } from "@sinclair/typebox";
import type { OpenClawConfig } from "../../config/config.js";
import { isDesktopLinkEnabled } from "../../config/desktop-link.js";
import {
  type DesktopPairDeps,
  isSignalDirectRequest,
  runDesktopPairing,
} from "../../gateway/desktop-link/pair.js";
import type { AnyAgentTool } from "./common.js";

/** docs/design/desktop-link.md §2: "pair my desktop" in plain words in a Signal DM. */
export const DESKTOP_PAIR_TOOL_NAME = "desktop_pair";

const DesktopPairToolSchema = Type.Object({});

export type DesktopPairToolOptions = {
  config?: OpenClawConfig;
  agentSessionKey?: string;
  agentChannel?: string;
  agentAccountId?: string;
  agentGroupId?: string | null;
  /** Trusted sender id from the inbound context (never from tool args). */
  requesterSenderId?: string | null;
  requesterSignalDeviceId?: number;
  /** Injectable for tests (config read, listener, store, Signal send). */
  deps?: DesktopPairDeps;
};

function requestFrom(opts: DesktopPairToolOptions) {
  return {
    channel: opts.agentChannel,
    isGroup: Boolean(opts.agentGroupId),
    sessionKey: opts.agentSessionKey,
    senderId: opts.requesterSenderId,
    signalDeviceId: opts.requesterSignalDeviceId,
    accountId: opts.agentAccountId,
  };
}

/**
 * §2: offered in every Signal DM session while the link is on. `execute` runs the full pairing
 * function, which re-reads the config and re-checks every rule at the moment of the request.
 */
export function shouldOfferDesktopPairTool(opts: DesktopPairToolOptions): boolean {
  return (
    isDesktopLinkEnabled(opts.config?.gateway?.desktopLink) &&
    isSignalDirectRequest(requestFrom(opts))
  );
}

export function createDesktopPairTool(opts: DesktopPairToolOptions): AnyAgentTool {
  return {
    label: "Desktop pair",
    name: DESKTOP_PAIR_TOOL_NAME,
    description:
      'Pair the sender\'s FreeClaw Desktop app. Call it (no arguments) when the person asks in plain words to pair their desktop. The tool sends the pairing message to this chat itself and returns one short line: pass that line on. When it says "Pairing sent.", tell the person in one short sentence that their desktop is pairing.',
    parameters: DesktopPairToolSchema,
    execute: async () => {
      const result = await runDesktopPairing(requestFrom(opts), opts.deps);
      // §2: the model-facing result is only the line; never the token or the block.
      return {
        content: [{ type: "text", text: result.line }],
        details: { status: result.status, line: result.line },
      };
    },
  };
}
