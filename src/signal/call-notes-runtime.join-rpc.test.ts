import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StartCallRecorder } from "../call-notes/recorder.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
  type OpenClawConfig,
} from "../config/config.js";
import type { GroupTunnelProcess } from "./call-notes-group.js";
import { startSignalCallNotes, type SignalCallNotesHandle } from "./call-notes-runtime.js";

// signal-call-notes §6.12: join RPCs use the normal call RPC timeout; the kit's report
// (elapsedMs/refreshed, kit §3.3) is logged when present; an RPC error gives one failure line
// naming the RPC, the elapsed time and the kit's cause. The real call notes runtime (its rpc, the
// socket client, the core and the signal-group source) against a fake signal-cli JSON-RPC socket
// daemon. Fake tunnel and recorder; no account, no signal-cli, no network.

const spokenWith = vi.hoisted(() => [] as Array<string | undefined>);
vi.mock("./voice-ops.js", () => ({
  voiceOps: ({ cfg }: { cfg: OpenClawConfig }) => {
    spokenWith.push(cfg.messages?.tts?.kokoro?.voice);
    throw new Error("the voice is all this test needs");
  },
}));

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

const tunnels: GroupTunnelProcess[] = [];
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
  clearRuntimeConfigSnapshot();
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
      spawnGroupTunnel: () => {
        const tunnel = fakeTunnel();
        tunnels.push(tunnel);
        return tunnel;
      },
      transcribeGroup: async () => ({ text: "hello", outcome: "transcribed" }),
      stuckCheckMs: 1,
      postToChat: async () => {},
    },
  });
  // Posts go to the group through sendMessageSignal; the failure line is the error log here.
  return { logs, errors, posts, handOffs, hooks: handle.groupHooks! };
}

describe("signal call notes §6.12: join RPCs on the normal call RPC timeout", () => {
  it("getGroupCallAuth answer with the kit's elapsedMs/refreshed: joined, logged once, no failure", async () => {
    daemon = await startFakeSignalCli(root, (method) =>
      method === "getGroupCallAuth"
        ? { delayMs: 0, result: { ...AUTH, elapsedMs: 840, refreshed: false } }
        : { delayMs: 0, result: [] },
    );
    const t = start(daemon.socketPath);
    t.hooks.onGroupCallUpdate({ groupId: GROUP, eraId: "era-1", starter: { uuid: ALICE } });
    await vi.waitFor(() => expect(handle?.notes.activeCallId()).toMatch(/^g[0-9a-f]{16}$/), {
      timeout: 2000,
      interval: 5,
    });
    await vi.waitFor(
      () => expect(t.logs.some((l) => /: answered call g[0-9a-f]{16}$/.test(l))).toBe(true),
      { timeout: 2000, interval: 5 },
    );
    expect(t.logs.filter((l) => l.includes("getGroupCallAuth answered"))).toEqual([
      "call notes (signal-group): getGroupCallAuth answered (0.8 s in the kit, stored group)",
    ]);
    // No budget progress line any more.
    expect(t.logs.some((l) => l.startsWith("call notes: joining: "))).toBe(false);
    expect(t.errors).toEqual([]);
    expect(daemon.calls.filter((m) => m === "getGroupCallAuth")).toHaveLength(1);
  });

  it("getGroupCallAuth with no answer fails at the normal 15 s call RPC timeout, once", async () => {
    // Timers and the clock are fake; the socket to the fake daemon is real I/O.
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
    });
    daemon = await startFakeSignalCli(root, (method) =>
      method === "getGroupCallAuth"
        ? { delayMs: 3_600_000, result: AUTH }
        : { delayMs: 0, result: [] },
    );
    const t = start(daemon.socketPath);
    t.hooks.onGroupCallUpdate({ groupId: GROUP, eraId: "era-4", starter: { uuid: ALICE } });
    // The request reaches the daemon (real I/O) before the clock moves (vi.waitFor would advance it).
    for (let i = 0; i < 2000 && !daemon.calls.includes("getGroupCallAuth"); i += 1) {
      await new Promise((r) => setImmediate(r));
    }
    expect(daemon.calls).toContain("getGroupCallAuth");
    await vi.advanceTimersByTimeAsync(14_999);
    expect(t.errors).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(t.errors.length).toBeGreaterThan(0), {
      timeout: 2000,
      interval: 5,
    });
    expect(t.errors.filter((l) => l.includes("getGroupCallAuth"))).toEqual([
      "call notes (signal-group): could not answer the call (getGroupCallAuth failed after 15.0 s (Signal RPC getGroupCallAuth timed out after 15000ms (socket)))",
    ]);
    expect(t.logs.some((l) => l.startsWith("call notes: joining: "))).toBe(false);
    vi.useRealTimers();
    await handle!.notes.idle();
    expect(handle!.notes.activeCallId()).toBeUndefined();
  });

  it("getGroupCallAuth error: one failure line naming the RPC and the elapsed time", async () => {
    daemon = await startFakeSignalCli(root, (method) =>
      method === "getGroupCallAuth"
        ? {
            delayMs: 0,
            error: "external group credential: 500 Internal Server Error (elapsed 412 ms)",
          }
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
      /^call notes \(signal-group\): could not answer the call \(getGroupCallAuth failed after \d+\.\d s \(Signal RPC -1: external group credential: 500 Internal Server Error \(elapsed 412 ms\)\)\)$/,
    );
    expect(handle!.notes.activeCallId()).toBeUndefined();
  });
});

it("a voice changed in the running gateway is the voice of the next call", async () => {
  daemon = await startFakeSignalCli(root, (method) => ({
    delayMs: 0,
    result: method === "getGroupCallAuth" ? AUTH : [],
  }));
  const withVoice = (voice: string) =>
    setRuntimeConfigSnapshot({
      channels: {
        signal: {
          callNotes: {
            enabled: true,
            speechPortal: "speech",
            interactive: { python: "/bin/true", worker: "/bin/true" },
          },
        },
      },
      messages: { tts: { kokoro: { voice } } },
    });
  withVoice("af_heart");
  const { hooks } = start(daemon.socketPath);
  for (const [i, voice] of ["af_heart", "am_michael"].entries()) {
    withVoice(voice);
    hooks.onGroupCallUpdate({ groupId: GROUP, eraId: `v-${i}`, starter: { uuid: ALICE } });
    await vi.waitFor(() => expect(spokenWith).toHaveLength(i + 1), { timeout: 5000 });
    // Changed while this call runs: it is for the next one.
    withVoice("am_michael");
    tunnels.at(-1)!.stdin!.write(`${JSON.stringify({ type: "leave" })}\n`);
    await vi.waitFor(() => expect(handle!.notes.activeCallId()).toBeUndefined(), { timeout: 5000 });
  }
  expect(spokenWith).toEqual(["af_heart", "am_michael"]);
});
