import type { OpenClawConfig } from "../../config/config.js";
import { resolveSignalGroupTargetFromSessionKey } from "../../signal/group-target.js";
import type { AnnounceTarget } from "./sessions-send-helpers.js";

/**
 * Make a target parsed from a session key safe to send to. Targets that do not carry a
 * case-folded group id pass through. A Signal group id read from a (lowercased) key is
 * replaced by the session's recorded delivery target when that names the same group, else by
 * the daemon's group matched ignoring case; an ambiguous, unknown or unverifiable group gives
 * null (refuse rather than guess).
 */
export async function resolveKeyDerivedAnnounceTarget(params: {
  cfg: OpenClawConfig;
  target: AnnounceTarget;
  /** The session's recorded delivery target (deliveryContext.to), when known. */
  deliveryTo?: string | null;
  accountId?: string | null;
  listGroupsFn?: () => Promise<unknown>;
  onRefused?: (error: string) => void;
}): Promise<AnnounceTarget | null> {
  const { target } = params;
  if (!target.caseFoldedGroupId) {
    return target;
  }
  if (target.channel !== "signal") {
    return target;
  }
  const accountId = params.accountId ?? target.accountId;
  const resolved = await resolveSignalGroupTargetFromSessionKey({
    cfg: params.cfg,
    keyGroupId: target.caseFoldedGroupId,
    accountId,
    deliveryTo: params.deliveryTo,
    listGroupsFn: params.listGroupsFn,
  });
  if (!resolved.ok) {
    params.onRefused?.(resolved.error);
    return null;
  }
  const { caseFoldedGroupId: _folded, ...rest } = target;
  return { ...rest, to: resolved.to, ...(accountId ? { accountId } : {}) };
}
