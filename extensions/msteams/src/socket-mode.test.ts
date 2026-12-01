import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createMSTeamsSocketMode,
  parseRetryAfterMs,
  socketBackoffMs,
  SOCKET_READY_TIMEOUT_MS,
  SOCKET_REPLACE_BEFORE_EXPIRY_MS,
  SOCKET_RETIRE_GRACE_MS,
  type MSTeamsSocketActivityHandler,
  type MSTeamsSocketGeo,
  type MSTeamsSocketMode,
  type MSTeamsSocketStatus,
} from "./socket-mode.js";
import {
  createCapturingLogger,
  createManualClock,
  deferred,
  FakeAcs,
  FakeSignalRServer,
  settle,
  TEST_APP_ID,
  TEST_APP_SECRET,
  TEST_BOT_TOKEN,
  waitFor,
  type ManualClock,
} from "./socket-test-harness.js";

let signalr: FakeSignalRServer;
let acs: FakeAcs;
let clock: ManualClock;
let logger: ReturnType<typeof createCapturingLogger>;
let client: MSTeamsSocketMode | undefined;
let statuses: MSTeamsSocketStatus[];

beforeEach(async () => {
  signalr = new FakeSignalRServer();
  await signalr.start();
  acs = new FakeAcs(signalr);
  await acs.start();
  clock = createManualClock();
  logger = createCapturingLogger();
  statuses = [];
});

afterEach(async () => {
  await client?.stop();
  client = undefined;
  await acs.stop();
  await signalr.stop();
  // Assert after every test: no token or secret ever reaches the logs.
  const text = logger.text();
  expect(text).not.toContain(TEST_BOT_TOKEN);
  expect(text).not.toContain(TEST_APP_SECRET);
  expect(text).not.toMatch(/socket-token-DO-NOT-LOG/);
  expect(text).not.toMatch(/neg-token-/);
});

function start(params: {
  geos?: MSTeamsSocketGeo[];
  handleActivity?: MSTeamsSocketActivityHandler;
}) {
  client = createMSTeamsSocketMode({
    appId: TEST_APP_ID,
    geos: params.geos ?? ["amer"],
    getBotToken: async () => TEST_BOT_TOKEN,
    handleActivity: params.handleActivity ?? (async () => {}),
    log: logger.log,
    onStatus: (s) => statuses.push(s),
    connectUrlForGeo: acs.connectUrlForGeo,
    clock,
    random: () => 0.5, // jitter factor exactly 1.0
  });
  client.start();
  return client;
}

async function readySocket(geo: MSTeamsSocketGeo, index: number, connectionId: string) {
  await waitFor(
    () => signalr.socketsFor(geo).length > index && !!signalr.socketsFor(geo)[index]!.handshake,
    {
      label: `${geo} socket ${index}`,
    },
  );
  const sock = signalr.socketsFor(geo)[index]!;
  sock.ready(connectionId);
  await waitFor(
    () => client!.status().geos.find((g) => g.geo === geo)?.connectionId === connectionId,
    {
      label: `${geo} ready ${connectionId}`,
    },
  );
  return sock;
}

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
    cv: "cv-1",
    deadlineMs: 25000,
    ...(type === "activity" ? { ackRequired: true } : {}),
    headers: { "x-ms-conversation-id": ["19:conv"] },
    payload,
  };
}

describe("msteams socket mode", () => {
  it("connects per geo, handshakes, and answers an activity envelope with a 200 reply frame", async () => {
    const seen: unknown[] = [];
    start({
      handleActivity: async (activity) => {
        seen.push(activity);
      },
    });
    const sock = await readySocket("amer", 0, "conn-1");

    // connect call: bearer bot token, Content-Length 0, no replace header
    const call = acs.callsFor("amer")[0]!;
    expect(call.authorization).toBe(`Bearer ${TEST_BOT_TOKEN}`);
    expect(call.contentLength).toBe("0");
    expect(call.replaces).toBeUndefined();
    // SignalR negotiate + WebSocket used the per-socket access token, JSON protocol handshake
    expect(signalr.negotiations[0]!.authorization).toBe(`Bearer ${call.socketToken}`);
    expect(sock.token).toBe(call.socketToken);
    expect(JSON.parse(sock.handshake!)).toEqual({ protocol: "json", version: 1 });

    const payload = { type: "message", text: "hi", conversation: { id: "19:conv" } };
    const completion = await sock.invoke("Activity", envelope("activity", "env-1", payload));
    expect(seen).toEqual([payload]);
    expect(completion.type).toBe(3);
    expect(completion.error).toBeUndefined();
    const frame = completion.result as Record<string, unknown>;
    expect(frame).toMatchObject({ protocolVersion: 1, envelopeId: "env-1", status: 200 });
    expect(frame).not.toHaveProperty("body");
    expect(typeof frame.recvAt).toBe("number");
    expect(typeof frame.ts).toBe("number");
    expect(client!.status().connected).toBe(true);
  });

  it("returns the handler's invoke status and body", async () => {
    start({
      handleActivity: async (activity) =>
        activity.type === "invoke"
          ? { status: 202, body: { statusCode: 202, value: "ok" } }
          : undefined,
    });
    const sock = await readySocket("amer", 0, "conn-1");
    const completion = await sock.invoke(
      "Activity",
      envelope("invoke", "env-inv", { type: "invoke", name: "adaptiveCard/action" }),
    );
    expect(completion.result).toMatchObject({
      protocolVersion: 1,
      envelopeId: "env-inv",
      status: 202,
      body: { statusCode: 202, value: "ok" },
    });
  });

  it("returns 500 when the handler throws", async () => {
    start({
      handleActivity: async () => {
        throw new Error(`boom ${TEST_BOT_TOKEN}`);
      },
    });
    const sock = await readySocket("amer", 0, "conn-1");
    const completion = await sock.invoke(
      "Activity",
      envelope("activity", "env-err", { type: "message" }),
    );
    expect(completion.result).toMatchObject({ envelopeId: "env-err", status: 500 });
    expect(logger.entries.some((e) => e.message.includes("activity handler failed"))).toBe(true);
  });

  it("answers concurrent envelopes on one socket", async () => {
    const gates = new Map<string, ReturnType<typeof deferred<void>>>();
    let active = 0;
    let maxActive = 0;
    start({
      handleActivity: async (activity) => {
        active++;
        maxActive = Math.max(maxActive, active);
        const gate = deferred<void>();
        gates.set(activity.id as string, gate);
        await gate.promise;
        active--;
      },
    });
    const sock = await readySocket("amer", 0, "conn-1");
    const ids = ["a", "b", "c", "d", "e"];
    const replies = ids.map((id) =>
      sock.invoke("Activity", envelope("activity", `env-${id}`, { type: "message", id })),
    );
    await waitFor(() => gates.size === ids.length, { label: "all handlers running" });
    expect(maxActive).toBe(ids.length);
    // Release out of order.
    for (const id of ["c", "a", "e", "b", "d"]) {
      gates.get(id)!.resolve();
    }
    const results = await Promise.all(replies);
    expect(results.map((r) => (r.result as { envelopeId: string }).envelopeId)).toEqual(
      ids.map((id) => `env-${id}`),
    );
    expect(results.every((r) => (r.result as { status: number }).status === 200)).toBe(true);
  });

  it("stops and reconnects when SocketReady does not arrive within 30 s", async () => {
    start({});
    await waitFor(() => signalr.socketsFor("amer")[0]?.handshake !== undefined);
    const first = signalr.socketsFor("amer")[0]!;
    await clock.advance(SOCKET_READY_TIMEOUT_MS - 1);
    expect(first.closed).toBe(false);
    await clock.advance(1);
    await first.waitClosed();
    // Backoff 1 s, then a new connect call (new token) and a new socket.
    await waitFor(() => clock.pending().includes(1000));
    await clock.advance(1000);
    await readySocket("amer", 1, "conn-2");
    expect(acs.callsFor("amer")).toHaveLength(2);
    expect(acs.callsFor("amer")[1]!.replaces).toBeUndefined();
  });

  it("replaces the socket before expiry with the replace header and drains the old socket", async () => {
    acs.setDefault("amer", { kind: "ok", expiresIn: 600 });
    const gate = deferred<void>();
    start({
      handleActivity: async (activity) => {
        if (activity.id === "slow") {
          await gate.promise;
        }
      },
    });
    const oldSock = await readySocket("amer", 0, "conn-old");
    // An activity in flight on the old socket.
    const slowReply = oldSock.invoke(
      "Activity",
      envelope("activity", "env-slow", { type: "message", id: "slow" }),
    );
    await settle();

    await clock.advance(600_000 - SOCKET_REPLACE_BEFORE_EXPIRY_MS - 1);
    expect(acs.callsFor("amer")).toHaveLength(1);
    await clock.advance(1);
    await waitFor(() => acs.callsFor("amer").length === 2, { label: "replacement connect" });
    expect(acs.callsFor("amer")[1]!.replaces).toBe("conn-old");

    const newSock = await readySocket("amer", 1, "conn-new");
    // New activities flow on the new socket while the old one is retiring.
    const fresh = await newSock.invoke(
      "Activity",
      envelope("activity", "env-new", { type: "message" }),
    );
    expect(fresh.result).toMatchObject({ envelopeId: "env-new", status: 200 });
    // Old socket kept for 5 s ...
    await clock.advance(SOCKET_RETIRE_GRACE_MS - 1);
    expect(oldSock.closed).toBe(false);
    await clock.advance(1);
    // ... and until its in-flight activity is answered.
    await settle(50);
    expect(oldSock.closed).toBe(false);
    gate.resolve();
    const slow = await slowReply;
    expect(slow.result).toMatchObject({ envelopeId: "env-slow", status: 200 });
    await oldSock.waitClosed();
    // The SignalR close message was sent before the socket closed.
    expect(oldSock.received.some((m) => m.type === 7)).toBe(true);
    expect(newSock.closed).toBe(false);
    expect(client!.status().geos[0]).toMatchObject({ state: "ready", connectionId: "conn-new" });
    expect(logger.entries.some((e) => /replaced \(conn-old -> conn-new\)/.test(e.message))).toBe(
      true,
    );
  });

  it("SocketClosing SocketModeDisabled stops the geo", async () => {
    start({});
    const sock = await readySocket("amer", 0, "conn-1");
    sock.closing("SocketModeDisabled", false);
    await settle();
    sock.drop();
    await waitFor(() => client!.status().geos[0]!.state === "stopped");
    await clock.advance(120_000);
    expect(acs.callsFor("amer")).toHaveLength(1);
    expect(client!.status()).toMatchObject({ connected: false });
    expect(client!.status().geos[0]!.lastClosingCode).toBe("SocketModeDisabled");
  });

  it("SocketClosing Replaced does nothing (no reconnect)", async () => {
    start({});
    const sock = await readySocket("amer", 0, "conn-1");
    sock.closing("Replaced", false);
    await settle();
    sock.drop();
    await waitFor(() => client!.status().geos[0]!.state === "replaced");
    await clock.advance(120_000);
    expect(acs.callsFor("amer")).toHaveLength(1);
  });

  it("SocketClosing TokenReused reconnects with a new connect call", async () => {
    start({});
    const sock = await readySocket("amer", 0, "conn-1");
    sock.closing("TokenReused", true);
    await settle();
    sock.drop();
    await waitFor(() => client!.status().geos[0]!.state === "backoff");
    await clock.advance(1000);
    await readySocket("amer", 1, "conn-2");
    expect(acs.callsFor("amer")).toHaveLength(2);
    expect(acs.callsFor("amer")[1]!.socketToken).not.toBe(acs.callsFor("amer")[0]!.socketToken);
  });

  it("unknown SocketClosing code follows reconnect=false", async () => {
    start({});
    const sock = await readySocket("amer", 0, "conn-1");
    sock.closing("SomethingNew", false);
    await settle();
    sock.drop();
    await waitFor(() => client!.status().geos[0]!.state === "stopped");
    await clock.advance(60_000);
    expect(acs.callsFor("amer")).toHaveLength(1);
  });

  it("a bare close reconnects with backoff 1, 2, 4, 8, then 15 s", async () => {
    start({});
    const sock = await readySocket("amer", 0, "conn-1");
    // Fail every later connect with 503 so we can watch the schedule.
    acs.setDefault("amer", { kind: "status", status: 503 });
    sock.drop();
    const expected = [1000, 2000, 4000, 8000, 15000, 15000];
    for (let i = 0; i < expected.length; i++) {
      await waitFor(
        () => client!.status().geos[0]!.state === "backoff" && clock.pending().length > 0,
        {
          label: `backoff ${i}`,
        },
      );
      expect(clock.pending()[0]).toBe(expected[i]);
      await clock.advance(expected[i]!);
      await waitFor(() => acs.callsFor("amer").length === i + 2, { label: `connect ${i + 2}` });
    }
    // Recovery resets the backoff.
    acs.setDefault("amer", { kind: "ok" });
    await waitFor(() => clock.pending()[0] === 15000);
    await clock.advance(15000);
    await readySocket("amer", 1, "conn-2");
    expect(client!.status().geos[0]!.reconnectAttempts).toBe(0);
  });

  it("applies jitter to the backoff", () => {
    expect(socketBackoffMs(0, () => 0)).toBe(800);
    expect(socketBackoffMs(0, () => 1)).toBe(1200);
    expect(socketBackoffMs(3, () => 0.5)).toBe(8000);
    expect(socketBackoffMs(9, () => 0.5)).toBe(15000);
  });

  it.each([401, 403])("connect %i stops that geo", async (status) => {
    acs.queue("amer", { kind: "status", status });
    start({});
    await waitFor(() => client!.status().geos[0]!.state === "stopped");
    await clock.advance(120_000);
    expect(acs.callsFor("amer")).toHaveLength(1);
    expect(
      logger.entries.some((e) => e.level === "error" && e.message.includes(`stopped (${status})`)),
    ).toBe(true);
  });

  it("connect 429 honours Retry-After", async () => {
    acs.queue("amer", { kind: "status", status: 429, retryAfter: "7" });
    start({});
    await waitFor(
      () => client!.status().geos[0]!.state === "backoff" && clock.pending().length > 0,
    );
    expect(clock.pending()[0]).toBe(7000);
    await clock.advance(6999);
    expect(acs.callsFor("amer")).toHaveLength(1);
    await clock.advance(1);
    await readySocket("amer", 0, "conn-1");
    expect(acs.callsFor("amer")).toHaveLength(2);
  });

  it("parses Retry-After seconds and dates", () => {
    expect(parseRetryAfterMs("3", 0)).toBe(3000);
    expect(parseRetryAfterMs(new Date(10_000).toUTCString(), 4_000)).toBe(6000);
    expect(parseRetryAfterMs("nonsense", 0)).toBeUndefined();
    expect(parseRetryAfterMs(null, 0)).toBeUndefined();
  });

  it("one geo failing does not stop the others", async () => {
    acs.setDefault("emea", { kind: "status", status: 403 });
    acs.setDefault("apac", { kind: "status", status: 503 });
    const seen: string[] = [];
    start({
      geos: ["amer", "emea", "apac"],
      handleActivity: async (activity) => {
        seen.push(activity.id as string);
      },
    });
    const amer = await readySocket("amer", 0, "conn-amer");
    await waitFor(() => client!.status().geos.find((g) => g.geo === "emea")!.state === "stopped");
    await waitFor(() => client!.status().geos.find((g) => g.geo === "apac")!.state === "backoff");
    const status = client!.status();
    expect(status.connected).toBe(true);
    expect(status.geos.map((g) => [g.geo, g.state])).toEqual([
      ["amer", "ready"],
      ["emea", "stopped"],
      ["apac", "backoff"],
    ]);
    const reply = await amer.invoke(
      "Activity",
      envelope("activity", "env-amer", { type: "message", id: "x" }),
    );
    expect(reply.result).toMatchObject({ status: 200 });
    expect(seen).toEqual(["x"]);
    // apac keeps retrying while emea stays stopped.
    await clock.advance(1000);
    await waitFor(() => acs.callsFor("apac").length === 2);
    expect(acs.callsFor("emea")).toHaveLength(1);
    // apac recovers independently.
    acs.setDefault("apac", { kind: "ok" });
    await waitFor(() => clock.pending().includes(2000));
    await clock.advance(2000);
    await readySocket("apac", 0, "conn-apac");
    expect(client!.status().geos.map((g) => g.state)).toEqual(["ready", "stopped", "ready"]);
  });

  it("reports connected only while at least one geo is ready", async () => {
    start({ geos: ["amer", "emea"] });
    const amer = await readySocket("amer", 0, "conn-a");
    const emea = await readySocket("emea", 0, "conn-e");
    expect(client!.status().connected).toBe(true);
    acs.setDefault("amer", { kind: "status", status: 503 });
    acs.setDefault("emea", { kind: "status", status: 503 });
    amer.drop();
    await waitFor(() => client!.status().geos[0]!.state === "backoff");
    expect(client!.status().connected).toBe(true);
    emea.drop();
    await waitFor(() => client!.status().geos[1]!.state === "backoff");
    expect(client!.status().connected).toBe(false);
    expect(statuses.at(-1)!.connected).toBe(false);
    expect(statuses.some((s) => s.connected)).toBe(true);
  });

  it("logs per-geo connecting, ready, closing and disconnected", async () => {
    start({});
    const sock = await readySocket("amer", 0, "conn-1");
    sock.closing("TokenReused", true);
    await settle();
    sock.drop();
    await waitFor(() => client!.status().geos[0]!.state === "backoff");
    const messages = logger.entries.map((e) => e.message);
    expect(messages).toContain("msteams socket amer: connecting");
    expect(messages).toContain("msteams socket amer: ready (conn-1)");
    expect(messages).toContain("msteams socket amer: closing (TokenReused)");
    expect(
      messages.some((m) => m.startsWith("msteams socket amer: disconnected (TokenReused)")),
    ).toBe(true);
  });

  it("stop() closes live sockets and ends all geo loops", async () => {
    acs.setDefault("emea", { kind: "status", status: 503 });
    start({ geos: ["amer", "emea"] });
    const amer = await readySocket("amer", 0, "conn-1");
    await waitFor(() => client!.status().geos[1]!.state === "backoff");
    await client!.stop();
    await amer.waitClosed();
    expect(client!.status().connected).toBe(false);
    const calls = acs.calls.length;
    await clock.advance(120_000);
    expect(acs.calls.length).toBe(calls);
  });

  it("answers pings and sends keep-alive pings", async () => {
    client = createMSTeamsSocketMode({
      appId: TEST_APP_ID,
      geos: ["amer"],
      getBotToken: async () => TEST_BOT_TOKEN,
      handleActivity: async () => {},
      log: logger.log,
      connectUrlForGeo: acs.connectUrlForGeo,
      clock,
      signalr: { keepAliveMs: 20 },
    });
    client.start();
    const sock = await readySocket("amer", 0, "conn-1");
    await waitFor(() => sock.received.some((m) => m.type === 6), { label: "client ping" });
  });
});
