import { Server as NetServer } from "node:net";
import type { OpenClawConfig, RuntimeEnv } from "openclaw/plugin-sdk/msteams";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MSTeamsConversationStore } from "./conversation-store.js";
import type { MSTeamsPollStore } from "./polls.js";
import {
  createCapturingLogger,
  FakeAcs,
  FakeSignalRServer,
  TEST_APP_ID,
  TEST_APP_SECRET,
  TEST_BOT_TOKEN,
  waitFor,
} from "./socket-test-harness.js";

const h = vi.hoisted(() => ({
  expressImported: { value: false },
  acsUrl: { value: (_geo: string): string => "" },
  logger: { value: undefined as unknown },
  runCalls: [] as unknown[],
  processCalls: [] as Array<{ req: unknown }>,
  invokeResponse: { value: undefined as { status: number; body?: unknown } | undefined },
  throwInHandler: { value: false },
  scopes: [] as string[],
}));

vi.mock("openclaw/plugin-sdk/msteams", () => ({
  DEFAULT_WEBHOOK_MAX_BODY_BYTES: 1024 * 1024,
  normalizeSecretInputString: (value: unknown) =>
    typeof value === "string" && value.trim() ? value.trim() : undefined,
  hasConfiguredSecretInput: (value: unknown) =>
    typeof value === "string" && value.trim().length > 0,
  normalizeResolvedSecretInputString: (params: { value?: unknown }) =>
    typeof params?.value === "string" && params.value.trim() ? params.value.trim() : undefined,
  keepHttpServerTaskAlive: vi.fn(async () => {
    throw new Error("keepHttpServerTaskAlive must not run in socket mode");
  }),
  mergeAllowlist: (params: { existing?: string[]; additions?: string[] }) =>
    Array.from(new Set([...(params.existing ?? []), ...(params.additions ?? [])])),
  summarizeMapping: vi.fn(),
}));

vi.mock("express", () => {
  h.expressImported.value = true;
  throw new Error("express must not be loaded in socket mode");
});

vi.mock("./resolve-allowlist.js", () => ({
  resolveMSTeamsChannelAllowlist: vi.fn(async () => []),
  resolveMSTeamsUserAllowlist: vi.fn(async () => []),
}));

// The same handler registration the HTTP path uses; we observe that run() is what
// the adapter calls for socket envelopes.
vi.mock("./monitor-handler.js", () => ({
  registerMSTeamsHandlers: (handler: { run?: (ctx: unknown) => Promise<void> }) => {
    handler.run = async (ctx: unknown) => {
      h.runCalls.push(ctx);
      if (h.throwInHandler.value) {
        throw new Error("handler exploded");
      }
    };
    return handler;
  },
}));

vi.mock("./sdk.js", () => ({
  createMSTeamsAdapter: () => ({
    // Mirrors CloudAdapter.process: build a context from req.body, run logic, write res.
    process: async (
      req: { body: Record<string, unknown> },
      res: {
        status: (n: number) => unknown;
        send: (b: unknown) => unknown;
        end: () => unknown;
        setHeader: (k: string, v: string) => unknown;
      },
      logic: (ctx: unknown) => Promise<void>,
    ) => {
      h.processCalls.push({ req });
      await logic({ activity: req.body });
      const invoke =
        req.body.type === "invoke" ? (h.invokeResponse.value ?? { status: 501 }) : undefined;
      res.status(invoke?.status ?? 200);
      if (invoke?.body) {
        res.setHeader("content-type", "application/json");
        res.send(invoke.body);
      }
      res.end();
    },
  }),
  loadMSTeamsSdkWithAuth: async () => ({
    sdk: {
      ActivityHandler: class {
        run = async () => {};
      },
      MsalTokenProvider: class {
        async getAccessToken(scope: string) {
          h.scopes.push(scope);
          return "bot-token-DO-NOT-LOG-4f1c"; // pragma: allowlist secret
        }
      },
      authorizeJWT: () => {
        throw new Error("authorizeJWT must not be used in socket mode");
      },
    },
    authConfig: {},
  }),
}));

vi.mock("./runtime.js", () => ({
  getMSTeamsRuntime: () => ({
    logging: {
      getChildLogger: () => h.logger.value,
    },
    channel: {
      text: {
        resolveTextChunkLimit: () => 4000,
      },
    },
  }),
}));

vi.mock("./socket-monitor.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("./socket-monitor.js")>();
  return {
    ...mod,
    runMSTeamsSocketDelivery: (opts: Parameters<typeof mod.runMSTeamsSocketDelivery>[0]) =>
      mod.runMSTeamsSocketDelivery({
        ...opts,
        socketOverrides: { connectUrlForGeo: (geo) => h.acsUrl.value(geo) },
      }),
  };
});

import { monitorMSTeamsProvider } from "./monitor.js";

function createConfig(geos?: Array<"amer" | "emea" | "apac">): OpenClawConfig {
  return {
    channels: {
      msteams: {
        enabled: true,
        appId: TEST_APP_ID,
        appPassword: TEST_APP_SECRET,
        tenantId: "tenant-placeholder",
        delivery: "socket",
        webhook: { port: 3978 },
        ...(geos ? { socket: { geos } } : {}),
      },
    },
  } as OpenClawConfig;
}

function createRuntime(): RuntimeEnv {
  return {
    log: vi.fn(),
    error: vi.fn(),
    exit: (code: number): never => {
      throw new Error(`exit ${code}`);
    },
  };
}

let signalr: FakeSignalRServer;
let acs: FakeAcs;
let logger: ReturnType<typeof createCapturingLogger>;

beforeEach(async () => {
  signalr = new FakeSignalRServer();
  await signalr.start();
  acs = new FakeAcs(signalr);
  await acs.start();
  h.acsUrl.value = (geo) => acs.connectUrlForGeo(geo as "amer");
  logger = createCapturingLogger();
  h.logger.value = logger.log;
  h.runCalls.length = 0;
  h.processCalls.length = 0;
  h.scopes.length = 0;
  h.invokeResponse.value = undefined;
  h.throwInHandler.value = false;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await acs.stop();
  await signalr.stop();
  const text = logger.text();
  expect(text).not.toContain(TEST_BOT_TOKEN);
  expect(text).not.toContain(TEST_APP_SECRET);
  expect(text).not.toMatch(/socket-token-DO-NOT-LOG/);
});

function envelope(
  type: "activity" | "invoke",
  envelopeId: string,
  payload: Record<string, unknown>,
) {
  return {
    protocolVersion: 1,
    type,
    envelopeId,
    botKey: TEST_APP_ID,
    cv: "cv",
    deadlineMs: 25000,
    headers: { "x-ms-conversation-id": ["19:conv"], authorization: ["Bearer should-be-dropped"] },
    payload,
  };
}

describe("monitorMSTeamsProvider delivery=socket", () => {
  it("opens no HTTP listener, binds no port and does not load express", async () => {
    const listenSpy = vi.spyOn(NetServer.prototype, "listen");
    const abort = new AbortController();
    const statuses: unknown[] = [];
    const task = monitorMSTeamsProvider({
      cfg: createConfig(["amer", "emea", "apac"]),
      runtime: createRuntime(),
      abortSignal: abort.signal,
      conversationStore: {} as MSTeamsConversationStore,
      pollStore: {} as MSTeamsPollStore,
      onSocketStatus: (patch) => statuses.push(patch),
    });
    await waitFor(() => acs.calls.length === 3, { label: "three geo connects" });
    await waitFor(() => signalr.sockets.length === 3 && signalr.sockets.every((s) => s.handshake));
    signalr.sockets.forEach((s, i) => s.ready(`conn-${i}`));
    await waitFor(() => statuses.some((s) => (s as { connected: boolean }).connected));

    expect(listenSpy).not.toHaveBeenCalled();
    expect(h.expressImported.value).toBe(false);
    expect(acs.calls.map((c) => c.geo).toSorted()).toEqual(["amer", "apac", "emea"]);
    // Bot Framework scope (the token provider appends /.default).
    expect(h.scopes.every((s) => s === "https://api.botframework.com")).toBe(true);

    abort.abort();
    await expect(task).resolves.toMatchObject({ app: null });
    expect(listenSpy).not.toHaveBeenCalled();
    await waitFor(() => signalr.sockets.every((s) => s.closed));
  });

  it("routes envelopes through the same adapter.process + handler.run path as HTTP", async () => {
    const abort = new AbortController();
    const task = monitorMSTeamsProvider({
      cfg: createConfig(["emea"]),
      runtime: createRuntime(),
      abortSignal: abort.signal,
      conversationStore: {} as MSTeamsConversationStore,
      pollStore: {} as MSTeamsPollStore,
    });
    await waitFor(() => signalr.sockets[0]?.handshake !== undefined);
    const sock = signalr.sockets[0]!;
    sock.ready("conn-e");
    await waitFor(() => logger.entries.some((e) => e.message.includes("ready (conn-e)")));

    const payload = {
      type: "message",
      text: "hello",
      conversation: { id: "19:conv" },
      serviceUrl: "https://service.invalid/emea/",
    };
    const reply = await sock.invoke("Activity", envelope("activity", "env-1", payload));
    expect(reply.result).toMatchObject({ protocolVersion: 1, envelopeId: "env-1", status: 200 });
    expect(h.processCalls).toHaveLength(1);
    const req = h.processCalls[0]!.req as {
      body: unknown;
      headers: Record<string, unknown>;
      user: { aud: string };
    };
    expect(req.body).toEqual(payload);
    expect(req.user.aud).toBe(TEST_APP_ID);
    expect(req.headers["x-ms-conversation-id"]).toEqual(["19:conv"]);
    expect(req.headers).not.toHaveProperty("authorization");
    expect(h.runCalls).toEqual([{ activity: payload }]);

    // Invoke: status and body from the pipeline's invoke response.
    h.invokeResponse.value = { status: 200, body: { statusCode: 200, value: "Done" } };
    const inv = await sock.invoke(
      "Activity",
      envelope("invoke", "env-2", {
        type: "invoke",
        name: "adaptiveCard/action",
        conversation: { id: "19:conv" },
      }),
    );
    expect(inv.result).toMatchObject({
      envelopeId: "env-2",
      status: 200,
      body: { statusCode: 200, value: "Done" },
    });

    // Handler failure -> 500.
    h.throwInHandler.value = true;
    const failed = await sock.invoke(
      "Activity",
      envelope("activity", "env-3", { type: "message", conversation: { id: "19:conv" } }),
    );
    expect(failed.result).toMatchObject({ envelopeId: "env-3", status: 500 });

    abort.abort();
    await task;
  });
});
