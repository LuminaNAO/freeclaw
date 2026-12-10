/**
 * Test harness for msteams socket mode: a fake ACS connect endpoint and a fake Azure
 * SignalR service (negotiate + WebSocket, JSON hub protocol). Loopback only; nothing
 * here talks to a real Microsoft endpoint.
 */
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket as WsSocket } from "ws";
import type { MSTeamsSocketClock, MSTeamsSocketGeo } from "./socket-mode.js";

const RS = "\u001e";

export const TEST_BOT_TOKEN = "bot-token-DO-NOT-LOG-4f1c"; // pragma: allowlist secret
export const TEST_APP_SECRET = "app-secret-DO-NOT-LOG-9b2e"; // pragma: allowlist secret
export const TEST_APP_ID = "00000000-0000-0000-0000-00000000b0a1";

export type ConnectBehaviour =
  | { kind: "ok"; expiresIn?: number }
  | { kind: "status"; status: number; retryAfter?: string };

export type ConnectCall = {
  geo: MSTeamsSocketGeo;
  authorization?: string;
  replaces?: string;
  contentLength?: string;
  socketToken?: string;
};

export async function waitFor(
  predicate: () => boolean,
  opts: { timeoutMs?: number; label?: string } = {},
): Promise<void> {
  const deadline = Date.now() + (opts.timeoutMs ?? 3000);
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`waitFor timed out${opts.label ? `: ${opts.label}` : ""}`);
    }
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** Let real IO (sockets, fetch) make progress. */
export async function settle(ms = 30): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

export type ManualClock = MSTeamsSocketClock & {
  advance: (ms: number) => Promise<void>;
  /** Delays (ms from now) of pending timers, ascending. */
  pending: () => number[];
};

export function createManualClock(start = 1_700_000_000_000): ManualClock {
  let now = start;
  let nextId = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => now,
    setTimeout: (fn, ms) => {
      const id = ++nextId;
      timers.set(id, { at: now + Math.max(0, ms), fn });
      return id;
    },
    clearTimeout: (handle) => {
      timers.delete(handle as number);
    },
    pending: () =>
      Array.from(timers.values())
        .map((t) => t.at - now)
        .toSorted((a, b) => a - b),
    advance: async (ms) => {
      const target = now + ms;
      for (;;) {
        let dueId: number | undefined;
        let dueAt = Infinity;
        for (const [id, t] of timers) {
          if (t.at <= target && t.at < dueAt) {
            dueAt = t.at;
            dueId = id;
          }
        }
        if (dueId === undefined) {
          break;
        }
        const t = timers.get(dueId)!;
        timers.delete(dueId);
        now = Math.max(now, t.at);
        t.fn();
        await settle(10);
      }
      now = target;
      await settle(10);
    },
  };
}

export class FakeHubSocket {
  readonly geo: string;
  readonly token: string | undefined;
  readonly received: Array<Record<string, unknown>> = [];
  handshake: string | undefined;
  closed = false;
  private nextInvocation = 0;
  private readonly completions = new Map<string, (msg: Record<string, unknown>) => void>();

  constructor(
    readonly ws: WsSocket,
    meta: { geo: string; token?: string },
  ) {
    this.geo = meta.geo;
    this.token = meta.token;
    let buffer = "";
    ws.on("message", (data) => {
      buffer += data.toString();
      let idx: number;
      while ((idx = buffer.indexOf(RS)) >= 0) {
        const record = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        if (this.handshake === undefined) {
          this.handshake = record;
          ws.send(`{}${RS}`);
          continue;
        }
        const msg = JSON.parse(record) as Record<string, unknown>;
        this.received.push(msg);
        if (msg.type === 3 && typeof msg.invocationId === "string") {
          this.completions.get(msg.invocationId)?.(msg);
          this.completions.delete(msg.invocationId);
        }
      }
    });
    ws.on("close", () => {
      this.closed = true;
    });
  }

  private send(msg: Record<string, unknown>) {
    this.ws.send(JSON.stringify(msg) + RS);
  }

  /** Non-blocking invocation (no result expected). */
  call(target: string, arg: unknown) {
    this.send({ type: 1, target, arguments: [arg] });
  }

  /** Invocation expecting a client result; resolves with the completion message. */
  invoke(target: string, arg: unknown): Promise<Record<string, unknown>> {
    const invocationId = String(++this.nextInvocation);
    const p = new Promise<Record<string, unknown>>((resolve) => {
      this.completions.set(invocationId, resolve);
    });
    this.send({ type: 1, invocationId, target, arguments: [arg] });
    return p;
  }

  ready(connectionId: string) {
    this.call("SocketReady", { protocolVersion: 1, botKey: TEST_APP_ID, connectionId });
  }

  closing(code: string, reconnect: boolean) {
    this.call("SocketClosing", {
      protocolVersion: 1,
      botKey: TEST_APP_ID,
      connectionId: "x",
      code,
      reason: `test ${code}`,
      reconnect,
    });
  }

  /** Close the WebSocket without any SignalR notice. */
  drop() {
    this.ws.close();
  }

  async waitClosed() {
    await waitFor(() => this.closed, { label: `socket ${this.geo} closed` });
  }
}

/** Fake Azure SignalR service: POST .../negotiate + WebSocket upgrade. */
export class FakeSignalRServer {
  readonly sockets: FakeHubSocket[] = [];
  readonly negotiations: Array<{ authorization?: string; url: string }> = [];
  private server!: Server;
  private wss!: WebSocketServer;
  port = 0;
  private seq = 0;

  async start() {
    this.wss = new WebSocketServer({ noServer: true });
    this.server = createServer((req, res) => this.onRequest(req, res));
    this.server.on("upgrade", (req, socket, head) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.sockets.push(
          new FakeHubSocket(ws, {
            geo: url.searchParams.get("geo") ?? "?",
            token: req.headers.authorization?.replace(/^Bearer /, ""),
          }),
        );
      });
    });
    this.server.listen(0, "127.0.0.1");
    await once(this.server, "listening");
    this.port = (this.server.address() as AddressInfo).port;
  }

  private onRequest(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (req.method === "POST" && url.pathname === "/client/negotiate") {
      this.negotiations.push({ authorization: req.headers.authorization, url: req.url ?? "" });
      const n = ++this.seq;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          negotiateVersion: 1,
          connectionId: `neg-${n}`,
          connectionToken: `neg-token-${n}`,
          availableTransports: [{ transport: "WebSockets", transferFormats: ["Text", "Binary"] }],
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end();
  }

  socketsFor(geo: string) {
    return this.sockets.filter((s) => s.geo === geo);
  }

  async stop() {
    for (const s of this.sockets) {
      s.ws.terminate();
    }
    this.wss.close();
    this.server.closeAllConnections?.();
    await new Promise<void>((r) => this.server.close(() => r()));
  }
}

/** Fake ACS connect endpoint: POST /{geo}/v3/websockets/connect. */
export class FakeAcs {
  readonly calls: ConnectCall[] = [];
  private readonly behaviours = new Map<string, ConnectBehaviour[]>();
  private readonly defaults = new Map<string, ConnectBehaviour>();
  private server!: Server;
  port = 0;
  private seq = 0;

  constructor(private readonly signalr: FakeSignalRServer) {}

  async start() {
    this.server = createServer((req, res) => this.onRequest(req, res));
    this.server.listen(0, "127.0.0.1");
    await once(this.server, "listening");
    this.port = (this.server.address() as AddressInfo).port;
  }

  /** Queue one-shot behaviours for a geo (then the default applies). */
  queue(geo: MSTeamsSocketGeo, ...items: ConnectBehaviour[]) {
    this.behaviours.set(geo, [...(this.behaviours.get(geo) ?? []), ...items]);
  }

  setDefault(geo: MSTeamsSocketGeo, behaviour: ConnectBehaviour) {
    this.defaults.set(geo, behaviour);
  }

  connectUrlForGeo = (geo: MSTeamsSocketGeo) =>
    `http://127.0.0.1:${this.port}/${geo}/v3/websockets/connect`;

  callsFor(geo: string) {
    return this.calls.filter((c) => c.geo === geo);
  }

  private onRequest(req: IncomingMessage, res: ServerResponse) {
    const match = /^\/(amer|emea|apac)\/v3\/websockets\/connect$/.exec(req.url ?? "");
    if (req.method !== "POST" || !match) {
      res.statusCode = 404;
      res.end();
      return;
    }
    const geo = match[1] as MSTeamsSocketGeo;
    const call: ConnectCall = {
      geo,
      authorization: req.headers.authorization,
      replaces: req.headers["x-ms-socket-replaces-connection-id"] as string | undefined,
      contentLength: req.headers["content-length"],
    };
    this.calls.push(call);
    const queued = this.behaviours.get(geo);
    const behaviour = queued?.shift() ?? this.defaults.get(geo) ?? { kind: "ok" };
    if (behaviour.kind === "status") {
      res.statusCode = behaviour.status;
      if (behaviour.retryAfter) {
        res.setHeader("retry-after", behaviour.retryAfter);
      }
      res.end(JSON.stringify({ error: "fake" }));
      return;
    }
    const n = ++this.seq;
    call.socketToken = `socket-token-DO-NOT-LOG-${n}`;
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        url: `http://127.0.0.1:${this.signalr.port}/client/?hub=bothub&geo=${geo}&n=${n}`,
        accessToken: call.socketToken,
        expiresIn: behaviour.expiresIn ?? 3600,
        protocolVersion: 1,
      }),
    );
  }

  async stop() {
    this.server.closeAllConnections?.();
    await new Promise<void>((r) => this.server.close(() => r()));
  }
}

export type CapturedLog = { level: string; message: string; meta?: Record<string, unknown> };

export function createCapturingLogger() {
  const entries: CapturedLog[] = [];
  const push = (level: string) => (message: string, meta?: Record<string, unknown>) => {
    entries.push({ level, message, meta });
  };
  return {
    entries,
    log: { info: push("info"), error: push("error"), debug: push("debug") },
    text: () =>
      entries.map((e) => `${e.level} ${e.message} ${JSON.stringify(e.meta ?? {})}`).join("\n"),
  };
}

export function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
