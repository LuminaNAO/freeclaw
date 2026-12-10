import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import type { OpenClawConfig } from "../../config/config.js";
import { rawDataToString } from "../../infra/ws.js";
import { getDeterministicFreePortBlock } from "../../test-utils/ports.js";
import type { DesktopCommandRequest, DesktopCommandResult } from "./commands.js";
import type { DesktopStatus } from "./protocol.js";
import { setActiveDesktopLinkServer } from "./runtime.js";
import { startDesktopLinkServer, type DesktopLinkServer } from "./server.js";
import { createDesktopLinkStore } from "./store.js";
import { makeDeviceKeyPair, makeSelfSignedCert, makeTempDir } from "./test-helpers.js";

/** docs/design/desktop-link.md §8: Compact and Status from the desktop, through the real listener. */

const A = "uuid:00000000-0000-4000-8000-00000000000a";
const B = "uuid:00000000-0000-4000-8000-00000000000b";
const A_DM = `agent:main:signal:direct:${A}`;
const B_DM = `agent:main:signal:direct:${B}`;
const GROUP_AB = "agent:main:signal:group:groupab";
const GROUP_B = "agent:main:signal:group:groupb";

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

  results() {
    return this.messages.filter((m) => m.type === "command-result");
  }
}

const settle = () => new Promise((r) => setTimeout(r, 150));

let dir: string;
let server: DesktopLinkServer | null = null;
let clients: Client[] = [];
let cfg: OpenClawConfig;
let rosterGroups: unknown[];
let nowMs: number;
let logLines: string[];
const runCommand = vi.fn<(req: DesktopCommandRequest) => Promise<DesktopCommandResult>>();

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
    runCommand,
    log: { info: (msg) => logLines.push(msg), warn: (msg) => logLines.push(msg) },
  });
  setActiveDesktopLinkServer(server);
}

function auditLines() {
  return logLines.filter((l) => l.startsWith("desktop link: command "));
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

beforeEach(() => {
  dir = makeTempDir("desktop-command-e2e-");
  nowMs = Date.now();
  logLines = [];
  runCommand.mockReset();
  runCommand.mockImplementation(async (req) =>
    req.command === "compact"
      ? { ok: true, text: "⚙️ Compacted (90k → 12k) • Context 12k/200k (6%)" }
      : {
          ok: true,
          text: `Session: ${req.sessionKey}`,
          status: {
            sessionKey: req.sessionKey,
            model: "provider-a/model-one",
            modelAlias: "one",
            thinking: "low",
            contextUsed: 12_000,
            contextLimit: 200_000,
            compactions: 1,
            queueDepth: 0,
            lastRunAt: 1_700_000_000_000,
            runInProgress: false,
            collaboration: { on: false, source: null, since: null },
          },
        },
  );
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

describe("desktop link commands (desktop-link §8)", () => {
  it("in-scope compact and status answer the asking device only", async () => {
    await start();
    const a = await device(A);
    const a2 = await device(A);
    const b = await device(B);

    a.send({ type: "command", id: "c1", sessionKey: A_DM, command: "compact" });
    expect(await a.waitFor((m) => m.type === "command-result")).toEqual({
      type: "command-result",
      id: "c1",
      sessionKey: A_DM,
      ok: true,
      text: "⚙️ Compacted (90k → 12k) • Context 12k/200k (6%)",
    });
    expect(runCommand).toHaveBeenLastCalledWith({
      sessionKey: A_DM,
      command: "compact",
      signalId: A,
    });

    // A group both people are in; the key is matched case-insensitively.
    a.send({ type: "command", id: "s1", sessionKey: GROUP_AB.toUpperCase(), command: "status" });
    const status = await a.waitFor((m) => m.type === "command-result" && m.id === "s1");
    expect(status).toMatchObject({
      sessionKey: GROUP_AB,
      ok: true,
      text: `Session: ${GROUP_AB}`,
      status: { sessionKey: GROUP_AB, model: "provider-a/model-one", runInProgress: false },
    });
    await settle();
    expect(a2.results()).toEqual([]);
    expect(b.results()).toEqual([]);
  });

  it("an out-of-scope session is refused and never runs", async () => {
    await start();
    const a = await device(A);
    for (const [id, sessionKey] of [
      ["b-dm", B_DM],
      ["b-group", GROUP_B],
      ["main", "agent:main:main"],
      ["cron", "agent:main:cron:job-1"],
      ["none", ""],
    ]) {
      a.send({ type: "command", id, sessionKey, command: "compact" });
      expect(await a.waitFor((m) => m.type === "command-result" && m.id === id)).toMatchObject({
        ok: false,
        text: "that chat is not one this device may see",
      });
    }
    a.send({ type: "command", id: "bad", sessionKey: A_DM, command: "reset" });
    expect(await a.waitFor((m) => m.type === "command-result" && m.id === "bad")).toMatchObject({
      ok: false,
    });
    expect(runCommand).not.toHaveBeenCalled();
    // The connection stays usable.
    expect(a.closed).toBe(false);
  });

  it("a person removed from a group can no longer run commands there", async () => {
    const windowMs = 60_000;
    await start(windowMs);
    const a = await device(A);
    a.send({ type: "command", id: "1", sessionKey: GROUP_AB, command: "status" });
    expect(await a.waitFor((m) => m.type === "command-result" && m.id === "1")).toMatchObject({
      ok: true,
    });
    rosterGroups = [{ id: "groupab", isMember: true, members: [{ uuid: B.slice(5) }] }];
    nowMs += windowMs;
    a.send({ type: "command", id: "2", sessionKey: GROUP_AB, command: "status" });
    expect(await a.waitFor((m) => m.type === "command-result" && m.id === "2")).toMatchObject({
      ok: false,
    });
    expect(runCommand).toHaveBeenCalledTimes(1);
  });

  it("a busy refusal from the runner reaches the device as ok=false", async () => {
    await start();
    const a = await device(A);
    runCommand.mockResolvedValueOnce({ ok: false, text: "busy, try again when it finishes" });
    a.send({ type: "command", id: "c", sessionKey: A_DM, command: "compact" });
    expect(await a.waitFor((m) => m.type === "command-result")).toMatchObject({
      ok: false,
      text: "busy, try again when it finishes",
    });
  });

  it("audit: one log line per command (device, session, command, ok)", async () => {
    await start();
    const a = await device(A);
    const deviceId = (await server!.store.listDevices())[0].deviceId;
    a.send({ type: "command", id: "1", sessionKey: A_DM, command: "compact" });
    await a.waitFor((m) => m.type === "command-result" && m.id === "1");
    a.send({ type: "command", id: "2", sessionKey: B_DM, command: "status" });
    await a.waitFor((m) => m.type === "command-result" && m.id === "2");
    runCommand.mockRejectedValueOnce(new Error("boom"));
    a.send({ type: "command", id: "3", sessionKey: A_DM, command: "status" });
    expect(await a.waitFor((m) => m.type === "command-result" && m.id === "3")).toMatchObject({
      ok: false,
      text: "status failed",
    });
    const short = deviceId.slice(0, 12);
    expect(auditLines()).toEqual([
      `desktop link: command device=${short} session=${A_DM} command=compact ok=true`,
      `desktop link: command device=${short} session=${B_DM} command=status ok=false`,
      `desktop link: command device=${short} session=${A_DM} command=status ok=false`,
    ]);
  });

  it("a command needs an authenticated device and an id", async () => {
    await start();
    const c = new Client(`wss://127.0.0.1:${server!.port}/desktop`);
    clients.push(c);
    await c.open();
    c.send({ type: "command", id: "x", sessionKey: A_DM, command: "status" });
    expect(await c.waitFor((m) => m.type === "error")).toMatchObject({
      code: "unexpected-message",
    });
    const a = await device(A);
    a.send({ type: "command", sessionKey: A_DM, command: "status" });
    expect(await a.waitFor((m) => m.type === "error")).toMatchObject({ code: "invalid-command" });
    expect(runCommand).not.toHaveBeenCalled();
  });
});

describe("desktop models wire (§11)", () => {
  it("returns current and choices and forwards set-model including its status", async () => {
    await start();
    const c = await device(A);
    runCommand.mockResolvedValueOnce({
      ok: true,
      text: "Current: provider-a/model-one",
      current: "provider-a/model-one",
      choices: [{ key: "provider-a/model-one", alias: "one", name: "One" }],
    });
    c.send({ type: "command", id: "models", sessionKey: A_DM, command: "models" });
    expect(await c.waitFor((m) => m.id === "models")).toMatchObject({
      type: "command-result",
      ok: true,
      current: "provider-a/model-one",
      choices: [{ key: "provider-a/model-one", alias: "one", name: "One" }],
    });
    c.send({ type: "command", id: "switch", sessionKey: A_DM, command: "set-model", model: "one" });
    expect(await c.waitFor((m) => m.id === "switch")).toMatchObject({
      ok: true,
      status: { model: "provider-a/model-one" },
    });
    expect(runCommand).toHaveBeenLastCalledWith({
      sessionKey: A_DM,
      command: "set-model",
      model: "one",
      signalId: A,
    });
    runCommand.mockClear();
    for (const command of ["models", "set-model"]) {
      c.send({
        type: "command",
        id: command + "-forbidden",
        sessionKey: B_DM,
        command,
        model: "one",
      });
      expect(await c.waitFor((m) => m.id === command + "-forbidden")).toMatchObject({ ok: false });
    }
    expect(runCommand).not.toHaveBeenCalled();
  });
});
