import net from "node:net";
import { generateSecureUuid } from "../infra/secure-random.js";
import type { SignalRpcResponse, SignalSseEvent } from "./client-types.js";

// 60s, not 10s: slow egress to Signal servers (~30s per send observed on the
// Wi-Fi-only house network, 2026-10-30 and 2026-12-17) makes a 10s guard fail
// sends that actually succeed. Guard fires only on true stalls.
const DEFAULT_TIMEOUT_MS = 60_000;
// Large enough for a base64 attachment at the media cap; bounds a runaway line.
export const SIGNAL_SOCKET_MAX_LINE_BYTES = 64 * 1024 * 1024;

type LineHandler = (line: string) => void;

function attachLineReader(
  sock: net.Socket,
  onLine: LineHandler,
  onOverflow: () => void,
  maxLineBytes: number,
): void {
  let chunks: Buffer[] = [];
  let pending = 0;
  sock.on("data", (data: Buffer) => {
    let start = 0;
    while (start < data.length) {
      const nl = data.indexOf(0x0a, start);
      if (nl === -1) {
        const rest = data.subarray(start);
        pending += rest.length;
        if (pending > maxLineBytes) {
          chunks = [];
          pending = 0;
          onOverflow();
          return;
        }
        chunks.push(rest);
        return;
      }
      const piece = data.subarray(start, nl);
      const line =
        chunks.length > 0
          ? Buffer.concat([...chunks, piece]).toString("utf8")
          : piece.toString("utf8");
      chunks = [];
      pending = 0;
      start = nl + 1;
      const trimmed = line.endsWith("\r") ? line.slice(0, -1) : line;
      if (trimmed.trim()) {
        onLine(trimmed);
      }
    }
  });
}

function describeConnectError(socketPath: string, err: unknown): Error {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  const message = err instanceof Error ? err.message : String(err);
  return new Error(`Signal socket ${socketPath} unavailable (${code ?? message})`, { cause: err });
}

// signal-cli call ids are Java longs; JSON numbers beyond 2^53 lose precision in a JS number,
// so `callId` keeps its exact source text (JSON.parse source access, Node >= 21).
type JsonReviverContext = { source?: string };
function keepCallIdExact(key: string, value: unknown, context?: JsonReviverContext): unknown {
  if (key === "callId" && typeof value === "number" && typeof context?.source === "string") {
    return context.source;
  }
  return value;
}

function parseEnvelope<T>(
  line: string,
): SignalRpcResponse<T> & { method?: string; params?: unknown } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      line,
      keepCallIdExact as (this: unknown, key: string, value: unknown) => unknown,
    );
  } catch (err) {
    throw new Error("Signal RPC returned malformed JSON (socket)", { cause: err });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Signal RPC returned invalid response envelope (socket)");
  }
  return parsed as SignalRpcResponse<T> & { method?: string; params?: unknown };
}

export async function socketRpcRequest<T = unknown>(
  socketPath: string,
  method: string,
  params: Record<string, unknown> | undefined,
  opts: { timeoutMs?: number; maxLineBytes?: number } = {},
): Promise<T> {
  const id = generateSecureUuid();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return await new Promise<T>((resolve, reject) => {
    let settled = false;
    let connected = false;
    const sock = net.connect(socketPath);
    const finish = (err: Error | null, value?: T) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      if (err) {
        reject(err);
      } else {
        resolve(value as T);
      }
    };
    const timer = setTimeout(
      () => finish(new Error(`Signal RPC ${method} timed out after ${timeoutMs}ms (socket)`)),
      Math.max(1, timeoutMs),
    );
    attachLineReader(
      sock,
      (line) => {
        let msg: ReturnType<typeof parseEnvelope<T>>;
        try {
          msg = parseEnvelope<T>(line);
        } catch (err) {
          // One request per connection: a malformed line can only be a broken response.
          finish(err instanceof Error ? err : new Error(String(err)));
          return;
        }
        if (msg.id !== id) {
          return;
        }
        const hasResult = Object.hasOwn(msg, "result");
        if (msg.error) {
          const code = msg.error.code ?? "unknown";
          const text = msg.error.message ?? "Signal RPC error";
          finish(new Error(`Signal RPC ${code}: ${text}`));
          return;
        }
        if (!hasResult) {
          finish(new Error("Signal RPC returned invalid response envelope (socket)"));
          return;
        }
        finish(null, msg.result as T);
      },
      () => finish(new Error(`Signal RPC ${method} response exceeded line limit (socket)`)),
      opts.maxLineBytes ?? SIGNAL_SOCKET_MAX_LINE_BYTES,
    );
    sock.once("connect", () => {
      connected = true;
      sock.write(`${JSON.stringify({ jsonrpc: "2.0", method, params, id })}\n`);
    });
    sock.once("error", (err) => {
      finish(
        connected
          ? new Error(`Signal socket error: ${err.message}`)
          : describeConnectError(socketPath, err),
      );
    });
    sock.once("close", () => {
      finish(new Error(`Signal socket closed before ${method} response`));
    });
  });
}

export async function socketCheck(
  socketPath: string,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<{ ok: boolean; status?: number | null; error?: string | null }> {
  try {
    await socketRpcRequest(socketPath, "version", undefined, { timeoutMs });
    return { ok: true, status: null, error: null };
  } catch (err) {
    return { ok: false, status: null, error: err instanceof Error ? err.message : String(err) };
  }
}

function isE164(value: string): boolean {
  return /^\+\d{6,}$/.test(value);
}

/** A signal-cli `callEvent` notification result (call engine, signal-cli >= 0.14.9). */
export type SignalCallEventPayload = Record<string, unknown>;

export type SignalCallEventsSubscription = {
  /** One `callEvent` notification result; `callId` is the exact decimal string. */
  onEvent: (event: SignalCallEventPayload) => void;
  /** subscribeCallEvents succeeded on a (re)connected stream. */
  onSubscribed?: () => void;
  /** subscribeCallEvents failed; receiving continues without call events. */
  onError?: (err: Error) => void;
};

/**
 * Long-lived receive stream over the daemon socket. Emits SSE-shaped events so the existing
 * event handler and reconnect loop are transport-agnostic. Resolves on EOF; rejects on errors.
 */
export async function streamSocketEvents(params: {
  socketPath: string;
  account?: string;
  abortSignal?: AbortSignal;
  onEvent: (event: SignalSseEvent) => void;
  log?: (message: string) => void;
  subscribeTimeoutMs?: number;
  maxLineBytes?: number;
  /**
   * signal-call-notes §3: subscribe to call events on this connection (once per connection,
   * after subscribeReceive). Absent: subscribeCallEvents is never sent.
   */
  callEvents?: SignalCallEventsSubscription;
}): Promise<void> {
  if (params.abortSignal?.aborted) {
    return;
  }
  const subscribeId = generateSecureUuid();
  const callSubscribeId = generateSecureUuid();
  let callSubscription: number | undefined;
  let callSubscribeDone = false;
  const earlyCallEvents: Array<{ subscription?: unknown; result?: unknown }> = [];
  const accountFilter = params.account?.trim();
  const filterByAccount = accountFilter ? isE164(accountFilter) : false;
  return await new Promise<void>((resolve, reject) => {
    let settled = false;
    let connected = false;
    let subscription: number | undefined;
    let warnedUnwrapped = false;
    let warnedAccount = false;
    // signal-cli registers the receive handler before writing the subscribeReceive response,
    // and requests run concurrently, so wrapped notifications can precede the id on the wire.
    // Hold them until the id is known instead of dropping (that would be message loss).
    const early: Array<{ subscription?: unknown; result?: unknown }> = [];
    const MAX_EARLY = 1000;
    const sock = net.connect(params.socketPath);
    const subscribeTimer = setTimeout(
      () => finish(new Error("Signal subscribeReceive timed out (socket)")),
      // Registration guard stays 10s — it's a quick handshake, not egress-bound.
      Math.max(1, params.subscribeTimeoutMs ?? 10_000),
    );
    const onAbort = () => finish(null);
    params.abortSignal?.addEventListener("abort", onAbort, { once: true });
    const finish = (err: Error | null) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(subscribeTimer);
      params.abortSignal?.removeEventListener("abort", onAbort);
      sock.destroy();
      if (err && !params.abortSignal?.aborted) {
        reject(err);
      } else {
        resolve();
      }
    };

    attachLineReader(
      sock,
      (line) => {
        let msg: ReturnType<typeof parseEnvelope<unknown>>;
        try {
          msg = parseEnvelope<unknown>(line);
        } catch (err) {
          params.log?.(`signal: ignoring unparseable socket line: ${String(err)}`);
          return;
        }
        if (params.callEvents && handleCallEventLine(msg)) {
          return;
        }
        if (subscription === undefined) {
          if (msg.method === "receive" && msg.params && typeof msg.params === "object") {
            const ep = msg.params as { subscription?: unknown; result?: unknown };
            if (Object.hasOwn(ep, "subscription")) {
              if (early.length >= MAX_EARLY) {
                finish(
                  new Error(
                    "Signal subscribeReceive response not received before notification backlog limit",
                  ),
                );
                return;
              }
              early.push(ep);
              return;
            }
            handleNotification(ep);
            return;
          }
          if (msg.id !== subscribeId) {
            return;
          }
          if (msg.error) {
            finish(
              new Error(
                `Signal subscribeReceive failed: ${msg.error.code ?? "unknown"}: ${msg.error.message ?? ""}`,
              ),
            );
            return;
          }
          if (typeof msg.result !== "number" || !Number.isInteger(msg.result)) {
            finish(new Error("Signal subscribeReceive returned a non-integer subscription id"));
            return;
          }
          subscription = msg.result;
          clearTimeout(subscribeTimer);
          for (const ep of early.splice(0)) {
            handleNotification(ep);
          }
          if (params.callEvents) {
            const callParams: Record<string, unknown> = {};
            if (filterByAccount && accountFilter) {
              callParams.account = accountFilter;
            }
            sock.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                method: "subscribeCallEvents",
                ...(Object.keys(callParams).length > 0 ? { params: callParams } : {}),
                id: callSubscribeId,
              })}\n`,
            );
          }
          return;
        }
        if (msg.method !== "receive" || !msg.params || typeof msg.params !== "object") {
          return;
        }
        handleNotification(msg.params as { subscription?: unknown; result?: unknown });
      },
      () => finish(new Error("Signal receive notification exceeded line limit (socket)")),
      params.maxLineBytes ?? SIGNAL_SOCKET_MAX_LINE_BYTES,
    );

    // Returns true when the line belonged to the call-event subscription.
    function handleCallEventLine(msg: {
      id?: unknown;
      method?: string;
      params?: unknown;
      error?: { code?: number; message?: string };
      result?: unknown;
    }): boolean {
      const callEvents = params.callEvents;
      if (!callEvents) {
        return false;
      }
      if (msg.id !== undefined && msg.id === callSubscribeId) {
        callSubscribeDone = true;
        if (msg.error || typeof msg.result !== "number" || !Number.isInteger(msg.result)) {
          earlyCallEvents.length = 0;
          const detail = msg.error
            ? `${msg.error.code ?? "unknown"}: ${msg.error.message ?? ""}`
            : "non-integer subscription id";
          callEvents.onError?.(new Error(`Signal subscribeCallEvents failed: ${detail}`));
          return true;
        }
        callSubscription = msg.result;
        callEvents.onSubscribed?.();
        for (const ep of earlyCallEvents.splice(0)) {
          deliverCallEvent(ep);
        }
        return true;
      }
      if (msg.method !== "callEvent") {
        return false;
      }
      if (!msg.params || typeof msg.params !== "object") {
        return true;
      }
      const ep = msg.params as { subscription?: unknown; result?: unknown };
      if (callSubscription === undefined) {
        // Same race as receive: the notification can precede the subscription id.
        if (!callSubscribeDone && earlyCallEvents.length < MAX_EARLY) {
          earlyCallEvents.push(ep);
        }
        return true;
      }
      deliverCallEvent(ep);
      return true;
    }

    function deliverCallEvent(ep: { subscription?: unknown; result?: unknown }): void {
      if (ep.subscription !== callSubscription || !ep.result || typeof ep.result !== "object") {
        return;
      }
      try {
        params.callEvents?.onEvent(ep.result as SignalCallEventPayload);
      } catch (err) {
        params.log?.(`signal: call event handler failed: ${String(err)}`);
      }
    }

    function handleNotification(p: { subscription?: unknown; result?: unknown }): void {
      if (!Object.hasOwn(p, "subscription")) {
        // Auto-subscription notification from a daemon not in manual receive mode. Our own
        // subscription delivers the same message, so skip to avoid double delivery.
        if (!warnedUnwrapped) {
          warnedUnwrapped = true;
          params.log?.(
            "signal: external daemon is not in --receive-mode manual; messages queued while the gateway was down can be lost",
          );
        }
        return;
      }
      if (p.subscription !== subscription || !p.result || typeof p.result !== "object") {
        return;
      }
      const result = p.result as { account?: unknown };
      if (
        filterByAccount &&
        typeof result.account === "string" &&
        result.account !== accountFilter
      ) {
        if (!warnedAccount) {
          warnedAccount = true;
          params.log?.(
            "signal: dropping receive events for another account (multi-account daemon on this socket)",
          );
        }
        return;
      }
      params.onEvent({ event: "receive", data: JSON.stringify(p.result) });
    }

    sock.once("connect", () => {
      connected = true;
      sock.write(
        `${JSON.stringify({ jsonrpc: "2.0", method: "subscribeReceive", id: subscribeId })}\n`,
      );
    });
    sock.once("error", (err) => {
      finish(
        connected
          ? new Error(`Signal socket error: ${err.message}`)
          : describeConnectError(params.socketPath, err),
      );
    });
    sock.once("close", () => {
      if (subscription === undefined) {
        finish(new Error("Signal socket closed before subscribeReceive response"));
      } else {
        finish(null);
      }
    });
  });
}
