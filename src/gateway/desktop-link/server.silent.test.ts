import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import type { OpenClawConfig } from "../../config/config.js";
import {
  clearAgentRunContext,
  emitAgentEvent,
  registerAgentRunContext,
  resetAgentRunContextForTest,
} from "../../infra/agent-events.js";
import { rawDataToString } from "../../infra/ws.js";
import { getDeterministicFreePortBlock } from "../../test-utils/ports.js";
import { startDesktopLinkServer, type DesktopLinkServer } from "./server.js";
import { createDesktopLinkStore } from "./store.js";
import { makeDeviceKeyPair, makeSelfSignedCert, makeTempDir } from "./test-helpers.js";

/**
 * docs/design/desktop-link.md §14 through the real listener and the real agent event bus: silent
 * control tokens never reach the device, live, at run end, or in a reconnect snapshot taken over
 * a session whose transcript holds earlier silent replies.
 */

const A = "uuid:00000000-0000-4000-8000-00000000000a";
const A_DM = `agent:main:signal:direct:${A}`;
const TOKENS = ["NO_REPLY", "ANNOUNCE_SKIP", "REPLY_SKIP", "HEARTBEAT_OK"];
const ANY_TOKEN = /NO_REPLY|ANNOUNCE_SKIP|REPLY_SKIP|HEARTBEAT_OK/;

type Msg = Record<string, unknown> & { type: string };

class FakeDevice {
  readonly ws: WebSocket;
  readonly messages: Msg[] = [];
  readonly raw: string[] = [];
  closed = false;

  constructor(url: string) {
    this.ws = new WebSocket(url, { rejectUnauthorized: false });
    this.ws.on("message", (data) => {
      const text = rawDataToString(data);
      this.raw.push(text);
      this.messages.push(JSON.parse(text) as Msg);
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
        throw new Error(`no match; got ${JSON.stringify(this.messages.map((m) => m.type))}`);
      }
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  ofRun(runId: string) {
    return this.messages.filter(
      (m) => (m.type === "assistant" || m.type === "assistant-retract") && m.runId === runId,
    );
  }
}

let dir: string;
let storePath: string;
let server: DesktopLinkServer | null = null;
let devices: FakeDevice[] = [];

async function start() {
  const tls = makeSelfSignedCert(dir);
  const port = await getDeterministicFreePortBlock({ offsets: [0] });
  server = await startDesktopLinkServer({
    config: {
      agents: { defaults: { workspace: dir } },
      gateway: { desktopLink: { enabled: true, bind: "127.0.0.1", port, tls, statusMinMs: 20 } },
    } as OpenClawConfig,
    store: createDesktopLinkStore({ dir: path.join(dir, "desktop") }),
    listGroups: async () => [{ accountId: "default", selfIds: [], groups: [] }],
    sessionStorePath: storePath,
  });
}

async function connect(): Promise<FakeDevice> {
  const { token } = await server!.store.createPairToken(A);
  const d = new FakeDevice(`wss://127.0.0.1:${server!.port}/desktop`);
  devices.push(d);
  await d.open();
  d.send({ type: "pair", token, deviceKey: makeDeviceKeyPair().deviceKey, deviceName: "Desk" });
  await d.waitFor((m) => m.type === "paired");
  d.send({ type: "subscribe", sessions: "all-mine" });
  await d.waitFor((m) => m.type === "subscribed");
  return d;
}

/** One run through the real event bus, streamed chunk by chunk. */
function run(runId: string, chunks: string[], end: Record<string, unknown> = {}) {
  registerAgentRunContext(runId, { sessionKey: A_DM });
  emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "start" } });
  let text = "";
  for (const chunk of chunks) {
    text += chunk;
    emitAgentEvent({ runId, stream: "assistant", data: { text, delta: chunk } });
  }
  emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "end", ...end } });
  clearAgentRunContext(runId);
}

const runEnded = (runId: string) => (m: Msg) =>
  m.type === "run" && m.runId === runId && m.phase === "end";

beforeEach(() => {
  dir = makeTempDir("desktop-silent-");
  storePath = path.join(dir, "sessions.json");
  // A session whose transcript already holds silent replies, whole and at the edges.
  const lines = [
    { type: "session", id: "s0", timestamp: new Date().toISOString() },
    ...TOKENS.map((token, i) => ({
      type: "message",
      id: `m${i}`,
      message: { role: "assistant", content: [{ type: "text", text: token }] },
    })),
    {
      type: "message",
      id: "m9",
      message: { role: "assistant", content: [{ type: "text", text: "Saved. NO_REPLY" }] },
    },
  ];
  fs.writeFileSync(
    path.join(dir, "dm.jsonl"),
    lines.map((l) => JSON.stringify(l)).join("\n") + "\n",
  );
  fs.writeFileSync(
    storePath,
    JSON.stringify({ [A_DM]: { sessionId: "dm", updatedAt: Date.now() } }, null, 2),
  );
  resetAgentRunContextForTest();
});

afterEach(async () => {
  for (const d of devices.splice(0)) {
    d.ws.terminate();
  }
  await server?.close();
  server = null;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("§14 through the listener", () => {
  it("each token as the whole reply shows nothing; edge tokens are stripped", async () => {
    await start();
    const d = await connect();
    for (const [i, token] of TOKENS.entries()) {
      run(`whole-${i}`, [token]);
      run(`lead-${i}`, [token, "\nLead stripped."]);
      run(`trail-${i}`, ["Trail stripped.", ` ${token}`]);
    }
    await d.waitFor(runEnded(`trail-${TOKENS.length - 1}`));
    for (const i of TOKENS.keys()) {
      expect(d.ofRun(`whole-${i}`)).toEqual([]);
      expect(d.ofRun(`lead-${i}`).at(-1)).toMatchObject({ text: "Lead stripped." });
      expect(d.ofRun(`trail-${i}`).at(-1)).toMatchObject({ text: "Trail stripped." });
    }
    expect(d.raw.join("\n")).not.toMatch(ANY_TOKEN);
  });

  it("a streamed reply that ends as NO_REPLY leaves no text behind", async () => {
    await start();
    const d = await connect();
    run("streamed", ["NO", "_", "REPLY"]);
    await d.waitFor(runEnded("streamed"));
    expect(d.ofRun("streamed").filter((m) => m.type === "assistant")).toEqual([]);
    // Text already shown for a run that ends silent (the no_reply tool) is retracted, once.
    run("thinking-aloud", ["Checking"], { silent: true });
    await d.waitFor(runEnded("thinking-aloud"));
    expect(d.ofRun("thinking-aloud").map((m) => m.type)).toEqual([
      "assistant",
      "assistant-retract",
    ]);
    const types = d.messages
      .filter((m) => m.runId === "thinking-aloud" && m.type !== "status")
      .map((m) => (m.type === "run" ? `run:${String(m.phase)}` : m.type));
    expect(types).toEqual(["run:start", "assistant", "assistant-retract", "run:end"]);
  });

  it("a reconnect snapshot over a transcript with earlier silent replies carries none", async () => {
    await start();
    const first = await connect();
    run("before", ["HEARTBEAT_OK"]);
    await first.waitFor(runEnded("before"));
    first.ws.terminate();
    const again = await connect();
    run("after", ["Fresh answer."]);
    await again.waitFor(runEnded("after"));
    const snapshot = again.messages.find((m) => m.type === "subscribed");
    expect(snapshot).toMatchObject({ full: true });
    expect(again.ofRun("before")).toEqual([]);
    expect(again.ofRun("after").at(-1)).toMatchObject({ text: "Fresh answer." });
    expect([...first.raw, ...again.raw].join("\n")).not.toMatch(ANY_TOKEN);
  });
});
