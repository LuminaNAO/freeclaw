/**
 * signal-call-notes §6.12: the Signal RPCs call notes makes. Every call RPC uses the normal call
 * RPC timeout; a slow `getGroupCallAuth` is fixed in the call kit (kit §3.3), never by a longer
 * wait here. A join-path RPC that fails is reported with the RPC name, the elapsed time and the
 * kit's cause in the error (the one failure line is written by whoever reports the failure).
 */

/** Signal RPCs on the join (and leave) path of a call: their errors name the RPC and elapsed time. */
export const CALL_JOIN_RPCS: ReadonlySet<string> = new Set([
  "getGroupCallAuth",
  "acceptCall",
  "sendGroupCallUpdate",
  "sendCallMessage",
]);
/** The normal call RPC timeout, for every call RPC (join path included). */
export const CALL_RPC_TIMEOUT_MS = 15_000;

export type CallRpc = (method: string, params: Record<string, unknown>) => Promise<unknown>;

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function formatElapsed(ms: number): string {
  return `${(Math.max(0, ms) / 1000).toFixed(1)} s`;
}

/**
 * What the kit reports about a `getGroupCallAuth` answer (kit §3.3: `elapsedMs`, `refreshed`),
 * as a short clause for the log, or undefined when the answer carries neither.
 */
export function describeGroupCallAuthAnswer(value: unknown): string | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const v = value as { elapsedMs?: unknown; refreshed?: unknown };
  const parts: string[] = [];
  if (typeof v.elapsedMs === "number" && Number.isFinite(v.elapsedMs)) {
    parts.push(`${formatElapsed(v.elapsedMs)} in the kit`);
  }
  if (typeof v.refreshed === "boolean") {
    parts.push(v.refreshed ? "group refreshed" : "stored group");
  }
  return parts.length > 0 ? parts.join(", ") : undefined;
}

export function createCallNotesRpc(deps: {
  /** One signal-cli JSON-RPC request with this timeout (account already bound). */
  request: (method: string, params: Record<string, unknown>, timeoutMs: number) => Promise<unknown>;
  now?: () => number;
}): CallRpc {
  const now = deps.now ?? Date.now;
  return async (method, params) => {
    if (!CALL_JOIN_RPCS.has(method)) {
      return await deps.request(method, params, CALL_RPC_TIMEOUT_MS);
    }
    const startedAt = now();
    try {
      return await deps.request(method, params, CALL_RPC_TIMEOUT_MS);
    } catch (err) {
      throw new Error(
        `${method} failed after ${formatElapsed(now() - startedAt)} (${errorText(err)})`,
        { cause: err },
      );
    }
  };
}
