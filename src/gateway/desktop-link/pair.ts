import { resolveAgentWorkspaceDir } from "../../agents/agent-scope.js";
import { loadConfig, type OpenClawConfig } from "../../config/config.js";
import { isDesktopLinkEnabled } from "../../config/desktop-link.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { sendMessageSignal } from "../../signal/send.js";
import { resolveAssistantIdentity } from "../assistant-identity.js";
import { getActiveDesktopLinkServer, getDesktopLinkOffReason } from "./runtime.js";
import { canonicalDesktopSignalId, parseDesktopSessionTarget } from "./scope.js";
import { createDesktopLinkStore, type DesktopLinkStore } from "./store.js";
import { formatDesktopLinkUrl } from "./tls.js";
import { readSenderTrust } from "./trust-graph.js";

/**
 * docs/design/desktop-link.md §2: the one pairing function behind `/pair` (Signal DM) and the
 * `desktop_pair` tool. No model judgement: each refusal is one plain line with its fix.
 */

export const DESKTOP_PAIR_FILE_NAME = "freeclaw-pair.json";
export const DESKTOP_PAIR_CONTENT_TYPE = "application/vnd.freeclaw-pair+json";
export const DESKTOP_PAIR_MESSAGE_BODY = "FreeClaw Desktop pairing";
/** §2: pairing needs trust 3 or higher in the trust graph. */
export const DESKTOP_PAIR_MIN_TRUST = 3;

export const DESKTOP_PAIR_LINES = {
  notDm: "Pairing works in a direct chat with me.",
  linkOff: (reason: string) => `The desktop link is off on this gateway (${reason}).`,
  lowTrust: (trust: number) =>
    `Pairing needs trust 3 or higher in my trust graph; you are at ${trust}.`,
  alreadyPaired: "This desktop is already paired.",
  sendFailed: "The pairing message could not be sent; try again in a minute.",
  sent: "Pairing sent.",
} as const;

export type DesktopPairBlock = {
  v: 1;
  agent: string;
  url: string;
  fp: string;
  token: string;
  exp: number;
  forDevice?: number;
};

export type DesktopPairRequest = {
  /** The inbound channel (`signal` for a Signal message). */
  channel: string | null | undefined;
  /** True for a group chat (or any non-direct chat). */
  isGroup: boolean;
  sessionKey?: string | null;
  /** Trusted inbound sender id (never from model or tool args). */
  senderId?: string | null;
  /** The Signal device the request came from (1 = primary phone). */
  signalDeviceId?: number;
  accountId?: string | null;
  agentId?: string | null;
};

/** The listener the pairing message points at. */
export type DesktopPairEndpoint = { host: string; port: number; fingerprintSha256: string };

export type DesktopPairDeps = {
  /** Read at the moment of the request; defaults to the gateway's current config. */
  getConfig?: () => OpenClawConfig;
  /** The running listener; defaults to this process's desktop link server. */
  getEndpoint?: () => DesktopPairEndpoint | null;
  /** Why there is no listener, when there is none. */
  offReason?: () => string | null;
  store?: DesktopLinkStore;
  sendSignal?: typeof sendMessageSignal;
};

export type DesktopPairResult = {
  status: "sent" | "refused" | "already-paired" | "send-failed";
  /** The one line for the human (the only thing the model or the chat ever sees). */
  line: string;
};

/**
 * The agent's clean display name: the identity name with any parenthesised note stripped
 * ("Test Claw (given by X, date)" -> "Test Claw"). Falls back to the name as given.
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

/** §2 step 1: a Signal direct chat with a known sender. */
export function isSignalDirectRequest(req: DesktopPairRequest): boolean {
  if ((req.channel ?? "").trim().toLowerCase() !== "signal" || req.isGroup) {
    return false;
  }
  if (parseDesktopSessionTarget(req.sessionKey)?.kind === "group") {
    return false;
  }
  return Boolean((req.senderId ?? "").trim());
}

function defaultEndpoint(): DesktopPairEndpoint | null {
  const server = getActiveDesktopLinkServer();
  return server
    ? { host: server.host, port: server.port, fingerprintSha256: server.fingerprintSha256 }
    : null;
}

const refused = (line: string): DesktopPairResult => ({ status: "refused", line });

export async function runDesktopPairing(
  req: DesktopPairRequest,
  deps: DesktopPairDeps = {},
): Promise<DesktopPairResult> {
  // 1. Not a Signal DM.
  if (!isSignalDirectRequest(req)) {
    return refused(DESKTOP_PAIR_LINES.notDm);
  }
  // The config and the trust graph are read now, never from a turn-start snapshot.
  const cfg = (deps.getConfig ?? loadConfig)();
  // 2. Link off or no listener.
  if (!isDesktopLinkEnabled(cfg.gateway?.desktopLink)) {
    return refused(DESKTOP_PAIR_LINES.linkOff("gateway.desktopLink.enabled is false"));
  }
  const endpoint = (deps.getEndpoint ?? defaultEndpoint)();
  if (!endpoint) {
    const reason = (deps.offReason ?? getDesktopLinkOffReason)() ?? "no listener is running";
    return refused(DESKTOP_PAIR_LINES.linkOff(reason));
  }
  // 3. Trust below 3. A sender without a uuid or a missing profile counts as trust 0.
  const signalId = canonicalDesktopSignalId(req.senderId);
  const senderUuid = signalId?.startsWith("uuid:") ? signalId.slice("uuid:".length) : null;
  const agentId = req.agentId?.trim() || resolveAgentIdFromSessionKey(req.sessionKey ?? "");
  const trust = await readSenderTrust({
    workspaceDir: resolveAgentWorkspaceDir(cfg, agentId),
    senderUuid,
  });
  if (!signalId || !senderUuid || trust < DESKTOP_PAIR_MIN_TRUST) {
    return refused(DESKTOP_PAIR_LINES.lowTrust(senderUuid ? trust : 0));
  }
  // 4. The asking Signal device already has a paired, unrevoked desktop.
  const store = deps.store ?? createDesktopLinkStore();
  const sourceDevice = req.signalDeviceId;
  const forDevice =
    typeof sourceDevice === "number" && Number.isSafeInteger(sourceDevice) && sourceDevice > 1
      ? sourceDevice
      : undefined;
  if (
    forDevice !== undefined &&
    (await store.listDevices()).some(
      (device) => device.signalId === signalId && device.signalDeviceId === forDevice,
    )
  ) {
    return { status: "already-paired", line: DESKTOP_PAIR_LINES.alreadyPaired };
  }
  // 5. A one-time token, sent straight to this DM through the Signal channel, never the model.
  const { token, expiresAtMs } = await store.createPairToken(signalId);
  const block: DesktopPairBlock = {
    v: 1,
    agent: cleanDesktopAgentName(resolveAssistantIdentity({ cfg, agentId }).name),
    url: formatDesktopLinkUrl({ bind: endpoint.host, port: endpoint.port }),
    fp: endpoint.fingerprintSha256,
    token,
    exp: Math.floor(expiresAtMs / 1000),
    ...(forDevice !== undefined ? { forDevice } : {}),
  };
  try {
    await (deps.sendSignal ?? sendMessageSignal)(signalId, DESKTOP_PAIR_MESSAGE_BODY, {
      cfg,
      accountId: req.accountId ?? undefined,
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
    return { status: "send-failed", line: DESKTOP_PAIR_LINES.sendFailed };
  }
  return { status: "sent", line: DESKTOP_PAIR_LINES.sent };
}
