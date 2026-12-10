import type { OpenClawConfig, RuntimeEnv } from "openclaw/plugin-sdk/msteams";
import type { MSTeamsConversationStore } from "./conversation-store.js";
import type { MSTeamsAdapter } from "./messenger.js";
import { registerMSTeamsHandlers, type MSTeamsActivityHandler } from "./monitor-handler.js";
import type { MSTeamsMonitorLogger } from "./monitor-types.js";
import type { MSTeamsPollStore } from "./polls.js";
import { createMSTeamsAdapter, loadMSTeamsSdkWithAuth } from "./sdk.js";
import { createMSTeamsSocketActivityHandler } from "./socket-delivery.js";
import {
  createMSTeamsSocketMode,
  MSTEAMS_SOCKET_GEOS,
  type MSTeamsSocketModeOptions,
  type MSTeamsSocketStatus,
} from "./socket-mode.js";
import type { MSTeamsCredentials } from "./token.js";

/** Scope root for the Bot Framework token (the provider appends /.default). */
const BOT_FRAMEWORK_SCOPE = "https://api.botframework.com";

export type MSTeamsSocketStatusPatch = {
  connected: boolean;
  lastConnectedAt?: number | null;
  lastError?: string | null;
  mode: "socket";
  socket: MSTeamsSocketStatus;
};

export type RunMSTeamsSocketDeliveryOpts = {
  cfg: OpenClawConfig;
  runtime: RuntimeEnv;
  creds: MSTeamsCredentials;
  textLimit: number;
  mediaMaxBytes: number;
  conversationStore: MSTeamsConversationStore;
  pollStore: MSTeamsPollStore;
  log: MSTeamsMonitorLogger;
  abortSignal?: AbortSignal;
  onStatus?: (patch: MSTeamsSocketStatusPatch) => void;
  /** Test seams forwarded to the socket client. */
  socketOverrides?: Partial<
    Pick<
      MSTeamsSocketModeOptions,
      "connectUrlForGeo" | "fetchImpl" | "clock" | "random" | "signalr" | "getBotToken"
    >
  >;
};

export function toMSTeamsSocketStatusPatch(status: MSTeamsSocketStatus): MSTeamsSocketStatusPatch {
  const readyAt = status.geos
    .map((g) => (g.state === "ready" ? g.lastReadyAt : undefined))
    .filter((v): v is number => typeof v === "number");
  const stopped = status.geos.filter((g) => g.state === "stopped");
  return {
    connected: status.connected,
    ...(readyAt.length > 0 ? { lastConnectedAt: Math.max(...readyAt) } : {}),
    ...(!status.connected && stopped.length === status.geos.length && stopped.length > 0
      ? { lastError: `all geos stopped (${stopped.map((g) => g.lastDisconnect).join("; ")})` }
      : {}),
    mode: "socket",
    socket: status,
  };
}

/**
 * Socket delivery: no HTTP listener. Builds the same adapter + activity handler as the
 * webhook path and feeds it from ACS sockets. Resolves when aborted.
 */
export async function runMSTeamsSocketDelivery(
  opts: RunMSTeamsSocketDeliveryOpts,
): Promise<{ app: null; shutdown: () => Promise<void> }> {
  const { cfg, creds, log } = opts;
  const msteamsCfg = cfg.channels?.msteams;
  const geos = msteamsCfg?.socket?.geos?.length ? msteamsCfg.socket.geos : MSTEAMS_SOCKET_GEOS;

  log.info(`starting provider (socket mode, geos ${geos.join(",")})`);

  const { sdk, authConfig } = await loadMSTeamsSdkWithAuth(creds);
  const { ActivityHandler, MsalTokenProvider } = sdk;
  const tokenProvider = new MsalTokenProvider(authConfig);
  const adapter = createMSTeamsAdapter(authConfig, sdk);

  const handler = registerMSTeamsHandlers(new ActivityHandler() as MSTeamsActivityHandler, {
    cfg,
    runtime: opts.runtime,
    appId: creds.appId,
    adapter: adapter as unknown as MSTeamsAdapter,
    tokenProvider,
    textLimit: opts.textLimit,
    mediaMaxBytes: opts.mediaMaxBytes,
    conversationStore: opts.conversationStore,
    pollStore: opts.pollStore,
    log,
  });

  const socketMode = createMSTeamsSocketMode({
    appId: creds.appId,
    geos,
    getBotToken: async () => await tokenProvider.getAccessToken(BOT_FRAMEWORK_SCOPE),
    handleActivity: createMSTeamsSocketActivityHandler({
      appId: creds.appId,
      adapter: adapter as unknown as MSTeamsAdapter,
      handler,
    }),
    log,
    onStatus: (status) => opts.onStatus?.(toMSTeamsSocketStatusPatch(status)),
    ...opts.socketOverrides,
  });

  let shutdownPromise: Promise<void> | undefined;
  const shutdown = async () => {
    shutdownPromise ??= (async () => {
      log.info("shutting down msteams provider");
      await socketMode.stop();
    })();
    await shutdownPromise;
  };

  socketMode.start();

  // Keep this task alive until abort so the gateway does not treat startup as exit.
  await new Promise<void>((resolve) => {
    if (!opts.abortSignal) {
      return;
    }
    if (opts.abortSignal.aborted) {
      resolve();
      return;
    }
    opts.abortSignal.addEventListener("abort", () => resolve(), { once: true });
  });
  await shutdown();

  return { app: null, shutdown };
}
