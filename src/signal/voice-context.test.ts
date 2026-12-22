import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "@mariozechner/pi-coding-agent";
import { it, expect, vi } from "vitest";
import { prepareSessionManagerForRun } from "../agents/pi-embedded-runner/session-manager-init.js";
import { visibleSignalTurns } from "./voice-context.js";
it("isolates monitor accounts, exact group targets and session resets without reading private JSONL", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "visible-"));
  try {
    const store = path.join(root, "sessions.json"),
      key = "agent:test:signal:group:ab";
    const write = (sessionId: string) =>
      fs.writeFileSync(
        store,
        JSON.stringify({ [key]: { sessionId, updatedAt: 100, summary: "hidden" } }),
      );
    write("first");
    const a = visibleSignalTurns("a"),
      b = visibleSignalTurns("b");
    a.append(store, key, "group:Ab", "peer", "visible");
    a.append(store, key, "group:ab", "assistant", "other");
    expect(a.read(key, "group:Ab", store)).toEqual([
      JSON.stringify({ speaker: "peer", text: "visible" }),
    ]);
    expect(b.read(key, "group:Ab", store)).toEqual([]);
    expect(a.read(key, "signal:Ab", store)).toEqual([]);
    write("new-session");
    expect(a.read(key, "group:Ab", store)).toEqual([]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("matches the DM monitor UUID scope across restart, not another peer, account, store or reset", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "visible-dm-"));
  try {
    const store = path.join(root, "sessions.json");
    const uuid = "aaaa1111-1111-4111-8111-111111111111";
    const key = `agent:main:signal:direct:uuid:${uuid}`;
    const write = (sessionId: string) =>
      fs.writeFileSync(store, JSON.stringify({ [key]: { sessionId, updatedAt: 100 } }));
    write("current");
    const scope = () => visibleSignalTurns("test", "+15550100000", "account-aci");
    scope().append(store, key, `uuid:${uuid}`, "Alice", "dm-blue");
    const target = `uuid:${uuid}`;
    expect(scope().read(key, target, store)).toEqual([
      JSON.stringify({ speaker: "Alice", text: "dm-blue" }),
    ]);
    expect(scope().read(key, `signal:${uuid}`, store)).toEqual(scope().read(key, target, store));
    expect(scope().read(key, "uuid:another", store)).toEqual([]);
    expect(scope().read(key, "+15550100000", store)).toEqual([]);
    for (const other of [
      visibleSignalTurns("other", "+15550100000", "account-aci"),
      visibleSignalTurns("test", "+15550100001", "account-aci"),
      visibleSignalTurns("test", "+15550100000", "other-aci"),
    ]) {
      expect(other.read(key, target, store)).toEqual([]);
    }
    fs.copyFileSync(store, store + ".other");
    expect(scope().read(key, target, store + ".other")).toEqual([]);
    write("fresh");
    expect(scope().read(key, target, store)).toEqual([]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("binds a transcript-only conversation before sending and rejects unknown, duplicate and late receipts", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "notes-"));
  try {
    const store = path.join(root, "sessions.json"),
      key = "agent:test:signal:group:ab",
      target = "group:Ab";
    const scope = visibleSignalTurns("a");
    const sent = await scope.bindNotes(store, key, target);
    sent(undefined, "missing");
    expect(scope.read(key, target, store)).toEqual([]);
    sent(21, "violet");
    sent(21, "violet");
    expect(visibleSignalTurns("a").read(key, target, store)).toHaveLength(1);
    expect(scope.read(key, "group:ab", store)).toEqual([]);
    fs.writeFileSync(store, JSON.stringify({ [key]: { sessionId: "reset", updatedAt: 1 } }));
    sent(22, "late");
    expect(scope.read(key, target, store)).toEqual([]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("keeps delivered notes through the real first assistant flush", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "notes-flush-"));
  try {
    const store = path.join(root, "sessions.json");
    const key = "agent:main:signal:group:ab";
    const target = "group:Ab";
    const scope = visibleSignalTurns("test");
    const sent = await scope.bindNotes(store, key, target);
    sent(123, "delivered saffron");
    const sessionId = JSON.parse(fs.readFileSync(store, "utf8"))[key].sessionId;
    const sessionFile = path.join(root, `${sessionId}.jsonl`);
    const sessionManager = SessionManager.open(sessionFile);
    await prepareSessionManagerForRun({
      sessionManager,
      sessionFile,
      sessionId,
      hadSessionFile: true,
      cwd: root,
    });
    sessionManager.appendMessage({ role: "user", content: "hidden review", timestamp: 1 });
    sessionManager.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "unsent" }],
      timestamp: 2,
      api: "openai-completions",
      provider: "fixture",
      model: "fixture",
      stopReason: "stop",
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    });
    const lines = visibleSignalTurns("test").read(key, target, store);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("delivered saffron");
    expect(lines[0]).not.toMatch(/hidden|unsent/u);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("projects only exact observed ranges and rejects changed references", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wire-range-"));
  try {
    const store = path.join(dir, "sessions.json"),
      file = path.join(dir, "current.jsonl"),
      key = "agent:main:signal:group:ab";
    fs.writeFileSync(store, JSON.stringify({ [key]: { sessionId: "current", updatedAt: 1 } }));
    fs.writeFileSync(
      file,
      [
        { type: "session", id: "current" },
        {
          type: "message",
          id: "m",
          message: {
            role: "user",
            content: [{ type: "text", text: "hidden prefix: visible blue; internal suffix" }],
          },
        },
        {
          type: "message",
          id: "r",
          message: { role: "assistant", content: "unsent prefix: delivered gold" },
        },
      ]
        .map((row) => JSON.stringify(row))
        .join("\n") + "\n",
    );
    const scope = visibleSignalTurns("test");
    scope.append(store, key, "group:Ab", "peer", "visible blue");
    scope.append(store, key, "group:Ab", "assistant", "delivered gold", undefined, 12);
    expect(scope.read(key, "group:Ab", store).map((line) => JSON.parse(line).text)).toEqual([
      "visible blue",
      "delivered gold",
    ]);
    const raw = fs.readFileSync(file, "utf8");
    expect(raw.match(/visible blue/g)).toHaveLength(1);
    fs.writeFileSync(file, raw.replace("visible blue", "private data"));
    expect(scope.read(key, "group:Ab", store)).toHaveLength(1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("matches a cycles text receipt to one following enveloped user turn, never a duplicate or another scope", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cycles-text-"));
  try {
    const store = path.join(root, "sessions.json");
    const key = "agent:test:signal:group:ab";
    fs.writeFileSync(store, JSON.stringify({ [key]: { sessionId: "current", updatedAt: 1 } }));
    const visible = visibleSignalTurns("test");
    const file = path.join(root, "current.jsonl");
    const user = (id: string) =>
      fs.appendFileSync(
        file,
        JSON.stringify({
          type: "message",
          id,
          message: {
            role: "user",
            content: [{ type: "text", text: "hidden envelope\n\nfruit is mango" }],
          },
        }) + "\n",
      );
    visible.append(store, key, "group:Ab", "Alice", "fruit is mango");
    user("first");
    const partial = vi.fn();
    const expected = [JSON.stringify({ speaker: "Alice", text: "fruit is mango" })];
    expect(visible.read(key, "group:Ab", store, partial)).toEqual(expected);
    expect(partial).not.toHaveBeenCalled();
    visible.append(store, key, "group:ab", "Alice", "fruit is mango");
    user("duplicate");
    expect(visible.read(key, "group:Ab", store, partial)).toEqual(expected);
    expect(partial).toHaveBeenCalledOnce();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
