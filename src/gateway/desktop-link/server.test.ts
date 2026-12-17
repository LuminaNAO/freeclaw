import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import {
  handleToolExecutionEnd,
  handleToolExecutionStart,
  handleToolExecutionUpdate,
} from "../../agents/pi-embedded-subscribe.handlers.tools.js";
import {
  createCollaborationManager,
  readCollaborationStatus,
  setCollaborationManagerForTest,
} from "../../collaboration/manager.js";
import type { OpenClawConfig } from "../../config/config.js";
import {
  clearAgentRunContext,
  emitAgentEvent,
  registerAgentRunContext,
  resetAgentRunContextForTest,
} from "../../infra/agent-events.js";
import { emitDesktopDelivery } from "../../infra/desktop-delivery-events.js";
import { rawDataToString } from "../../infra/ws.js";
import { getDeterministicFreePortBlock } from "../../test-utils/ports.js";
import { desktopLinkHandlers } from "../server-methods/desktop-link.js";
import { DESKTOP_LINK_NO_PRIVATE_ADDRESS } from "./listen-defaults.js";
import { desktopChallengePayload, type DesktopStatus } from "./protocol.js";
import {
  getDesktopLinkOffReason,
  setActiveDesktopLinkServer,
  setDesktopLinkOffReason,
} from "./runtime.js";
import {
  isExplicitBoundAddress,
  startDesktopLinkServer,
  type DesktopLinkServer,
} from "./server.js";
import { createDesktopLinkStore } from "./store.js";
import { makeDeviceKeyPair, makeSelfSignedCert, makeTempDir } from "./test-helpers.js";

const A = "uuid:00000000-0000-4000-8000-00000000000a";
const B = "uuid:00000000-0000-4000-8000-00000000000b";
const A_DM = `agent:main:signal:direct:${A}`;
const B_DM = `agent:main:signal:direct:${B}`;
const GROUP_AB = "agent:main:signal:group:groupab";
const GROUP_B = "agent:main:signal:group:groupb";
const CRON_KEY = "agent:main:cron:nightly";
const SUBAGENT_KEY = "agent:main:subagent:0000";

type Msg = Record<string, unknown> & { type: string };

class Client {
  readonly ws: WebSocket;
  readonly messages: Msg[] = [];
  private waiters: Array<() => void> = [];
  closed: { code: number; reason: string } | null = null;

  constructor(url: string, fp: string) {
    // Self-signed: trust comes from pinning the fingerprint below, as the app does.
    this.ws = new WebSocket(url, { rejectUnauthorized: false });
    // Pin the certificate the way the app does: compare its SHA-256 with `fp`.
    this.ws.on("upgrade", (res) => {
      const socket = res.socket as import("node:tls").TLSSocket;
      const got = socket.getPeerCertificate().fingerprint256?.replaceAll(":", "").toLowerCase();
      if (got !== fp) {
        this.ws.terminate();
      }
    });
    this.ws.on("message", (data) => {
      this.messages.push(JSON.parse(rawDataToString(data)) as Msg);
      this.flush();
    });
    this.ws.on("close", (code, reason) => {
      this.closed = { code, reason: reason.toString() };
      this.flush();
    });
  }

  private flush() {
    for (const w of this.waiters.splice(0)) {
      w();
    }
  }

  async open() {
    if (this.ws.readyState === WebSocket.OPEN) {
      return;
    }
    await new Promise<void>((resolve, reject) => {
      this.ws.once("open", () => resolve());
      this.ws.once("error", reject);
    });
  }

  send(msg: unknown) {
    this.ws.send(JSON.stringify(msg));
  }

  async waitFor(pred: (m: Msg) => boolean, timeoutMs = 3000): Promise<Msg> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const hit = this.messages.find(pred);
      if (hit) {
        return hit;
      }
      if (this.closed) {
        throw new Error(`closed ${this.closed.code} ${this.closed.reason}`);
      }
      if (Date.now() > deadline) {
        throw new Error(`timeout; got ${JSON.stringify(this.messages.map((m) => m.type))}`);
      }
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 50);
        this.waiters.push(() => {
          clearTimeout(t);
          resolve();
        });
      });
    }
  }

  async waitClosed(timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs;
    while (!this.closed && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    return this.closed;
  }

  ofType(type: string) {
    return this.messages.filter((m) => m.type === type);
  }

  close() {
    this.ws.terminate();
  }
}

/** A small real flush so in-flight frames arrive (negative checks). */
const settle = () => new Promise((r) => setTimeout(r, 150));

let dir: string;
let server: DesktopLinkServer | null = null;
let clients: Client[] = [];
let rosterGroups: unknown[];
let nowMs: number;
let queueDepth = 0;

function statusFor(sessionKey: string): DesktopStatus {
  return {
    sessionKey,
    model: "provider-x/model-y",
    modelAlias: "fast",
    thinking: "low",
    contextUsed: 1200,
    contextLimit: 200000,
    compactions: 0,
    queueDepth,
    collaboration: readCollaborationStatus(sessionKey),
    runInProgress: false,
  };
}

async function start(overrides?: { enabled?: boolean; rosterWindowMs?: number }) {
  const tls = makeSelfSignedCert(dir);
  const port = await getDeterministicFreePortBlock({ offsets: [0] });
  const config = {
    ui: { assistant: { name: "Placeholder Agent" } },
    gateway: {
      desktopLink: {
        statusMinMs: 20,
        enabled: overrides?.enabled ?? true,
        bind: "127.0.0.1",
        port,
        tls,
      },
    },
  } as OpenClawConfig;
  server = await startDesktopLinkServer({
    config,
    store: createDesktopLinkStore({ dir: path.join(dir, "desktop") }),
    listGroups: async () => [rosterGroups],
    rosterWindowMs: overrides?.rosterWindowMs,
    readStatus: statusFor,
    sessionExists: () => true,
    sessionStorePath: path.join(dir, "sessions.json"),
    now: () => nowMs,
  });
  if (server) {
    setActiveDesktopLinkServer(server);
  }
  return server;
}

function connect(): Client {
  const s = server!;
  const c = new Client(`wss://127.0.0.1:${s.port}/desktop`, s.fingerprintSha256);
  clients.push(c);
  return c;
}

async function pairDevice(signalId: string) {
  const s = server!;
  const { token } = await s.store.createPairToken(signalId);
  const keys = makeDeviceKeyPair();
  const c = connect();
  await c.open();
  c.send({
    type: "pair",
    token,
    deviceKey: keys.deviceKey,
    deviceName: "Test Desktop",
    signalDeviceId: 3,
  });
  const paired = await c.waitFor((m) => m.type === "paired");
  return { c, keys, paired, token, deviceId: String(paired.deviceId) };
}

async function login(deviceId: string, sign: (payload: string) => string) {
  const c = connect();
  await c.open();
  c.send({ type: "hello", deviceId });
  const challenge = await c.waitFor((m) => m.type === "challenge");
  c.send({ type: "prove", signature: sign(desktopChallengePayload(String(challenge.nonce))) });
  return c;
}

async function subscribe(c: Client, sessions: string[] | "all-mine") {
  c.send({ type: "subscribe", sessions });
  return await c.waitFor((m) => m.type === "subscribed");
}

/** Drive a whole run through the real agent event bus. */
function emitRun(
  runId: string,
  sessionKey: string,
  opts?: { cron?: boolean; heartbeat?: boolean },
) {
  registerAgentRunContext(runId, {
    sessionKey,
    ...(opts?.cron ? { isCronRun: true } : {}),
    ...(opts?.heartbeat ? { isHeartbeat: true } : {}),
  });
  emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "start", startedAt: nowMs } });
  emitAgentEvent({ runId, stream: "assistant", data: { text: "Hello", delta: "Hello" } });
  emitAgentEvent({
    runId,
    stream: "tool",
    data: {
      phase: "start",
      name: "exec",
      toolCallId: "call-1",
      args: { command: "cat .env", env: { OPENAI_API_KEY: "sk-abcdefghijklmnopqrstuvwxyz0123" } },
    },
  });
  emitAgentEvent({
    runId,
    stream: "tool",
    data: {
      phase: "update",
      name: "exec",
      toolCallId: "call-1",
      partialResult: { content: [{ type: "text", text: "line 1" }] },
    },
  });
  emitAgentEvent({
    runId,
    stream: "tool",
    data: {
      phase: "result",
      name: "exec",
      toolCallId: "call-1",
      isError: false,
      result: {
        content: [
          {
            type: "text",
            text: `${"x".repeat(20000)}\nGITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789\nend`,
          },
        ],
        details: { exitCode: 0, token: "plain-secret-value-1234567890" },
      },
    },
  });
  emitAgentEvent({ runId, stream: "assistant", data: { text: "Hello world", delta: " world" } });
  emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "end", endedAt: nowMs } });
  clearAgentRunContext(runId);
}

beforeEach(() => {
  dir = makeTempDir("desktop-link-e2e-");
  nowMs = Date.now();
  queueDepth = 0;
  rosterGroups = [
    { id: "groupab", isMember: true, members: [{ uuid: A.slice(5) }, { uuid: B.slice(5) }] },
    { id: "groupb", isMember: true, members: [{ uuid: B.slice(5) }] },
  ];
  resetAgentRunContextForTest();
});

afterEach(async () => {
  for (const c of clients.splice(0)) {
    c.close();
  }
  setActiveDesktopLinkServer(null);
  await server?.close();
  server = null;
  fs.rmSync(dir, { recursive: true, force: true });
});

/** An OS-picked free port with the next one free too, never in 40700-40899 (test pick range). */
async function freeGatewayPort(): Promise<number> {
  for (let i = 0; i < 50; i += 1) {
    const port = await new Promise<number>((resolve) => {
      const probe = net.createServer();
      probe.listen(0, "127.0.0.1", () => {
        const p = (probe.address() as net.AddressInfo).port;
        probe.close(() => resolve(p));
      });
    });
    if (port + 1 <= 65535 && (port + 1 < 40700 || port > 40899)) {
      return port;
    }
  }
  throw new Error("no free port");
}

describe("desktop link on by default (desktop-link §1, §5)", () => {
  it("no config: listens on the picked address, a free port kept across restarts, and a created key pair", async () => {
    const stateDir = path.join(dir, "desktop");
    // The real pick range is 40850-40899 (listen-defaults.test.ts); tests never touch it here.
    const lo = await freeGatewayPort();
    const info = vi.fn();
    const opts = {
      config: {} as OpenClawConfig,
      store: createDesktopLinkStore({ dir: stateDir }),
      portRange: [lo, lo + 1] as const,
      log: { info, warn: () => {} },
      // Tests may bind 127.0.0.1; the real picker is covered in listen-defaults.test.ts.
      pickBind: () => "127.0.0.1",
      listGroups: async () => [],
      sessionStorePath: path.join(dir, "sessions.json"),
    };
    const first = (await startDesktopLinkServer(opts))!;
    expect(first).not.toBeNull();
    expect(first.host).toBe("127.0.0.1");
    expect(first.port).toBeGreaterThanOrEqual(lo);
    expect(first.port).toBeLessThanOrEqual(lo + 1);
    // §1.1: the start line names the address, the port, and whether it is inside 40700-40900.
    expect(info).toHaveBeenCalledWith(
      `desktop link listening on wss://127.0.0.1:${first.port}/desktop; port ${first.port} is outside 40700-40900, so a firewall may block it (openclaw doctor names the rule to add)`,
    );
    expect(fs.statSync(path.join(stateDir, "link-key.pem")).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(path.join(stateDir, "link.json"), "utf8")).port).toBe(
      first.port,
    );
    // TLS only: the pinned fingerprint is the created certificate's.
    const c = new Client(`wss://127.0.0.1:${first.port}/desktop`, first.fingerprintSha256);
    clients.push(c);
    await new Promise<void>((resolve, reject) => {
      c.ws.once("open", () => resolve());
      c.ws.once("error", reject);
    });
    c.close();
    await first.close();
    // A restart keeps the port and reuses the key pair.
    const second = (await startDesktopLinkServer(opts))!;
    expect(second.port).toBe(first.port);
    expect(second.fingerprintSha256).toBe(first.fingerprintSha256);
    await second.close();
  });

  it("enabled: false = no listener", async () => {
    const stateDir = path.join(dir, "desktop");
    expect(
      await startDesktopLinkServer({
        config: { gateway: { desktopLink: { enabled: false } } } as OpenClawConfig,
        store: createDesktopLinkStore({ dir: stateDir }),
        pickBind: () => "127.0.0.1",
      }),
    ).toBeNull();
    expect(await start({ enabled: false })).toBeNull();
    expect(fs.existsSync(stateDir)).toBe(false);
  });

  it("no private address: no listener, one log line, and pairing says why", async () => {
    const warn = vi.fn();
    const res = await startDesktopLinkServer({
      config: {} as OpenClawConfig,
      store: createDesktopLinkStore({ dir: path.join(dir, "desktop") }),
      pickBind: () => null,
      log: { info: () => {}, warn },
    });
    expect(res).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toBe(DESKTOP_LINK_NO_PRIVATE_ADDRESS);
    expect(getDesktopLinkOffReason()).toBe("no private address; set gateway.desktopLink.bind");
    setDesktopLinkOffReason(null);
  });

  it("an explicit config is used as is (explicit bind, port and TLS files)", async () => {
    const s = (await start())!;
    expect(s.host).toBe("127.0.0.1");
    expect(fs.existsSync(path.join(dir, "desktop", "link.json"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "desktop", "link-key.pem"))).toBe(false);
  });
});

describe("desktop link listener (desktop-link §5)", () => {
  it("refuses 0.0.0.0 in every spelling even if the schema were bypassed", async () => {
    const tls = makeSelfSignedCert(dir);
    const port = await getDeterministicFreePortBlock({ offsets: [0] });
    for (const bind of [
      "0.0.0.0",
      "::",
      "::0.0.0.0",
      "::%lo",
      "0::0%lo",
      "::ffff:0:0",
      "::ffff:0000:0000",
    ]) {
      const res = await startDesktopLinkServer({
        config: {
          gateway: { desktopLink: { enabled: true, bind, port, tls } },
        } as OpenClawConfig,
      });
      expect(res, bind).toBeNull();
      // Nothing is listening on the port afterwards.
      const free = await new Promise<boolean>((resolve) => {
        const probe = net.createServer();
        probe.once("error", () => resolve(false));
        probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
      });
      expect(free, bind).toBe(true);
    }
  });

  it("the post-listen check refuses a socket that actually bound a wildcard", async () => {
    for (const host of ["0.0.0.0", "::"]) {
      const probe = net.createServer();
      await new Promise<void>((resolve) => probe.listen(0, host, () => resolve()));
      expect(isExplicitBoundAddress(probe.address()), host).toBe(false);
      await new Promise<void>((resolve) => probe.close(() => resolve()));
    }
    const local = net.createServer();
    await new Promise<void>((resolve) => local.listen(0, "127.0.0.1", () => resolve()));
    expect(isExplicitBoundAddress(local.address())).toBe(true);
    await new Promise<void>((resolve) => local.close(() => resolve()));
    expect(isExplicitBoundAddress(null)).toBe(false);
    expect(isExplicitBoundAddress("/tmp/sock")).toBe(false);
  });

  it("is TLS only and has no route but /desktop", async () => {
    const s = (await start())!;
    expect(s.fingerprintSha256).toMatch(/^[0-9a-f]{64}$/);
    // Plain ws:// is not served.
    const plain = new WebSocket(`ws://127.0.0.1:${s.port}/desktop`);
    const plainErr = await new Promise<unknown>((resolve) => {
      plain.once("error", resolve);
      plain.once("open", () => resolve(null));
    });
    expect(plainErr).toBeTruthy();
    plain.terminate();
    // Another path on the TLS listener is refused.
    const other = new WebSocket(`wss://127.0.0.1:${s.port}/other`, { rejectUnauthorized: false });
    const otherErr = await new Promise<unknown>((resolve) => {
      other.once("error", resolve);
      other.once("open", () => resolve(null));
    });
    expect(String(otherErr)).toContain("404");
    other.terminate();
  });

  it("claim binds the device key; a wrong or used token is refused", async () => {
    await start();
    const { paired, token, deviceId, keys } = await pairDevice(A);
    expect(paired).toMatchObject({ type: "paired", agent: "Placeholder Agent", signalId: A });
    expect(await server!.store.getDevice(deviceId)).toMatchObject({ signalDeviceId: 3 });
    const devices = await server!.store.listDevices();
    expect(devices).toEqual([
      expect.objectContaining({ deviceId, signalId: A, deviceKey: keys.deviceKey }),
    ]);
    expect(fs.statSync(server!.store.devicesPath).mode & 0o777).toBe(0o600);

    const reused = connect();
    await reused.open();
    reused.send({ type: "pair", token, deviceKey: makeDeviceKeyPair().deviceKey });
    expect(await reused.waitFor((m) => m.type === "error")).toMatchObject({ code: "used-token" });
    expect((await reused.waitClosed())?.code).toBe(4401);

    const wrong = connect();
    await wrong.open();
    wrong.send({
      type: "pair",
      token: Buffer.alloc(32, 1).toString("base64url"),
      deviceKey: makeDeviceKeyPair().deviceKey,
    });
    expect(await wrong.waitFor((m) => m.type === "error")).toMatchObject({ code: "invalid-token" });
    expect(await server!.store.listDevices()).toHaveLength(1);
  });

  it("the challenge works with the device key and a wrong key is refused", async () => {
    await start();
    const { deviceId, keys } = await pairDevice(A);
    const ok = await login(deviceId, keys.sign);
    expect(await ok.waitFor((m) => m.type === "ready")).toMatchObject({
      signalId: A,
      deviceId,
      agent: "Placeholder Agent",
    });

    const other = makeDeviceKeyPair();
    const bad = await login(deviceId, other.sign);
    expect(await bad.waitFor((m) => m.type === "error")).toMatchObject({ code: "invalid-proof" });
    expect((await bad.waitClosed())?.code).toBe(4401);

    // An unknown device gets a challenge too (no enumeration) and then fails.
    const unknown = await login("f".repeat(64), keys.sign);
    expect(await unknown.waitFor((m) => m.type === "error")).toMatchObject({
      code: "invalid-proof",
    });

    // Nothing but pair/hello before authentication.
    const early = connect();
    await early.open();
    early.send({ type: "subscribe", sessions: "all-mine" });
    expect(await early.waitFor((m) => m.type === "error")).toMatchObject({
      code: "unexpected-message",
    });
  });

  it("a device lookup finishing after transport close cannot register a subscriber", async () => {
    const s = (await start())!;
    const { c: paired, deviceId, keys } = await pairDevice(A);
    paired.close();
    await vi.waitFor(() => expect(s.hub.subscribers()).toHaveLength(0));
    const device = await s.store.getDevice(deviceId);
    let finishLookup!: () => void;
    const lookup = vi.spyOn(s.store, "getDevice").mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishLookup = () => resolve(device);
        }),
    );
    const waiting = await login(deviceId, keys.sign);
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledOnce());
    waiting.close();
    await waiting.waitClosed();
    finishLookup();
    await settle();
    expect(s.hub.subscribers()).toHaveLength(0);
  });

  it("scope: A gets A's DM and A's groups only, never B's DM, crons or sub-agents", async () => {
    await start();
    const { c } = await pairDevice(A);
    await subscribe(c, "all-mine");
    emitRun("run-a-dm", A_DM);
    emitRun("run-group-ab", GROUP_AB);
    emitRun("run-b-dm", B_DM);
    emitRun("run-group-b", GROUP_B);
    emitRun("run-cron", CRON_KEY, { cron: true });
    emitRun("run-cron-on-a-dm", A_DM, { cron: true });
    emitRun("run-heartbeat-on-a-dm", A_DM, { heartbeat: true });
    emitRun("run-subagent", SUBAGENT_KEY);
    emitRun("run-main", "agent:main:main");
    emitRun("run-swarm", "agent:main:swarm:task-1:build");
    emitRun("run-thread", `${A_DM}:thread:123`);
    await c.waitFor((m) => m.type === "run" && m.runId === "run-group-ab" && m.phase === "end");
    await settle();
    const seenRuns = new Set(c.messages.filter((m) => "runId" in m).map((m) => String(m.runId)));
    expect([...seenRuns].toSorted()).toEqual(["run-a-dm", "run-group-ab"]);
    const seenSessions = new Set(
      c.messages.filter((m) => "sessionKey" in m).map((m) => String(m.sessionKey)),
    );
    expect([...seenSessions].toSorted()).toEqual([A_DM, GROUP_AB].toSorted());

    // Explicit subscription to someone else's sessions is refused.
    const { c: c2 } = await pairDevice(A);
    const sub = await subscribe(c2, [A_DM, B_DM, GROUP_B, CRON_KEY, SUBAGENT_KEY, GROUP_AB]);
    expect(sub.sessions).toEqual([A_DM, GROUP_AB]);
    expect(sub.refused).toEqual([B_DM, GROUP_B, CRON_KEY, SUBAGENT_KEY]);
    emitRun("run-b-dm-2", B_DM);
    emitRun("run-a-dm-2", A_DM);
    await c2.waitFor((m) => m.type === "run" && m.runId === "run-a-dm-2" && m.phase === "end");
    await settle();
    expect(c2.messages.some((m) => m.runId === "run-b-dm-2")).toBe(false);
  });

  it("gap resubscribe and reconnect take one fresh snapshot without replay", async () => {
    await start();
    const { c, deviceId, keys } = await pairDevice(A);
    expect(await subscribe(c, [A_DM])).toMatchObject({ full: true, rev: 1 });
    queueDepth++;
    server!.hub.statusChanged(A_DM);
    expect(await c.waitFor((m) => m.rev === 2)).toEqual({
      type: "status",
      sessionKey: A_DM,
      queueDepth: 1,
      rev: 2,
    });
    c.send({ type: "subscribe", sessions: [A_DM] });
    const recovered = await c.waitFor((m) => m.rev === 3);
    expect(recovered).toMatchObject({
      type: "subscribed",
      full: true,
      scope: expect.arrayContaining([expect.objectContaining({ status: statusFor(A_DM) })]),
    });
    const next = await login(deviceId, keys.sign);
    await next.waitFor((m) => m.type === "ready");
    const snapshot = await subscribe(next, [A_DM]);
    expect(snapshot).toEqual({ ...recovered, rev: 1 });
    await settle();
    expect(next.messages.filter((m) => "rev" in m)).toEqual([snapshot]);
    expect((await c.waitClosed())?.code).toBe(4409);
    expect(server!.hub.subscribers()).toHaveLength(1);
  });

  it("a congested socket drops only status, without advancing its rev or baseline", async () => {
    await start();
    const { c } = await pairDevice(A);
    await subscribe(c, [A_DM]);
    const buffer = vi.spyOn(WebSocket.prototype, "bufferedAmount", "get").mockReturnValue(2 ** 21);
    try {
      queueDepth++;
      emitRun("congestion", A_DM);
      await c.waitFor((m) => m.type === "run" && m.phase === "end");
      expect(c.ofType("assistant")).toHaveLength(2);
      c.send({ type: "command", id: "c", command: "invalid", sessionKey: A_DM });
      await c.waitFor((m) => m.type === "command-result");
      expect(c.ofType("status")).toHaveLength(0);
    } finally {
      buffer.mockRestore();
    }
    server!.hub.statusChanged(A_DM);
    expect(await c.waitFor((m) => m.type === "status")).toEqual({
      type: "status",
      sessionKey: A_DM,
      rev: 2,
      queueDepth: 1,
    });
  });

  it("a roster change (A removed from a group) stops that group within the cache window", async () => {
    const windowMs = 5 * 60 * 1000;
    await start({ rosterWindowMs: windowMs });
    const { c } = await pairDevice(A);
    await subscribe(c, "all-mine");
    emitRun("run-1", GROUP_AB);
    await c.waitFor((m) => m.runId === "run-1" && m.type === "run" && m.phase === "end");

    // A leaves the group; the next listGroups no longer has them.
    rosterGroups = [{ id: "groupab", isMember: true, members: [{ uuid: B.slice(5) }] }];
    // Within the window, after a refresh the group is gone at once.
    nowMs += windowMs / 2;
    await server!.rosters.refreshIfStale();
    emitRun("run-2", GROUP_AB);
    emitRun("run-2-dm", A_DM);
    await c.waitFor((m) => m.runId === "run-2-dm" && m.type === "run" && m.phase === "end");
    await settle();
    expect(c.messages.some((m) => m.runId === "run-2")).toBe(false);

    // And if listGroups keeps failing, stale data expires at the window (fail closed).
    rosterGroups = [
      { id: "groupab", isMember: true, members: [{ uuid: A.slice(5) }, { uuid: B.slice(5) }] },
    ];
    await server!.rosters.refresh();
    emitRun("run-3", GROUP_AB);
    await c.waitFor((m) => m.runId === "run-3" && m.type === "run" && m.phase === "end");
    nowMs += windowMs;
    emitRun("run-4", GROUP_AB);
    emitRun("run-4-dm", A_DM);
    await c.waitFor((m) => m.runId === "run-4-dm" && m.type === "run" && m.phase === "end");
    await settle();
    expect(c.messages.some((m) => m.runId === "run-4")).toBe(false);
  });

  it("every stream type arrives, tool results are complete, and secrets are redacted", async () => {
    await start();
    const { c } = await pairDevice(A);
    await subscribe(c, [A_DM]);
    queueDepth = 1;
    emitRun("run-full", A_DM);
    emitDesktopDelivery({
      runId: "run-full",
      sessionKey: A_DM,
      channel: "signal",
      messageTimestamp: 1_764_000_000_123,
    });
    await c.waitFor((m) => m.type === "delivered");
    const types = new Set(c.messages.map((m) => m.type));
    for (const type of ["run", "assistant", "tool", "status", "delivered"]) {
      expect(types.has(type), type).toBe(true);
    }
    const runs = c.ofType("run");
    expect(runs.map((m) => m.phase)).toEqual(["start", "end"]);
    expect(runs[0]).toMatchObject({
      runId: "run-full",
      sessionKey: A_DM,
      model: "provider-x/model-y",
      thinking: "low",
    });
    expect(c.ofType("assistant").map((m) => [m.text, m.delta])).toEqual([
      ["Hello", "Hello"],
      ["Hello world", " world"],
    ]);
    // The run start is the first status change: working, with the queue depth set before it.
    expect(c.ofType("status")[0]).toEqual({
      type: "status",
      sessionKey: A_DM,
      rev: 2,
      queueDepth: 1,
      runInProgress: true,
    });
    await c.waitFor((m) => m.type === "status" && m.runInProgress === false);
    const tools = c.ofType("tool");
    expect(tools.map((m) => m.phase)).toEqual(["start", "update", "result"]);
    const [start_, update, result] = tools;
    expect(start_).toMatchObject({ name: "exec", toolCallId: "call-1" });
    expect(update.partialResult).toEqual({ content: [{ type: "text", text: "line 1" }] });
    expect(typeof result.durationMs).toBe("number");
    // Complete: the 20k-character result is not stripped or cut.
    const text = (result.result as { content: Array<{ text: string }> }).content[0].text;
    expect(text.startsWith("x".repeat(20000))).toBe(true);
    expect(text.endsWith("\nend")).toBe(true);
    // Redacted: no secret survives anywhere in the stream.
    const wire = JSON.stringify(c.messages);
    expect(wire).not.toContain("sk-abcdefghijklmnopqrstuvwxyz0123");
    expect(wire).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    expect(wire).not.toContain("plain-secret-value-1234567890");
    expect(text).toContain("GITHUB_TOKEN=ghp_ab");
    expect((start_.args as { command: string }).command).toBe("cat .env");
  });

  it("a run sends only its working state; nothing else of the initial status repeats", async () => {
    await start();
    const { c } = await pairDevice(A);
    await subscribe(c, [A_DM]);
    expect(c.ofType("subscribed")[0]).toMatchObject({ rev: 1, full: true });
    emitRun("run-s", A_DM);
    await c.waitFor((m) => m.type === "run" && m.phase === "end");
    await c.waitFor((m) => m.type === "status" && m.runInProgress === false);
    await settle();
    // Working, then idle: two sparse deltas that carry nothing but the working state.
    expect(c.ofType("status").map(({ rev: _rev, ...rest }) => rest)).toEqual([
      { type: "status", sessionKey: A_DM, runInProgress: true },
      { type: "status", sessionKey: A_DM, runInProgress: false },
    ]);
    const before = c.ofType("status").length;
    queueDepth = 2;
    server!.hub.statusChanged(A_DM);
    const changed = await c.waitFor((m) => m.type === "status" && m.queueDepth === 2);
    expect(changed.sessionKey).toBe(A_DM);
    await settle();
    expect(c.ofType("status")).toHaveLength(before + 1);
  });

  it("status carries collaboration { on, source, since } and is pushed when it turns on and off", async () => {
    const manager = createCollaborationManager({
      runAgent: async () => {},
      subscribeAgentEvents: () => () => {},
      snapshotDesk: async () => ({ fingerprint: "f", text: "t", textHash: "t", screenHash: "s" }),
    });
    setCollaborationManagerForTest(manager);
    try {
      await start();
      const { c } = await pairDevice(A);
      const snapshot = await subscribe(c, [A_DM]);
      const first = (snapshot.scope as Array<{ sessionKey: string; status: DesktopStatus }>).find(
        (e) => e.sessionKey === A_DM,
      )!.status;
      expect(first.collaboration).toEqual({ on: false, source: null, since: null });
      await manager.on({ sessionKey: A_DM, source: { kind: "desk", desk: "main" } });
      const on = await c.waitFor(
        (m) => m.type === "status" && (m.collaboration as { on?: boolean })?.on === true,
      );
      expect(on.collaboration).toEqual({
        on: true,
        source: { kind: "desk", desk: "main" },
        since: expect.any(Number),
      });
      manager.off(A_DM);
      await c.waitFor(
        (m) =>
          m.type === "status" &&
          (m.collaboration as { on?: boolean })?.on === false &&
          c.ofType("status").indexOf(m) > c.ofType("status").indexOf(on),
      );
    } finally {
      setCollaborationManagerForTest(null);
    }
  });

  it("tool results are the complete raw values from the tool handler (not the 8000-char cut)", async () => {
    await start();
    const { c } = await pairDevice(A);
    await subscribe(c, [A_DM]);
    const runId = "run-raw";
    registerAgentRunContext(runId, { sessionKey: A_DM });
    const ctx = toolHandlerContext(runId);
    const big = `${"z".repeat(30_000)}\napi_key=sk-abcdefghijklmnopqrstuvwxyz0123\nend`;
    const image = { type: "image", data: "iVBORw0KGgo".repeat(100), mimeType: "image/png" };
    await handleToolExecutionStart(ctx, {
      type: "tool_execution_start",
      toolName: "read",
      toolCallId: "call-raw",
      args: { path: "big.txt" },
    } as never);
    handleToolExecutionUpdate(ctx, {
      type: "tool_execution_update",
      toolName: "read",
      toolCallId: "call-raw",
      partialResult: { content: [{ type: "text", text: big }] },
    } as never);
    await handleToolExecutionEnd(ctx, {
      type: "tool_execution_end",
      toolName: "read",
      toolCallId: "call-raw",
      isError: false,
      result: { content: [{ type: "text", text: big }, image] },
    } as never);
    const result = await c.waitFor((m) => m.type === "tool" && m.phase === "result");
    const update = c.ofType("tool").find((m) => m.phase === "update")!;
    const content = (result.result as { content: Array<Record<string, unknown>> }).content;
    expect(String(content[0].text).startsWith("z".repeat(30_000))).toBe(true);
    expect(String(content[0].text).endsWith("\nend")).toBe(true);
    expect(content[1]).toEqual(image);
    const partial = (update.partialResult as { content: Array<{ text: string }> }).content[0].text;
    expect(partial.length).toBeGreaterThan(30_000);
    expect(JSON.stringify(c.messages)).not.toContain("sk-abcdefghijklmnopqrstuvwxyz0123");
    clearAgentRunContext(runId);
  });

  it("delivered matches the Signal send result", async () => {
    await start();
    const { c } = await pairDevice(A);
    await subscribe(c, "all-mine");
    emitDesktopDelivery({
      runId: "run-d",
      sessionKey: A_DM,
      channel: "signal",
      messageTimestamp: 1_764_000_000_999,
    });
    emitDesktopDelivery({
      runId: "run-x",
      sessionKey: B_DM,
      channel: "signal",
      messageTimestamp: 1_764_000_000_555,
    });
    const delivered = await c.waitFor((m) => m.type === "delivered");
    expect(delivered).toEqual({
      type: "delivered",
      runId: "run-d",
      sessionKey: A_DM,
      channel: "signal",
      messageTimestamp: 1_764_000_000_999,
    });
    await settle();
    expect(c.ofType("delivered")).toHaveLength(1);
  });

  it("revoke drops a live connection (gateway method) and the device cannot log in again", async () => {
    await start();
    const { c, deviceId, keys } = await pairDevice(A);
    await subscribe(c, "all-mine");

    const listed = await callMethod("desktop.devices.list", {});
    expect(listed.ok).toBe(true);
    expect(listed.payload).toMatchObject({
      listening: true,
      devices: [{ deviceId, signalId: A, deviceName: "Test Desktop", connections: 1 }],
    });
    expect(JSON.stringify(listed.payload)).not.toContain(keys.deviceKey);

    const revoked = await callMethod("desktop.devices.revoke", { deviceId: deviceId.slice(0, 12) });
    expect(revoked.payload).toEqual({ deviceId, removed: true, dropped: 1 });
    await c.waitFor((m) => m.type === "revoked");
    expect((await c.waitClosed())?.code).toBe(4401);
    expect(await server!.store.listDevices()).toEqual([]);

    const again = await login(deviceId, keys.sign);
    expect(await again.waitFor((m) => m.type === "error")).toMatchObject({ code: "invalid-proof" });
  });
});

async function callMethod(method: string, params: Record<string, unknown>) {
  let out: { ok: boolean; payload?: unknown; error?: unknown } = { ok: false };
  await desktopLinkHandlers[method]({
    params,
    respond: (ok: boolean, payload?: unknown, error?: unknown) => {
      out = { ok, payload, error };
    },
  } as never);
  return out;
}

function toolHandlerContext(runId: string) {
  const noop = () => {};
  return {
    params: { runId, onBlockReplyFlush: noop, onAgentEvent: undefined, onToolResult: undefined },
    flushBlockReplyBuffer: noop,
    hookRunner: undefined,
    log: { debug: noop, warn: noop },
    state: {
      toolMetaById: new Map(),
      toolMetas: [],
      toolSummaryById: new Set(),
      pendingMessagingTargets: new Map(),
      pendingMessagingTexts: new Map(),
      pendingMessagingMediaUrls: new Map(),
      messagingToolSentTexts: [],
      messagingToolSentTextsNormalized: [],
      messagingToolSentMediaUrls: [],
      messagingToolSentTargets: [],
      successfulCronAdds: 0,
      deterministicApprovalPromptSent: false,
    },
    shouldEmitToolResult: () => false,
    shouldEmitToolOutput: () => false,
    emitToolSummary: noop,
    emitToolOutput: noop,
    trimMessagingToolSent: noop,
  } as never;
}
