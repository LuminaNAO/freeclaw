import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import type { OpenClawConfig } from "../../config/config.js";
import { rawDataToString } from "../../infra/ws.js";
import { getDeterministicFreePortBlock } from "../../test-utils/ports.js";
import type { DesktopScopeEntry, DesktopStatus } from "./protocol.js";
import { setActiveDesktopLinkServer } from "./runtime.js";
import { startDesktopLinkServer, type DesktopLinkServer } from "./server.js";
import { createDesktopLinkStore } from "./store.js";
import { makeDeviceKeyPair, makeSelfSignedCert, makeTempDir } from "./test-helpers.js";

/** docs/design/desktop-link.md §10: every chat in scope announced at subscribe, through the listener. */

const A = "uuid:00000000-0000-4000-8000-00000000000a";
const B = "uuid:00000000-0000-4000-8000-00000000000b";
const AGENT = "uuid:00000000-0000-4000-8000-0000000000ff";
const A_DM = `agent:main:signal:direct:${A}`;
const GROUP_ONE = "agent:main:signal:group:groupone";
const GROUP_TWO = "agent:main:signal:group:grouptwo";
const GROUP_NO_AGENT = "agent:main:signal:group:groupnoagent";
const GROUP_NO_A = "agent:main:signal:group:groupnoa";
const GROUP_THREE = "agent:main:signal:group:groupthree";
const uuidOf = (id: string) => id.slice("uuid:".length);
const member = (id: string) => ({ uuid: uuidOf(id) });

type Msg = Record<string, unknown> & { type: string };

class Client {
  readonly ws: WebSocket;
  readonly messages: Msg[] = [];
  closed = false;

  constructor(url: string) {
    this.ws = new WebSocket(url, { rejectUnauthorized: false });
    this.ws.on("message", (data) => this.messages.push(JSON.parse(rawDataToString(data)) as Msg));
    this.ws.on("close", () => (this.closed = true));
  }

  async open() {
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
      if (this.closed || Date.now() > deadline) {
        throw new Error(`no match; got ${JSON.stringify(this.messages.map((m) => m.type))}`);
      }
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  subscribed() {
    return this.messages.filter((m) => m.type === "subscribed");
  }
}

const settle = () => new Promise((r) => setTimeout(r, 150));

let dir: string;
let server: DesktopLinkServer | null = null;
let clients: Client[] = [];
let rosterGroups: unknown[];
let existing: Set<string>;
let nowMs: number;

function statusFor(sessionKey: string): DesktopStatus {
  return {
    sessionKey,
    model: "provider-x/model-y",
    modelAlias: null,
    thinking: "low",
    contextUsed: 1200,
    contextLimit: 200000,
    compactions: 0,
    queueDepth: 0,
    collaboration: { on: false, source: null, since: null },
  };
}

async function start(opts?: { scopeResendMinMs?: number }) {
  const tls = makeSelfSignedCert(dir);
  const port = await getDeterministicFreePortBlock({ offsets: [0] });
  const config = {
    gateway: { desktopLink: { enabled: true, bind: "127.0.0.1", port, tls } },
  } as OpenClawConfig;
  server = await startDesktopLinkServer({
    config,
    store: createDesktopLinkStore({ dir: path.join(dir, "desktop") }),
    // As the default source tags it: the account that listed the groups and its own ids.
    listGroups: async () => [{ accountId: "default", selfIds: [AGENT], groups: rosterGroups }],
    readStatus: statusFor,
    sessionExists: (key) => existing.has(key),
    statusPollMs: 60_000,
    now: () => nowMs,
    scopeResendMinMs: opts?.scopeResendMinMs,
  });
  setActiveDesktopLinkServer(server);
}

async function device(signalId: string, sessions: string[] | "all-mine" = "all-mine") {
  const { token } = await server!.store.createPairToken(signalId);
  const c = new Client(`wss://127.0.0.1:${server!.port}/desktop`);
  clients.push(c);
  await c.open();
  c.send({ type: "pair", token, deviceKey: makeDeviceKeyPair().deviceKey, deviceName: "Desk" });
  await c.waitFor((m) => m.type === "paired");
  c.send({ type: "subscribe", sessions });
  const subscribed = await c.waitFor((m) => m.type === "subscribed");
  return { c, subscribed };
}

const keysOf = (msg: Msg) => (msg.scope as DesktopScopeEntry[]).map((e) => e.sessionKey);

beforeEach(() => {
  dir = makeTempDir("desktop-scope-e2e-");
  nowMs = Date.now();
  existing = new Set([A_DM, GROUP_ONE]);
  rosterGroups = [
    { id: "GroupOne", members: [member(A), member(B), member(AGENT)] },
    // Shared, but no session yet.
    { id: "GroupTwo", members: [member(A), member(AGENT)] },
    // A is in it, the agent is not.
    { id: "GroupNoAgent", members: [member(A), member(B)] },
    // The agent is in it, A is not.
    { id: "GroupNoA", members: [member(B), member(AGENT)] },
  ];
});

afterEach(async () => {
  for (const c of clients.splice(0)) {
    c.ws.terminate();
  }
  setActiveDesktopLinkServer(null);
  await server?.close();
  server = null;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("desktop link subscribed.scope (desktop-link §10)", () => {
  it("lists the DM and both shared groups (one with no session) with correct keys and kinds", async () => {
    await start();
    const { subscribed } = await device(A);
    expect(subscribed.mode).toBe("all-mine");
    // `sessions` keeps its earlier meaning.
    expect(subscribed.sessions).toEqual([]);
    expect(subscribed.refused).toEqual([]);
    expect(subscribed.scope).toEqual([
      { sessionKey: A_DM, kind: "dm", status: statusFor(A_DM) },
      { sessionKey: GROUP_ONE, kind: "group", groupId: "GroupOne", status: statusFor(GROUP_ONE) },
      { sessionKey: GROUP_TWO, kind: "group", groupId: "GroupTwo" },
    ]);
  });

  it("excludes a group without the agent and a group without the human", async () => {
    await start();
    const { subscribed } = await device(A);
    expect(keysOf(subscribed)).not.toContain(GROUP_NO_AGENT);
    expect(keysOf(subscribed)).not.toContain(GROUP_NO_A);
    // B's view: their DM, GroupOne and GroupNoA; never GroupNoAgent or A's chats.
    const { subscribed: forB } = await device(B);
    expect(keysOf(forB)).toEqual([`agent:main:signal:direct:${B}`, GROUP_ONE, GROUP_NO_A]);
  });

  it("status is present only for sessions that exist (list subscriptions too)", async () => {
    existing = new Set([GROUP_TWO]);
    await start();
    const { subscribed } = await device(A, [A_DM]);
    expect(subscribed.mode).toBe("list");
    expect(subscribed.sessions).toEqual([A_DM]);
    const scope = subscribed.scope as DesktopScopeEntry[];
    expect(scope.map((e) => [e.sessionKey, e.status !== undefined])).toEqual([
      [A_DM, false],
      [GROUP_ONE, false],
      [GROUP_TWO, true],
    ]);
    expect(scope[2].status).toEqual(statusFor(GROUP_TWO));
  });

  it("a roster change resends subscribed with the new scope, at most once a minute", async () => {
    await start();
    const { c } = await device(A);
    expect(c.subscribed()).toHaveLength(1);

    // A refresh with no change in scope sends nothing.
    nowMs += 61_000;
    await server!.rosters.refresh();
    await settle();
    expect(c.subscribed()).toHaveLength(1);

    // A group enters scope.
    rosterGroups = [...rosterGroups, { id: "GroupThree", members: [member(A), member(AGENT)] }];
    await server!.rosters.refresh();
    const second = await c.waitFor((m) => m.type === "subscribed" && c.subscribed().length === 2);
    expect(c.subscribed()).toHaveLength(2);
    expect(keysOf(c.subscribed()[1])).toEqual([A_DM, GROUP_ONE, GROUP_TWO, GROUP_THREE]);
    expect(second.mode).toBe("all-mine");

    // A group leaves scope within the minute: held back, not sent yet.
    rosterGroups = rosterGroups.filter((g) => (g as { id: string }).id !== "GroupTwo");
    nowMs += 30_000;
    await server!.rosters.refresh();
    await settle();
    expect(c.subscribed()).toHaveLength(2);

    // Once the minute is over, the next roster load sends it.
    nowMs += 31_000;
    await server!.rosters.refresh();
    await c.waitFor(() => c.subscribed().length === 3);
    expect(keysOf(c.subscribed()[2])).toEqual([A_DM, GROUP_ONE, GROUP_THREE]);
  });

  it("a held-back change is sent when the minute ends, without another roster load", async () => {
    await start({ scopeResendMinMs: 300 });
    const { c } = await device(A);
    rosterGroups = rosterGroups.filter((g) => (g as { id: string }).id !== "GroupTwo");
    await server!.rosters.refresh();
    await settle();
    expect(c.subscribed()).toHaveLength(1);
    nowMs += 300;
    await c.waitFor(() => c.subscribed().length === 2, 3000);
    expect(keysOf(c.subscribed()[1])).toEqual([A_DM, GROUP_ONE]);
  });

  it("a new subscribe replaces the old one: no resend for the replaced subscription", async () => {
    await start();
    const { c } = await device(A);
    c.send({ type: "subscribe", sessions: [A_DM] });
    await c.waitFor(() => c.subscribed().length === 2);
    expect(c.subscribed()[1].mode).toBe("list");
    nowMs += 61_000;
    rosterGroups = [...rosterGroups, { id: "GroupThree", members: [member(A), member(AGENT)] }];
    await server!.rosters.refresh();
    await c.waitFor(() => c.subscribed().length === 3);
    await settle();
    expect(c.subscribed()).toHaveLength(3);
    expect(c.subscribed()[2]).toMatchObject({ mode: "list", sessions: [A_DM], refused: [] });
  });
});
