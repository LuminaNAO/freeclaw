import type { OpenClawConfig } from "../../config/config.js";
import { resolveDefaultSignalAccountId } from "../../signal/accounts.js";
import { resolveSignalInboundRoute } from "../../signal/inbound-route.js";
import { loadSessionEntry } from "../session-utils.js";
import type { DesktopScopeEntry, DesktopStatus } from "./protocol.js";
import type { DesktopSharedGroup } from "./rosters.js";
import {
  isDesktopSessionAllowed,
  parseDesktopSessionTarget,
  type GroupRosterLookup,
} from "./scope.js";

/**
 * docs/design/desktop-link.md §10: every chat in a human's scope, announced in `subscribed.scope`
 * whether or not its session exists yet: their DM with this agent, and every Signal group whose
 * roster holds both them and the agent's own account.
 */

/** The DM session key the gateway would use for `signalId` (Signal inbound routing). */
export function resolveDesktopDmSessionKey(cfg: OpenClawConfig, signalId: string): string {
  return resolveSignalInboundRoute({
    cfg,
    accountId: resolveDefaultSignalAccountId(cfg),
    isGroup: false,
    senderPeerId: signalId,
  }).sessionKey.toLowerCase();
}

/** The group session key the gateway would use for a group (Signal inbound routing). */
export function resolveDesktopGroupSessionKey(
  cfg: OpenClawConfig,
  group: DesktopSharedGroup,
): string {
  return resolveSignalInboundRoute({
    cfg,
    accountId: group.accountId ?? resolveDefaultSignalAccountId(cfg),
    isGroup: true,
    groupId: group.groupId,
    senderPeerId: "",
  }).sessionKey.toLowerCase();
}

/** Default existence check: the session has an entry in its agent's session store. */
export function desktopSessionExists(sessionKey: string): boolean {
  try {
    return loadSessionEntry(sessionKey).entry !== undefined;
  } catch {
    return false;
  }
}

export function buildDesktopScope(params: {
  cfg: OpenClawConfig;
  signalId: string;
  /** Groups shared by the human and the agent's account; null when no fresh roster (no groups). */
  sharedGroups: readonly DesktopSharedGroup[] | null;
  rosters: GroupRosterLookup;
  sessionExists: (sessionKey: string) => boolean;
  readStatus: (sessionKey: string) => DesktopStatus;
}): DesktopScopeEntry[] {
  const entries: DesktopScopeEntry[] = [];
  const seen = new Set<string>();
  const allowed = (sessionKey: string) =>
    !seen.has(sessionKey) &&
    parseDesktopSessionTarget(sessionKey) !== null &&
    isDesktopSessionAllowed({
      signalId: params.signalId,
      sessionKey,
      rosters: params.rosters,
    });
  const withStatus = (entry: DesktopScopeEntry): DesktopScopeEntry => {
    seen.add(entry.sessionKey);
    if (params.sessionExists(entry.sessionKey)) {
      // Same body as the `status` event (§4).
      entry.status = params.readStatus(entry.sessionKey);
    }
    return entry;
  };

  const dmKey = resolveDesktopDmSessionKey(params.cfg, params.signalId);
  if (allowed(dmKey)) {
    entries.push(withStatus({ sessionKey: dmKey, kind: "dm" }));
  }
  for (const group of params.sharedGroups ?? []) {
    const sessionKey = resolveDesktopGroupSessionKey(params.cfg, group);
    if (allowed(sessionKey)) {
      entries.push(withStatus({ sessionKey, kind: "group", groupId: group.groupId }));
    }
  }
  return entries;
}

/** What a roster change is compared on: the chats in scope, not their status. */
export function desktopScopeFingerprint(scope: readonly DesktopScopeEntry[]): string {
  return scope
    .map((entry) => `${entry.kind}\u0000${entry.sessionKey}`)
    .toSorted()
    .join("\n");
}
