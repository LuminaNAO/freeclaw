import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type ReplyMediaScope, ReplyAttachmentRejected } from "../media/reply-attachment.js";
import { deliverReplies } from "./monitor.js";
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
