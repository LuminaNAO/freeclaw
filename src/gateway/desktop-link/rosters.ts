import type { OpenClawConfig } from "../../config/config.js";
import { listEnabledSignalAccounts } from "../../signal/accounts.js";
import { signalRpcRequest } from "../../signal/client.js";
import type { GroupRosterLookup } from "./scope.js";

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

/** signalId -> lowercased group ids. Groups the account is no longer a member of are skipped. */
export function buildRosterIndex(groupLists: unknown[]): Map<string, Set<string>> {
  const index = new Map<string, Set<string>>();
  for (const list of groupLists) {
    if (!Array.isArray(list)) {
      continue;
    }
    for (const group of list as RawGroup[]) {
      if (!group || typeof group.id !== "string" || !group.id.trim() || group.isMember === false) {
        continue;
      }
      const groupId = group.id.trim().toLowerCase();
      const members = Array.isArray(group.members) ? (group.members as RawMember[]) : [];
      for (const member of members) {
        for (const id of memberIds(member)) {
          const set = index.get(id) ?? new Set<string>();
          set.add(groupId);
          index.set(id, set);
        }
      }
    }
  }
  return index;
}

export type DesktopRosterCache = GroupRosterLookup & {
  /** Refresh now (deduplicated). Resolves when the attempt is done; never throws. */
  refresh: () => Promise<void>;
  /** Refresh only when the data is older than half the window (or missing). */
  refreshIfStale: () => Promise<void>;
  /** Age of the cached data in ms, or null when there is none. */
  ageMs: () => number | null;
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
}): DesktopRosterCache {
  const now = params.now ?? (() => Date.now());
  const windowMs = params.windowMs ?? DESKTOP_ROSTER_CACHE_MS;
  let index: Map<string, Set<string>> | null = null;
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
        index = buildRosterIndex(lists);
        loadedAtMs = startedAt;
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
      if (!index || now() - loadedAtMs >= windowMs) {
        return null;
      }
      return index.get(signalId) ?? new Set<string>();
    },
    refresh,
    async refreshIfStale() {
      if (!index || now() - loadedAtMs >= windowMs / 2) {
        await refresh();
      }
    },
    ageMs: () => (index ? now() - loadedAtMs : null),
  };
}

/** Default source: `listGroups` on every enabled Signal account. */
export function createSignalListGroups(getConfig: () => OpenClawConfig) {
  return async (): Promise<unknown[]> => {
    const accounts = listEnabledSignalAccounts(getConfig());
    const lists: unknown[] = [];
    for (const account of accounts) {
      const result = await signalRpcRequest(
        "listGroups",
        account.config.account ? { account: account.config.account } : {},
        { baseUrl: account.baseUrl, timeoutMs: 15_000 },
      );
      lists.push(result);
    }
    return lists;
  };
}
