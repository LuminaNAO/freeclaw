import crypto from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import { onCollaborationStatusChange } from "../../collaboration/manager.js";
import type { OpenClawConfig } from "../../config/config.js";
import {
  DESKTOP_LINK_PATH,
  isUnspecifiedAddress,
  resolveDesktopLinkConfig,
} from "../../config/desktop-link.js";
import { resolveStorePath } from "../../config/sessions/paths.js";
import { resolveSessionStoreTargets } from "../../config/sessions/targets.js";
import { onAgentEvent } from "../../infra/agent-events.js";
import { onDesktopDelivery } from "../../infra/desktop-delivery-events.js";
import { onRawToolPayload } from "../../infra/tool-raw-events.js";
import { rawDataToString } from "../../infra/ws.js";
import { queueDepthChanges, signalRosterActivity } from "../../sessions/status-events.js";
import { resolveAssistantIdentity } from "../assistant-identity.js";
import { createDesktopBlobStore, type DesktopBlobStore, isDesktopBlobId } from "./blobs.js";
import type { DesktopCanvasItem } from "./canvas.js";
import {
  type DesktopCommandRunner,
  type DesktopCommandStatus,
  type DesktopCommandResult,
  isDesktopCommand,
  runDesktopCommand,
} from "./commands.js";
import { normalizeCertSha256 } from "./desk.js";
import { createDesktopLinkHub, type DesktopLinkHub, type DesktopSubscriber } from "./hub.js";
import {
  DESKTOP_LINK_NO_PRIVATE_ADDRESS,
  DESKTOP_LINK_NO_PRIVATE_ADDRESS_REASON,
  DESKTOP_LINK_PORT_RANGE,
  ensureDesktopLinkTlsFiles,
  formatDesktopLinkListeningLine,
  pickPrivateAddress,
  resolveDesktopLinkPort,
} from "./listen-defaults.js";
import {
  createDesktopLogPulls,
  DESKTOP_LOGS_MAX_FRAME_BYTES,
  DesktopLogsError,
  type DesktopLogsQuery,
  type DesktopLogsResult,
} from "./logs.js";
import {
  desktopBlobChallengePayload,
  desktopChallengePayload,
  DESKTOP_PROTOCOL_VERSION,
  type DesktopScopeEntry,
  type DesktopStoredStatus,
  type DesktopServerMessage,
  type DesktopSubscribedMessage,
} from "./protocol.js";
import {
  createDesktopRosterCache,
  createSignalListGroups,
  type DesktopRosterCache,
} from "./rosters.js";
import { setDesktopLinkOffReason } from "./runtime.js";
import { buildDesktopScope, desktopScopeFingerprint } from "./scope-announce.js";
import { parseDesktopSessionTarget } from "./scope.js";
import { readDesktopSessionStatus } from "./session-status.js";
import { watchDesktopStatusStore } from "./status-store.js";
import {
  createDesktopLinkStore,
  type DesktopLinkStore,
  verifyDesktopSignature,
  normalizeDesktopDeviceKey,
  desktopDeviceIdFromKey,
} from "./store.js";
import { loadDesktopLinkTls } from "./tls.js";
import {
  acceptDesktopUpload,
  DESKTOP_UPLOAD_MAX_BYTES,
  DesktopUploadError,
  desktopUploadFrameLimit,
  parseDesktopUploadMessage,
} from "./uploads.js";

/**
 * docs/design/desktop-link.md §1-§4 and §6: the separate TLS WebSocket listener `/desktop`, and
 * on the same listener `GET /desktop/blob/<sha256>` for canvas files.
 * On by default: started unless `gateway.desktopLink.enabled` is false; unset bind, port and
 * TLS are picked at start (§1).
 */

const MAX_MESSAGE_BYTES = 64 * 1024;
const AUTH_TIMEOUT_MS = 30_000;
const MAX_SUBSCRIBE_KEYS = 256;
const STATUS_HIGH_WATER_BYTES = 1024 * 1024;
const BLOB_ROUTE_PREFIX = `${DESKTOP_LINK_PATH}/blob/`;
const BLOB_NONCE_TTL_MS = 60_000;
const MAX_BLOB_NONCES = 1024;
const BLOB_SWEEP_MS = 60 * 60_000;
const MAX_COMMAND_ID_CHARS = 128;
/** §10: a roster-change `subscribed` resend goes out at most once a minute per connection. */
const SCOPE_RESEND_MIN_MS = 60_000;

export type DesktopLinkServer = {
  port: number;
  host: string;
  fingerprintSha256: string;
  hub: DesktopLinkHub;
  rosters: DesktopRosterCache;
  store: DesktopLinkStore;
  blobs: DesktopBlobStore;
  /** §2 revoke: remove the device and drop its live connections. */
  revokeDevice: (deviceId: string) => Promise<{ removed: boolean; dropped: number }>;
  /**
   * §6: send a canvas item (or a clear) to the subscribed devices that may see `sessionKey`.
   * The item's blob is stored and announced to exactly those devices first. Returns the number
   * of devices reached; 0 means nothing was stored or sent.
   */
  publishCanvas: (params: PublishCanvasParams) => Promise<{ devices: number }>;
  /**
   * §7: send a `desk` event (open or close) to the subscribed devices that may see
   * `sessionKey`. The url must already have passed the §7 host and port rules
   * (`checkDeskUrl`). Returns the number of devices reached.
   */
  publishDesk: (params: PublishDeskParams) => Promise<{ devices: number }>;
  /**
   * The devices that may see `sessionKey` (the §3 scope of any connected, subscribed device),
   * after refreshing a stale roster or one that does not list the chat's group yet.
   */
  audienceFor: (sessionKey: string) => Promise<string[]>;
  /**
   * §13: pull the client log of the connected desktop that may see `sessionKey` (one pull at a
   * time per device). Rejects with DesktopLogsError; `no-desktop` when none is connected.
   */
  fetchLogs: (params: {
    sessionKey: string;
    query: DesktopLogsQuery;
  }) => Promise<DesktopLogsResult & { deviceId: string }>;
  close: () => Promise<void>;
};

export type PublishCanvasParams =
  | {
      sessionKey: string;
      op: "show";
      item: Omit<DesktopCanvasItem, "sha256" | "size">;
      blob: Buffer;
    }
  | { sessionKey: string; op: "clear" };

export type PublishDeskParams = {
  sessionKey: string;
  op: "open" | "close";
  url: string | null;
  reason: string | null;
  /** §7.1: the https desk's certificate SHA-256 (normalized to lowercase hex); null for http. */
  certSha256?: string | null;
};

export type StartDesktopLinkParams = {
  config: OpenClawConfig;
  getConfig?: () => OpenClawConfig;
  store?: DesktopLinkStore;
  /** Injectable roster source (tests); defaults to signal-cli listGroups on enabled accounts. */
  listGroups?: () => Promise<unknown[]>;
  rosterWindowMs?: number;
  readStatus?: (key: string) => DesktopStoredStatus;
  log?: { info: (msg: string) => void; warn: (msg: string) => void; debug?: (msg: string) => void };
  now?: () => number;
  /** Injectable blob store (tests); defaults to `<state>/desktop/blobs`. */
  blobs?: DesktopBlobStore;
  /** Max upload size (default 50 MB; tests lower it). */
  maxUploadBytes?: number;
  /** Session store override for upload transcript records (tests). */
  sessionStorePath?: string;
  /** §8: runs a desktop command (tests inject a fake); defaults to the chat commands' paths. */
  runCommand?: DesktopCommandRunner;
  /** §10: whether a session exists (tests inject one); defaults to the session store. */
  sessionExists?: (sessionKey: string) => boolean;
  /** §10: minimum gap between roster-change `subscribed` resends (default 60 s; tests lower it). */
  scopeResendMinMs?: number;
  /** §13: log pull inactivity timeout and total bound (tests lower them). */
  logsTimeoutMs?: number;
  logsMaxBytes?: number;
  /** §1: where an unset link port is picked (default 40850-40899; tests use another range). */
  portRange?: readonly [number, number];
  /** §1: where link.json and the self-signed pair live (default `<state>/desktop`). */
  stateDir?: string;
  /** §1: picks the bind when none is set (tests inject one); defaults to the host's interfaces. */
  pickBind?: () => string | null;
};

/** §1: true only when a listening socket is bound to one explicit address (never a wildcard). */
export function isExplicitBoundAddress(address: AddressInfo | string | null): boolean {
  if (!address || typeof address !== "object" || typeof address.address !== "string") {
    return false;
  }
  return !isUnspecifiedAddress(address.address);
}

type ConnState =
  | { phase: "closed" | "authenticating" }
  | { phase: "new" }
  | { phase: "challenged"; deviceId: string; nonce: string }
  | { phase: "ready"; sub: DesktopSubscriber; sessionToken: string };

function send(ws: WebSocket, msg: DesktopServerMessage) {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

/**
 * Raise one socket's incoming frame limit. ws has no public per-socket option; it keeps the
 * limit on the socket's receiver. If a ws upgrade changes that, this does nothing and uploads
 * over 64 kB fail closed (1009), which the upload tests catch.
 */
function setReceiverMaxPayload(ws: WebSocket, bytes: number) {
  // oxlint-disable-next-line no-underscore-dangle
  const receiver = (ws as unknown as { _receiver?: { _maxPayload?: unknown } })._receiver;
  // oxlint-disable-next-line no-underscore-dangle
  if (receiver && typeof receiver._maxPayload === "number") {
    // oxlint-disable-next-line no-underscore-dangle
    receiver._maxPayload = bytes;
  }
}

function fail(ws: WebSocket, code: string, message: string, closeCode = 4400) {
  send(ws, { type: "error", code, message });
  ws.close(closeCode, code);
}

export async function startDesktopLinkServer(
  params: StartDesktopLinkParams,
): Promise<DesktopLinkServer | null> {
  const linkCfg = resolveDesktopLinkConfig(params.config.gateway?.desktopLink);
  if (!linkCfg) {
    return null;
  }
  const log = params.log;
  const store = params.store ?? createDesktopLinkStore();
  const stateDir = params.stateDir ?? store.dir;
  // §1: an explicit bind is used as written; unset, a private address is picked.
  const bind = linkCfg.bind ?? (params.pickBind ?? pickPrivateAddress)();
  if (!bind) {
    log?.warn(DESKTOP_LINK_NO_PRIVATE_ADDRESS);
    setDesktopLinkOffReason(DESKTOP_LINK_NO_PRIVATE_ADDRESS_REASON);
    return null;
  }
  // Defence in depth: the config schema already refuses these.
  if (isUnspecifiedAddress(bind)) {
    throw new Error("desktop link: refusing to bind 0.0.0.0 / ::");
  }
  // §1: an explicit port is used as written; unset, the first free one in 40850-40899, kept.
  const portRange = params.portRange ?? DESKTOP_LINK_PORT_RANGE;
  const port =
    linkCfg.port ?? (await resolveDesktopLinkPort({ dir: stateDir, host: bind, range: portRange }));
  if (port === null) {
    throw new Error(
      `desktop link: no free port in ${portRange[0]}-${portRange[1]}; set gateway.desktopLink.port`,
    );
  }
  const tlsFiles =
    linkCfg.certFile && linkCfg.keyFile
      ? { certFile: linkCfg.certFile, keyFile: linkCfg.keyFile }
      : await ensureDesktopLinkTlsFiles(stateDir);
  const resolved = { ...linkCfg, bind, port, ...tlsFiles };
  const getConfig = params.getConfig ?? (() => params.config);
  const tls = await loadDesktopLinkTls(resolved);
  // §10: set below, once the hub exists; a roster load re-checks every device's scope.
  let onRosterRefresh: () => void = () => {};
  const rosters = createDesktopRosterCache({
    listGroups: params.listGroups ?? createSignalListGroups(getConfig),
    windowMs: params.rosterWindowMs,
    now: params.now,
    log: log?.warn,
    onRefresh: () => onRosterRefresh(),
  });
  let statusStore: Awaited<ReturnType<typeof watchDesktopStatusStore>> | undefined;
  const readStatus =
    params.readStatus ??
    ((key: string) => readDesktopSessionStatus(key, getConfig(), statusStore?.read(key)));
  const sessionExists =
    params.sessionExists ?? ((key: string) => statusStore?.exists(key) ?? false);
  const scopeResendMinMs = params.scopeResendMinMs ?? SCOPE_RESEND_MIN_MS;
  // Set below, once the scope state exists.
  let audienceMiss: (key: string) => void = () => {};
  const hub = createDesktopLinkHub({
    rosters,
    readStatus,
    debug: log?.debug,
    audienceMiss: (key) => audienceMiss(key),
    statusMinMs: params.config.gateway?.desktopLink?.statusMinMs,
    redactPatterns: () => getConfig().logging?.redactPatterns,
    now: params.now,
  });
  const agentName = () => resolveAssistantIdentity({ cfg: getConfig() }).name;
  const now = params.now ?? (() => Date.now());
  const blobs = params.blobs ?? createDesktopBlobStore();
  const maxUploadBytes = params.maxUploadBytes ?? DESKTOP_UPLOAD_MAX_BYTES;
  const uploadFrameLimit = desktopUploadFrameLimit(maxUploadBytes);
  const runCommand = params.runCommand ?? runDesktopCommand;

  /** §10: every chat in this human's scope, with status where the session exists. */
  const scopeFor = (signalId: string, includeStatus = true): DesktopScopeEntry[] =>
    buildDesktopScope({
      cfg: getConfig(),
      signalId,
      sharedGroups: rosters.sharedGroupsFor(signalId),
      rosters,
      sessionExists: includeStatus ? sessionExists : () => false,
      readStatus: hub.readStatus,
    });

  /**
   * §10: per subscribed connection, what its last `subscribed` said, so a roster change (a group
   * entering or leaving scope) can resend it, at most once a minute.
   */
  type ScopeState = {
    sub: DesktopSubscriber;
    mode: DesktopSubscribedMessage["mode"];
    sessions: string[];
    refused: string[];
    fingerprint: string;
    sentAt: number;
    timer: ReturnType<typeof setTimeout> | null;
  };
  const scopeStates = new Map<DesktopSubscriber, ScopeState>();

  const sendSubscribed = (state: ScopeState, scope: DesktopScopeEntry[], why = "roster-change") => {
    log?.info(
      `desktop link: ${why === "subscribe" ? "subscribe" : "scope-resend"} device=${state.sub.deviceId.slice(0, 12)} mode=${state.mode} sessions=${JSON.stringify(state.sessions)} scope=${scope.length} why=${why}`,
    );
    state.fingerprint = desktopScopeFingerprint(scope);
    state.sentAt = now();
    hub.sendSubscribed(
      state.sub,
      {
        type: "subscribed",
        agent: agentName(),
        mode: state.mode,
        sessions: state.sessions,
        refused: state.refused,
        scope,
      },
      why === "subscribe",
    );
  };

  const forgetScope = (sub: DesktopSubscriber) => {
    const state = scopeStates.get(sub);
    if (state?.timer) {
      clearTimeout(state.timer);
    }
    scopeStates.delete(sub);
  };

  const checkScope = (state: ScopeState) => {
    if (scopeStates.get(state.sub) !== state) {
      return;
    }
    const waitMs = state.sentAt + scopeResendMinMs - now();
    if (state.timer) {
      if (waitMs > 0) {
        return;
      }
      clearTimeout(state.timer);
      state.timer = null;
    }
    let scope = scopeFor(state.sub.signalId, false);
    if (desktopScopeFingerprint(scope) === state.fingerprint) {
      return;
    }
    if (waitMs <= 0) {
      sendSubscribed(state, scopeFor(state.sub.signalId));
      return;
    }
    // Too soon after the last one: send the scope as it is then (if it still differs).
    state.timer = setTimeout(() => {
      state.timer = null;
      if (scopeStates.get(state.sub) !== state) {
        return;
      }
      scope = scopeFor(state.sub.signalId, false);
      if (desktopScopeFingerprint(scope) !== state.fingerprint) {
        sendSubscribed(state, scopeFor(state.sub.signalId));
      }
    }, waitMs);
    state.timer.unref?.();
  };

  const checkAllScopes = () => {
    for (const state of scopeStates.values()) {
      try {
        checkScope(state);
      } catch (err) {
        log?.warn(`desktop link: scope check failed: ${String(err)}`);
      }
    }
  };
  onRosterRefresh = checkAllScopes;

  /**
   * A chat that is (now) in a device's scope but missing from what that device was last told:
   * announce it at once, not after the minute's roster-resend cap, so the status that follows
   * lands on a chat the app already lists (§12 rev rules: the scope delta, then the status).
   */
  const announceChat = (key: string) => {
    for (const state of scopeStates.values()) {
      if (!hub.isAllowed(state.sub, key)) {
        continue;
      }
      const scope = scopeFor(state.sub.signalId, false);
      if (
        !scope.some((entry) => entry.sessionKey === key) ||
        desktopScopeFingerprint(scope) === state.fingerprint
      ) {
        continue;
      }
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = null;
      }
      sendSubscribed(state, scopeFor(state.sub.signalId), "new-chat");
    }
  };

  /**
   * §3 rosters are cached and fail closed. A group created or joined after the last load, or any
   * group once the cache is stale, has no audience; one refresh (per group, at most every 10 s,
   * deduplicated by the cache) settles whether a connected device may see it.
   */
  const rosterMissAt = new Map<string, number>();
  const ROSTER_MISS_REFRESH_MS = 10_000;
  const refreshForChat = async (key: string): Promise<boolean> => {
    const target = parseDesktopSessionTarget(key);
    if (target?.kind !== "group" || rosters.knowsGroup(target.groupId)) {
      return false;
    }
    const last = rosterMissAt.get(target.groupId) ?? -Infinity;
    if (now() - last < ROSTER_MISS_REFRESH_MS) {
      return false;
    }
    if (rosterMissAt.size >= 1024) {
      rosterMissAt.clear();
    }
    rosterMissAt.set(target.groupId, now());
    await rosters.refresh();
    return true;
  };
  audienceMiss = (key) => {
    void refreshForChat(key).then((refreshed) => {
      if (refreshed && accepting) {
        announceChat(key);
        hub.statusChanged(key);
      }
    });
  };
  /** Before an agent tool looks for the audience of a chat (canvas, desk, logs). */
  const ensureAudienceFresh = async (key: string) => {
    await rosters.refreshIfStale();
    await refreshForChat(key);
  };

  const logPulls = createDesktopLogPulls({
    timeoutMs: params.logsTimeoutMs,
    maxTotalBytes: params.logsMaxBytes,
    log: log?.info,
  });
  // §6: a connection's session token, valid while that connection is open and authenticated.
  // Keyed by sha256 of the token so a lookup never compares secrets directly.
  const sessionTokens = new Map<string, { deviceId: string }>();
  const tokenKey = (token: string) => crypto.createHash("sha256").update(token).digest("hex");
  // §6: single-use nonces for the signed-challenge variant of the blob route.
  const blobNonces = new Map<string, number>();

  const issueBlobNonce = () => {
    const at = now();
    for (const [nonce, exp] of blobNonces) {
      if (exp <= at || blobNonces.size >= MAX_BLOB_NONCES) {
        blobNonces.delete(nonce);
      }
    }
    const nonce = crypto.randomBytes(32).toString("base64url");
    blobNonces.set(nonce, at + BLOB_NONCE_TTL_MS);
    return nonce;
  };

  /** The device a blob request is authorised as, or null. */
  const authoriseBlobRequest = async (
    req: IncomingMessage,
    sha256: string,
  ): Promise<string | null> => {
    const auth = req.headers.authorization ?? "";
    const bearer = /^Bearer ([A-Za-z0-9_-]{16,128})$/.exec(auth);
    if (bearer) {
      return sessionTokens.get(tokenKey(bearer[1]))?.deviceId ?? null;
    }
    const deviceId = String(req.headers["x-desktop-device"] ?? "").toLowerCase();
    const nonce = String(req.headers["x-desktop-nonce"] ?? "");
    const signature = String(req.headers["x-desktop-signature"] ?? "");
    if (!/^[0-9a-f]{64}$/.test(deviceId) || !nonce || !signature) {
      return null;
    }
    const exp = blobNonces.get(nonce);
    // Single use: a nonce is spent by any attempt, right or wrong.
    blobNonces.delete(nonce);
    if (exp === undefined || exp <= now()) {
      return null;
    }
    const device = await store.getDevice(deviceId);
    if (
      !device ||
      !verifyDesktopSignature(
        device.deviceKey,
        desktopBlobChallengePayload(nonce, sha256),
        signature,
      )
    ) {
      return null;
    }
    return device.deviceId;
  };

  const handleHttp = async (req: IncomingMessage, res: ServerResponse) => {
    const pathname = (req.url ?? "").split("?")[0];
    if (!pathname.startsWith(BLOB_ROUTE_PREFIX)) {
      // There is no other route on this listener.
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
      return;
    }
    const sha256 = pathname.slice(BLOB_ROUTE_PREFIX.length);
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { allow: "GET, HEAD", "content-type": "text/plain" });
      res.end("method not allowed");
      return;
    }
    if (!isDesktopBlobId(sha256)) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
      return;
    }
    const deviceId = await authoriseBlobRequest(req, sha256);
    if (!deviceId) {
      res.writeHead(401, {
        "content-type": "text/plain",
        "cache-control": "no-store",
        "www-authenticate": `FreeClawDesktop nonce="${issueBlobNonce()}"`,
      });
      res.end("unauthorised");
      return;
    }
    // Unknown, expired and "announced to another device" all answer the same.
    const found = await blobs.lookup(sha256, deviceId);
    if (!found) {
      res.writeHead(404, { "content-type": "text/plain", "cache-control": "no-store" });
      res.end("not found");
      return;
    }
    const { size, stream } = await blobs.open(found.filePath);
    const encodedName = encodeURIComponent(found.entry.name);
    res.writeHead(200, {
      "content-type": found.entry.mime,
      "content-length": String(size),
      "content-disposition": `attachment; filename*=UTF-8''${encodedName}`,
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    });
    if (req.method === "HEAD") {
      stream.destroy();
      res.end();
      return;
    }
    stream.on("error", () => res.destroy());
    stream.pipe(res);
  };

  const httpsServer = https.createServer({ cert: tls.cert, key: tls.key }, (req, res) => {
    handleHttp(req, res).catch((err) => {
      log?.warn(`desktop link: blob request failed: ${String(err)}`);
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "text/plain" });
      }
      res.end();
    });
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });

  let accepting = false;
  httpsServer.on("upgrade", (req, socket, head) => {
    if (!accepting) {
      socket.destroy();
      return;
    }
    const pathname = (req.url ?? "").split("?")[0];
    if (pathname !== DESKTOP_LINK_PATH) {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });

  wss.on("connection", (ws: WebSocket, req: IncomingMessage) => {
    const connectionId = crypto.randomBytes(6).toString("hex");
    let logDevice = "pending";
    let closeReason: string | undefined;
    const connectionLog = (text: string) =>
      log?.info(
        `desktop link: ${text} connection=${connectionId} device=${logDevice} remote=${req.socket.remoteAddress ?? "unknown"}`,
      );
    connectionLog("connect");
    const refuse = (socket: WebSocket, code: string, message: string, closeCode = 4400) => {
      closeReason = code;
      connectionLog(`${state.phase === "ready" ? "message" : "auth"} refused reason=${code}`);
      cleanup();
      fail(socket, code, message, closeCode);
    };
    let state: ConnState = { phase: "new" };
    const authTimer = setTimeout(() => {
      if (state.phase !== "ready") {
        refuse(ws, "auth-timeout", "authenticate within 30 seconds", 4408);
      }
    }, AUTH_TIMEOUT_MS);
    authTimer.unref?.();

    const cleanup = () => {
      clearTimeout(authTimer);
      if (state.phase === "ready") {
        logPulls.drop(state.sub);
        hub.remove(state.sub);
        forgetScope(state.sub);
        sessionTokens.delete(tokenKey(state.sessionToken));
      }
      state = { phase: "closed" };
    };
    ws.on("close", (code) => {
      connectionLog(`disconnect reason=${closeReason ?? `close-${code}`}`);
      cleanup();
    });
    ws.on("error", () => {
      closeReason ??= "socket-error";
      cleanup();
    });

    const live = () => state.phase !== "closed" && ws.readyState === ws.OPEN;
    const becomeReady = (device: { deviceId: string; signalId: string }) => {
      for (const previous of hub.subscribers()) {
        if (previous.deviceId === device.deviceId) {
          previous.close(4409, "connection replaced");
        }
      }
      logDevice = device.deviceId.slice(0, 12);
      connectionLog("connect identified; auth ok");
      const sub: DesktopSubscriber = {
        deviceId: device.deviceId,
        signalId: device.signalId,
        subscription: null,
        congested: () => ws.bufferedAmount > STATUS_HIGH_WATER_BYTES,
        send: (msg) => send(ws, msg),
        close: (code, reason) => {
          cleanup();
          closeReason = reason;
          ws.close(code, reason);
        },
      };
      const sessionToken = crypto.randomBytes(32).toString("base64url");
      sessionTokens.set(tokenKey(sessionToken), { deviceId: device.deviceId });
      state = { phase: "ready", sub, sessionToken };
      clearTimeout(authTimer);
      hub.add(sub);
      // §6 uploads: only an authenticated device may send frames larger than 64 kB (up to one
      // max upload; a §13 log chunk of 256 KiB fits well inside the default). ws has no
      // per-socket option, so raise this socket's receiver limit.
      setReceiverMaxPayload(ws, uploadFrameLimit);
      void rosters.refreshIfStale();
      return { sub, sessionToken };
    };

    /** §8: a Compact or Status button; only for a session in this device's scope (§3). */
    const handleCommand = async (sub: DesktopSubscriber, msg: Record<string, unknown>) => {
      const id =
        typeof msg.id === "string" || typeof msg.id === "number" ? String(msg.id).trim() : "";
      const sessionKey =
        typeof msg.sessionKey === "string" ? msg.sessionKey.trim().toLowerCase() : "";
      if (!id || id.length > MAX_COMMAND_ID_CHARS) {
        refuse(ws, "invalid-command", "a command needs an id");
        return;
      }
      const command = msg.command;
      const answer = (
        ok: boolean,
        text: string,
        status?: DesktopCommandStatus,
        models?: Pick<DesktopCommandResult, "current" | "choices">,
      ) => {
        // Audit (§8): one line per command. The command is logged only when it is a known one.
        log?.info(
          `desktop link: command device=${sub.deviceId.slice(0, 12)} session=${sessionKey || "-"} command=${isDesktopCommand(command) ? command : "invalid"} ok=${ok}`,
        );
        send(ws, {
          type: "command-result",
          id,
          sessionKey,
          ok,
          text,
          ...(status ? { status } : {}),
          ...(models?.current !== undefined
            ? { current: models.current, choices: models.choices }
            : {}),
        });
      };
      if (!isDesktopCommand(command)) {
        answer(false, 'unknown command (use "compact", "status", "models" or "set-model")');
        return;
      }
      await rosters.refreshIfStale();
      if (!live()) {
        return;
      }
      if (
        !sessionKey ||
        !parseDesktopSessionTarget(sessionKey) ||
        !hub.isAllowed(sub, sessionKey)
      ) {
        answer(false, "that chat is not one this device may see");
        return;
      }
      let result: Awaited<ReturnType<DesktopCommandRunner>>;
      try {
        result = await runCommand({
          sessionKey,
          command,
          signalId: sub.signalId,
          ...(command === "set-model" && typeof msg.model === "string" ? { model: msg.model } : {}),
        });
      } catch (err) {
        log?.warn(`desktop link: ${command} from a device failed: ${String(err)}`);
        answer(false, `${command} failed`);
        return;
      }
      answer(result.ok, result.text, result.status, result);
      if ((command === "compact" || command === "set-model") && result.ok) {
        hub.statusChanged(sessionKey);
      }
    };

    const handle = async (msg: Record<string, unknown>) => {
      const type = msg.type;
      if (state.phase === "new" && type === "pair") {
        const deviceKey = normalizeDesktopDeviceKey(msg.deviceKey);
        if (deviceKey) {
          logDevice = desktopDeviceIdFromKey(deviceKey).slice(0, 12);
        }
        connectionLog("connect identified");
        state = { phase: "authenticating" };
        const res = await store.claimPairToken({
          token: msg.token,
          deviceKey: msg.deviceKey,
          deviceName: msg.deviceName,
          signalDeviceId: msg.signalDeviceId,
        });
        if (!live()) {
          return;
        }
        if (!res.ok) {
          refuse(ws, res.reason, "pairing refused", 4401);
          return;
        }
        log?.info(`desktop link: paired device ${res.device.deviceId.slice(0, 12)}`);
        const { sessionToken } = becomeReady(res.device);
        send(ws, {
          type: "paired",
          agent: agentName(),
          signalId: res.device.signalId,
          deviceId: res.device.deviceId,
          sessionToken,
        });
        return;
      }
      if (state.phase === "new" && type === "hello") {
        const deviceId = typeof msg.deviceId === "string" ? msg.deviceId.trim().toLowerCase() : "";
        if (!/^[0-9a-f]{64}$/.test(deviceId)) {
          refuse(ws, "invalid-hello", "hello needs a deviceId", 4401);
          return;
        }
        logDevice = deviceId.slice(0, 12);
        connectionLog("connect identified");
        // Always issue a challenge, known device or not: no device enumeration.
        const nonce = crypto.randomBytes(32).toString("base64url");
        state = { phase: "challenged", deviceId, nonce };
        send(ws, { type: "challenge", nonce });
        return;
      }
      if (state.phase === "challenged" && type === "prove") {
        const { deviceId, nonce } = state;
        state = { phase: "authenticating" };
        const device = await store.getDevice(deviceId);
        if (!live()) {
          return;
        }
        if (
          !device ||
          !verifyDesktopSignature(device.deviceKey, desktopChallengePayload(nonce), msg.signature)
        ) {
          refuse(ws, "invalid-proof", "challenge failed", 4401);
          return;
        }
        const { sessionToken } = becomeReady(device);
        send(ws, {
          type: "ready",
          agent: agentName(),
          signalId: device.signalId,
          deviceId: device.deviceId,
          v: DESKTOP_PROTOCOL_VERSION,
          sessionToken,
        });
        return;
      }
      if (state.phase === "ready" && type === "subscribe") {
        const sub = state.sub;
        // A new subscribe replaces the last one: no roster-change resend of the old one.
        forgetScope(sub);
        await rosters.refreshIfStale();
        if (!live()) {
          return;
        }
        const announce = (
          mode: DesktopSubscribedMessage["mode"],
          sessions: string[],
          refused: string[],
        ) => {
          forgetScope(sub);
          const scopeState: ScopeState = {
            sub,
            mode,
            sessions,
            refused,
            fingerprint: "",
            sentAt: 0,
            timer: null,
          };
          scopeStates.set(sub, scopeState);
          sendSubscribed(scopeState, scopeFor(sub.signalId), "subscribe");
        };
        if (msg.sessions === "all-mine") {
          sub.subscription = { mode: "all-mine" };
          announce("all-mine", [], []);
          return;
        }
        if (!Array.isArray(msg.sessions) || msg.sessions.length > MAX_SUBSCRIBE_KEYS) {
          refuse(ws, "invalid-subscribe", 'sessions must be a list of keys or "all-mine"');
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
        announce("list", accepted, refused);
        return;
      }
      if (state.phase === "ready" && type === "upload") {
        const sub = state.sub;
        const rawKey =
          typeof msg.sessionKey === "string" ? msg.sessionKey.trim().toLowerCase() : "";
        const refuse = (code: string, message: string) =>
          send(ws, { type: "upload-refused", sessionKey: rawKey || null, code, message });
        await rosters.refreshIfStale();
        if (!live()) {
          return;
        }
        if (!rawKey || !parseDesktopSessionTarget(rawKey) || !hub.isAllowed(sub, rawKey)) {
          refuse("out-of-scope", "that chat is not one this device may see");
          return;
        }
        const parsed = parseDesktopUploadMessage(msg, maxUploadBytes);
        if (!parsed.ok) {
          refuse(parsed.code, parsed.message);
          return;
        }
        try {
          const upload = await acceptDesktopUpload({
            sessionKey: rawKey,
            deviceId: sub.deviceId,
            upload: parsed,
            maxBytes: maxUploadBytes,
            now,
            storePath: params.sessionStorePath,
          });
          send(ws, {
            type: "uploaded",
            sessionKey: rawKey,
            name: upload.name,
            mime: upload.mime,
            size: upload.size,
            sha256: upload.sha256,
          });
        } catch (err) {
          if (err instanceof DesktopUploadError) {
            refuse(err.code, err.message);
            return;
          }
          throw err;
        }
        return;
      }
      if (state.phase === "ready" && type === "command") {
        await handleCommand(state.sub, msg);
        return;
      }
      // §13: the reply to a `logs.fetch`. One that belongs to no running pull is ignored.
      if (state.phase === "ready" && type === "logs.chunk") {
        logPulls.chunk(state.sub, msg);
        return;
      }
      if (state.phase === "ready" && type === "logs.error") {
        logPulls.error(state.sub, msg);
        return;
      }
      if (type === "ping") {
        ws.send(JSON.stringify({ type: "pong" }));
        return;
      }
      refuse(ws, "unexpected-message", `unexpected message in phase ${state.phase}`);
    };

    ws.on("message", (data, isBinary) => {
      if (!live()) {
        return;
      }
      if (isBinary) {
        refuse(ws, "binary", "plain JSON text messages only");
        return;
      }
      const text = rawDataToString(data);
      let msg: unknown;
      try {
        msg = JSON.parse(text);
      } catch {
        refuse(ws, "invalid-json", "messages are plain JSON");
        return;
      }
      if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
        refuse(ws, "invalid-message", "messages are JSON objects");
        return;
      }
      // Only an upload, or a §13 log chunk (256 KiB of data), may exceed the 64 kB limit.
      const msgType = (msg as { type?: unknown }).type;
      const bytes = Buffer.byteLength(text, "utf8");
      if (
        msgType !== "upload" &&
        bytes > (msgType === "logs.chunk" ? DESKTOP_LOGS_MAX_FRAME_BYTES : MAX_MESSAGE_BYTES)
      ) {
        refuse(ws, "too-large", "message too large", 1009);
        return;
      }
      handle(msg as Record<string, unknown>).catch((err) => {
        log?.warn(`desktop link: message failed: ${String(err)}`);
        refuse(ws, "internal", "internal error", 1011);
      });
    });
  });

  const sweepBlobs = () => {
    blobs.sweep().catch((err) => log?.warn(`desktop link: blob sweep failed: ${String(err)}`));
  };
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
    await new Promise<void>((resolve) => httpsServer.close(() => resolve()));
    throw new Error(
      `desktop link: refusing a wildcard listener (bound ${address?.address ?? "unknown"})`,
    );
  }
  try {
    statusStore = await watchDesktopStatusStore({
      paths: params.sessionStorePath
        ? [params.sessionStorePath]
        : resolveSessionStoreTargets(getConfig(), { allAgents: true }).map((t) => t.storePath),
      pathForAgent: (id) =>
        params.sessionStorePath ?? resolveStorePath(getConfig().session?.store, { agentId: id }),
      changed: hub.statusChanged,
      warn: log?.warn,
    });
  } catch (err) {
    for (const client of wss.clients) {
      client.terminate();
    }
    await new Promise<void>((resolve) => httpsServer.close(() => resolve()));
    throw err;
  }
  const offAgent = onAgentEvent((evt) => hub.handleAgentEvent(evt));
  const offDelivery = onDesktopDelivery((evt) => hub.handleDelivery(evt));
  const offRawTool = onRawToolPayload((payload) => hub.handleRawTool(payload));
  // collaboration-mode §1: the status carries the collaboration watch; push it when it changes.
  const offCollaboration = onCollaborationStatusChange((key) => hub.statusChanged(key));
  const offQueue = queueDepthChanges.listen(hub.statusChanged);
  const offRoster = signalRosterActivity.listen((membershipChanged) => {
    if (hub.subscribers().length) {
      void (membershipChanged ? rosters.refresh() : rosters.refreshIfStale());
    }
  });
  sweepBlobs();
  const blobTimer = setInterval(sweepBlobs, BLOB_SWEEP_MS);
  blobTimer.unref?.();

  accepting = true;
  setDesktopLinkOffReason(null);
  // §1.1: the address and port it is on, and whether the port is inside 40700-40900.
  log?.info(formatDesktopLinkListeningLine(resolved.bind, address.port));

  return {
    port: address.port,
    host: resolved.bind,
    fingerprintSha256: tls.fingerprintSha256,
    hub,
    rosters,
    store,
    blobs,
    async revokeDevice(deviceId: string) {
      const removed = await store.revokeDevice(deviceId);
      const dropped = hub.dropDevice(deviceId);
      await blobs.forgetDevice(deviceId);
      return { removed: Boolean(removed), dropped };
    },
    async publishCanvas(publish: PublishCanvasParams) {
      const sessionKey = publish.sessionKey.trim().toLowerCase();
      if (!parseDesktopSessionTarget(sessionKey)) {
        return { devices: 0 };
      }
      await ensureAudienceFresh(sessionKey);
      const deviceIds = hub.audienceDevices(sessionKey, { entireScope: true });
      if (deviceIds.length === 0) {
        return { devices: 0 };
      }
      if (publish.op === "clear") {
        return { devices: hub.sendScoped({ type: "canvas", sessionKey, op: "clear" }, deviceIds) };
      }
      const entry = await blobs.announce({
        buffer: publish.blob,
        mime: publish.item.mime,
        name: publish.item.name,
        deviceIds,
      });
      const item: DesktopCanvasItem = {
        ...publish.item,
        size: entry.size,
        sha256: entry.sha256,
      };
      return {
        devices: hub.sendScoped({ type: "canvas", sessionKey, op: "show", item }, deviceIds),
      };
    },
    async publishDesk(publish: PublishDeskParams) {
      const sessionKey = publish.sessionKey.trim().toLowerCase();
      if (!parseDesktopSessionTarget(sessionKey)) {
        return { devices: 0 };
      }
      await ensureAudienceFresh(sessionKey);
      const deviceIds = hub.audienceDevices(sessionKey);
      if (deviceIds.length === 0) {
        return { devices: 0 };
      }
      return {
        devices: hub.sendScoped(
          {
            type: "desk",
            sessionKey,
            op: publish.op,
            url: publish.url,
            reason: publish.reason,
            certSha256: normalizeCertSha256(publish.certSha256),
            at: now(),
          },
          deviceIds,
        ),
      };
    },
    async audienceFor(rawKey: string) {
      const sessionKey = rawKey.trim().toLowerCase();
      if (!parseDesktopSessionTarget(sessionKey)) {
        return [];
      }
      await ensureAudienceFresh(sessionKey);
      return hub.audienceDevices(sessionKey, { entireScope: true });
    },
    async fetchLogs({ sessionKey: rawKey, query }) {
      const sessionKey = rawKey.trim().toLowerCase();
      if (!parseDesktopSessionTarget(sessionKey)) {
        throw new DesktopLogsError(
          "disconnected",
          "no FreeClaw Desktop is connected for this chat",
        );
      }
      await ensureAudienceFresh(sessionKey);
      const deviceIds = hub.audienceDevices(sessionKey, { entireScope: true });
      // One device per pull; prefer one that is not busy.
      const deviceId = deviceIds.find((id) => !logPulls.busy(id)) ?? deviceIds[0];
      const sub = deviceId ? hub.subscriberFor(deviceId) : undefined;
      if (!deviceId || !sub) {
        throw new DesktopLogsError(
          "disconnected",
          "no FreeClaw Desktop is connected for this chat",
        );
      }
      const result = await logPulls.start({
        deviceId,
        owner: sub,
        send: (msg) => sub.send(msg),
        query,
      });
      return { ...result, deviceId };
    },
    async close() {
      accepting = false;
      logPulls.closeAll();
      offQueue();
      offRoster();
      statusStore?.close();
      offAgent();
      offDelivery();
      offRawTool();
      offCollaboration();
      for (const sub of Array.from(scopeStates.keys())) {
        forgetScope(sub);
      }
      clearInterval(blobTimer);
      for (const client of wss.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => httpsServer.close(() => resolve()));
    },
  };
}
