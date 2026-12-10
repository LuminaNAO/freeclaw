/**
 * Minimal SignalR client: negotiate + WebSockets transport + JSON hub protocol v1.
 *
 * Only what msteams socket mode needs: server-to-client invocations (type 1) with
 * client results (completion type 3), pings (type 6) both ways and close (type 7).
 * No MessagePack, no streaming, no automatic reconnect. Built on Node's global
 * WebSocket, so it adds no dependency.
 *
 * Secrets: the access token is sent only in the Authorization header; it never
 * goes into a URL, an error message or a log line.
 */

const RECORD_SEPARATOR = "\u001e";

export const SIGNALR_MESSAGE = {
  invocation: 1,
  streamItem: 2,
  completion: 3,
  streamInvocation: 4,
  cancelInvocation: 5,
  ping: 6,
  close: 7,
} as const;

export const SIGNALR_DEFAULT_KEEP_ALIVE_MS = 15_000;
export const SIGNALR_DEFAULT_SERVER_TIMEOUT_MS = 30_000;
const NEGOTIATE_MAX_REDIRECTS = 100;

export type SignalRHandler = (...args: unknown[]) => unknown;

export type SignalRCloseInfo = {
  /** Why the connection closed, safe to log (never contains tokens). */
  reason: string;
  /** True when the close was initiated by stop(). */
  local: boolean;
};

export type SignalROpenOptions = {
  url: string;
  accessToken: string;
  handlers: Record<string, SignalRHandler>;
  keepAliveMs?: number;
  serverTimeoutMs?: number;
  handshakeTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** Aborts negotiate and the handshake (the open() promise rejects). */
  signal?: AbortSignal;
  /** Called for protocol-level oddities; message is safe to log. */
  onDebug?: (message: string) => void;
};

export class SignalRError extends Error {
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "SignalRError";
    this.status = status;
  }
}

type NegotiateResponse = {
  url?: string;
  accessToken?: string;
  connectionId?: string;
  connectionToken?: string;
  negotiateVersion?: number;
  availableTransports?: Array<{ transport?: string; transferFormats?: string[] }>;
  error?: string;
};

export function buildNegotiateUrl(url: string): string {
  const parsed = new URL(url);
  if (!parsed.pathname.endsWith("/")) {
    parsed.pathname += "/";
  }
  parsed.pathname += "negotiate";
  if (!parsed.searchParams.has("negotiateVersion")) {
    parsed.searchParams.set("negotiateVersion", "1");
  }
  return parsed.toString();
}

export function buildWebSocketUrl(url: string, connectionToken?: string): string {
  const parsed = new URL(url);
  if (connectionToken) {
    parsed.searchParams.set("id", connectionToken);
  }
  if (parsed.protocol === "https:") {
    parsed.protocol = "wss:";
  } else if (parsed.protocol === "http:") {
    parsed.protocol = "ws:";
  }
  return parsed.toString();
}

async function negotiate(params: {
  url: string;
  accessToken: string;
  fetchImpl: typeof fetch;
  signal?: AbortSignal;
}): Promise<{ url: string; accessToken: string; connectionToken?: string }> {
  let url = params.url;
  let accessToken = params.accessToken;
  for (let redirects = 0; redirects <= NEGOTIATE_MAX_REDIRECTS; redirects++) {
    let res: Response;
    try {
      res = await params.fetchImpl(buildNegotiateUrl(url), {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "x-requested-with": "XMLHttpRequest",
          "content-length": "0",
        },
        signal: params.signal,
      });
    } catch (err) {
      throw new SignalRError(`negotiate request failed (${errorName(err)})`);
    }
    if (!res.ok) {
      throw new SignalRError(`negotiate failed with status ${res.status}`, res.status);
    }
    let body: NegotiateResponse;
    try {
      body = (await res.json()) as NegotiateResponse;
    } catch {
      throw new SignalRError("negotiate returned invalid JSON");
    }
    if (body.error) {
      throw new SignalRError("negotiate returned an error");
    }
    if (body.url) {
      url = body.url;
      if (body.accessToken) {
        accessToken = body.accessToken;
      }
      continue;
    }
    const transports = body.availableTransports;
    if (
      Array.isArray(transports) &&
      !transports.some(
        (t) => t?.transport === "WebSockets" && (t.transferFormats ?? ["Text"]).includes("Text"),
      )
    ) {
      throw new SignalRError("negotiate offered no WebSockets text transport");
    }
    const connectionToken =
      (body.negotiateVersion ?? 0) >= 1 ? body.connectionToken : body.connectionId;
    return { url, accessToken, connectionToken };
  }
  throw new SignalRError("negotiate redirect limit exceeded");
}

function errorName(err: unknown): string {
  if (err && typeof err === "object") {
    const cause = (err as { cause?: { code?: unknown } }).cause;
    if (cause && typeof cause.code === "string") {
      return cause.code;
    }
    const name = (err as { name?: unknown }).name;
    if (typeof name === "string") {
      return name;
    }
  }
  return "error";
}

type WebSocketCtor = new (url: string, init?: { headers?: Record<string, string> }) => WebSocket;

export class SignalRHubConnection {
  private readonly ws: WebSocket;
  private readonly handlers: Record<string, SignalRHandler>;
  private readonly keepAliveMs: number;
  private readonly serverTimeoutMs: number;
  private readonly onDebug?: (message: string) => void;
  private keepAliveTimer: ReturnType<typeof setInterval> | undefined;
  private serverTimeoutTimer: ReturnType<typeof setTimeout> | undefined;
  private closedInfo: SignalRCloseInfo | undefined;
  private stopping = false;
  private inFlight = 0;
  private idleWaiters: Array<() => void> = [];
  private closeReason: string | undefined;
  private readonly closedPromise: Promise<SignalRCloseInfo>;
  private resolveClosed!: (info: SignalRCloseInfo) => void;

  private constructor(ws: WebSocket, opts: SignalROpenOptions) {
    this.ws = ws;
    this.handlers = opts.handlers;
    this.keepAliveMs = opts.keepAliveMs ?? SIGNALR_DEFAULT_KEEP_ALIVE_MS;
    this.serverTimeoutMs = opts.serverTimeoutMs ?? SIGNALR_DEFAULT_SERVER_TIMEOUT_MS;
    this.onDebug = opts.onDebug;
    this.closedPromise = new Promise((resolve) => {
      this.resolveClosed = resolve;
    });
  }

  /** Negotiate, open the WebSocket and complete the JSON hub handshake. */
  static async open(opts: SignalROpenOptions): Promise<SignalRHubConnection> {
    const fetchImpl = opts.fetchImpl ?? fetch;
    const negotiated = await negotiate({
      url: opts.url,
      accessToken: opts.accessToken,
      fetchImpl,
      signal: opts.signal,
    });
    if (opts.signal?.aborted) {
      throw new SignalRError("aborted");
    }
    const wsUrl = buildWebSocketUrl(negotiated.url, negotiated.connectionToken);
    const Ctor = WebSocket as unknown as WebSocketCtor;
    const ws = new Ctor(wsUrl, {
      headers: { authorization: `Bearer ${negotiated.accessToken}` },
    });
    const conn = new SignalRHubConnection(ws, opts);
    const onAbort = () => conn.abortSocket();
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      await conn.handshake(opts.handshakeTimeoutMs ?? SIGNALR_DEFAULT_SERVER_TIMEOUT_MS);
    } finally {
      opts.signal?.removeEventListener("abort", onAbort);
    }
    return conn;
  }

  /** Resolves once the connection has closed for any reason. */
  get closed(): Promise<SignalRCloseInfo> {
    return this.closedPromise;
  }

  get isClosed(): boolean {
    return this.closedInfo !== undefined;
  }

  /** Invocations received and not yet answered (completion not yet sent). */
  get pendingInvocations(): number {
    return this.inFlight;
  }

  /** Resolves once every received invocation has been answered, or the socket closed. */
  whenIdle(): Promise<void> {
    if (this.inFlight <= 0 || this.closedInfo) {
      return Promise.resolve();
    }
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  private releaseIdle() {
    for (const w of this.idleWaiters.splice(0)) {
      w();
    }
  }

  private handshake(timeoutMs: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let buffer = "";
      const timer = setTimeout(() => {
        fail(new SignalRError("handshake timed out"));
      }, timeoutMs);
      const fail = (err: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        this.stopping = true;
        try {
          this.ws.close();
        } catch {
          // ignore
        }
        reject(err);
      };
      this.ws.addEventListener("close", () => {
        this.finish({ reason: this.closeReason ?? "socket closed", local: this.stopping });
        fail(new SignalRError("socket closed during handshake"));
      });
      this.ws.addEventListener("error", () => {
        // A close event always follows; keep the reason generic (no URL, no token).
        this.closeReason ??= "socket error";
      });
      this.ws.addEventListener("open", () => {
        this.ws.send(JSON.stringify({ protocol: "json", version: 1 }) + RECORD_SEPARATOR);
      });
      this.ws.addEventListener("message", (event: MessageEvent) => {
        const text = decodeFrame(event.data);
        if (!settled) {
          buffer += text;
          const idx = buffer.indexOf(RECORD_SEPARATOR);
          if (idx < 0) {
            return;
          }
          const handshakeText = buffer.slice(0, idx);
          const rest = buffer.slice(idx + 1);
          buffer = "";
          let response: { error?: unknown };
          try {
            response = JSON.parse(handshakeText) as { error?: unknown };
          } catch {
            fail(new SignalRError("invalid handshake response"));
            return;
          }
          if (response.error) {
            fail(new SignalRError("handshake rejected by server"));
            return;
          }
          settled = true;
          clearTimeout(timer);
          this.startTimers();
          resolve();
          if (rest) {
            this.receive(rest);
          }
          return;
        }
        this.receive(text);
      });
    });
  }

  private startTimers() {
    this.keepAliveTimer = setInterval(() => {
      this.sendMessage({ type: SIGNALR_MESSAGE.ping });
    }, this.keepAliveMs);
    this.resetServerTimeout();
  }

  private resetServerTimeout() {
    if (this.serverTimeoutTimer) {
      clearTimeout(this.serverTimeoutTimer);
    }
    this.serverTimeoutTimer = setTimeout(() => {
      this.closeReason = "server timeout (no message received)";
      this.abortSocket();
    }, this.serverTimeoutMs);
  }

  private receive(text: string) {
    this.resetServerTimeout();
    for (const record of text.split(RECORD_SEPARATOR)) {
      if (!record) {
        continue;
      }
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(record) as Record<string, unknown>;
      } catch {
        this.onDebug?.("signalr: dropped unparsable message");
        continue;
      }
      this.dispatch(message);
    }
  }

  private dispatch(message: Record<string, unknown>) {
    switch (message.type) {
      case SIGNALR_MESSAGE.invocation:
        void this.invoke(message);
        return;
      case SIGNALR_MESSAGE.ping:
        return;
      case SIGNALR_MESSAGE.close: {
        const error = typeof message.error === "string" ? message.error : undefined;
        this.closeReason = error ? `server closed: ${error}` : "server closed";
        this.abortSocket();
        return;
      }
      default:
        this.onDebug?.(`signalr: ignored message type ${String(message.type)}`);
    }
  }

  private async invoke(message: Record<string, unknown>) {
    const target = typeof message.target === "string" ? message.target : "";
    const invocationId =
      typeof message.invocationId === "string" ? message.invocationId : undefined;
    const args = Array.isArray(message.arguments) ? message.arguments : [];
    const handler = Object.hasOwn(this.handlers, target) ? this.handlers[target] : undefined;
    if (!handler) {
      this.onDebug?.(`signalr: no handler for ${target}`);
      if (invocationId) {
        this.sendMessage({
          type: SIGNALR_MESSAGE.completion,
          invocationId,
          error: "Client didn't provide a result.",
        });
      }
      return;
    }
    this.inFlight++;
    try {
      const result = await handler(...args);
      if (invocationId) {
        this.sendMessage({ type: SIGNALR_MESSAGE.completion, invocationId, result });
      }
    } catch (err) {
      if (invocationId) {
        this.sendMessage({
          type: SIGNALR_MESSAGE.completion,
          invocationId,
          error: err instanceof Error ? err.message : "handler failed",
        });
      }
    } finally {
      this.inFlight--;
      if (this.inFlight <= 0) {
        this.releaseIdle();
      }
    }
  }

  private sendMessage(message: Record<string, unknown>): boolean {
    if (this.closedInfo || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    try {
      this.ws.send(JSON.stringify(message) + RECORD_SEPARATOR);
      return true;
    } catch {
      return false;
    }
  }

  /** Close the socket without a SignalR close message. */
  abortSocket(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }

  private finish(info: SignalRCloseInfo) {
    if (this.closedInfo) {
      return;
    }
    this.closedInfo = info;
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer);
    }
    if (this.serverTimeoutTimer) {
      clearTimeout(this.serverTimeoutTimer);
    }
    this.releaseIdle();
    this.resolveClosed(info);
  }

  /** Send a SignalR close message and close the socket. */
  async stop(): Promise<SignalRCloseInfo> {
    if (!this.closedInfo) {
      this.stopping = true;
      this.closeReason ??= "stopped";
      this.sendMessage({ type: SIGNALR_MESSAGE.close });
      this.abortSocket();
    }
    return await this.closedPromise;
  }
}

function decodeFrame(data: unknown): string {
  if (typeof data === "string") {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return new TextDecoder().decode(data);
  }
  if (ArrayBuffer.isView(data)) {
    return new TextDecoder().decode(data);
  }
  return String(data);
}
