import { Type } from "@sinclair/typebox";
import type { OpenClawConfig } from "../../config/config.js";
import { resolveDesktopLinkConfig } from "../../config/desktop-link.js";
import { resolveAssistantIdentity } from "../../gateway/assistant-identity.js";
import {
  canonicalDesktopSignalId,
  parseDesktopSessionTarget,
} from "../../gateway/desktop-link/scope.js";
import { createDesktopLinkStore, type DesktopLinkStore } from "../../gateway/desktop-link/store.js";
import { formatDesktopLinkUrl, loadDesktopLinkTls } from "../../gateway/desktop-link/tls.js";
import { resolveSignalAccount } from "../../signal/accounts.js";
import { isSignalSenderAllowed, resolveSignalSender } from "../../signal/identity.js";
import type { AnyAgentTool } from "./common.js";
import { jsonResult } from "./common.js";

/** docs/design/desktop-link.md §2: pairing by Signal DM. */
export const DESKTOP_PAIR_TOOL_NAME = "desktop_pair";
export const DESKTOP_PAIR_FENCE_TAG = "freeclaw-pair";

const DesktopPairToolSchema = Type.Object({});

export type DesktopPairBlock = {
  v: 1;
  agent: string;
  url: string;
  fp: string;
  token: string;
  exp: number;
};

export type DesktopPairToolOptions = {
  config?: OpenClawConfig;
  agentSessionKey?: string;
  agentChannel?: string;
  agentAccountId?: string;
  agentGroupId?: string | null;
  /** Trusted sender id from the inbound context (never from tool args). */
  requesterSenderId?: string | null;
  /** Injectable for tests. */
  store?: DesktopLinkStore;
  loadTls?: typeof loadDesktopLinkTls;
};

function refuse(reason: string, message: string) {
  return jsonResult({ status: "refused", reason, message });
}

/**
 * §2: whether the tool is offered at all. Only an enabled link and a Signal DM run; `execute`
 * re-checks every rule so a stale or forced offer cannot bypass them.
 */
export function shouldOfferDesktopPairTool(opts: DesktopPairToolOptions): boolean {
  if (!resolveDesktopLinkConfig(opts.config?.gateway?.desktopLink)) {
    return false;
  }
  if ((opts.agentChannel ?? "").trim().toLowerCase() !== "signal") {
    return false;
  }
  if (opts.agentGroupId) {
    return false;
  }
  return parseDesktopSessionTarget(opts.agentSessionKey)?.kind === "direct";
}

function senderFromId(senderId: string) {
  const canonical = canonicalDesktopSignalId(senderId);
  if (!canonical) {
    return null;
  }
  return canonical.startsWith("uuid:")
    ? { signalId: canonical, sender: resolveSignalSender({ sourceUuid: canonical.slice(5) }) }
    : { signalId: canonical, sender: resolveSignalSender({ sourceNumber: canonical }) };
}

export function createDesktopPairTool(opts: DesktopPairToolOptions): AnyAgentTool {
  return {
    label: "Desktop pair",
    name: DESKTOP_PAIR_TOOL_NAME,
    description:
      "Pair the sender's FreeClaw Desktop app. Call it when the person asks in plain words to pair their FreeClaw Desktop. Signal DM only. Send the returned `block` back in this DM exactly as one fenced code block tagged `freeclaw-pair` (the `reply` field is ready to send). The token is single use and expires in 10 minutes.",
    parameters: DesktopPairToolSchema,
    execute: async () => {
      const cfg = opts.config;
      const resolved = resolveDesktopLinkConfig(cfg?.gateway?.desktopLink);
      if (!cfg || !resolved) {
        return refuse("disabled", "The desktop link is not enabled on this gateway.");
      }
      if ((opts.agentChannel ?? "").trim().toLowerCase() !== "signal") {
        return refuse("not-signal-dm", "Desktop pairing works in a Signal DM only.");
      }
      const target = parseDesktopSessionTarget(opts.agentSessionKey);
      if (opts.agentGroupId || !target || target.kind !== "direct") {
        return refuse(
          "not-signal-dm",
          "Desktop pairing works in a Signal DM only, not in a group.",
        );
      }
      const parsedSender = senderFromId(opts.requesterSenderId ?? "");
      if (!parsedSender?.sender || parsedSender.signalId !== target.peerId) {
        return refuse("unknown-sender", "The sender of this DM could not be identified.");
      }
      const account = resolveSignalAccount({ cfg, accountId: opts.agentAccountId });
      // Pairing needs an explicit allowFrom entry for the sender; a wildcard is not enough.
      const allowFrom = (account.config.allowFrom ?? [])
        .map((entry) => String(entry).trim())
        .filter((entry) => entry && entry !== "*");
      if (
        !isSignalSenderAllowed(parsedSender.sender, allowFrom, { accountId: account.accountId })
      ) {
        return refuse("not-allowed", "This sender is not in the Signal allowFrom list.");
      }
      let fingerprint: string;
      try {
        fingerprint = (await (opts.loadTls ?? loadDesktopLinkTls)(resolved)).fingerprintSha256;
      } catch {
        return refuse("tls-unavailable", "The desktop link TLS certificate could not be read.");
      }
      const store = opts.store ?? createDesktopLinkStore();
      const { token, expiresAtMs } = await store.createPairToken(parsedSender.signalId);
      const agent = resolveAssistantIdentity({ cfg, agentId: target.agentId }).name;
      const block: DesktopPairBlock = {
        v: 1,
        agent,
        url: formatDesktopLinkUrl(resolved),
        fp: fingerprint,
        token,
        exp: Math.floor(expiresAtMs / 1000),
      };
      const reply = `\`\`\`${DESKTOP_PAIR_FENCE_TAG}\n${JSON.stringify(block)}\n\`\`\``;
      return jsonResult({ status: "ok", block, reply });
    },
  };
}
