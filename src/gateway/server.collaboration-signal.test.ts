/**
 * docs/design/collaboration-mode.md §4 + §5: the real-gateway Signal-run test.
 *
 * A real gateway with the real Signal channel (a fake signal-cli on a unix socket), the real
 * agent event bus with the gateway's chat listener registered first, a real embedded agent run
 * (the model is a scripted OpenAI Responses stream), the real collaboration manager and a real
 * desktop-link device. A Signal group turn calls `collaborate on`; its events carry no
 * `sessionKey` (`isControlUiVisible: false`) and the chat listener clears the run context at
 * `end`. The live failure: the watcher never saw that run end, never woke and never went off.
 *
 * Checks: the watcher wakes once after the run ended; the idle timeout (shortened) switches it
 * off and pushes `collaboration: { on: false }`; the desktop gets the run's assistant deltas
 * in order with runId and session key, and `delivered` with the Signal message timestamp, for
 * the Signal turn and for the wake run. Signal itself gets the final message only.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import {
  createCollaborationManager,
  getCollaborationManager,
  setCollaborationManagerForTest,
} from "../collaboration/manager.js";
import { rawDataToString } from "../infra/ws.js";
import { captureEnv } from "../test-utils/env.js";
import { getDeterministicFreePortBlock } from "../test-utils/ports.js";
import { getActiveDesktopLinkServer } from "./desktop-link/runtime.js";
import { makeDeviceKeyPair, makeSelfSignedCert } from "./desktop-link/test-helpers.js";
import { getFreeGatewayPort } from "./test-helpers.e2e.js";

// The real Signal channel plugin (extensions/signal), registered by the gateway's plugin load.
// Only the loader's jiti transpile of the extension is replaced by this module's import (the
// cold jiti load takes over a minute); the plugin, its runtime and the channel code are real.
vi.mock("../plugins/loader.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../plugins/loader.js")>();
  const [
    { signalPlugin },
    { setSignalRuntime },
    { createPluginRuntime },
    { setActivePluginRegistry },
  ] = await Promise.all([
    import("../../extensions/signal/src/channel.js"),
    import("../../extensions/signal/src/runtime.js"),
    import("../plugins/runtime/index.js"),
    import("../plugins/runtime.js"),
  ]);
  return {
    ...actual,
    loadOpenClawPlugins: (options: Parameters<typeof actual.loadOpenClawPlugins>[0] = {}) => {
      const registry = actual.loadOpenClawPlugins({
        ...options,
        config: { ...options.config, plugins: { enabled: false } },
        cache: false,
      });
      if (!registry.channels.some((c) => c.plugin.id === "signal")) {
        setSignalRuntime(createPluginRuntime(options.runtimeOptions));
        registry.channels.push({
          pluginId: "signal",
          plugin: signalPlugin,
          source: "test",
        } as (typeof registry.channels)[number]);
        setActivePluginRegistry(registry);
      }
      return registry;
    },
  };
});

const TEST_TIMEOUT_MS = 120_000;
const ACCOUNT = "+15550001111";
const PERSON_UUID = "00000000-0000-4000-8000-00000000000a";
const PERSON = `uuid:${PERSON_UUID}`;
const GROUP_ID = "collabgroup";
const GROUP_KEY = `agent:main:signal:group:${GROUP_ID}`;
/** One idleOffMin "minute" in this test. */
const IDLE_UNIT_MS = 4000;

const TURN_REPLY = ["Collaboration ", "is on; ", "I am watching notes.md."];
const WAKE_REPLY = ["Saw your ", "edit to ", "notes.md."];

// ---------- fake signal-cli (daemon on --socket, newline JSON-RPC) ----------

const FAKE_SIGNAL_CLI = String.raw`#!/usr/bin/env node
const net = require("net");
const fs = require("fs");
const argv = process.argv.slice(2);
const sockPath = argv[argv.indexOf("--socket") + 1];
const logFile = process.env.FAKE_SIGNAL_LOG;
const inbox = process.env.FAKE_SIGNAL_INBOX;
const groups = JSON.parse(process.env.FAKE_SIGNAL_GROUPS || "[]");
const log = (o) => fs.appendFileSync(logFile, JSON.stringify(o) + "\n");
const subscribers = new Set();
let nextTs = 1764000000000;
let inboxOffset = 0;
const server = net.createServer((c) => {
  let buf = "";
  c.on("data", (d) => {
    buf += d;
    let nl;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      const req = JSON.parse(line);
      const send = (o) => c.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\n");
      if (req.method === "subscribeReceive") {
        send({ result: 0, id: req.id });
        subscribers.add(c);
      } else if (req.method === "send") {
        nextTs += 1000;
        log({ method: "send", params: req.params, timestamp: nextTs });
        send({ result: { timestamp: nextTs }, id: req.id });
      } else if (req.method === "listGroups") {
        send({ result: groups, id: req.id });
      } else if (req.method === "version") {
        send({ result: { version: "0.13.99" }, id: req.id });
      } else {
        log({ method: req.method });
        send({ result: {}, id: req.id });
      }
    }
  });
  c.on("close", () => subscribers.delete(c));
  c.on("error", () => {});
});
server.listen(sockPath);
// Inbound messages: each line appended to the inbox file is delivered once to subscribers.
setInterval(() => {
  if (subscribers.size === 0) return;
  let text = "";
  try { text = fs.readFileSync(inbox, "utf8"); } catch { return; }
  if (text.length <= inboxOffset) return;
  const fresh = text.slice(inboxOffset);
  const end = fresh.lastIndexOf("\n");
  if (end < 0) return;
  inboxOffset += end + 1;
  for (const line of fresh.slice(0, end).split("\n").filter(Boolean)) {
    const envelope = JSON.parse(line);
    log({ method: "deliver-inbound", subscribers: subscribers.size });
    for (const c of subscribers) {
      c.write(JSON.stringify({ jsonrpc: "2.0", method: "receive",
        params: { subscription: 0, result: { account: process.env.FAKE_SIGNAL_ACCOUNT, envelope } } }) + "\n");
    }
  }
}, 50);
process.on("SIGTERM", () => { server.close(); try { fs.unlinkSync(sockPath); } catch {} process.exit(0); });
`;

// ---------- scripted model (OpenAI Responses SSE) ----------

type InputItem = Record<string, unknown>;
const modelRequests: Array<{ lastUser: string; afterTool: boolean }> = [];

function userText(item: InputItem): string {
  const content = item.content;
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .map((c) => {
      const text = c && typeof c === "object" ? (c as { text?: unknown }).text : undefined;
      return typeof text === "string" ? text : "";
    })
    .join("\n");
}

function sse(events: unknown[]): Response {
  const body = `${events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("")}data: [DONE]\n\n`;
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const completed = {
  type: "response.completed",
  response: {
    status: "completed",
    usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 },
  },
};

function textStream(id: string, parts: string[]): Response {
  const text = parts.join("");
  return sse([
    {
      type: "response.output_item.added",
      item: { type: "message", id, role: "assistant", content: [], status: "in_progress" },
    },
    {
      type: "response.content_part.added",
      part: { type: "output_text", text: "", annotations: [] },
    },
    ...parts.map((delta) => ({ type: "response.output_text.delta", delta })),
    {
      type: "response.output_item.done",
      item: {
        type: "message",
        id,
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text, annotations: [] }],
      },
    },
    completed,
  ]);
}

function toolCallStream(name: string, args: unknown): Response {
  const argsJson = JSON.stringify(args);
  const item = { type: "function_call", id: "fc_collab_1", call_id: "call_collab_1", name };
  return sse([
    { type: "response.output_item.added", item: { ...item, arguments: "" } },
    { type: "response.function_call_arguments.delta", delta: argsJson },
    { type: "response.output_item.done", item: { ...item, arguments: argsJson } },
    completed,
  ]);
}

function scriptedModel(input: InputItem[]): Response {
  let lastUserIdx = -1;
  for (let i = input.length - 1; i >= 0; i--) {
    if (input[i]?.role === "user") {
      lastUserIdx = i;
      break;
    }
  }
  const lastUser = lastUserIdx >= 0 ? userText(input[lastUserIdx]) : "";
  const afterTool = input.slice(lastUserIdx + 1).some((i) => i?.type === "function_call_output");
  modelRequests.push({ lastUser, afterTool });
  if (lastUser.includes("[collaboration]")) {
    return textStream("msg_wake", WAKE_REPLY);
  }
  if (!afterTool) {
    return toolCallStream("collaborate", {
      action: "on",
      source: { kind: "file", path: "notes.md" },
      intervalSec: 2,
      idleOffMin: 2,
    });
  }
  return textStream("msg_turn", TURN_REPLY);
}

function installModelMock(baseUrl: string) {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith(`${baseUrl}/responses`)) {
      const raw =
        typeof init?.body === "string"
          ? init.body
          : input instanceof Request
            ? await input.clone().text()
            : "";
      const parsed = raw ? (JSON.parse(raw) as { input?: InputItem[] }) : {};
      return scriptedModel(Array.isArray(parsed.input) ? parsed.input : []);
    }
    return await original(input, init);
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

// ---------- desktop client ----------

type Msg = Record<string, unknown> & { type: string };

class DesktopClient {
  readonly ws: WebSocket;
  readonly messages: Msg[] = [];

  constructor(url: string) {
    this.ws = new WebSocket(url, { rejectUnauthorized: false });
    this.ws.on("message", (data) => this.messages.push(JSON.parse(rawDataToString(data)) as Msg));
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

  async waitFor(pred: (m: Msg) => boolean, timeoutMs = 20_000): Promise<Msg> {
    await waitUntil(
      () => this.messages.some(pred),
      timeoutMs,
      () => this.describe(),
    );
    return this.messages.find(pred)!;
  }

  describe() {
    return JSON.stringify(this.messages.map((m) => m.type));
  }
}

async function waitUntil(cond: () => boolean, timeoutMs = 20_000, what?: () => string) {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out${what ? `: ${what()}` : ""}`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

// ---------- the test ----------

describe("collaboration on a real Signal-channel run (collaboration-mode §4, §5)", () => {
  const envSnapshot = captureEnv([
    "HOME",
    "USERPROFILE",
    "OPENCLAW_STATE_DIR",
    "OPENCLAW_CONFIG_PATH",
    "OPENCLAW_GATEWAY_TOKEN",
    "OPENCLAW_SKIP_CHANNELS",
    "OPENCLAW_SKIP_PROVIDERS",
    "OPENCLAW_SKIP_GMAIL_WATCHER",
    "OPENCLAW_SKIP_CRON",
    "OPENCLAW_SKIP_CANVAS_HOST",
    "OPENCLAW_SKIP_BROWSER_CONTROL_SERVER",
    "OPENCLAW_TEST_MINIMAL_GATEWAY",
    "OPENCLAW_BUNDLED_PLUGINS_DIR",
    "FAKE_SIGNAL_LOG",
    "FAKE_SIGNAL_INBOX",
    "FAKE_SIGNAL_GROUPS",
    "FAKE_SIGNAL_ACCOUNT",
  ]);
  let root: string;
  let workspaceDir: string;
  let signalLog: string;
  let inbox: string;
  let restoreFetch: (() => void) | undefined;
  let server: { close: (opts?: { reason?: string }) => Promise<void> } | undefined;
  let desktop: DesktopClient | undefined;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "collab-signal-gw-"));
    fs.chmodSync(root, 0o700);
    workspaceDir = path.join(root, "workspace");
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.writeFileSync(
      path.join(workspaceDir, "trustgraph.yaml"),
      JSON.stringify({ profiles: { [PERSON]: { trust: 1 } } }),
    );
    fs.writeFileSync(path.join(workspaceDir, "notes.md"), "# Notes\n- first point\n");
    signalLog = path.join(root, "signal-rpc.log");
    inbox = path.join(root, "signal-inbox.jsonl");
    fs.writeFileSync(signalLog, "");
    fs.writeFileSync(inbox, "");
    const cli = path.join(root, "signal-cli");
    fs.writeFileSync(cli, FAKE_SIGNAL_CLI, { mode: 0o755 });

    process.env.HOME = root;
    process.env.USERPROFILE = root;
    process.env.OPENCLAW_STATE_DIR = path.join(root, ".openclaw");
    process.env.FAKE_SIGNAL_LOG = signalLog;
    process.env.FAKE_SIGNAL_INBOX = inbox;
    process.env.FAKE_SIGNAL_ACCOUNT = ACCOUNT;
    process.env.FAKE_SIGNAL_GROUPS = JSON.stringify([
      { id: GROUP_ID, name: "Placeholder", isMember: true, members: [{ uuid: PERSON_UUID }] },
    ]);
    // A real gateway: channels on (Signal), the chat listener and desktop link registered.
    delete process.env.OPENCLAW_SKIP_CHANNELS;
    delete process.env.OPENCLAW_SKIP_PROVIDERS;
    delete process.env.OPENCLAW_TEST_MINIMAL_GATEWAY;
    delete process.env.OPENCLAW_BUNDLED_PLUGINS_DIR;
    process.env.OPENCLAW_SKIP_GMAIL_WATCHER = "1";
    process.env.OPENCLAW_SKIP_CRON = "1";
    process.env.OPENCLAW_SKIP_CANVAS_HOST = "1";
    process.env.OPENCLAW_SKIP_BROWSER_CONTROL_SERVER = "1";

    const modelBaseUrl = "https://model.invalid/v1";
    restoreFetch = installModelMock(modelBaseUrl);

    // The process-wide manager, real in every way except a shorter idleOffMin unit.
    setCollaborationManagerForTest(createCollaborationManager({ idleOffUnitMs: IDLE_UNIT_MS }));

    const token = `collab-signal-${process.pid}`;
    process.env.OPENCLAW_GATEWAY_TOKEN = token;
    const desktopPort = await getDeterministicFreePortBlock({ offsets: [0] });
    const tls = makeSelfSignedCert(root);
    const cfg = {
      agents: {
        defaults: {
          workspace: workspaceDir,
          model: { primary: "mock/gpt-5.2" },
          skipBootstrap: true,
        },
      },
      models: {
        mode: "replace",
        providers: {
          mock: {
            baseUrl: modelBaseUrl,
            apiKey: "test",
            api: "openai-responses",
            models: [
              {
                id: "gpt-5.2",
                name: "gpt-5.2",
                api: "openai-responses",
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 128_000,
                maxTokens: 4096,
              },
            ],
          },
        },
      },
      messages: { inbound: { debounceMs: 0 } },
      channels: {
        signal: {
          account: ACCOUNT,
          cliPath: cli,
          socketPath: path.join(root, "sockets", "default.sock"),
          dmPolicy: "open",
          allowFrom: ["*"],
          groupPolicy: "open",
          groups: { "*": { requireMention: false } },
          startupTimeoutMs: 20_000,
        },
      },
      gateway: {
        auth: { token },
        desktopLink: { enabled: true, bind: "127.0.0.1", port: desktopPort, tls },
      },
    };
    const configDir = path.join(root, ".openclaw");
    fs.mkdirSync(configDir, { recursive: true });
    const configPath = path.join(configDir, "openclaw.json");
    fs.writeFileSync(configPath, `${JSON.stringify(cfg, null, 2)}\n`);
    process.env.OPENCLAW_CONFIG_PATH = configPath;

    const { startGatewayServer } = await import("./server.js");
    server = await startGatewayServer(await getFreeGatewayPort(), {
      bind: "loopback",
      auth: { mode: "token", token },
      controlUiEnabled: false,
    });

    // Wait for the Signal monitor to subscribe (the fake logs nothing for subscribeReceive,
    // so wait for the socket and a moment for the subscription).
    await waitUntil(
      () => fs.existsSync(path.join(root, "sockets", "default.sock")),
      30_000,
      () => fs.readdirSync(root).join(",") + " " + fs.readFileSync(signalLog, "utf8"),
    );

    // Pair a desktop device for the person and subscribe to the group.
    const link = getActiveDesktopLinkServer();
    expect(link).not.toBeNull();
    const { token: pairToken } = await link!.store.createPairToken(PERSON);
    desktop = new DesktopClient(`wss://127.0.0.1:${link!.port}/desktop`);
    await desktop.open();
    desktop.send({
      type: "pair",
      token: pairToken,
      deviceKey: makeDeviceKeyPair().deviceKey,
      deviceName: "Test Desktop",
    });
    await desktop.waitFor((m) => m.type === "paired");
    desktop.send({ type: "subscribe", sessions: [GROUP_KEY] });
    const subscribed = await desktop.waitFor((m) => m.type === "subscribed");
    expect(subscribed.refused ?? []).toEqual([]);
  }, TEST_TIMEOUT_MS);

  afterAll(async () => {
    desktop?.ws.terminate();
    await server?.close({ reason: "collaboration signal test done" }).catch(() => {});
    setCollaborationManagerForTest(null);
    restoreFetch?.();
    envSnapshot.restore();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const sends = () =>
    fs
      .readFileSync(signalLog, "utf8")
      .split("\n")
      .filter(Boolean)
      .map(
        (l) =>
          JSON.parse(l) as {
            method: string;
            params?: { message?: string; groupId?: string };
            timestamp?: number;
          },
      )
      .filter((e) => e.method === "send");

  const deltasOf = (runId: string) =>
    desktop!.messages.filter((m) => m.type === "assistant" && m.runId === runId);

  it(
    "wakes once after the Signal run ended, goes off when idle, and streams to the desktop",
    { timeout: TEST_TIMEOUT_MS },
    async () => {
      const d = desktop!;
      // 1. The person writes in the Signal group; the agent turns collaboration on.
      fs.appendFileSync(
        inbox,
        `${JSON.stringify({
          sourceUuid: PERSON_UUID,
          sourceName: "Person",
          timestamp: Date.now(),
          dataMessage: {
            timestamp: Date.now(),
            message: "Let's work on notes.md together",
            groupInfo: { groupId: GROUP_ID, groupName: "Placeholder" },
          },
        })}\n`,
      );
      await waitUntil(
        () => sends().some((s) => s.params?.message === TURN_REPLY.join("")),
        30_000,
        () => JSON.stringify({ rpc: fs.readFileSync(signalLog, "utf8"), model: modelRequests }),
      );
      const turnSend = sends().find((s) => s.params?.message === TURN_REPLY.join(""))!;
      expect(turnSend.params?.groupId).toBe(GROUP_ID);
      const manager = getCollaborationManager();
      expect(manager.status(GROUP_KEY)).toMatchObject({
        on: true,
        source: { kind: "file", path: "notes.md" },
      });

      // §5: the Signal run streamed to the desktop: run start, deltas in order, delivered.
      const turnStart = await d.waitFor(
        (m) => m.type === "run" && m.phase === "start" && m.sessionKey === GROUP_KEY,
      );
      const turnRunId = String(turnStart.runId);
      await d.waitFor((m) => m.type === "run" && m.phase === "end" && m.runId === turnRunId);
      const turnDeltas = deltasOf(turnRunId);
      expect(turnDeltas.length).toBeGreaterThanOrEqual(2);
      for (const m of turnDeltas) {
        expect(m.sessionKey).toBe(GROUP_KEY);
      }
      const seqs = turnDeltas.map((m) => Number(m.seq));
      expect(seqs).toEqual([...seqs].toSorted((a, b) => a - b));
      expect(turnDeltas.map((m) => m.delta).join("")).toBe(TURN_REPLY.join(""));
      expect(turnDeltas.at(-1)?.text).toBe(TURN_REPLY.join(""));
      const turnDelivered = await d.waitFor((m) => m.type === "delivered" && m.runId === turnRunId);
      expect(turnDelivered).toMatchObject({
        sessionKey: GROUP_KEY,
        channel: "signal",
        messageTimestamp: turnSend.timestamp,
      });
      // The collaborate tool call streamed too, and the status chip turned on.
      await d.waitFor(
        (m) => m.type === "tool" && m.runId === turnRunId && m.name === "collaborate",
      );
      await d.waitFor(
        (m) =>
          m.type === "status" && (m.collaboration as { on?: boolean } | undefined)?.on === true,
      );

      // §4: the run that turned it on is over for the watcher (no sessionKey, context cleared).
      await waitUntil(
        () => manager.activeRunIds(GROUP_KEY).length === 0,
        10_000,
        () => `still active: ${manager.activeRunIds(GROUP_KEY).join(",")}`,
      );

      // 2. The person edits the file: the watcher wakes the session once.
      const wakeRequestsBefore = modelRequests.filter((r) =>
        r.lastUser.includes("[collaboration]"),
      ).length;
      expect(wakeRequestsBefore).toBe(0);
      fs.appendFileSync(path.join(workspaceDir, "notes.md"), "- a point from the person\n");
      await waitUntil(
        () => sends().some((s) => s.params?.message === WAKE_REPLY.join("")),
        30_000,
        () => JSON.stringify({ sends: sends(), info: manager.info(GROUP_KEY) }),
      );
      const wakeRequests = modelRequests.filter((r) => r.lastUser.includes("[collaboration]"));
      expect(wakeRequests).toHaveLength(1);
      expect(wakeRequests[0].lastUser).toContain("file notes.md changed:");
      expect(wakeRequests[0].lastUser).toContain("+ - a point from the person");
      const wakeSend = sends().find((s) => s.params?.message === WAKE_REPLY.join(""))!;
      expect(wakeSend.params?.groupId).toBe(GROUP_ID);

      // §5: the wake run streams and reports its delivered message too.
      const wakeStart = await d.waitFor(
        (m) => m.type === "run" && m.phase === "start" && m.runId !== turnRunId,
      );
      const wakeRunId = String(wakeStart.runId);
      expect(wakeRunId.startsWith("collab-")).toBe(true);
      await d.waitFor((m) => m.type === "delivered" && m.runId === wakeRunId);
      expect(d.messages.find((m) => m.type === "delivered" && m.runId === wakeRunId)).toMatchObject(
        { sessionKey: GROUP_KEY, channel: "signal", messageTimestamp: wakeSend.timestamp },
      );
      expect(
        deltasOf(wakeRunId)
          .map((m) => m.delta)
          .join(""),
      ).toBe(WAKE_REPLY.join(""));

      // 3. No more changes: idleOffMin (2 shortened minutes) switches it off and pushes on: false.
      const statusOnIdx = d.messages.findIndex(
        (m) =>
          m.type === "status" && (m.collaboration as { on?: boolean } | undefined)?.on === true,
      );
      await waitUntil(() => !manager.status(GROUP_KEY).on, 3 * 2 * IDLE_UNIT_MS + 10_000);
      await d.waitFor(
        (m) =>
          m.type === "status" &&
          (m.collaboration as { on?: boolean } | undefined)?.on === false &&
          d.messages.indexOf(m) > statusOnIdx,
      );
      // Exactly one wake for the one human change; Signal got the two final messages only.
      expect(modelRequests.filter((r) => r.lastUser.includes("[collaboration]"))).toHaveLength(1);
      expect(sends().map((s) => s.params?.message)).toEqual([
        TURN_REPLY.join(""),
        WAKE_REPLY.join(""),
      ]);
    },
  );
});
