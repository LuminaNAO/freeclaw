import crypto from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  createDesktopCanvasTool,
  DESKTOP_CANVAS_NOT_CONNECTED,
} from "../../agents/tools/desktop-canvas-tool.js";
import type { OpenClawConfig } from "../../config/config.js";
import { peekDesktopUploads, resetDesktopUploadsForTest } from "../../infra/desktop-uploads.js";
import { rawDataToString } from "../../infra/ws.js";
import { getDeterministicFreePortBlock } from "../../test-utils/ports.js";
import { createDesktopBlobStore, DESKTOP_BLOB_TTL_MS } from "./blobs.js";
import {
  desktopBlobChallengePayload,
  desktopChallengePayload,
  type DesktopStatus,
} from "./protocol.js";
import { setActiveDesktopLinkServer } from "./runtime.js";
import { startDesktopLinkServer, type DesktopLinkServer } from "./server.js";
import { createDesktopLinkStore } from "./store.js";
import { makeDeviceKeyPair, makeSelfSignedCert, makeTempDir } from "./test-helpers.js";
import { DESKTOP_UPLOAD_TRANSCRIPT_TYPE } from "./uploads.js";

/** docs/design/desktop-link.md §6: canvas events, the blob route and uploads, end to end. */

const A = "uuid:00000000-0000-4000-8000-00000000000a";
const B = "uuid:00000000-0000-4000-8000-00000000000b";
const A_DM = `agent:main:signal:direct:${A}`;
const B_DM = `agent:main:signal:direct:${B}`;
const GROUP_B = "agent:main:signal:group:groupb";
/** Over the 64 kB message cap on purpose: uploads must pass the raised per-socket limit. */
const MAX_UPLOAD = 96 * 1024;

type Msg = Record<string, unknown> & { type: string };

class Client {
  readonly ws: WebSocket;
  readonly messages: Msg[] = [];
  closed: { code: number } | null = null;

  constructor(url: string) {
    this.ws = new WebSocket(url, { rejectUnauthorized: false });
    this.ws.on("message", (data) => this.messages.push(JSON.parse(rawDataToString(data)) as Msg));
    this.ws.on("close", (code) => (this.closed = { code }));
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
        throw new Error(
          `no match; closed=${JSON.stringify(this.closed)} got ${JSON.stringify(this.messages.map((m) => m.type))}`,
        );
      }
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  ofType(type: string) {
    return this.messages.filter((m) => m.type === type);
  }
}

const settle = () => new Promise((r) => setTimeout(r, 150));

let dir: string;
let server: DesktopLinkServer | null = null;
let clients: Client[] = [];
let nowMs: number;
let prevStateDir: string | undefined;
let storePath: string;
let sessionFiles: Record<string, string>;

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

const config = (port: number, tls: { certFile: string; keyFile: string }) =>
  ({
    gateway: { desktopLink: { enabled: true, bind: "127.0.0.1", port, tls } },
  }) as OpenClawConfig;

let cfg: OpenClawConfig;

async function start() {
  const tls = makeSelfSignedCert(dir);
  const port = await getDeterministicFreePortBlock({ offsets: [0] });
  cfg = config(port, tls);
  server = await startDesktopLinkServer({
    config: cfg,
    store: createDesktopLinkStore({ dir: path.join(dir, "desktop") }),
    blobs: createDesktopBlobStore({ dir: path.join(dir, "desktop", "blobs"), now: () => nowMs }),
    listGroups: async () => [[{ id: "groupb", isMember: true, members: [{ uuid: B.slice(5) }] }]],
    readStatus: statusFor,
    maxUploadBytes: MAX_UPLOAD,
    sessionStorePath: storePath,
    now: () => nowMs,
  });
  setActiveDesktopLinkServer(server);
  return server!;
}

function connect(): Client {
  const c = new Client(`wss://127.0.0.1:${server!.port}/desktop`);
  clients.push(c);
  return c;
}

/** Pair a device for `signalId`, subscribe to all-mine, return it with its session token. */
async function device(signalId: string) {
  const { token } = await server!.store.createPairToken(signalId);
  const keys = makeDeviceKeyPair();
  const c = connect();
  await c.open();
  c.send({ type: "pair", token, deviceKey: keys.deviceKey, deviceName: "Test Desktop" });
  const paired = await c.waitFor((m) => m.type === "paired");
  c.send({ type: "subscribe", sessions: "all-mine" });
  await c.waitFor((m) => m.type === "subscribed");
  return {
    c,
    keys,
    deviceId: String(paired.deviceId),
    sessionToken: String(paired.sessionToken),
  };
}

function getBlob(
  sha256: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: Buffer; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: "127.0.0.1",
        port: server!.port,
        path: `/desktop/blob/${sha256}`,
        method: "GET",
        headers,
        rejectUnauthorized: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks),
            headers: res.headers,
          }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function tool(sessionKey: string, workspaceDir: string) {
  return createDesktopCanvasTool({
    config: cfg,
    agentSessionKey: sessionKey,
    workspaceDir,
    mediaDir: path.join(dir, "state", "media"),
  });
}

async function run(t: ReturnType<typeof tool>, args: Record<string, unknown>) {
  const res = await t.execute("call-1", args);
  return res.details as Record<string, unknown>;
}

function writeSession(sessionKey: string) {
  const sessionId = crypto.randomUUID();
  const sessionFile = path.join(path.dirname(storePath), `${sessionId}.jsonl`);
  const header = {
    type: "session",
    version: 3,
    id: sessionId,
    timestamp: new Date().toISOString(),
  };
  const msg = {
    type: "message",
    id: "aaaa0001",
    parentId: null,
    timestamp: new Date().toISOString(),
    message: { role: "user", content: "hi", timestamp: Date.now() },
  };
  fs.writeFileSync(sessionFile, `${JSON.stringify(header)}\n${JSON.stringify(msg)}\n`);
  const store = fs.existsSync(storePath) ? JSON.parse(fs.readFileSync(storePath, "utf8")) : {};
  store[sessionKey] = { sessionId, updatedAt: Date.now(), sessionFile };
  fs.writeFileSync(storePath, JSON.stringify(store));
  sessionFiles[sessionKey] = sessionFile;
}

beforeEach(() => {
  dir = makeTempDir("desktop-canvas-e2e-");
  nowMs = Date.now();
  prevStateDir = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = path.join(dir, "state");
  fs.mkdirSync(path.join(dir, "state", "media"), { recursive: true });
  fs.mkdirSync(path.join(dir, "sessions"), { recursive: true });
  storePath = path.join(dir, "sessions", "sessions.json");
  sessionFiles = {};
  resetDesktopUploadsForTest();
});

afterEach(async () => {
  for (const c of clients.splice(0)) {
    c.ws.terminate();
  }
  setActiveDesktopLinkServer(null);
  await server?.close();
  server = null;
  if (prevStateDir === undefined) {
    delete process.env.OPENCLAW_STATE_DIR;
  } else {
    process.env.OPENCLAW_STATE_DIR = prevStateDir;
  }
  resetDesktopUploadsForTest();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("desktop link canvas (desktop-link §6)", () => {
  it("the tool is refused without a connected desktop and does nothing", async () => {
    await start();
    const ws = path.join(dir, "ws");
    fs.mkdirSync(ws);
    fs.writeFileSync(path.join(ws, "note.txt"), "hello");
    // No device at all.
    expect(await run(tool(A_DM, ws), { action: "show", path: "note.txt" })).toMatchObject({
      status: "refused",
      message: DESKTOP_CANVAS_NOT_CONNECTED,
    });
    // B's device is connected, but not for A's chat.
    await device(B);
    expect(await run(tool(A_DM, ws), { action: "show", markdown: "# hi" })).toMatchObject({
      status: "refused",
      message: DESKTOP_CANVAS_NOT_CONNECTED,
    });
    expect(await run(tool(A_DM, ws), { action: "clear" })).toMatchObject({ status: "refused" });
    // Paired but not subscribed counts as not connected too.
    const { token } = await server!.store.createPairToken(A);
    const lone = connect();
    await lone.open();
    lone.send({ type: "pair", token, deviceKey: makeDeviceKeyPair().deviceKey });
    await lone.waitFor((m) => m.type === "paired");
    expect(await run(tool(A_DM, ws), { action: "show", markdown: "# hi" })).toMatchObject({
      status: "refused",
    });
    expect(await server!.blobs.list()).toEqual([]);
    // Not a Signal DM or group session: refused, link or not.
    expect(
      await run(tool("agent:main:cron:nightly", ws), { action: "show", markdown: "x" }),
    ).toMatchObject({ status: "refused" });
  });

  it("show sends the canvas event to that person's devices only; another person's device never gets it", async () => {
    await start();
    const a = await device(A);
    const a2 = await device(A);
    const b = await device(B);
    const ws = path.join(dir, "ws");
    fs.mkdirSync(ws);
    fs.writeFileSync(path.join(ws, "data.csv"), "x,y\n1,2\n");

    const res = await run(tool(A_DM, ws), { action: "show", title: "Data", path: "data.csv" });
    expect(res).toMatchObject({ status: "ok", kind: "table", devices: 2 });
    const evt = await a.c.waitFor((m) => m.type === "canvas");
    expect(evt).toMatchObject({
      sessionKey: A_DM,
      op: "show",
      item: {
        kind: "table",
        title: "Data",
        name: "data.csv",
        mime: "text/csv",
        size: 8,
        table: { columns: ["x", "y"], rows: [["1", "2"]] },
      },
    });
    await a2.c.waitFor((m) => m.type === "canvas");

    // Markdown and inline tables, and a clear, to B's group: only B.
    await run(tool(GROUP_B, ws), { action: "show", markdown: "# group" });
    await run(tool(B_DM, ws), { action: "show", table: { columns: ["a"], rows: [[1]] } });
    await run(tool(B_DM, ws), { action: "clear" });
    await settle();
    expect(b.c.ofType("canvas").map((m) => [m.sessionKey, m.op])).toEqual([
      [GROUP_B, "show"],
      [B_DM, "show"],
      [B_DM, "clear"],
    ]);
    expect(a.c.ofType("canvas")).toHaveLength(1);
    expect(a2.c.ofType("canvas")).toHaveLength(1);
    // B's device was never granted A's blob.
    const sha = (evt.item as { sha256: string }).sha256;
    expect((await getBlob(sha, { authorization: `Bearer ${b.sessionToken}` })).status).toBe(404);
  });

  it("a blob is served only to its device (token or signed challenge) and expires after 24 h", async () => {
    await start();
    const a = await device(A);
    const b = await device(B);
    const ws = path.join(dir, "ws");
    fs.mkdirSync(ws);
    const png = Buffer.from(
      "89504e470d0a1a0a0000000d4948445200000001000000010806000000" +
        "1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082",
      "hex",
    );
    fs.writeFileSync(path.join(ws, "dot.png"), png);
    await run(tool(A_DM, ws), { action: "show", path: "dot.png" });
    const evt = await a.c.waitFor((m) => m.type === "canvas");
    const item = evt.item as { sha256: string; kind: string; mime: string };
    expect(item).toMatchObject({ kind: "image", mime: "image/png" });

    const ok = await getBlob(item.sha256, { authorization: `Bearer ${a.sessionToken}` });
    expect(ok.status).toBe(200);
    expect(ok.body.equals(png)).toBe(true);
    expect(ok.headers["content-type"]).toBe("image/png");
    expect(ok.headers["x-content-type-options"]).toBe("nosniff");

    // No auth, a bad token, another device's token: never served.
    const none = await getBlob(item.sha256, {});
    expect(none.status).toBe(401);
    expect((await getBlob(item.sha256, { authorization: "Bearer " + "x".repeat(43) })).status).toBe(
      401,
    );
    expect((await getBlob(item.sha256, { authorization: `Bearer ${b.sessionToken}` })).status).toBe(
      404,
    );

    // Signed challenge: nonce from the 401, signature over the blob payload, single use.
    const nonce = /nonce="([^"]+)"/.exec(String(none.headers["www-authenticate"]))![1];
    const signed = {
      "x-desktop-device": a.deviceId,
      "x-desktop-nonce": nonce,
      "x-desktop-signature": a.keys.sign(desktopBlobChallengePayload(nonce, item.sha256)),
    };
    expect((await getBlob(item.sha256, signed)).status).toBe(200);
    expect((await getBlob(item.sha256, signed)).status).toBe(401);
    // A login signature is not a blob signature.
    const n2 = /nonce="([^"]+)"/.exec(
      String((await getBlob(item.sha256, {})).headers["www-authenticate"]),
    )![1];
    expect(
      (
        await getBlob(item.sha256, {
          "x-desktop-device": a.deviceId,
          "x-desktop-nonce": n2,
          "x-desktop-signature": a.keys.sign(desktopChallengePayload(n2)),
        })
      ).status,
    ).toBe(401);
    // Path tricks never reach the file system.
    expect(
      (await getBlob("..%2findex.json", { authorization: `Bearer ${a.sessionToken}` })).status,
    ).toBe(404);

    // The token dies with its connection.
    a.c.ws.close();
    await new Promise((r) => setTimeout(r, 100));
    expect((await getBlob(item.sha256, { authorization: `Bearer ${a.sessionToken}` })).status).toBe(
      401,
    );

    // 24 h later the blob is gone, for every device and on disk.
    const a3 = await device(A);
    expect(
      (await getBlob(item.sha256, { authorization: `Bearer ${a3.sessionToken}` })).status,
    ).toBe(404);
    nowMs += DESKTOP_BLOB_TTL_MS;
    await server!.blobs.sweep();
    expect(fs.existsSync(path.join(server!.blobs.dir, item.sha256))).toBe(false);
  });

  it("an upload outside scope is refused, an oversize one is refused", async () => {
    await start();
    writeSession(A_DM);
    writeSession(B_DM);
    const a = await device(A);
    const data = Buffer.from("hello");
    const upload = (sessionKey: string, extra?: Record<string, unknown>) =>
      a.c.send({
        type: "upload",
        sessionKey,
        name: "hello.txt",
        mime: "text/plain",
        size: data.byteLength,
        data: data.toString("base64"),
        ...extra,
      });

    for (const key of [B_DM, GROUP_B, "agent:main:main", "agent:main:cron:nightly"]) {
      upload(key);
      expect(
        await a.c.waitFor((m) => m.type === "upload-refused" && m.sessionKey === key),
      ).toMatchObject({ code: "out-of-scope" });
    }

    const refusedCount = () => a.c.ofType("upload-refused").length;
    const big = Buffer.alloc(MAX_UPLOAD + 1, 1);
    upload(A_DM, { size: big.byteLength, data: big.toString("base64") });
    await a.c.waitFor(() => refusedCount() === 5);
    expect(a.c.ofType("upload-refused").at(-1)).toMatchObject({
      sessionKey: A_DM,
      code: "too-large",
    });
    // A lying size is refused too.
    upload(A_DM, { size: 1, data: big.toString("base64") });
    await a.c.waitFor(() => refusedCount() === 6);
    expect(a.c.ofType("upload-refused").at(-1)).toMatchObject({ code: "too-large" });
    // A frame far over the limit closes the connection (ws payload cap).
    a.c.ws.send(JSON.stringify({ type: "upload", data: "A".repeat(400 * 1024) }));
    await settle();
    expect(a.c.closed?.code).toBe(1009);
    expect(server!.hub.subscribers().some((sub) => sub.deviceId === a.deviceId)).toBe(false);
    expect(
      (await getBlob("0".repeat(64), { authorization: `Bearer ${a.sessionToken}` })).status,
    ).toBe(401);

    expect(peekDesktopUploads(A_DM)).toEqual([]);
    expect(peekDesktopUploads(B_DM)).toEqual([]);
    expect(fs.readFileSync(sessionFiles[B_DM], "utf8")).not.toContain(
      DESKTOP_UPLOAD_TRANSCRIPT_TYPE,
    );

    // Before authentication the 64 kB frame cap holds.
    const unauth = connect();
    await unauth.open();
    unauth.ws.send(JSON.stringify({ type: "pair", token: "x".repeat(70 * 1024) }));
    await settle();
    expect(unauth.closed?.code).toBe(1009);
    // And an upload is just an unexpected message.
    const early = connect();
    await early.open();
    early.send({
      type: "upload",
      sessionKey: A_DM,
      name: "x",
      mime: "text/plain",
      size: 0,
      data: "",
    });
    expect(await early.waitFor((m) => m.type === "error")).toMatchObject({
      code: "unexpected-message",
    });
  });

  it("an accepted upload lands in the media inbox, the transcript and the session's queue", async () => {
    await start();
    writeSession(A_DM);
    const a = await device(A);
    const data = Buffer.from(`col\n${"1\n".repeat(40 * 1024)}`);
    a.c.send({
      type: "upload",
      sessionKey: A_DM,
      name: "../../evil/report.csv",
      mime: "text/csv",
      size: data.byteLength,
      data: data.toString("base64"),
    });
    const ack = await a.c.waitFor((m) => m.type === "uploaded" || m.type === "upload-refused");
    expect(ack, JSON.stringify(ack)).toMatchObject({
      sessionKey: A_DM,
      name: "report.csv",
      size: data.byteLength,
    });

    const [queued] = peekDesktopUploads(A_DM);
    const inbox = path.join(dir, "state", "media", "inbound", "desktop");
    expect(path.dirname(path.dirname(queued.path))).toBe(inbox);
    expect(path.basename(queued.path)).toBe("report.csv");
    expect(fs.readFileSync(queued.path)).toEqual(data);
    expect(queued).toMatchObject({ mime: "text/csv", deviceId: a.deviceId });

    const lines = fs
      .readFileSync(sessionFiles[A_DM], "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(lines.at(-1)).toMatchObject({
      type: "custom",
      customType: DESKTOP_UPLOAD_TRANSCRIPT_TYPE,
      parentId: "aaaa0001",
      data: { name: "report.csv", mime: "text/csv", size: data.byteLength },
    });
  });
});
