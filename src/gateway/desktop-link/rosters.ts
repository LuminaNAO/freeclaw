import type { OpenClawConfig } from "../../config/config.js";
import { listEnabledSignalAccounts } from "../../signal/accounts.js";
import { signalRpcRequest } from "../../signal/client.js";
import { canonicalDesktopSignalId, type GroupRosterLookup } from "./scope.js";

/** docs/design/desktop-link.md §3: group rosters from signal-cli `listGroups`, cached 5 minutes. */
export const DESKTOP_ROSTER_CACHE_MS = 5 * 60 * 1000;

type RawMember = { uuid?: unknown; number?: unknown } | string | null | undefined;
type RawGroup = { id?: unknown; isMember?: unknown; members?: unknown };

function memberIds(member: RawMember): string[] {
  if (typeof member === "string") {
    const trimmed = member.trim().toLowerCase();
    return trimmed ? [trimmed.startsWith("+") ? trimmed : `uuid:${trimmed}`] : [];
  }
  if (!member || typeof member !== "object") {
    return [];
  }
  const ids: string[] = [];
  if (typeof member.uuid === "string" && member.uuid.trim()) {
    ids.push(`uuid:${member.uuid.trim().toLowerCase()}`);
  }
  if (typeof member.number === "string" && member.number.trim()) {
    ids.push(member.number.trim());
  }
  return ids;
}

/**
 * One `listGroups` result. The default source tags each list with the Signal account that listed
 * it and that account's own ids (`uuid:<uuid>` / E.164), so §10 can tell which groups the agent
 * itself is in. A bare array (account unknown) is accepted too.
 */
export type DesktopRosterList =
  | unknown[]
  | { accountId?: string | null; selfIds?: readonly string[]; groups: unknown };

/** §10: a group whose roster contains both a person and the agent's own Signal account. */
export type DesktopSharedGroup = {
  /** The group id exactly as signal-cli lists it. */
  groupId: string;
  /** The Signal account (config account id) that listed it; null when unknown. */
  accountId: string | null;
};

type RosterData = {
  /** signalId -> lowercased group ids (§3). */
  index: Map<string, Set<string>>;
  /** signalId -> groups shared with the agent's own account (§10), in listing order. */
  shared: Map<string, DesktopSharedGroup[]>;
  /** Every listed group the account is a member of (lowercased ids). */
  known: Set<string>;
};

function splitList(list: unknown): {
  accountId: string | null;
  selfIds: Set<string>;
  groups: RawGroup[];
} | null {
  if (Array.isArray(list)) {
    return { accountId: null, selfIds: new Set(), groups: list as RawGroup[] };
  }
  if (!list || typeof list !== "object") {
    return null;
  }
  const tagged = list as {
    accountId?: unknown;
    selfIds?: unknown;
    groups?: unknown;
  };
  if (!Array.isArray(tagged.groups)) {
    return null;
  }
  const selfIds = new Set<string>();
  if (Array.isArray(tagged.selfIds)) {
    for (const id of tagged.selfIds) {
      if (typeof id === "string" && id.trim()) {
        selfIds.add(id.trim().toLowerCase());
      }
    }
  }
  return {
    accountId:
      typeof tagged.accountId === "string" && tagged.accountId.trim()
        ? tagged.accountId.trim()
        : null,
    selfIds,
    groups: tagged.groups as RawGroup[],
  };
}

function buildRosterData(groupLists: unknown[]): RosterData {
  const index = new Map<string, Set<string>>();
  const shared = new Map<string, DesktopSharedGroup[]>();
  const known = new Set<string>();
  const sharedSeen = new Map<string, Set<string>>();
  for (const raw of groupLists) {
    const list = splitList(raw);
    if (!list) {
      continue;
    }
    for (const group of list.groups) {
      if (!group || typeof group.id !== "string" || !group.id.trim() || group.isMember === false) {
        continue;
      }
      const rawId = group.id.trim();
      const groupId = rawId.toLowerCase();
      known.add(groupId);
      const members = Array.isArray(group.members) ? (group.members as RawMember[]) : [];
      const ids = new Set<string>();
      for (const member of members) {
        for (const id of memberIds(member)) {
          ids.add(id);
        }
      }
      // §10: the agent's own account is in the group when signal-cli says so (`isMember`) or
      // the roster lists one of that account's own ids. Unknown means no.
      const agentIn =
        group.isMember === true || [...list.selfIds].some((selfId) => ids.has(selfId));
      for (const id of ids) {
        const set = index.get(id) ?? new Set<string>();
        set.add(groupId);
        index.set(id, set);
        if (!agentIn) {
          continue;
        }
        const seen = sharedSeen.get(id) ?? new Set<string>();
        if (seen.has(groupId)) {
          continue;
        }
        seen.add(groupId);
        sharedSeen.set(id, seen);
        const entries = shared.get(id) ?? [];
        entries.push({ groupId: rawId, accountId: list.accountId });
        shared.set(id, entries);
      }
    }
  }
  return { index, shared, known };
}

/** signalId -> lowercased group ids. Groups the account is no longer a member of are skipped. */
export function buildRosterIndex(groupLists: unknown[]): Map<string, Set<string>> {
  return buildRosterData(groupLists).index;
}

export type DesktopRosterCache = GroupRosterLookup & {
  /** Refresh now (deduplicated). Resolves when the attempt is done; never throws. */
  refresh: () => Promise<void>;
  /** Refresh only when the data is older than half the window (or missing). */
  refreshIfStale: () => Promise<void>;
  /** Age of the cached data in ms, or null when there is none. */
  ageMs: () => number | null;
  /**
   * §10: groups whose roster contains `signalId` and the agent's own account, or null when no
   * fresh roster is available (fail closed, like `groupsFor`).
   */
  sharedGroupsFor: (signalId: string) => readonly DesktopSharedGroup[] | null;
  /**
   * Whether a fresh roster lists this group at all. False for a group created or joined after
   * the last load, and for every group while the roster is stale: a refresh can only help then.
   */
  knowsGroup: (groupId: string) => boolean;
};

/**
 * Fail closed: when the cached data is older than the window (or was never loaded), no group is
 * visible. A member removed from a group therefore stops seeing it within the window.
 */
export function createDesktopRosterCache(params: {
  listGroups: () => Promise<unknown[]>;
  now?: () => number;
  windowMs?: number;
  log?: (message: string) => void;
  /** Called after every successful load (§10 roster-change resend). */
  onRefresh?: () => void;
}): DesktopRosterCache {
  const now = params.now ?? (() => Date.now());
  const windowMs = params.windowMs ?? DESKTOP_ROSTER_CACHE_MS;
  let data: RosterData | null = null;
  let loadedAtMs = 0;
  let inflight: Promise<void> | null = null;

  const refresh = async () => {
    if (inflight) {
      return await inflight;
    }
    const startedAt = now();
    inflight = (async () => {
      try {
        const lists = await params.listGroups();
        data = buildRosterData(lists);
        loadedAtMs = startedAt;
        try {
          params.onRefresh?.();
        } catch (err) {
          params.log?.(`desktop link: roster listener failed: ${String(err)}`);
        }
      } catch (err) {
        params.log?.(`desktop link: listGroups failed: ${String(err)}`);
      } finally {
        inflight = null;
      }
    })();
    return await inflight;
  };

  return {
    groupsFor(signalId: string) {
      if (!data || now() - loadedAtMs >= windowMs) {
        return null;
      }
      return data.index.get(signalId) ?? new Set<string>();
    },
    sharedGroupsFor(signalId: string) {
      if (!data || now() - loadedAtMs >= windowMs) {
        return null;
      }
      return data.shared.get(signalId) ?? [];
    },
    knowsGroup(groupId: string) {
      if (!data || now() - loadedAtMs >= windowMs) {
        return false;
      }
      return data.known.has(groupId.trim().toLowerCase());
    },
    refresh,
    async refreshIfStale() {
      if (!data || now() - loadedAtMs >= windowMs / 2) {
        await refresh();
      }
    },
    ageMs: () => (data ? now() - loadedAtMs : null),
  };
}

/** The account's own Signal ids from config (`uuid:<uuid>`, E.164), canonical form. */
export function signalAccountSelfIds(config: { account?: string; accountUuid?: string }): string[] {
  const ids: string[] = [];
  for (const raw of [config.accountUuid, config.account]) {
    const id = canonicalDesktopSignalId(raw);
    if (id && !ids.includes(id)) {
      ids.push(id);
    }
  }
  return ids;
}

/** Default source: `listGroups` on every enabled Signal account, tagged with the account. */
export function createSignalListGroups(getConfig: () => OpenClawConfig) {
  return async (): Promise<unknown[]> => {
    const accounts = listEnabledSignalAccounts(getConfig());
    const lists: DesktopRosterList[] = [];
    for (const account of accounts) {
      const result = await signalRpcRequest(
        "listGroups",
        account.config.account ? { account: account.config.account } : {},
        { baseUrl: account.baseUrl, timeoutMs: 15_000 },
      );
      lists.push({
        accountId: account.accountId,
        selfIds: signalAccountSelfIds(account.config),
        groups: result,
      });
    }
    return lists;
  };
}
