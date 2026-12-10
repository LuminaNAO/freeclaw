import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { DESKTOP_CANVAS_NOT_CONNECTED } from "../../agents/tools/desktop-canvas-tool.js";
import { createDesktopDeskTool } from "../../agents/tools/desktop-desk-tool.js";
import type { OpenClawConfig } from "../../config/config.js";
import { rawDataToString } from "../../infra/ws.js";
import { getDeterministicFreePortBlock } from "../../test-utils/ports.js";
import type { DesktopStatus } from "./protocol.js";
import { setActiveDesktopLinkServer } from "./runtime.js";
import { startDesktopLinkServer, type DesktopLinkServer } from "./server.js";
import { createDesktopLinkStore } from "./store.js";
import {
  installFakeAgentdesk,
  makeDeviceKeyPair,
  makeSelfSignedCert,
  makeTempDir,
} from "./test-helpers.js";

/** docs/design/desktop-link.md §7: the desk event, end to end through the real listener. */

const A = "uuid:00000000-0000-4000-8000-00000000000a";
const B = "uuid:00000000-0000-4000-8000-00000000000b";
const A_DM = `agent:main:signal:direct:${A}`;
const B_DM = `agent:main:signal:direct:${B}`;
const GROUP_AB = "agent:main:signal:group:groupab";
const GROUP_B = "agent:main:signal:group:groupb";
const DESK = "http://127.0.0.1:40831/";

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

  desks() {
    return this.messages
      .filter((m) => m.type === "desk")
      .map((m) => [m.sessionKey, m.op, m.url, m.reason]);
  }
}

const settle = () => new Promise((r) => setTimeout(r, 150));

let dir: string;
let server: DesktopLinkServer | null = null;
let clients: Client[] = [];
let cfg: OpenClawConfig;
let rosterGroups: unknown[];
let nowMs: number;

function statusFor(sessionKey: string): DesktopStatus {
  return {
    sessionKey,
    model: null,
    modelAlias: null,
    thinking: null,
    contextUsed: null,
    contextLimit: null,
    compactions: 0,
    queueDepth: 0,
    collaboration: { on: false, source: null, since: null },
    runInProgress: false,
  };
}

async function start(rosterWindowMs?: number) {
  const tls = makeSelfSignedCert(dir);
  const port = await getDeterministicFreePortBlock({ offsets: [0] });
  cfg = {
    gateway: { desktopLink: { enabled: true, bind: "127.0.0.1", port, tls } },
  } as OpenClawConfig;
  server = await startDesktopLinkServer({
    config: cfg,
    store: createDesktopLinkStore({ dir: path.join(dir, "desktop") }),
    listGroups: async () => [rosterGroups],
    rosterWindowMs,
    readStatus: statusFor,
    sessionStorePath: path.join(dir, "sessions.json"),
    now: () => nowMs,
  });
  setActiveDesktopLinkServer(server);
}

/** Pair a device for `signalId` and subscribe it (all-mine unless a list is given). */
async function device(signalId: string, sessions: string[] | "all-mine" = "all-mine") {
  const { token } = await server!.store.createPairToken(signalId);
  const c = new Client(`wss://127.0.0.1:${server!.port}/desktop`);
  clients.push(c);
  await c.open();
  c.send({ type: "pair", token, deviceKey: makeDeviceKeyPair().deviceKey, deviceName: "Desk" });
  await c.waitFor((m) => m.type === "paired");
  c.send({ type: "subscribe", sessions });
  await c.waitFor((m) => m.type === "subscribed");
  return c;
}

/** The real tool, wired to the running listener through the runtime (no injected publisher). */
async function desk(sessionKey: string, args: Record<string, unknown>) {
  const tool = createDesktopDeskTool({ config: cfg, agentSessionKey: sessionKey });
  return (await tool.execute("call-1", args)).details as Record<string, unknown>;
}

beforeEach(() => {
  dir = makeTempDir("desktop-desk-e2e-");
  nowMs = Date.now();
  rosterGroups = [
    {
      id: "groupab",
      isMember: true,
      members: [{ uuid: A.slice(5) }, { uuid: B.slice(5) }],
    },
    { id: "groupb", isMember: true, members: [{ uuid: B.slice(5) }] },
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

describe("desktop link desk (desktop-link §7)", () => {
  it("the tool is refused without a desktop for the chat and sends nothing", async () => {
    await start();
    expect(await desk(A_DM, { action: "show", url: DESK })).toMatchObject({
      status: "refused",
      message: DESKTOP_CANVAS_NOT_CONNECTED,
    });
    // B's device is connected, but not for A's chat.
    const b = await device(B);
    expect(await desk(A_DM, { action: "show", url: DESK })).toMatchObject({ status: "refused" });
    expect(await desk(A_DM, { action: "close" })).toMatchObject({ status: "refused" });
    // A device subscribed to a list that does not include the chat counts as not connected.
    await device(A, [GROUP_AB]);
    expect(await desk(A_DM, { action: "show", url: DESK })).toMatchObject({ status: "refused" });
    await settle();
    expect(b.desks()).toEqual([]);
  });

  it("open and close reach only the in-scope subscribed devices", async () => {
    await start();
    const a = await device(A);
    const a2 = await device(A);
    const b = await device(B);
    const bOnlyGroupB = await device(B, [GROUP_B]);

    const shown = await desk(A_DM, { action: "show", url: DESK, reason: "log in" });
    expect(shown).toMatchObject({ status: "ok", devices: 2, url: DESK });
    const evt = await a.waitFor((m) => m.type === "desk");
    expect(evt).toEqual({
      type: "desk",
      sessionKey: A_DM,
      op: "open",
      url: DESK,
      reason: "log in",
      certSha256: null,
      at: nowMs,
    });
    expect(await desk(A_DM, { action: "close" })).toMatchObject({ status: "ok", devices: 2 });

    // The shared group: both people; B's group: B only, and only B's devices that want it.
    expect(await desk(GROUP_AB, { action: "show", url: DESK })).toMatchObject({ devices: 3 });
    expect(await desk(GROUP_B, { action: "show", url: DESK })).toMatchObject({ devices: 2 });
    expect(await desk(B_DM, { action: "close", reason: "done" })).toMatchObject({ devices: 1 });
    await settle();

    const aWant = [
      [A_DM, "open", DESK, "log in"],
      [A_DM, "close", null, null],
      [GROUP_AB, "open", DESK, null],
    ];
    expect(a.desks()).toEqual(aWant);
    expect(a2.desks()).toEqual(aWant);
    expect(b.desks()).toEqual([
      [GROUP_AB, "open", DESK, null],
      [GROUP_B, "open", DESK, null],
      [B_DM, "close", null, "done"],
    ]);
    expect(bOnlyGroupB.desks()).toEqual([[GROUP_B, "open", DESK, null]]);
  });

  it("a foreign host or port is refused and never reaches a device", async () => {
    await start();
    const a = await device(A);
    for (const url of [
      "http://198.51.100.7:40831/",
      "http://localhost:40831/",
      `http://127.0.0.1:${server!.port}/`,
      "http://127.0.0.1:40830/",
      "http://127.0.0.1:40841/",
      "https://127.0.0.1/",
    ]) {
      expect(await desk(A_DM, { action: "show", url }), url).toMatchObject({
        status: "refused",
        reason: "url",
      });
    }
    await settle();
    expect(a.desks()).toEqual([]);
  });

  it("§7.1: an https desk carries its certificate fingerprint, normalized", async () => {
    await start();
    const a = await device(A);
    const https = "https://127.0.0.1:40831/";
    const fp = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
    const restore = installFakeAgentdesk(dir, [
      { name: "default", web: https, certSha256: fp.toUpperCase().match(/../g)!.join(":") },
    ]);
    try {
      expect(await desk(A_DM, { action: "show", url: https })).toMatchObject({ status: "ok" });
    } finally {
      restore();
    }
    expect(
      await desk(A_DM, { action: "show", url: https, certSha256: ` ${fp.toUpperCase()} ` }),
    ).toMatchObject({ status: "ok" });
    // Without a fingerprint (agentdesk missing from the lookup) the https link never leaves.
    const restoreFail = installFakeAgentdesk(dir, null);
    try {
      expect(await desk(A_DM, { action: "show", url: https })).toMatchObject({
        status: "refused",
        reason: "cert",
      });
    } finally {
      restoreFail();
    }
    // The publisher itself normalizes what it is given (lowercase hex, no colons).
    await server!.publishDesk({
      sessionKey: A_DM,
      op: "open",
      url: https,
      reason: null,
      certSha256: fp.toUpperCase().match(/../g)!.join(":"),
    });
    await settle();
    const events = a.messages.filter((m) => m.type === "desk");
    expect(events.map((m) => [m.url, m.certSha256])).toEqual([
      [https, fp],
      [https, fp],
      [https, fp],
    ]);
  });

  it("a person removed from a group stops getting its desk events within the cache window", async () => {
    const windowMs = 60_000;
    await start(windowMs);
    const a = await device(A);
    const b = await device(B);
    expect(await desk(GROUP_AB, { action: "show", url: DESK })).toMatchObject({ devices: 2 });
    rosterGroups = [{ id: "groupab", isMember: true, members: [{ uuid: B.slice(5) }] }];
    nowMs += windowMs;
    expect(await desk(GROUP_AB, { action: "close" })).toMatchObject({ devices: 1 });
    await settle();
    expect(a.desks()).toEqual([[GROUP_AB, "open", DESK, null]]);
    expect(b.desks()).toEqual([
      [GROUP_AB, "open", DESK, null],
      [GROUP_AB, "close", null, null],
    ]);
  });
});
