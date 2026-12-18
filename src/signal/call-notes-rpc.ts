/**
 * signal-call-notes §6.12: the Signal RPCs call notes makes. The join-path RPCs get the send
 * budget (60 s, as Signal sends do): a slow answer is waited for, with a "joining" progress line
 * every 10 s, and only a real error or the budget fails it, with the RPC name and the elapsed
 * time in the error (the one failure line is written by whoever reports the failure).
 */

/** Signal RPCs on the join (and leave) path of a call. */
export const CALL_JOIN_RPCS: ReadonlySet<string> = new Set([
  "getGroupCallAuth",
  "acceptCall",
  "sendGroupCallUpdate",
  "sendCallMessage",
]);
/** The send budget (§6.12): the same 60 s a Signal send gets. */
export const CALL_JOIN_RPC_TIMEOUT_MS = 60_000;
/** Every other call RPC (listCalls, rejectCall, hangupCall, listContacts). */
export const CALL_RPC_TIMEOUT_MS = 15_000;
/** A pending join RPC is logged with its elapsed time this often. */
export const CALL_JOIN_PROGRESS_MS = 10_000;

export type CallRpcOptions = {
  /** What the call is doing while the RPC is pending (progress line); default "joining". */
  phase?: string;
};

export type CallRpc = (
  method: string,
  params: Record<string, unknown>,
  opts?: CallRpcOptions,
) => Promise<unknown>;

export function callRpcTimeoutMs(method: string): number {
  return CALL_JOIN_RPCS.has(method) ? CALL_JOIN_RPC_TIMEOUT_MS : CALL_RPC_TIMEOUT_MS;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function formatElapsed(ms: number): string {
  return `${(Math.max(0, ms) / 1000).toFixed(1)} s`;
}

export function createCallNotesRpc(deps: {
  /** One signal-cli JSON-RPC request with this timeout (account already bound). */
  request: (method: string, params: Record<string, unknown>, timeoutMs: number) => Promise<unknown>;
  log: (message: string) => void;
  now?: () => number;
  progressMs?: number;
}): CallRpc {
  const now = deps.now ?? Date.now;
  const progressMs = deps.progressMs ?? CALL_JOIN_PROGRESS_MS;
  return async (method, params, opts) => {
    const timeoutMs = callRpcTimeoutMs(method);
    if (!CALL_JOIN_RPCS.has(method)) {
      return await deps.request(method, params, timeoutMs);
    }
    const phase = opts?.phase ?? "joining";
    const startedAt = now();
    const progress = setInterval(() => {
      deps.log(
        `call notes: ${phase}: waiting for ${method} (${Math.round((now() - startedAt) / 1000)} s of ${Math.round(timeoutMs / 1000)} s)`,
      );
    }, progressMs);
    progress.unref?.();
    try {
      return await deps.request(method, params, timeoutMs);
    } catch (err) {
      throw new Error(
        `${method} failed after ${formatElapsed(now() - startedAt)} (${errorText(err)})`,
        {
          cause: err,
        },
      );
    } finally {
      clearInterval(progress);
    }
  };
}
