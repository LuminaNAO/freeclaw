import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createCallOutput,
  type ReplyMediaScope,
  ReplyAttachmentRejected,
} from "../media/reply-attachment.js";
import { deliverReplies } from "./monitor.js";
import { sendMessageSignal } from "./send.js";
const rpc = vi.hoisted(() => vi.fn());
vi.mock("./client.js", () => ({ signalRpcRequest: rpc, signalCheck: vi.fn() }));
let root: string;
let scope: ReplyMediaScope;
beforeEach(async () => {
  rpc.mockReset().mockResolvedValue({ timestamp: 1 });
  root = await fs.mkdtemp(path.join(os.tmpdir(), "reply-test-"));
  scope = {
    agentId: "main",
    sessionKey: "agent:main:main",
    ownerDirect: true,
    cfg: { agents: { defaults: { workspace: root } } },
  };
  await fs.writeFile(path.join(root, "report.txt"), "example");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});
function deliver(mediaUrls: string[], text = "caption", textLimit = 100) {
  return deliverReplies({
    mediaScope: scope,
    replies: [{ mediaUrls, text }],
    target: "00000000-0000-4000-8000-000000000001",
    baseUrl: "http://127.0.0.1:1",
    maxBytes: 1024,
    textLimit,
    chunkMode: "length",
    runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
  });
}
it("sends workspace bytes with a name, without exposing a host path", async () => {
  await deliver([pathToFileURL(path.join(root, "report.txt")).href]);
  expect(rpc).toHaveBeenCalledTimes(1);
  expect(rpc.mock.calls[0][1]).toMatchObject({
    message: "caption",
    attachments: [expect.stringMatching(/^data:.*;filename=report.txt;base64,ZXhhbXBsZQ==$/)],
  });
});
it("rejects aliases, secrets, other users and oversized files before sending", async () => {
  await fs.mkdir(path.join(root, "users"));
  for (const file of ["users/bob.txt", ".env", "credentials.json", "trustgraph.yaml", "id_rsa"]) {
    await fs.writeFile(path.join(root, file), "x");
  }
  await fs.writeFile(path.join(root, "notes.txt"), "API_KEY=example");
  await fs.writeFile(path.join(root, "big.txt"), "x".repeat(1025));
  await fs.symlink("..", path.join(root, "escape"));
  await fs.link(path.join(root, "report.txt"), path.join(root, "alias"));
  for (const file of [
    "users/bob.txt",
    ".env",
    "credentials.json",
    "trustgraph.yaml",
    "id_rsa",
    "big.txt",
    "alias",
    "escape/" + path.basename(root) + "/report.txt",
    "../report.txt",
    "notes.txt",
  ]) {
    await expect(deliver([file], "")).rejects.toBeInstanceOf(ReplyAttachmentRejected);
  }
  expect(rpc).not.toHaveBeenCalled();
});
it("honors owner, sandbox and read restrictions", async () => {
  scope.ownerDirect = false;
  await deliver(["report.txt"]);
  scope.ownerDirect = true;
  scope.cfg.tools = { deny: ["read"] };
  await deliver(["report.txt"]);
  scope.cfg.tools = {};
  scope.cfg.agents!.defaults!.sandbox = { mode: "all" };
  await deliver(["report.txt"]);
  expect(rpc.mock.calls.map((c) => [c[1].message, c[1].attachments])).toEqual(
    Array(3).fill(["caption", undefined]),
  );
});
it("keeps every chunk once across rejected and successful media", async () => {
  await deliver(["missing", "report.txt", "missing"], "aaaa bbbb cccc", 5);
  expect(rpc.mock.calls.map((c) => c[1].message.trim())).toEqual(["aaaa", "", "bbbb", "cccc"]);
  expect(rpc.mock.calls.filter((c) => c[1].attachments)).toHaveLength(1);
});
it("never resends after an uncertain RPC outcome", async () => {
  rpc.mockRejectedValueOnce(new Error("timeout"));
  await expect(deliver(["report.txt"])).rejects.toThrow("timeout");
  expect(rpc).toHaveBeenCalledTimes(1);
});

it("allows only verified flat image outputs for the owner, never arbitrary state files", async () => {
  const state = await fs.mkdtemp(path.join(os.tmpdir(), "media-state-"));
  vi.stubEnv("OPENCLAW_STATE_DIR", state);
  try {
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
    const output = path.join(state, "media/generated/art.png");
    await fs.mkdir(path.dirname(output), { recursive: true });
    await fs.writeFile(output, Buffer.from(png, "base64"));
    // Unscoped sendMessageSignal retains the previous CLI transport.
    await sendMessageSignal("00000000-0000-4000-8000-000000000001", "caption", {
      mediaUrl: output,
      baseUrl: "http://127.0.0.1:1",
    });
    const legacy = rpc.mock.calls[0][1].attachments;
    expect(legacy).toHaveLength(1);
    expect((await fs.stat(legacy[0])).size).toBeGreaterThan(0);
    rpc.mockClear();
    await deliver([output]);
    expect(rpc.mock.calls[0][1].attachments).toEqual([
      `data:image/png;filename=art.png;base64,${png}`,
    ]);
    rpc.mockClear();
    for (const file of [
      "media/inbound/a.png",
      "media/generated/other/a.png",
      "media/browser/credentials.png",
      "media/browser/a.txt",
      "sessions/a.png",
    ]) {
      const candidate = path.join(state, file);
      await fs.mkdir(path.dirname(candidate), { recursive: true });
      await fs.writeFile(candidate, Buffer.from(png, "base64"));
      await expect(deliver([candidate], "")).rejects.toBeInstanceOf(ReplyAttachmentRejected);
    }
    const alias = path.join(state, "media/generated/alias.png");
    await fs.symlink(output, alias);
    await deliver([alias]);
    scope.ownerDirect = false;
    await deliver([output]);
    scope.ownerDirect = true;
    scope.cfg.tools = { deny: ["read"] };
    await deliver([output]);
    scope.cfg.tools = {};
    scope.agentId = "other";
    scope.sessionKey = "agent:other:main";
    await deliver([output]);
    scope.agentId = "main";
    scope.sessionKey = "agent:main:main";
    await fs.writeFile(output, "not an image");
    await deliver([output]);
    expect(rpc.mock.calls.map((c) => [c[1].message, c[1].attachments])).toEqual(
      Array(5).fill(["caption", undefined]),
    );
  } finally {
    await fs.rm(state, { recursive: true, force: true });
  }
});

it("isolates two simultaneous calls even within the same session", async () => {
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  scope.ownerDirect = false;
  scope.sessionKey = "agent:main:signal:group:example";
  const [a, b] = await Promise.all([
    createCallOutput(scope.sessionKey),
    createCallOutput(scope.sessionKey),
  ]);
  try {
    const first = path.join(a.dir, "notes.txt");
    const second = path.join(b.dir, "notes.txt");
    await Promise.all([fs.writeFile(first, "first only"), fs.writeFile(second, "second only")]);
    for (const [callOutput, own, other, body] of [
      [a, first, second, "first only"],
      [b, second, first, "second only"],
    ] as const) {
      scope.callOutput = callOutput;
      rpc.mockClear();
      await deliver([other]);
      await deliver([own]);
      expect(rpc).toHaveBeenCalledTimes(2);
      expect(rpc.mock.calls[0][1].attachments).toBeUndefined();
      expect(rpc.mock.calls[0][1].message).toBe("caption");
      expect(await fs.readFile(rpc.mock.calls[1][1].attachments[0], "utf8")).toBe(body);
    }
    scope.sessionKey = "agent:main:signal:group:different";
    await expect(deliver([second], "")).rejects.toBeInstanceOf(ReplyAttachmentRejected);
  } finally {
    await Promise.all([a, b].map(({ dir }) => fs.rm(dir, { recursive: true, force: true })));
  }
});
