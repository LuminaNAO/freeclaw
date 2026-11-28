import crypto from "node:crypto";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import type { OpenClawConfig } from "../../config/config.js";
import {
  DESKTOP_LINK_PATH,
  isUnspecifiedAddress,
  resolveDesktopLinkConfig,
} from "../../config/desktop-link.js";
import { onAgentEvent } from "../../infra/agent-events.js";
import { onDesktopDelivery } from "../../infra/desktop-delivery-events.js";
import { onRawToolPayload } from "../../infra/tool-raw-events.js";
import { rawDataToString } from "../../infra/ws.js";
import { resolveAssistantIdentity } from "../assistant-identity.js";
import { createDesktopLinkHub, type DesktopLinkHub, type DesktopSubscriber } from "./hub.js";
import {
  desktopChallengePayload,
  DESKTOP_PROTOCOL_VERSION,
  type DesktopServerMessage,
} from "./protocol.js";
import {
  createDesktopRosterCache,
  createSignalListGroups,
  type DesktopRosterCache,
} from "./rosters.js";
import { parseDesktopSessionTarget } from "./scope.js";
import { readDesktopSessionStatus } from "./session-status.js";
import { createDesktopLinkStore, type DesktopLinkStore, verifyDesktopSignature } from "./store.js";
import { loadDesktopLinkTls } from "./tls.js";

/**
 * docs/design/desktop-link.md §1-§4: the separate TLS WebSocket listener `/desktop`.
 * Started only when `gateway.desktopLink.enabled` is true and the config is valid.
 */

const MAX_MESSAGE_BYTES = 64 * 1024;
const AUTH_TIMEOUT_MS = 30_000;
const MAX_SUBSCRIBE_KEYS = 256;
const ROSTER_REFRESH_MS = 60_000;
const STATUS_POLL_MS = 2_000;

export type DesktopLinkServer = {
  port: number;
  host: string;
  fingerprintSha256: string;
  hub: DesktopLinkHub;
  rosters: DesktopRosterCache;
  store: DesktopLinkStore;
  /** §2 revoke: remove the device and drop its live connections. */
  revokeDevice: (deviceId: string) => Promise<{ removed: boolean; dropped: number }>;
  close: () => Promise<void>;
};

export type StartDesktopLinkParams = {
  config: OpenClawConfig;
  getConfig?: () => OpenClawConfig;
  store?: DesktopLinkStore;
  /** Injectable roster source (tests); defaults to signal-cli listGroups on enabled accounts. */
  listGroups?: () => Promise<unknown[]>;
  rosterWindowMs?: number;
  readStatus?: typeof readDesktopSessionStatus;
  /** How often status is re-read to send changes (default 2 s). */
  statusPollMs?: number;
  log?: { info: (msg: string) => void; warn: (msg: string) => void };
  now?: () => number;
};

/** §1: true only when a listening socket is bound to one explicit address (never a wildcard). */
export function isExplicitBoundAddress(address: AddressInfo | string | null): boolean {
  if (!address || typeof address !== "object" || typeof address.address !== "string") {
    return false;
  }
  return !isUnspecifiedAddress(address.address);
}

type ConnState =
  | { phase: "new" }
  | { phase: "challenged"; deviceId: string; nonce: string }
  | { phase: "ready"; sub: DesktopSubscriber };

function send(ws: WebSocket, msg: DesktopServerMessage) {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

function fail(ws: WebSocket, code: string, message: string, closeCode = 4400) {
  send(ws, { type: "error", code, message });
  ws.close(closeCode, code);
}

export async function startDesktopLinkServer(
  params: StartDesktopLinkParams,
): Promise<DesktopLinkServer | null> {
  const resolved = resolveDesktopLinkConfig(params.config.gateway?.desktopLink);
  if (!resolved) {
    return null;
  }
  // Defence in depth: the config schema already refuses these.
  if (isUnspecifiedAddress(resolved.bind)) {
    throw new Error("desktop link: refusing to bind 0.0.0.0 / ::");
  }
  const getConfig = params.getConfig ?? (() => params.config);
  const log = params.log;
  const tls = await loadDesktopLinkTls(resolved);
  const store = params.store ?? createDesktopLinkStore();
  const rosters = createDesktopRosterCache({
    listGroups: params.listGroups ?? createSignalListGroups(getConfig),
    windowMs: params.rosterWindowMs,
    now: params.now,
    log: log?.warn,
  });
  const hub = createDesktopLinkHub({
    rosters,
    readStatus: params.readStatus ?? readDesktopSessionStatus,
    redactPatterns: () => getConfig().logging?.redactPatterns,
    now: params.now,
  });
  const agentName = () => resolveAssistantIdentity({ cfg: getConfig() }).name;

  const httpsServer = https.createServer({ cert: tls.cert, key: tls.key }, (_req, res) => {
    // There is no other route on this listener.
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });

  httpsServer.on("upgrade", (req, socket, head) => {
    const pathname = (req.url ?? "").split("?")[0];
    if (pathname !== DESKTOP_LINK_PATH) {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });

  wss.on("connection", (ws: WebSocket) => {
    let state: ConnState = { phase: "new" };
    const authTimer = setTimeout(() => {
      if (state.phase !== "ready") {
        fail(ws, "auth-timeout", "authenticate within 30 seconds", 4408);
      }
    }, AUTH_TIMEOUT_MS);
    authTimer.unref?.();

    const cleanup = () => {
      clearTimeout(authTimer);
      if (state.phase === "ready") {
        hub.remove(state.sub);
      }
    };
    ws.on("close", cleanup);
    ws.on("error", cleanup);

    const becomeReady = (device: { deviceId: string; signalId: string }) => {
      const sub: DesktopSubscriber = {
        deviceId: device.deviceId,
        signalId: device.signalId,
        subscription: null,
        send: (msg) => send(ws, msg),
        close: (code, reason) => ws.close(code, reason),
      };
      state = { phase: "ready", sub };
      clearTimeout(authTimer);
      hub.add(sub);
      void rosters.refreshIfStale();
      return sub;
    };

    const handle = async (msg: Record<string, unknown>) => {
      const type = msg.type;
      if (state.phase === "new" && type === "pair") {
        const res = await store.claimPairToken({
          token: msg.token,
          deviceKey: msg.deviceKey,
          deviceName: msg.deviceName,
        });
        if (!res.ok) {
          fail(ws, res.reason, "pairing refused", 4401);
          return;
        }
        log?.info(`desktop link: paired device ${res.device.deviceId.slice(0, 12)}`);
        becomeReady(res.device);
        send(ws, {
          type: "paired",
          agent: agentName(),
          signalId: res.device.signalId,
          deviceId: res.device.deviceId,
        });
        return;
      }
      if (state.phase === "new" && type === "hello") {
        const deviceId = typeof msg.deviceId === "string" ? msg.deviceId.trim().toLowerCase() : "";
        if (!/^[0-9a-f]{64}$/.test(deviceId)) {
          fail(ws, "invalid-hello", "hello needs a deviceId", 4401);
          return;
        }
        // Always issue a challenge, known device or not: no device enumeration.
        const nonce = crypto.randomBytes(32).toString("base64url");
        state = { phase: "challenged", deviceId, nonce };
        send(ws, { type: "challenge", nonce });
        return;
      }
      if (state.phase === "challenged" && type === "prove") {
        const { deviceId, nonce } = state;
        const device = await store.getDevice(deviceId);
        if (
          !device ||
          !verifyDesktopSignature(device.deviceKey, desktopChallengePayload(nonce), msg.signature)
        ) {
          fail(ws, "invalid-proof", "challenge failed", 4401);
          return;
        }
        becomeReady(device);
        send(ws, {
          type: "ready",
          agent: agentName(),
          signalId: device.signalId,
          deviceId: device.deviceId,
          v: DESKTOP_PROTOCOL_VERSION,
        });
        return;
      }
      if (state.phase === "ready" && type === "subscribe") {
        const sub = state.sub;
        await rosters.refreshIfStale();
        if (msg.sessions === "all-mine") {
          sub.subscription = { mode: "all-mine" };
          send(ws, { type: "subscribed", mode: "all-mine", sessions: [], refused: [] });
          return;
        }
        if (!Array.isArray(msg.sessions) || msg.sessions.length > MAX_SUBSCRIBE_KEYS) {
          fail(ws, "invalid-subscribe", 'sessions must be a list of keys or "all-mine"');
          return;
        }
        const accepted: string[] = [];
        const refused: string[] = [];
        for (const raw of msg.sessions) {
          const key = typeof raw === "string" ? raw.trim().toLowerCase() : "";
          if (key && parseDesktopSessionTarget(key) && hub.isAllowed(sub, key)) {
            accepted.push(key);
          } else {
            refused.push(typeof raw === "string" ? raw : String(raw));
          }
        }
        sub.subscription = { mode: "list", keys: new Set(accepted) };
        send(ws, { type: "subscribed", mode: "list", sessions: accepted, refused });
        hub.sendInitialStatus(sub, accepted);
        return;
      }
      if (type === "ping") {
        ws.send(JSON.stringify({ type: "pong" }));
        return;
      }
      fail(ws, "unexpected-message", `unexpected message in phase ${state.phase}`);
    };

    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        fail(ws, "binary", "plain JSON text messages only");
        return;
      }
      let msg: unknown;
      try {
        msg = JSON.parse(rawDataToString(data));
      } catch {
        fail(ws, "invalid-json", "messages are plain JSON");
        return;
      }
      if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
        fail(ws, "invalid-message", "messages are JSON objects");
        return;
      }
      handle(msg as Record<string, unknown>).catch((err) => {
        log?.warn(`desktop link: message failed: ${String(err)}`);
        fail(ws, "internal", "internal error", 1011);
      });
    });
  });

  const offAgent = onAgentEvent((evt) => hub.handleAgentEvent(evt));
  const offDelivery = onDesktopDelivery((evt) => hub.handleDelivery(evt));
  const offRawTool = onRawToolPayload((payload) => hub.handleRawTool(payload));
  // Keep rosters fresh while devices are connected (fail closed when they go stale).
  const rosterTimer = setInterval(() => {
    if (hub.subscribers().length > 0) {
      void rosters.refreshIfStale();
    }
  }, ROSTER_REFRESH_MS);
  rosterTimer.unref?.();
  const statusTimer = setInterval(() => {
    if (hub.subscribers().length > 0) {
      hub.pollStatusChanges();
    }
  }, params.statusPollMs ?? STATUS_POLL_MS);
  statusTimer.unref?.();

  await new Promise<void>((resolve, reject) => {
    httpsServer.once("error", reject);
    httpsServer.listen(resolved.port, resolved.bind, () => {
      httpsServer.off("error", reject);
      resolve();
    });
  });
  const address = httpsServer.address() as AddressInfo;
  // Defence in depth (§1 "never 0.0.0.0"): check what the socket actually bound, not the config.
  if (!isExplicitBoundAddress(address)) {
    offAgent();
    offDelivery();
    offRawTool();
    clearInterval(rosterTimer);
    clearInterval(statusTimer);
    await new Promise<void>((resolve) => httpsServer.close(() => resolve()));
    throw new Error(
      `desktop link: refusing a wildcard listener (bound ${address?.address ?? "unknown"})`,
    );
  }
  log?.info(`desktop link listening on wss://${resolved.bind}:${address.port}${DESKTOP_LINK_PATH}`);

  return {
    port: address.port,
    host: resolved.bind,
    fingerprintSha256: tls.fingerprintSha256,
    hub,
    rosters,
    store,
    async revokeDevice(deviceId: string) {
      const removed = await store.revokeDevice(deviceId);
      const dropped = hub.dropDevice(deviceId);
      return { removed: Boolean(removed), dropped };
    },
    async close() {
      offAgent();
      offDelivery();
      offRawTool();
      clearInterval(rosterTimer);
      clearInterval(statusTimer);
      for (const client of wss.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => httpsServer.close(() => resolve()));
    },
  };
}
