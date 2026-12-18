import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StartCallRecorder } from "../call-notes/recorder.js";
import type { OpenClawConfig } from "../config/config.js";
import type { GroupTunnelProcess } from "./call-notes-group.js";
import { startSignalCallNotes, type SignalCallNotesHandle } from "./call-notes-runtime.js";

// signal-call-notes §6.12: a slow signal-cli does not lose the call. The real call notes runtime
// (its rpc, the socket client, the core and the signal-group source) against a fake signal-cli
// JSON-RPC socket daemon that answers getGroupCallAuth late, or with an error. Fake tunnel and
// recorder; no account, no signal-cli, no network.

const ALICE = "a1a1a1a1-0000-4000-8000-000000000001";
const SELF = "99999999-9999-4999-8999-999999999999";
const GROUP = "Z3JvdXAtZW5hYmxlZC0wMDAwMDAwMDAwMDAwMDAwMDA=";

type Daemon = {
  socketPath: string;
  calls: string[];
  close: () => Promise<void>;
};

/** A fake signal-cli socket daemon: `answer` decides per method (delay, result or error). */
async function startFakeSignalCli(
  dir: string,
  answer: (method: string) => { delayMs: number; result?: unknown; error?: string },
): Promise<Daemon> {
  const socketPath = path.join(dir, "signal-cli.sock");
  const calls: string[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
    sock.on("error", () => {});
    let buf = "";
    sock.on("data", (chunk) => {
      buf += chunk.toString();
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const req = JSON.parse(buf.slice(0, nl)) as { id: string; method: string };
        buf = buf.slice(nl + 1);
        calls.push(req.method);
        const a = answer(req.method);
        setTimeout(() => {
          if (sock.destroyed) {
            return;
          }
          sock.write(
            `${JSON.stringify(
              a.error
                ? { jsonrpc: "2.0", id: req.id, error: { code: -1, message: a.error } }
                : { jsonrpc: "2.0", id: req.id, result: a.result ?? {} },
            )}\n`,
          );
        }, a.delayMs);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return {
    socketPath,
    calls,
    close: async () => {
      for (const s of sockets) {
        s.destroy();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function fakeTunnel(): GroupTunnelProcess {
  const emitter = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let lines = 0;
  const proc = Object.assign(emitter, {
    stdin,
    stdout,
    stderr: new PassThrough(),
    pid: 1,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill: (signal?: NodeJS.Signals) => {
      proc.signalCode = signal ?? "SIGTERM";
      emitter.emit("exit", null, proc.signalCode);
      return true;
    },
  });
  stdin.on("data", (chunk: Buffer) => {
    for (const line of chunk.toString().split("\n").filter(Boolean)) {
      lines += 1;
      const msg = JSON.parse(line) as { type?: string };
      if (lines === 1) {
        stdout.write(`${JSON.stringify({ type: "ready", outputDeviceName: "signal_output_g" })}\n`);
        stdout.write(`${JSON.stringify({ type: "joined" })}\n`);
      }
      if (msg.type === "leave") {
        stdout.write(`${JSON.stringify({ type: "ended", reason: "leave" })}\n`);
        setTimeout(() => {
          proc.exitCode = 0;
          emitter.emit("exit", 0, null);
        }, 5);
      }
    }
  });
  return proc as unknown as GroupTunnelProcess;
}

const startRecorder: StartCallRecorder = async ({ filePath }) => {
  fs.writeFileSync(filePath, Buffer.alloc(44), { mode: 0o600 });
  return {
    exited: new Promise(() => {}),
    isRunning: () => true,
    stop: async () => ({ code: 0, signal: "SIGTERM" as const }),
  };
};

const AUTH = {
  membershipProof: "cHJvb2Y=",
  groupId: "AAEC",
  members: [{ aci: ALICE, memberId: "QQ==" }],
};

let root: string;
let daemon: Daemon | undefined;
let handle: SignalCallNotesHandle | undefined;

beforeEach(() => {
  // Unix socket paths are short: a short dir under the user's cache (never /tmp).
  const base = path.join(os.homedir(), ".cache", "fcjb");
  fs.mkdirSync(base, { recursive: true });
  root = fs.mkdtempSync(path.join(base, "t-"));
});
afterEach(async () => {
  vi.useRealTimers();
  await handle?.stop();
  handle = undefined;
  await daemon?.close();
  daemon = undefined;
  fs.rmSync(root, { recursive: true, force: true });
});

function start(daemonSocket: string) {
  const logs: string[] = [];
  const errors: string[] = [];
  const posts: string[] = [];
  const handOffs: string[] = [];
  handle = startSignalCallNotes({
    cfg: {} as OpenClawConfig,
    config: { enabled: true, groupTunnelBin: "/opt/tunnel/signal-group-call-tunnel" },
    accountId: "default",
    baseUrl: `unix:${daemonSocket}`,
    runtime: {
      log: (m: unknown) => logs.push(String(m)),
      error: (m: unknown) => errors.push(String(m)),
      exit: () => {},
    },
    textLimit: 4000,
    chunkMode: "length",
    mediaMaxBytes: 1024,
    checkCallConversation: async () => ({ allowed: true }),
    injectCallTranscript: async () => true,
    injectGroupCallTranscript: async ({ text }) => {
      handOffs.push(text);
      return true;
    },
    accountUuid: SELF,
    overrides: {
      audioRoot: path.join(root, "audio"),
      startRecorder,
      spawnGroupTunnel: () => fakeTunnel(),
      transcribeGroup: async () => ({ text: "hello", outcome: "transcribed" }),
      stuckCheckMs: 1,
      postToChat: async () => {},
    },
  });
  // Posts go to the group through sendMessageSignal; the failure line is the error log here.
  return { logs, errors, posts, handOffs, hooks: handle.groupHooks! };
}

describe("signal call notes §6.12: a slow signal-cli does not lose the call", () => {
  it("getGroupCallAuth answered after 30 s: joined, 'joining' every 10 s, no failure", async () => {
    // Timers and the clock are fake; the socket to the fake daemon is real I/O.
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
    });
    daemon = await startFakeSignalCli(root, (method) =>
      method === "getGroupCallAuth"
        ? { delayMs: 30_000, result: AUTH }
        : { delayMs: 0, result: [] },
    );
    const t = start(daemon.socketPath);
    t.hooks.onGroupCallUpdate({ groupId: GROUP, eraId: "era-1", starter: { uuid: ALICE } });
    // The request reaches the daemon (real I/O) before the clock moves.
    await vi.waitFor(() => expect(daemon?.calls).toContain("getGroupCallAuth"), {
      timeout: 2000,
      interval: 5,
    });
    for (let s = 0; s < 31; s += 1) {
      await vi.advanceTimersByTimeAsync(1000);
      // The socket answer travels on real I/O: give it a turn.
      await new Promise((r) => setImmediate(r));
    }
    await vi.waitFor(() => expect(handle?.notes.activeCallId()).toMatch(/^g[0-9a-f]{16}$/), {
      timeout: 2000,
      interval: 5,
    });
    await vi.waitFor(
      () => expect(t.logs.some((l) => /: answered call g[0-9a-f]{16}$/.test(l))).toBe(true),
      { timeout: 2000, interval: 5 },
    );
    const joining = t.logs.filter((l) => l.startsWith("call notes: joining: "));
    // 10 s and 20 s for sure; the 30 s line may share the answer's tick.
    expect(joining.slice(0, 2)).toEqual([
      "call notes: joining: waiting for getGroupCallAuth (10 s of 60 s)",
      "call notes: joining: waiting for getGroupCallAuth (20 s of 60 s)",
    ]);
    expect(joining.length).toBeLessThanOrEqual(3);
    expect(t.errors).toEqual([]);
    expect(daemon.calls.filter((m) => m === "getGroupCallAuth")).toHaveLength(1);
  });

  it("getGroupCallAuth error: one failure line naming the RPC and the elapsed time", async () => {
    daemon = await startFakeSignalCli(root, (method) =>
      method === "getGroupCallAuth"
        ? { delayMs: 0, error: "group call auth refused" }
        : { delayMs: 0, result: [] },
    );
    const t = start(daemon.socketPath);
    t.hooks.onGroupCallUpdate({ groupId: GROUP, eraId: "era-2", starter: { uuid: ALICE } });
    await vi.waitFor(() => expect(t.errors.length).toBeGreaterThan(0), {
      timeout: 2000,
      interval: 5,
    });
    await handle!.notes.idle();
    const failures = t.errors.filter((l) => l.includes("getGroupCallAuth"));
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(
      /^call notes \(signal-group\): could not answer the call \(getGroupCallAuth failed after \d+\.\d s \(Signal RPC -1: group call auth refused\)\)$/,
    );
    expect(handle!.notes.activeCallId()).toBeUndefined();
  });
});
