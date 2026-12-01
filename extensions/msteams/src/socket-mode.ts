/**
 * msteams socket mode: receive Teams activities over outbound WebSocket connections
 * to Microsoft's Agent Communication Service (ACS) instead of an inbound webhook.
 *
 * Per geo: POST connect -> SignalR (JSON hub) socket -> wait SocketReady -> answer each
 * Activity envelope with a reply frame -> replace the socket ~60 s before expiry ->
 * reconnect with backoff on close. Every geo runs on its own; one failing never stops
 * the others. Tokens are never logged.
 */
import { SignalRError, SignalRHubConnection } from "./socket-signalr.js";

export type MSTeamsSocketGeo = "amer" | "emea" | "apac";
export const MSTEAMS_SOCKET_GEOS: readonly MSTeamsSocketGeo[] = ["amer", "emea", "apac"];

export const SOCKET_PROTOCOL_VERSION = 1;
export const SOCKET_READY_TIMEOUT_MS = 30_000;
export const SOCKET_REPLACE_BEFORE_EXPIRY_MS = 60_000;
export const SOCKET_RETIRE_GRACE_MS = 5_000;
export const SOCKET_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000] as const;
export const SOCKET_BACKOFF_STEADY_MS = 15_000;
export const SOCKET_REPLACES_HEADER = "x-ms-socket-replaces-connection-id";

export type MSTeamsSocketEnvelope = {
  protocolVersion?: number;
  type?: "invoke" | "activity" | string;
  envelopeId?: string;
  botKey?: string;
  cv?: string;
  deadlineMs?: number;
  ackRequired?: boolean;
  headers?: Record<string, string[] | string | undefined>;
  payload?: Record<string, unknown>;
};

export type MSTeamsSocketReplyFrame = {
  protocolVersion: 1;
  envelopeId: string;
  status: number;
  body?: unknown;
  recvAt: number;
  ts: number;
};

export type MSTeamsSocketClosingNotice = {
  code?: string;
  reason?: string;
  reconnect?: boolean;
  connectionId?: string;
};

/** Result of handling one activity; for invokes, the invoke response. */
export type MSTeamsSocketHandlerResult = { status?: number; body?: unknown } | void;

export type MSTeamsSocketActivityHandler = (
  activity: Record<string, unknown>,
  envelope: MSTeamsSocketEnvelope,
) => Promise<MSTeamsSocketHandlerResult>;

export type MSTeamsSocketGeoState =
  | "idle"
  | "connecting"
  | "ready"
  | "backoff"
  | "replaced"
  | "stopped";

export type MSTeamsSocketGeoStatus = {
  geo: MSTeamsSocketGeo;
  state: MSTeamsSocketGeoState;
  connectionId?: string;
  lastReadyAt?: number;
  lastDisconnect?: string;
  lastClosingCode?: string;
  reconnectAttempts: number;
};

export type MSTeamsSocketStatus = {
  connected: boolean;
  geos: MSTeamsSocketGeoStatus[];
};

export type MSTeamsSocketClock = {
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
};

export type MSTeamsSocketLogger = {
  info: (message: string, meta?: Record<string, unknown>) => void;
  error: (message: string, meta?: Record<string, unknown>) => void;
  debug?: (message: string, meta?: Record<string, unknown>) => void;
};

export type MSTeamsSocketModeOptions = {
  appId: string;
  geos?: readonly MSTeamsSocketGeo[];
  /** Bot Framework token (scope https://api.botframework.com/.default). */
  getBotToken: () => Promise<string>;
  handleActivity: MSTeamsSocketActivityHandler;
  log: MSTeamsSocketLogger;
  onStatus?: (status: MSTeamsSocketStatus) => void;
  /** Test seams. */
  connectUrlForGeo?: (geo: MSTeamsSocketGeo) => string;
  fetchImpl?: typeof fetch;
  clock?: MSTeamsSocketClock;
  random?: () => number;
  signalr?: { keepAliveMs?: number; serverTimeoutMs?: number };
};

export function defaultConnectUrlForGeo(geo: MSTeamsSocketGeo): string {
  return `https://${geo}.botapi.skype.com/v3/websockets/connect`;
}

const realClock: MSTeamsSocketClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** Backoff for the given attempt (0-based): 1, 2, 4, 8 s, then 15 s, with +-20% jitter. */
export function socketBackoffMs(attempt: number, random: () => number = Math.random): number {
  const base =
    attempt < SOCKET_BACKOFF_MS.length ? SOCKET_BACKOFF_MS[attempt]! : SOCKET_BACKOFF_STEADY_MS;
  return Math.round(base * (0.8 + random() * 0.4));
}

/** Parse Retry-After (delta seconds or HTTP date) into ms. */
export function parseRetryAfterMs(value: string | null, nowMs: number): number | undefined {
  if (!value) {
    return undefined;
  }
  const trimmed = value.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    return Math.max(0, Math.round(Number(trimmed) * 1000));
  }
  const at = Date.parse(trimmed);
  if (Number.isFinite(at)) {
    return Math.max(0, at - nowMs);
  }
  return undefined;
}

export class MSTeamsSocketConnectError extends Error {
  readonly status?: number;
  readonly retryAfterMs?: number;
  readonly fatal: boolean;
  constructor(message: string, opts: { status?: number; retryAfterMs?: number } = {}) {
    super(message);
    this.name = "MSTeamsSocketConnectError";
    this.status = opts.status;
    this.retryAfterMs = opts.retryAfterMs;
    this.fatal = opts.status === 401 || opts.status === 403;
  }
}

type ConnectResult = {
  url: string;
  accessToken: string;
  expiresIn: number;
  protocolVersion?: number;
};

type SocketTrack = {
  notice?: MSTeamsSocketClosingNotice;
};

type ActiveSocket = {
  conn: SignalRHubConnection;
  connectionId: string;
  expiresAt: number;
  track: SocketTrack;
};

function errorText(err: unknown): string {
  if (err instanceof MSTeamsSocketConnectError || err instanceof SignalRError) {
    return err.message;
  }
  if (err instanceof Error) {
    return err.name === "Error" ? "error" : err.name;
  }
  return "error";
}

export function buildReplyFrame(params: {
  envelopeId: string;
  status: number;
  body?: unknown;
  recvAt: number;
  ts: number;
}): MSTeamsSocketReplyFrame {
  const frame: MSTeamsSocketReplyFrame = {
    protocolVersion: SOCKET_PROTOCOL_VERSION,
    envelopeId: params.envelopeId,
    status: params.status,
    recvAt: params.recvAt,
    ts: params.ts,
  };
  if (params.body !== undefined) {
    frame.body = params.body;
  }
  return frame;
}

function validStatus(status: unknown): number | undefined {
  return typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599
    ? status
    : undefined;
}

export type MSTeamsSocketMode = {
  start: () => void;
  stop: () => Promise<void>;
  status: () => MSTeamsSocketStatus;
};

export function createMSTeamsSocketMode(opts: MSTeamsSocketModeOptions): MSTeamsSocketMode {
  const clock = opts.clock ?? realClock;
  const random = opts.random ?? Math.random;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const connectUrlForGeo = opts.connectUrlForGeo ?? defaultConnectUrlForGeo;
  const geos = Array.from(new Set(opts.geos?.length ? opts.geos : MSTEAMS_SOCKET_GEOS));
  const log = opts.log;

  let stopped = false;
  const stopController = new AbortController();
  const stopWaiters = new Set<() => void>();
  const geoStatus = new Map<MSTeamsSocketGeo, MSTeamsSocketGeoStatus>(
    geos.map((geo) => [geo, { geo, state: "idle", reconnectAttempts: 0 }]),
  );
  const liveSockets = new Set<ActiveSocket>();
  const loops: Promise<void>[] = [];

  const snapshot = (): MSTeamsSocketStatus => {
    const list = geos.map((geo) => ({ ...geoStatus.get(geo)! }));
    return { connected: list.some((g) => g.state === "ready"), geos: list };
  };

  const update = (geo: MSTeamsSocketGeo, patch: Partial<MSTeamsSocketGeoStatus>) => {
    const current = geoStatus.get(geo)!;
    const next = { ...current, ...patch };
    if (next.state !== "ready") {
      delete next.connectionId;
    }
    geoStatus.set(geo, next);
    try {
      opts.onStatus?.(snapshot());
    } catch {
      // status sink must never break the socket loop
    }
  };

  /** Sleep on the injected clock; resolves early (false) when stopped. */
  const sleep = (ms: number): Promise<boolean> =>
    new Promise((resolve) => {
      if (stopped) {
        resolve(false);
        return;
      }
      const done = (value: boolean) => {
        clock.clearTimeout(handle);
        stopWaiters.delete(onStop);
        resolve(value);
      };
      const onStop = () => done(false);
      const handle = clock.setTimeout(() => done(true), Math.max(0, ms));
      stopWaiters.add(onStop);
    });

  const waitForStop = (): { promise: Promise<"stop">; cancel: () => void } => {
    let onStop: () => void = () => {};
    const promise = new Promise<"stop">((resolve) => {
      if (stopped) {
        resolve("stop");
        return;
      }
      onStop = () => resolve("stop");
      stopWaiters.add(onStop);
    });
    return { promise, cancel: () => stopWaiters.delete(onStop) };
  };

  async function callConnect(geo: MSTeamsSocketGeo, replaces?: string): Promise<ConnectResult> {
    let token: string;
    try {
      const stop = waitForStop();
      const result = await Promise.race([opts.getBotToken(), stop.promise]).finally(stop.cancel);
      if (result === "stop" && stopped) {
        throw new MSTeamsSocketConnectError("stopped");
      }
      token = result;
    } catch (err) {
      throw new MSTeamsSocketConnectError(`bot token request failed (${errorText(err)})`);
    }
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      "content-length": "0",
    };
    if (replaces) {
      headers[SOCKET_REPLACES_HEADER] = replaces;
    }
    let res: Response;
    try {
      res = await fetchImpl(connectUrlForGeo(geo), {
        method: "POST",
        headers,
        signal: stopController.signal,
      });
    } catch (err) {
      throw new MSTeamsSocketConnectError(`connect request failed (${errorText(err)})`);
    }
    if (!res.ok) {
      const retryAfterMs =
        res.status === 429
          ? parseRetryAfterMs(res.headers.get("retry-after"), clock.now())
          : undefined;
      try {
        await res.body?.cancel();
      } catch {
        // ignore
      }
      throw new MSTeamsSocketConnectError(`connect failed with status ${res.status}`, {
        status: res.status,
        retryAfterMs,
      });
    }
    let body: Partial<ConnectResult>;
    try {
      body = (await res.json()) as Partial<ConnectResult>;
    } catch {
      throw new MSTeamsSocketConnectError("connect returned invalid JSON");
    }
    if (typeof body.url !== "string" || typeof body.accessToken !== "string") {
      throw new MSTeamsSocketConnectError("connect response missing url or accessToken");
    }
    if (body.protocolVersion !== undefined && body.protocolVersion !== SOCKET_PROTOCOL_VERSION) {
      log.info("msteams socket: unexpected protocolVersion from connect", {
        geo,
        protocolVersion: body.protocolVersion,
      });
    }
    const expiresIn =
      typeof body.expiresIn === "number" && body.expiresIn > 0 ? body.expiresIn : 3600;
    return { url: body.url, accessToken: body.accessToken, expiresIn };
  }

  async function handleEnvelope(
    geo: MSTeamsSocketGeo,
    raw: unknown,
  ): Promise<MSTeamsSocketReplyFrame> {
    const recvAt = clock.now();
    const envelope = (raw && typeof raw === "object" ? raw : {}) as MSTeamsSocketEnvelope;
    const envelopeId = typeof envelope.envelopeId === "string" ? envelope.envelopeId : "";
    try {
      if (!envelope.payload || typeof envelope.payload !== "object") {
        log.error("msteams socket: envelope without payload", { geo, envelopeId });
        return buildReplyFrame({ envelopeId, status: 400, recvAt, ts: clock.now() });
      }
      const result = await opts.handleActivity(envelope.payload, envelope);
      if (envelope.type === "invoke") {
        const status = validStatus(result?.status) ?? 200;
        return buildReplyFrame({
          envelopeId,
          status,
          body: result?.body,
          recvAt,
          ts: clock.now(),
        });
      }
      // Non-invoke: 200 once handled, 500 if the pipeline reported a failure.
      const handled = validStatus(result?.status);
      const status = handled !== undefined && handled >= 400 ? 500 : 200;
      return buildReplyFrame({ envelopeId, status, recvAt, ts: clock.now() });
    } catch (err) {
      log.error("msteams socket: activity handler failed", {
        geo,
        envelopeId,
        error: errorText(err),
      });
      return buildReplyFrame({ envelopeId, status: 500, recvAt, ts: clock.now() });
    }
  }

  /** connect + SignalR open + SocketReady. Throws MSTeamsSocketConnectError / SignalRError. */
  async function openSocket(geo: MSTeamsSocketGeo, replaces?: string): Promise<ActiveSocket> {
    const session = await callConnect(geo, replaces);
    const track: SocketTrack = {};
    let onReady: (connectionId: string) => void = () => {};
    const ready = new Promise<string>((resolve) => {
      onReady = resolve;
    });

    const conn = await SignalRHubConnection.open({
      url: session.url,
      accessToken: session.accessToken,
      fetchImpl,
      signal: stopController.signal,
      keepAliveMs: opts.signalr?.keepAliveMs,
      serverTimeoutMs: opts.signalr?.serverTimeoutMs,
      onDebug: (message) => log.debug?.(`msteams socket: ${message}`, { geo }),
      handlers: {
        SocketReady: (frame: unknown) => {
          const connectionId =
            frame && typeof frame === "object"
              ? (frame as { connectionId?: unknown }).connectionId
              : undefined;
          onReady(typeof connectionId === "string" ? connectionId : "");
        },
        Activity: (envelope: unknown) => handleEnvelope(geo, envelope),
        SocketClosing: (frame: unknown) => {
          const n = (frame && typeof frame === "object" ? frame : {}) as Record<string, unknown>;
          const notice: MSTeamsSocketClosingNotice = {
            code: typeof n.code === "string" ? n.code : undefined,
            reason: typeof n.reason === "string" ? n.reason : undefined,
            reconnect: typeof n.reconnect === "boolean" ? n.reconnect : undefined,
            connectionId: typeof n.connectionId === "string" ? n.connectionId : undefined,
          };
          track.notice = notice;
          log.info(`msteams socket ${geo}: closing (${notice.code ?? "unknown"})`, {
            geo,
            code: notice.code,
            reason: notice.reason,
            reconnect: notice.reconnect,
          });
        },
      },
    });

    let timer: unknown;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = clock.setTimeout(() => resolve("timeout"), SOCKET_READY_TIMEOUT_MS);
    });
    const stop = waitForStop();
    const outcome = await Promise.race([
      ready,
      timeout,
      conn.closed.then(() => "closed" as const),
      stop.promise,
    ]);
    clock.clearTimeout(timer);
    stop.cancel();
    if (outcome === "timeout" || outcome === "closed" || outcome === "stop") {
      await conn.stop();
      if (outcome === "timeout") {
        throw new MSTeamsSocketConnectError("no SocketReady within 30 s");
      }
      if (outcome === "stop") {
        throw new MSTeamsSocketConnectError("stopped");
      }
      const notice = track.notice;
      if (notice) {
        const err = new MSTeamsSocketConnectError(
          `socket closed before SocketReady (${notice.code ?? "unknown"})`,
        );
        (err as MSTeamsSocketConnectError & { notice?: MSTeamsSocketClosingNotice }).notice =
          notice;
        throw err;
      }
      throw new MSTeamsSocketConnectError("socket closed before SocketReady");
    }
    const active: ActiveSocket = {
      conn,
      connectionId: outcome,
      expiresAt: clock.now() + session.expiresIn * 1000,
      track,
    };
    liveSockets.add(active);
    void conn.closed.then(() => {
      liveSockets.delete(active);
    });
    return active;
  }

  /** Resolves once every activity received on the socket has been answered. */
  const waitIdle = (socket: ActiveSocket): Promise<void> => socket.conn.whenIdle();

  /** Keep the old socket 5 s more and until its in-flight activities are answered. */
  async function retire(geo: MSTeamsSocketGeo, old: ActiveSocket): Promise<void> {
    await sleep(SOCKET_RETIRE_GRACE_MS);
    await waitIdle(old);
    await old.conn.stop();
    log.debug?.(`msteams socket ${geo}: old socket drained and stopped`, {
      geo,
      connectionId: old.connectionId,
    });
  }

  function isFatal(err: unknown): err is MSTeamsSocketConnectError {
    return err instanceof MSTeamsSocketConnectError && err.fatal;
  }

  function stopGeo(geo: MSTeamsSocketGeo, err: MSTeamsSocketConnectError) {
    log.error(`msteams socket ${geo}: stopped (${err.status}); fix the bot registration`, {
      geo,
      status: err.status,
    });
    update(geo, { state: "stopped", lastDisconnect: err.message });
  }

  /**
   * Open a socket with retries. Returns undefined when the geo must stop (401/403,
   * SocketModeDisabled before ready) or the whole client is stopping.
   */
  async function openWithRetry(
    geo: MSTeamsSocketGeo,
    attemptRef: { attempt: number },
    replaces?: string,
  ): Promise<ActiveSocket | undefined> {
    while (!stopped) {
      update(geo, { state: "connecting" });
      log.info(`msteams socket ${geo}: connecting`, { geo, replacing: Boolean(replaces) });
      try {
        return await openSocket(geo, replaces);
      } catch (err) {
        if (stopped) {
          return undefined;
        }
        if (isFatal(err)) {
          stopGeo(geo, err);
          return undefined;
        }
        const notice = (err as { notice?: MSTeamsSocketClosingNotice }).notice;
        if (notice && shouldStopForNotice(notice)) {
          handleStopNotice(geo, notice);
          return undefined;
        }
        const retryAfterMs =
          err instanceof MSTeamsSocketConnectError ? err.retryAfterMs : undefined;
        const delay = retryAfterMs ?? socketBackoffMs(attemptRef.attempt, random);
        attemptRef.attempt++;
        const reason = errorText(err);
        update(geo, {
          state: "backoff",
          lastDisconnect: reason,
          reconnectAttempts: attemptRef.attempt,
        });
        log.info(`msteams socket ${geo}: disconnected (${reason}); retry in ${delay} ms`, {
          geo,
          delayMs: delay,
        });
        if (!(await sleep(delay))) {
          return undefined;
        }
      }
    }
    return undefined;
  }

  function shouldStopForNotice(notice: MSTeamsSocketClosingNotice): boolean {
    if (notice.code === "SocketModeDisabled" || notice.code === "Replaced") {
      return true;
    }
    if (notice.code === "TokenReused" || notice.code === "NoIdentity") {
      return false;
    }
    return notice.reconnect === false;
  }

  function handleStopNotice(geo: MSTeamsSocketGeo, notice: MSTeamsSocketClosingNotice) {
    if (notice.code === "Replaced") {
      log.info(`msteams socket ${geo}: replaced`, { geo });
      update(geo, { state: "replaced", lastClosingCode: notice.code });
      return;
    }
    log.error(`msteams socket ${geo}: stopped (${notice.code ?? "no reconnect"})`, {
      geo,
      code: notice.code,
    });
    update(geo, {
      state: "stopped",
      lastClosingCode: notice.code,
      lastDisconnect: notice.code ?? "closed without reconnect",
    });
  }

  async function runGeo(geo: MSTeamsSocketGeo): Promise<void> {
    const attemptRef = { attempt: 0 };
    let socket = await openWithRetry(geo, attemptRef);
    while (socket && !stopped) {
      attemptRef.attempt = 0;
      update(geo, {
        state: "ready",
        connectionId: socket.connectionId,
        lastReadyAt: clock.now(),
        reconnectAttempts: 0,
      });
      log.info(`msteams socket ${geo}: ready (${socket.connectionId})`, {
        geo,
        connectionId: socket.connectionId,
      });

      // Wait for: replacement due, socket closed, or stop.
      let refreshHandle: unknown;
      const refresh = new Promise<"refresh">((resolve) => {
        refreshHandle = clock.setTimeout(
          () => resolve("refresh"),
          Math.max(0, socket!.expiresAt - clock.now() - SOCKET_REPLACE_BEFORE_EXPIRY_MS),
        );
      });
      const stop = waitForStop();
      const current = socket;
      const outcome = await Promise.race([
        refresh,
        current.conn.closed.then(() => "closed" as const),
        stop.promise,
      ]);
      clock.clearTimeout(refreshHandle);
      stop.cancel();

      if (outcome === "stop") {
        return;
      }

      if (outcome === "refresh") {
        const next = await openReplacement(geo, current);
        if (next === "stop-geo") {
          return;
        }
        if (next) {
          log.info(
            `msteams socket ${geo}: replaced (${current.connectionId} -> ${next.connectionId})`,
            {
              geo,
              oldConnectionId: current.connectionId,
              connectionId: next.connectionId,
            },
          );
          void retire(geo, current).catch(() => {});
          socket = next;
          continue;
        }
        // Old socket closed while replacing failed: fall through to reconnect.
      }

      // Closed.
      const notice = current.track.notice;
      if (notice && shouldStopForNotice(notice)) {
        handleStopNotice(geo, notice);
        return;
      }
      const reason = notice?.code ?? (await current.conn.closed).reason;
      update(geo, { state: "backoff", lastDisconnect: reason, lastClosingCode: notice?.code });
      const delay = socketBackoffMs(attemptRef.attempt, random);
      attemptRef.attempt++;
      log.info(`msteams socket ${geo}: disconnected (${reason}); reconnect in ${delay} ms`, {
        geo,
        delayMs: delay,
      });
      if (!(await sleep(delay))) {
        return;
      }
      socket = await openWithRetry(geo, attemptRef);
    }
  }

  /**
   * Replace `current` with a new socket. Returns the new socket, undefined if the old
   * one closed before a replacement could be opened (caller reconnects), or "stop-geo".
   */
  async function openReplacement(
    geo: MSTeamsSocketGeo,
    current: ActiveSocket,
  ): Promise<ActiveSocket | undefined | "stop-geo"> {
    let attempt = 0;
    while (!stopped && !current.conn.isClosed) {
      log.info(`msteams socket ${geo}: replacing (${current.connectionId})`, { geo });
      try {
        return await openSocket(geo, current.connectionId);
      } catch (err) {
        if (stopped) {
          return "stop-geo";
        }
        if (isFatal(err)) {
          await current.conn.stop();
          stopGeo(geo, err);
          return "stop-geo";
        }
        const retryAfterMs =
          err instanceof MSTeamsSocketConnectError ? err.retryAfterMs : undefined;
        const delay = retryAfterMs ?? socketBackoffMs(attempt, random);
        attempt++;
        log.info(
          `msteams socket ${geo}: replacement failed (${errorText(err)}); retry in ${delay} ms`,
          {
            geo,
          },
        );
        const closed = current.conn.closed.then(() => false);
        const slept = await Promise.race([sleep(delay), closed]);
        if (!slept) {
          break;
        }
      }
    }
    return stopped ? "stop-geo" : undefined;
  }

  return {
    start() {
      if (loops.length > 0 || stopped) {
        return;
      }
      for (const geo of geos) {
        loops.push(
          runGeo(geo).catch((err) => {
            // Never let one geo take others down.
            log.error(`msteams socket ${geo}: loop failed (${errorText(err)})`, { geo });
            update(geo, { state: "stopped", lastDisconnect: errorText(err) });
          }),
        );
      }
    },
    async stop() {
      if (stopped) {
        await Promise.all(loops);
        return;
      }
      stopped = true;
      stopController.abort();
      for (const w of Array.from(stopWaiters)) {
        w();
      }
      stopWaiters.clear();
      await Promise.all(loops);
      await Promise.all(
        Array.from(liveSockets).map(async (s) => {
          await Promise.race([
            waitIdle(s),
            new Promise<void>((resolve) => {
              const h = setTimeout(resolve, SOCKET_RETIRE_GRACE_MS);
              h.unref?.();
            }),
          ]);
          await s.conn.stop();
        }),
      );
      for (const geo of geos) {
        const st = geoStatus.get(geo)!;
        if (st.state !== "stopped" && st.state !== "replaced") {
          update(geo, { state: "idle", lastDisconnect: "shutdown" });
        }
      }
    },
    status: snapshot,
  };
}
