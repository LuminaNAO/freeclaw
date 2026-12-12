import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  createDesktopCanvasTool,
  shouldOfferDesktopCanvasTool,
} from "../../agents/tools/desktop-canvas-tool.js";
import {
  createDesktopLogsTool,
  shouldOfferDesktopLogsTool,
} from "../../agents/tools/desktop-logs-tool.js";
import type { OpenClawConfig } from "../../config/config.js";
import { recordSessionMetaFromInbound, updateSessionStore } from "../../config/sessions/store.js";
import { emitAgentEvent, registerAgentRunContext } from "../../infra/agent-events.js";
import { rawDataToString } from "../../infra/ws.js";
import { getDeterministicFreePortBlock } from "../../test-utils/ports.js";
import type { DesktopScopeEntry } from "./protocol.js";
import { DESKTOP_ROSTER_CACHE_MS } from "./rosters.js";
import { setActiveDesktopLinkServer } from "./runtime.js";
import { startDesktopLinkServer, type DesktopLinkServer } from "./server.js";
import { createDesktopLinkStore } from "./store.js";
import { makeDeviceKeyPair, makeSelfSignedCert, makeTempDir } from "./test-helpers.js";

/**
 * Round 9 (gateway half): chats whose session starts after the device connected get their scope
 * entry and status at once (§10/§12), the working state is pushed as status deltas, canvas
 * reaches every chat in a connected device's scope, and the agent pulls the client log (§13).
 * Everything goes through the real listener, the real session store and a fake device.
 */

const A = "uuid:00000000-0000-4000-8000-00000000000a";
const B = "uuid:00000000-0000-4000-8000-00000000000b";
const AGENT = "uuid:00000000-0000-4000-8000-0000000000ff";
const A_DM = `agent:main:signal:direct:${A}`;
const OLD_GROUP = "agent:main:signal:group:oldgroup";
const NEW_GROUP = "agent:main:signal:group:newgroup";
const member = (id: string) => ({ uuid: id.slice("uuid:".length) });

type Msg = Record<string, unknown> & { type: string };

class FakeDevice {
  readonly ws: WebSocket;
  readonly messages: Msg[] = [];
  closed = false;
  /** How the fake app answers `logs.fetch` (null: it does not answer). */
  onLogsFetch: ((msg: Msg) => unknown[] | null) | null = null;

  constructor(url: string) {
    this.ws = new WebSocket(url, { rejectUnauthorized: false });
    this.ws.on("message", (data) => {
      const msg = JSON.parse(rawDataToString(data)) as Msg;
      this.messages.push(msg);
      if (msg.type === "logs.fetch" && this.onLogsFetch) {
        for (const reply of this.onLogsFetch(msg) ?? []) {
          this.ws.send(JSON.stringify(reply));
        }
      }
    });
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

  async waitFor(pred: (m: Msg) => boolean, timeoutMs = 4000): Promise<Msg> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const hit = this.messages.find(pred);
      if (hit) {
        return hit;
      }
      if (this.closed || Date.now() > deadline) {
        throw new Error(
          `no match; got ${JSON.stringify(this.messages.map((m) => [m.type, m.sessionKey, m.rev]))}`,
        );
      }
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  /** The state frames (subscribed and status), whose revs form one sequence. */
  stateFrames() {
    return this.messages.filter((m) => m.type === "subscribed" || m.type === "status");
  }
}

const settle = (ms = 150) => new Promise((r) => setTimeout(r, ms));

let dir: string;
let storePath: string;
let server: DesktopLinkServer | null = null;
let devices: FakeDevice[] = [];
let rosterGroups: unknown[];
let listGroupsCalls: number;
let nowMs: number;
let infoLines: string[];
let debugLines: string[];
let config: OpenClawConfig;

async function start(opts?: { logsTimeoutMs?: number; logsMaxBytes?: number }) {
  const tls = makeSelfSignedCert(dir);
  const port = await getDeterministicFreePortBlock({ offsets: [0] });
  config = {
    agents: { defaults: { workspace: dir } },
    gateway: { desktopLink: { enabled: true, bind: "127.0.0.1", port, tls, statusMinMs: 20 } },
  } as OpenClawConfig;
  server = await startDesktopLinkServer({
    config,
    store: createDesktopLinkStore({ dir: path.join(dir, "desktop") }),
    listGroups: async () => {
      listGroupsCalls += 1;
      return [{ accountId: "default", selfIds: [AGENT], groups: rosterGroups }];
    },
    sessionStorePath: storePath,
    log: {
      info: (line) => infoLines.push(line),
      warn: (line) => infoLines.push(line),
      debug: (line) => debugLines.push(line),
    },
    now: () => nowMs,
    logsTimeoutMs: opts?.logsTimeoutMs,
    logsMaxBytes: opts?.logsMaxBytes,
  });
  setActiveDesktopLinkServer(server);
}

async function device(signalId = A) {
  const { token } = await server!.store.createPairToken(signalId);
  const d = new FakeDevice(`wss://127.0.0.1:${server!.port}/desktop`);
  devices.push(d);
  await d.open();
  d.send({ type: "pair", token, deviceKey: makeDeviceKeyPair().deviceKey, deviceName: "Desk" });
  await d.waitFor((m) => m.type === "paired");
  d.send({ type: "subscribe", sessions: "all-mine" });
  await d.waitFor((m) => m.type === "subscribed");
  return d;
}

/** A Signal group message creates the group's session, as the inbound path does. */
async function groupMessageCreatesSession(sessionKey: string, groupId: string) {
  await recordSessionMetaFromInbound({
    storePath,
    sessionKey,
    ctx: {
      From: `group:${groupId}`,
      To: `group:${groupId}`,
      ChatType: "group",
      Provider: "signal",
      Surface: "signal",
    } as never,
  });
}

const scopeKeys = (m: Msg) => (m.scope as DesktopScopeEntry[]).map((e) => e.sessionKey);

beforeEach(() => {
  dir = makeTempDir("desktop-live-chats-");
  storePath = path.join(dir, "sessions.json");
  fs.writeFileSync(
    storePath,
    JSON.stringify({ [A_DM]: { sessionId: "dm", updatedAt: Date.now() } }, null, 2),
  );
  nowMs = Date.now();
  infoLines = [];
  debugLines = [];
  listGroupsCalls = 0;
  rosterGroups = [{ id: "OldGroup", members: [member(A), member(AGENT)] }];
});

afterEach(async () => {
  for (const d of devices.splice(0)) {
    d.ws.terminate();
  }
  setActiveDesktopLinkServer(null);
  await server?.close();
  server = null;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("status for sessions created after connect", () => {
  it("a listed group's first session: one full status for the new key, next rev", async () => {
    await start();
    const d = await device();
    const first = d.stateFrames()[0];
    expect(first).toMatchObject({ type: "subscribed", rev: 1, full: true });
    // In scope, no session yet: no status in its entry.
    const entry = (first.scope as DesktopScopeEntry[]).find((e) => e.sessionKey === OLD_GROUP);
    expect(entry).toBeDefined();
    expect(entry?.status).toBeUndefined();

    await groupMessageCreatesSession(OLD_GROUP, "OldGroup");
    const status = await d.waitFor((m) => m.type === "status" && m.sessionKey === OLD_GROUP);
    expect(status).toMatchObject({ rev: 2, full: true, runInProgress: false, compactions: 0 });
    expect(d.stateFrames().map((m) => m.rev)).toEqual([1, 2]);
  });

  it("a group joined after the last roster load: scope delta at once, then its status, no reconnect", async () => {
    await start();
    const d = await device();
    const loadsBefore = listGroupsCalls;
    // The agent is added to a new group seconds later: the cached roster does not list it, and
    // the once-a-minute roster resend cap would hold the change back.
    nowMs += 10_000;
    rosterGroups = [...rosterGroups, { id: "NewGroup", members: [member(A), member(AGENT)] }];
    await groupMessageCreatesSession(NEW_GROUP, "NewGroup");

    const scope = await d.waitFor(
      (m) => m.type === "subscribed" && m.rev === 2 && scopeKeys(m).includes(NEW_GROUP),
    );
    // A delta (no `full`), carrying the whole new scope array.
    expect(scope.full).toBeUndefined();
    expect(scopeKeys(scope)).toEqual([A_DM, OLD_GROUP, NEW_GROUP]);
    // The new chat's status: in its scope entry, or as a full status right after.
    const inEntry = (scope.scope as DesktopScopeEntry[]).find((e) => e.sessionKey === NEW_GROUP);
    if (!inEntry?.status) {
      await d.waitFor((m) => m.type === "status" && m.sessionKey === NEW_GROUP && m.full === true);
    }
    expect(listGroupsCalls).toBe(loadsBefore + 1);
    expect(infoLines.some((l) => l.includes("scope-resend") && l.includes("why=new-chat"))).toBe(
      true,
    );

    // Later changes are sparse deltas on the same sequence.
    await updateSessionStore(storePath, (store) => {
      store[NEW_GROUP] = { ...store[NEW_GROUP], thinkingLevel: "high" };
    });
    const delta = await d.waitFor(
      (m) => m.type === "status" && m.sessionKey === NEW_GROUP && m.thinking === "high",
    );
    expect(delta.full).toBeUndefined();
    const revs = d.stateFrames().map((m) => m.rev as number);
    expect(revs).toEqual(revs.map((_, i) => i + 1));
  });

  it("a session created while the roster is stale still reaches the device", async () => {
    await start();
    const d = await device();
    // No group traffic for longer than the roster window: the cache fails closed.
    nowMs += DESKTOP_ROSTER_CACHE_MS + 1000;
    await groupMessageCreatesSession(OLD_GROUP, "OldGroup");
    const status = await d.waitFor((m) => m.type === "status" && m.sessionKey === OLD_GROUP);
    expect(status).toMatchObject({ full: true, runInProgress: false });
  });

  it("logs every state frame at debug level with type, key, rev and size, never the payload", async () => {
    await start();
    const d = await device();
    await groupMessageCreatesSession(OLD_GROUP, "OldGroup");
    const status = await d.waitFor((m) => m.type === "status" && m.sessionKey === OLD_GROUP);
    await settle();
    expect(debugLines).toContainEqual(
      expect.stringMatching(/sent type=subscribed key=- rev=1 size=\d+/),
    );
    const size = Buffer.byteLength(JSON.stringify(status));
    expect(debugLines).toContainEqual(
      expect.stringContaining(`sent type=status key=${OLD_GROUP} rev=2 size=${size}`),
    );
    expect(debugLines.join("\n")).not.toContain("provider");
  });
});

describe("working state reaches the device as status deltas", () => {
  function run(runId: string, sessionKey: string, steps: Array<() => void> = []) {
    registerAgentRunContext(runId, { sessionKey });
    emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "start" } });
    for (const step of steps) {
      step();
    }
  }

  it("run start, streaming and tool calls show working; run end shows idle", async () => {
    await start();
    const d = await device();
    run("run-w", A_DM);
    const working = await d.waitFor((m) => m.type === "status" && m.runInProgress === true);
    expect(working).toMatchObject({ sessionKey: A_DM, rev: 2 });
    emitAgentEvent({ runId: "run-w", stream: "assistant", data: { text: "Hi", delta: "Hi" } });
    emitAgentEvent({
      runId: "run-w",
      stream: "tool",
      data: { phase: "start", name: "exec", toolCallId: "t1", args: {} },
    });
    emitAgentEvent({
      runId: "run-w",
      stream: "tool",
      data: { phase: "result", name: "exec", toolCallId: "t1", result: "ok" },
    });
    await d.waitFor((m) => m.type === "tool" && m.phase === "result");
    await settle(80);
    // Streaming and tool calls keep it working: no idle in between, no repeated status.
    expect(d.messages.filter((m) => m.type === "status")).toHaveLength(1);
    emitAgentEvent({ runId: "run-w", stream: "lifecycle", data: { phase: "end" } });
    const idle = await d.waitFor((m) => m.type === "status" && m.runInProgress === false);
    expect(idle).toEqual({ type: "status", sessionKey: A_DM, rev: 3, runInProgress: false });
  });

  it("only the chat being answered turns working; an error ends it too", async () => {
    await start();
    const d = await device();
    await groupMessageCreatesSession(OLD_GROUP, "OldGroup");
    await d.waitFor((m) => m.type === "status" && m.sessionKey === OLD_GROUP);
    run("run-g", OLD_GROUP);
    await d.waitFor(
      (m) => m.type === "status" && m.sessionKey === OLD_GROUP && m.runInProgress === true,
    );
    expect(
      d.messages.some(
        (m) => m.type === "status" && m.sessionKey === A_DM && m.runInProgress === true,
      ),
    ).toBe(false);
    emitAgentEvent({ runId: "run-g", stream: "lifecycle", data: { phase: "error" } });
    await d.waitFor(
      (m) => m.type === "status" && m.sessionKey === OLD_GROUP && m.runInProgress === false,
    );
  });

  it("a device that subscribes mid-run sees the chat working in its snapshot", async () => {
    await start();
    run("run-mid", A_DM);
    const d = await device();
    const snapshot = d.stateFrames()[0];
    const dm = (snapshot.scope as DesktopScopeEntry[]).find((e) => e.sessionKey === A_DM);
    expect(dm?.status?.runInProgress).toBe(true);
    emitAgentEvent({ runId: "run-mid", stream: "lifecycle", data: { phase: "end" } });
    await d.waitFor((m) => m.type === "status" && m.runInProgress === false);
  });

  it("streamed text without a seen start still marks the chat working", async () => {
    await start();
    const d = await device();
    registerAgentRunContext("run-late", { sessionKey: A_DM });
    emitAgentEvent({ runId: "run-late", stream: "assistant", data: { text: "x", delta: "x" } });
    await d.waitFor((m) => m.type === "status" && m.runInProgress === true);
    emitAgentEvent({ runId: "run-late", stream: "lifecycle", data: { phase: "end" } });
    await d.waitFor((m) => m.type === "status" && m.runInProgress === false);
  });
});

describe("desktop_canvas audience (the reported case)", () => {
  it("serves a Signal group in scope whose session and roster entry came after connect", async () => {
    await start();
    const d = await device();
    nowMs += 60_000;
    rosterGroups = [...rosterGroups, { id: "NewGroup", members: [member(A), member(AGENT)] }];
    await groupMessageCreatesSession(NEW_GROUP, "NewGroup");
    const tool = createDesktopCanvasTool({ config, agentSessionKey: NEW_GROUP });
    const result = await tool.execute("canvas", { action: "show", markdown: "hello group" });
    expect(result.details).toMatchObject({ status: "ok", devices: 1 });
    await d.waitFor((m) => m.type === "canvas" && m.sessionKey === NEW_GROUP);
  });

  it("serves a group in scope after the roster went stale", async () => {
    await start();
    const d = await device();
    nowMs += DESKTOP_ROSTER_CACHE_MS + 1000;
    const tool = createDesktopCanvasTool({ config, agentSessionKey: OLD_GROUP });
    const result = await tool.execute("canvas", { action: "show", markdown: "stale roster" });
    expect(result.details).toMatchObject({ status: "ok", devices: 1 });
    await d.waitFor((m) => m.type === "canvas" && m.sessionKey === OLD_GROUP);
  });

  it("still refuses a group the person is not in", async () => {
    await start();
    await device();
    rosterGroups = [...rosterGroups, { id: "OtherGroup", members: [member(B), member(AGENT)] }];
    const tool = createDesktopCanvasTool({
      config,
      agentSessionKey: "agent:main:signal:group:othergroup",
    });
    const result = await tool.execute("canvas", { action: "show", markdown: "private" });
    expect(result.details).toMatchObject({ status: "refused", reason: "no-desktop" });
  });
});

describe("desktop_logs: the agent pulls the client log (§13)", () => {
  const META = {
    path: "/fake/user/.local/state/freeclaw-desktop/log/client.ndjson",
    size: 0,
    lines: 0,
    version: "0.9.0",
    posture: "dev",
    extra: "ignored",
  };

  function chunked(id: string, data: string, chunkChars: number) {
    const parts: string[] = [];
    for (let i = 0; i < data.length; i += chunkChars) {
      parts.push(data.slice(i, i + chunkChars));
    }
    return parts.map((part, seq) => ({
      type: "logs.chunk",
      id,
      seq,
      last: seq === parts.length - 1,
      data: part,
      unknownField: true,
      ...(seq === parts.length - 1 ? { meta: { ...META, size: data.length } } : {}),
    }));
  }

  function logLines(n: number) {
    let out = "";
    for (let i = 0; i < n; i++) {
      out += `${JSON.stringify({ ts: i, level: "info", area: "link", event: "frame", text: `línea ${i} ✓ ${"x".repeat(200)}` })}\n`;
    }
    return out;
  }

  it("is offered where desktop_canvas is", async () => {
    await start();
    for (const agentSessionKey of [A_DM, OLD_GROUP, "agent:main:main", "agent:main:cron:x"]) {
      for (const cfg of [config, {} as OpenClawConfig]) {
        expect(shouldOfferDesktopLogsTool({ config: cfg, agentSessionKey }), agentSessionKey).toBe(
          shouldOfferDesktopCanvasTool({ config: cfg, agentSessionKey }),
        );
      }
    }
    expect(shouldOfferDesktopLogsTool({ config, agentSessionKey: OLD_GROUP })).toBe(true);
    expect(shouldOfferDesktopLogsTool({ config, agentSessionKey: "agent:main:main" })).toBe(false);
  });

  it("sends logs.fetch with the filters, reassembles chunks byte-identically and saves the file", async () => {
    await start();
    const d = await device();
    const data = logLines(3000); // ~700 kB: several 256 KiB chunks, multi-byte characters
    let fetched: Msg | undefined;
    d.onLogsFetch = (msg) => {
      fetched = msg;
      return chunked(String(msg.id), data, 100_000);
    };
    const mediaDir = path.join(dir, "media");
    const tool = createDesktopLogsTool({ config, agentSessionKey: OLD_GROUP, mediaDir });
    const result = (
      await tool.execute("logs", {
        since: "2026-12-10T09:00:00Z",
        until: "2026-12-10T10:00:00.000+08:00",
        tail: 5000,
        session: OLD_GROUP,
        level: "info",
      })
    ).details as Record<string, unknown>;
    expect(fetched).toEqual({
      type: "logs.fetch",
      id: expect.any(String),
      since: "2026-12-10T09:00:00Z",
      until: "2026-12-10T10:00:00.000+08:00",
      tail: 5000,
      session: OLD_GROUP,
      level: "info",
    });
    expect(result).toMatchObject({
      status: "ok",
      size: Buffer.byteLength(data),
      lines: 3000,
      chunks: Math.ceil(data.length / 100_000),
      meta: { path: META.path, size: data.length, version: "0.9.0", posture: "dev" },
    });
    expect((result.meta as Record<string, unknown>).extra).toBeUndefined();
    const saved = result.path as string;
    expect(saved.startsWith(path.join(mediaDir, "desktop-logs"))).toBe(true);
    expect(fs.readFileSync(saved).equals(Buffer.from(data, "utf8"))).toBe(true);
    // The gateway log names the pull, never its content.
    const logged = [...infoLines, ...debugLines].join("\n");
    expect(logged).toContain("logs.fetch done");
    expect(logged).not.toContain("línea");
  });

  it("passes on logs.error without logging its text", async () => {
    await start();
    const d = await device();
    d.onLogsFetch = (msg) => [
      { type: "logs.error", id: msg.id, message: "unreadable: token=pair-secret-123" },
    ];
    const tool = createDesktopLogsTool({ config, agentSessionKey: A_DM, mediaDir: dir });
    const result = (await tool.execute("logs", { tail: 10 })).details;
    expect(result).toMatchObject({ status: "error", reason: "app-error" });
    expect(infoLines.join("\n")).not.toContain("pair-secret-123");
  });

  it("refuses a log over the bound, times out, and allows one pull at a time per device", async () => {
    await start({ logsMaxBytes: 300_000, logsTimeoutMs: 300 });
    const d = await device();
    const tool = createDesktopLogsTool({ config, agentSessionKey: A_DM, mediaDir: dir });

    d.onLogsFetch = (msg) => chunked(String(msg.id), logLines(2000), 200_000);
    expect((await tool.execute("logs", {})).details).toMatchObject({
      status: "error",
      reason: "too-large",
    });

    // The app never answers: the first pull holds the device until it times out.
    d.onLogsFetch = () => null;
    const first = tool.execute("logs", {});
    await d.waitFor(
      (m) =>
        m.type === "logs.fetch" && d.messages.filter((x) => x.type === "logs.fetch").length === 2,
    );
    expect((await tool.execute("logs", {})).details).toMatchObject({
      status: "error",
      reason: "busy",
    });
    expect((await first).details).toMatchObject({ status: "error", reason: "timeout" });

    // Free again afterwards.
    d.onLogsFetch = (msg) => chunked(String(msg.id), "one line\n", 100);
    expect((await tool.execute("logs", {})).details).toMatchObject({ status: "ok", lines: 1 });
  });

  it("fails an out-of-order chunk, ignores chunks for unknown ids, and fails on disconnect", async () => {
    await start();
    const d = await device();
    const tool = createDesktopLogsTool({ config, agentSessionKey: A_DM, mediaDir: dir });
    d.onLogsFetch = (msg) => [
      { type: "logs.chunk", id: "someone-else", seq: 0, last: true, data: "nope\n" },
      { type: "logs.chunk", id: msg.id, seq: 1, last: true, data: "skipped seq 0\n" },
    ];
    expect((await tool.execute("logs", {})).details).toMatchObject({
      status: "error",
      reason: "protocol",
    });
    d.onLogsFetch = () => {
      setTimeout(() => d.ws.terminate(), 20);
      return null;
    };
    expect((await tool.execute("logs", {})).details).toMatchObject({
      status: "refused",
      reason: "no-desktop",
    });
  });

  it("refuses bad filters before sending, and refuses without a connected desktop", async () => {
    await start();
    const tool = createDesktopLogsTool({ config, agentSessionKey: A_DM, mediaDir: dir });
    expect((await tool.execute("logs", {})).details).toMatchObject({
      status: "refused",
      reason: "no-desktop",
    });
    const d = await device();
    await expect(tool.execute("logs", { since: "yesterday" })).rejects.toThrow(/ISO-8601/);
    await expect(tool.execute("logs", { tail: 0 })).rejects.toThrow(/tail/);
    await expect(tool.execute("logs", { level: "loud" })).rejects.toThrow(/level/);
    expect(d.messages.some((m) => m.type === "logs.fetch")).toBe(false);
  });
});
