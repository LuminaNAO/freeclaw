import { parseAgentSessionKey } from "../../sessions/session-key-utils.js";
import { formatSignalAllowEntryForMatch } from "../../signal/identity.js";

/**
 * docs/design/desktop-link.md §3: a device belongs to one Signal id and may see only
 *  - that person's DM session with the agent (`agent:<id>:signal:direct:<their id>`), and
 *  - Signal group sessions whose roster includes them.
 * Everything else (other DMs, main, cron, isolated, sub-agents, ACP, swarms, threads) is out.
 */

/** Canonical Signal id: `uuid:<lowercase uuid>` or E.164. Null for anything else. */
export function canonicalDesktopSignalId(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed || trimmed === "*") {
    return null;
  }
  const canonical = formatSignalAllowEntryForMatch(trimmed);
  if (!canonical || canonical === "*") {
    return null;
  }
  if (canonical.startsWith("uuid:")) {
    return canonical.length > "uuid:".length ? canonical : null;
  }
  return /^\+\d{3,}$/.test(canonical) ? canonical : null;
}

export type DesktopSessionTarget =
  | { kind: "direct"; agentId: string; peerId: string }
  | { kind: "group"; agentId: string; groupId: string };

/**
 * Classify a session key as a Signal DM or Signal group session; null for every other key.
 * Strict: only `agent:<id>:signal[:<account>]:direct:<peer>` and
 * `agent:<id>:signal:group:<groupId>`; sub-keys (threads, `:run:`) never match.
 */
export function parseDesktopSessionTarget(
  sessionKey: string | null | undefined,
): DesktopSessionTarget | null {
  const parsed = parseAgentSessionKey(sessionKey);
  if (!parsed) {
    return null;
  }
  const rest = parsed.rest.toLowerCase();
  // dmScope per-channel-peer (`signal:direct:<peer>`) or per-account-channel-peer
  // (`signal:<account>:direct:<peer>`). Any other DM scope has no per-person DM session.
  const direct =
    /^signal:(?:(?!group:|channel:|direct:)[a-z0-9_-]+:)?direct:((?:uuid:[0-9a-f-]+)|(?:\+\d{3,}))$/.exec(
      rest,
    );
  if (direct) {
    return { kind: "direct", agentId: parsed.agentId, peerId: direct[1] };
  }
  const group = /^signal:group:([^:]+)$/.exec(rest);
  if (group) {
    return { kind: "group", agentId: parsed.agentId, groupId: group[1] };
  }
  return null;
}

export type GroupRosterLookup = {
  /**
   * Lowercased Signal group ids whose roster includes `signalId`, or null when no fresh roster
   * is available (fail closed: no group is visible then).
   */
  groupsFor: (signalId: string) => ReadonlySet<string> | null;
};

/** §3: may a device owned by `signalId` see `sessionKey`? */
export function isDesktopSessionAllowed(params: {
  signalId: string;
  sessionKey: string | null | undefined;
  rosters: GroupRosterLookup;
}): boolean {
  const target = parseDesktopSessionTarget(params.sessionKey);
  if (!target) {
    return false;
  }
  if (target.kind === "direct") {
    return target.peerId === params.signalId;
  }
  const groups = params.rosters.groupsFor(params.signalId);
  return groups !== null && groups.has(target.groupId);
}
