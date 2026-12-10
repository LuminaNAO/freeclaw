import type { OpenClawConfig } from "../config/config.js";
import { resolveSignalAccount } from "./accounts.js";
import { signalRpcRequest } from "./client.js";
import { resolveSignalRpcContext } from "./rpc-context.js";

export type SignalGroupIdResolution =
  | { ok: true; groupId: string }
  | { ok: false; reason: "not-found" | "ambiguous" | "unavailable"; error: string };

/**
 * Session keys are lowercased, Signal group ids are case-sensitive base64. Given a group id
 * recovered from a session key, find the daemon's group whose id matches it ignoring case.
 * More than one match is refused: picking one could post into the wrong group.
 */
export async function resolveSignalGroupIdIgnoringCase(params: {
  cfg: OpenClawConfig;
  accountId?: string | null;
  groupId: string;
  /** Injectable for tests; defaults to the daemon's listGroups. */
  listGroupsFn?: () => Promise<unknown>;
}): Promise<SignalGroupIdResolution> {
  const wanted = params.groupId.trim();
  if (!wanted) {
    return { ok: false, reason: "not-found", error: "empty Signal group id" };
  }
  let raw: unknown;
  try {
    const listGroups =
      params.listGroupsFn ??
      (async () => {
        const accountInfo = resolveSignalAccount({ cfg: params.cfg, accountId: params.accountId });
        const { baseUrl, account } = resolveSignalRpcContext(
          { accountId: params.accountId ?? undefined },
          accountInfo,
        );
        return await signalRpcRequest("listGroups", account ? { account } : {}, {
          baseUrl,
          timeoutMs: 10_000,
        });
      });
    raw = await listGroups();
  } catch (err) {
    return {
      ok: false,
      reason: "unavailable",
      error: `Signal listGroups failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const ids = new Set<string>();
  for (const entry of Array.isArray(raw) ? raw : []) {
    const id =
      entry && typeof entry === "object" && typeof (entry as { id?: unknown }).id === "string"
        ? (entry as { id: string }).id.trim()
        : "";
    if (id && id.toLowerCase() === wanted.toLowerCase()) {
      ids.add(id);
    }
  }
  if (ids.size === 1) {
    const [groupId] = ids;
    return { ok: true, groupId };
  }
  if (ids.size === 0) {
    return {
      ok: false,
      reason: "not-found",
      error: "no Signal group matches the session key's group id",
    };
  }
  return {
    ok: false,
    reason: "ambiguous",
    error: `${ids.size} Signal groups match the session key's group id ignoring case; refusing to pick one`,
  };
}

function stripSignalPrefix(raw: string): string {
  return raw
    .trim()
    .replace(/^signal:/i, "")
    .trim();
}

/** The group id of a Signal `group:<id>` target (with or without `signal:`), else undefined. */
export function parseSignalGroupTarget(raw: string | undefined | null): string | undefined {
  const stripped = stripSignalPrefix(raw ?? "");
  if (!/^group:/i.test(stripped)) {
    return undefined;
  }
  return stripped.slice("group:".length).trim() || undefined;
}

export type SignalGroupTargetResolution =
  | { ok: true; to: string; source: "delivery-context" | "list-groups" }
  | { ok: false; error: string };

/**
 * Resolve the Signal group target for a session whose key only carries the lowercased group
 * id. The session's recorded delivery target wins (it keeps the id's case); without one, the
 * id is matched case-insensitively against the daemon's groups and an ambiguous match is
 * refused. Never returns the lowercased id as-is.
 */
export async function resolveSignalGroupTargetFromSessionKey(params: {
  cfg: OpenClawConfig;
  /** Group id as found in the session key (any case). */
  keyGroupId: string;
  accountId?: string | null;
  /** The session's recorded delivery target (deliveryContext.to / lastTo), when known. */
  deliveryTo?: string | null;
  listGroupsFn?: () => Promise<unknown>;
}): Promise<SignalGroupTargetResolution> {
  const keyGroupId = params.keyGroupId.trim();
  const recorded = parseSignalGroupTarget(params.deliveryTo);
  if (recorded && recorded.toLowerCase() === keyGroupId.toLowerCase()) {
    return { ok: true, to: `group:${recorded}`, source: "delivery-context" };
  }
  const resolved = await resolveSignalGroupIdIgnoringCase({
    cfg: params.cfg,
    accountId: params.accountId,
    groupId: keyGroupId,
    listGroupsFn: params.listGroupsFn,
  });
  if (!resolved.ok) {
    return { ok: false, error: resolved.error };
  }
  return { ok: true, to: `group:${resolved.groupId}`, source: "list-groups" };
}
