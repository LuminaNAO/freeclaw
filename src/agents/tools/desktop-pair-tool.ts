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
import { sendMessageSignal } from "../../signal/send.js";
import type { AnyAgentTool } from "./common.js";
import { jsonResult } from "./common.js";

/** docs/design/desktop-link.md §2 and §2.1: pairing by Signal DM. */
export const DESKTOP_PAIR_TOOL_NAME = "desktop_pair";
/** §2.1: the pairing message the tool sends itself (never through the model's reply). */
export const DESKTOP_PAIR_FILE_NAME = "freeclaw-pair.json";
export const DESKTOP_PAIR_CONTENT_TYPE = "application/vnd.freeclaw-pair+json";
export const DESKTOP_PAIR_MESSAGE_BODY = "FreeClaw Desktop pairing";
export const DESKTOP_PAIR_MODEL_INSTRUCTION =
  "Tell the person, in one short sentence, that their desktop is pairing; do not repeat any code.";

const DesktopPairToolSchema = Type.Object({});

export type DesktopPairBlock = {
  v: 1;
  agent: string;
  url: string;
  fp: string;
  token: string;
  exp: number;
  forDevice?: number;
};

export type DesktopPairToolOptions = {
  config?: OpenClawConfig;
  agentSessionKey?: string;
  agentChannel?: string;
  agentAccountId?: string;
  agentGroupId?: string | null;
  /** Trusted sender id from the inbound context (never from tool args). */
  requesterSenderId?: string | null;
  requesterSignalDeviceId?: number;
  /** Injectable for tests. */
  store?: DesktopLinkStore;
  loadTls?: typeof loadDesktopLinkTls;
  sendSignal?: typeof sendMessageSignal;
};

/**
 * §2.1: the agent's clean display name, the configured name with any parenthesised note
 * stripped ("Test Claw (given by X, date)" -> "Test Claw"). Falls back to the name as given
 * when nothing is left.
 */
export function cleanDesktopAgentName(name: string): string {
  let cleaned = name;
  // Innermost first, so nested notes go too; an unclosed "(" drops the rest of the name.
  for (let prev = ""; prev !== cleaned; ) {
    prev = cleaned;
    cleaned = cleaned.replace(/\([^()]*\)/g, " ");
  }
  cleaned = cleaned.replace(/\(.*$/s, " ").replace(/\)/g, " ").replace(/\s+/g, " ").trim();
  return cleaned || name.trim();
}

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
      "Pair the sender's FreeClaw Desktop app. Call it when the person asks in plain words to pair their FreeClaw Desktop. Signal DM only. The tool sends the pairing message to this DM itself; afterwards tell the person in one short sentence that their desktop is pairing, and never repeat any code.",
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
      const store = opts.store ?? createDesktopLinkStore();
      const sourceDevice = opts.requesterSignalDeviceId;
      const forDevice =
        typeof sourceDevice === "number" && Number.isSafeInteger(sourceDevice) && sourceDevice > 1
          ? sourceDevice
          : undefined;
      if (
        forDevice !== undefined &&
        (await store.listDevices()).some(
          (device) =>
            device.signalId === parsedSender.signalId && device.signalDeviceId === forDevice,
        )
      ) {
        return jsonResult({
          status: "already-paired",
          sent: false,
          forDevice,
          instruction:
            "This desktop is already paired. Tell the person that this desktop is already paired.",
        });
      }
      let fingerprint: string;
      try {
        fingerprint = (await (opts.loadTls ?? loadDesktopLinkTls)(resolved)).fingerprintSha256;
      } catch {
        return refuse("tls-unavailable", "The desktop link TLS certificate could not be read.");
      }
      const { token, expiresAtMs } = await store.createPairToken(parsedSender.signalId);
      const agent = cleanDesktopAgentName(
        resolveAssistantIdentity({ cfg, agentId: target.agentId }).name,
      );
      const exp = Math.floor(expiresAtMs / 1000);
      const block: DesktopPairBlock = {
        v: 1,
        agent,
        url: formatDesktopLinkUrl(resolved),
        fp: fingerprint,
        token,
        exp,
        ...(forDevice !== undefined ? { forDevice } : {}),
      };
      // §2.1: the block goes straight to the requesting DM (same account, same recipient) as an
      // attachment. The model never sees the token or the block.
      try {
        await (opts.sendSignal ?? sendMessageSignal)(target.peerId, DESKTOP_PAIR_MESSAGE_BODY, {
          cfg,
          accountId: account.accountId,
          textMode: "plain",
          attachmentData: {
            fileName: DESKTOP_PAIR_FILE_NAME,
            contentType: DESKTOP_PAIR_CONTENT_TYPE,
            data: Buffer.from(JSON.stringify(block), "utf8"),
          },
        });
      } catch {
        // A token that may have left the box is never left claimable.
        await store.burnPairToken(token).catch(() => undefined);
        return jsonResult({
          sent: false,
          error: "The pairing message could not be sent. Ask the person to try again shortly.",
        });
      }
      return jsonResult({
        sent: true,
        pairing: forDevice !== undefined ? "device" : "untargeted",
        ...(forDevice !== undefined ? { forDevice } : {}),
        agent,
        expiresAt: new Date(exp * 1000).toISOString(),
        instruction: DESKTOP_PAIR_MODEL_INSTRUCTION,
      });
    },
  };
}
