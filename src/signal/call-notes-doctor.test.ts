import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import {
  CALL_KIT_BINARIES,
  CALL_KIT_BUNDLE_MARKER,
  SIGNAL_CALL_KIT_PIN,
  findInstalledCallKit,
} from "./call-kit.js";
import { checkCallNotes, rpcErrorCode, type CallNotesCheckDeps } from "./call-notes-doctor.js";

// signal-call-notes §6.8.7: the doctor cases. A local fake kit tree (no network) and a fake
// signal-cli daemon on a unix socket that answers getGroupCallAuth like stock (-32601) or the kit.

const roots: string[] = [];
const servers: net.Server[] = [];
afterAll(async () => {
  for (const s of servers) {
    await new Promise((r) => s.close(r));
  }
  for (const r of roots) {
    fs.rmSync(r, { recursive: true, force: true });
  }
});

function exe(file: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "#!/bin/sh\n", { mode: 0o755 });
}

/** A fake kit tree, plus the findKit result the installer module reports for it. */
function fakeKit() {
  // Short root: the socket path must fit sun_path.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cnd-"));
  roots.push(root);
  const dir = path.join(root, "kit");
  const paths = {
    cliPath: path.join(dir, "bin", "signal-cli"),
    tunnelBin: path.join(dir, "bin", "signal-call-tunnel"),
    groupTunnelBin: path.join(dir, "bin", "signal-group-call-tunnel"),
  };
  Object.values(paths).forEach(exe);
  const run = path.join(root, "run");
  fs.mkdirSync(run, { mode: 0o700 });
  fs.chmodSync(run, 0o700);
  const findKit: NonNullable<CallNotesCheckDeps["findKit"]> = async () => ({
    ok: true,
    dir,
    version: SIGNAL_CALL_KIT_PIN.version,
    bundleSha256: "ab".repeat(32),
    shared: false,
    paths,
  });
  return { root, dir, paths, run, findKit };
}

/** A fake daemon: answers every request with `reply`. */
async function fakeDaemon(dir: string, reply: () => Record<string, unknown>): Promise<string> {
  const socketPath = path.join(dir, "d.sock");
  const server = net.createServer((sock) => {
    let buf = "";
    sock.on("data", (d) => {
      buf += d.toString("utf8");
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const req = JSON.parse(buf.slice(0, nl)) as { id: string };
        buf = buf.slice(nl + 1);
        sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, ...reply() })}\n`);
      }
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(socketPath, r));
  return socketPath;
}

const STOCK = () => ({ error: { code: -32601, message: "Method not implemented" } });
const KIT = () => ({ error: { code: -1, message: "Group not found: x" } });

function cfgFor(
  kit: ReturnType<typeof fakeKit>,
  socketPath: string,
  callNotes: Record<string, unknown> = {
    enabled: true,
    tunnelBin: kit.paths.tunnelBin,
    groupTunnelBin: kit.paths.groupTunnelBin,
  },
): OpenClawConfig {
  return {
    channels: {
      signal: { account: "+15555550100", cliPath: kit.paths.cliPath, socketPath, callNotes },
    },
    tools: { media: { audio: { enabled: true, models: [{ type: "cli", command: "whisper" }] } } },
  } as OpenClawConfig;
}

const host = (
  kit: ReturnType<typeof fakeKit>,
  over: CallNotesCheckDeps = {},
): CallNotesCheckDeps => ({
  which: (name) => `/usr/bin/${name}`,
  runQuiet: async () => 0,
  findKit: kit.findKit,
  ...over,
});

const byId = (r: Awaited<ReturnType<typeof checkCallNotes>>, id: string) =>
  r.findings.find((f) => f.id === id);

describe("call notes doctor (§6.8.5)", () => {
  it("all ok with the kit installed and the kit's daemon answering", async () => {
    const kit = fakeKit();
    const r = await checkCallNotes(cfgFor(kit, await fakeDaemon(kit.run, KIT)), host(kit));
    expect(r.findings.filter((f) => f.status !== "ok")).toEqual([]);
    expect(r.ok).toBe(true);
    expect(byId(r, "kit")?.detail).toContain(SIGNAL_CALL_KIT_PIN.version);
  });

  it("stock signal-cli (-32601): messages work, calls are off, and how to install the kit", async () => {
    const kit = fakeKit();
    const r = await checkCallNotes(cfgFor(kit, await fakeDaemon(kit.run, STOCK)), host(kit));
    const daemon = byId(r, "daemon");
    expect(daemon?.status).toBe("fail");
    expect(daemon?.detail).toContain("-32601");
    expect(daemon?.detail).toContain("stock signal-cli");
    expect(daemon?.fix).toContain("call-notes install");
    expect(r.ok).toBe(false);
  });

  it("kit not installed and cliPath a stock signal-cli: says why and how to install", async () => {
    const kit = fakeKit();
    const cfg = cfgFor(kit, await fakeDaemon(kit.run, STOCK), {});
    const r = await checkCallNotes(
      cfg,
      host(kit, { findKit: async () => ({ ok: false, reason: "no kit tree" }) }),
    );
    expect(byId(r, "kit")).toMatchObject({ status: "fail" });
    expect(byId(r, "kit")?.fix).toContain("call-notes install");
    expect(byId(r, "tunnels")?.status).toBe("fail");
    expect(byId(r, "cliPath")).toBeUndefined();
  });

  it("the real kit lookup (async): an installed pinned tree is found and cliPath is checked", async () => {
    const kit = fakeKit();
    // A pinned tree as the installer leaves it: <root>/<version>/{bin,SHA256SUMS,BUNDLE-SHA256}.
    const sha = SIGNAL_CALL_KIT_PIN.assets.x86_64!.sha256;
    const dir = path.join(
      kit.root,
      "data",
      "freeclaw",
      "signal-call-kit",
      SIGNAL_CALL_KIT_PIN.version,
    );
    const sums = CALL_KIT_BINARIES.map((bin) => {
      const file = path.join(dir, "bin", bin);
      exe(file);
      return `${createHash("sha256").update(fs.readFileSync(file)).digest("hex")}  bin/${bin}`;
    });
    fs.writeFileSync(path.join(dir, "SHA256SUMS"), `${sums.join("\n")}\n`);
    fs.writeFileSync(path.join(dir, CALL_KIT_BUNDLE_MARKER), `${sha}\n`);
    const findKit: NonNullable<CallNotesCheckDeps["findKit"]> = () =>
      findInstalledCallKit({
        env: { XDG_DATA_HOME: path.join(kit.root, "data") },
        sharedRoot: path.join(kit.root, "opt"),
        arch: "x86_64",
      });
    const socketPath = await fakeDaemon(kit.run, KIT);
    const bin = (b: string) => path.join(dir, "bin", b);
    const cfg = cfgFor(kit, socketPath, {
      enabled: true,
      tunnelBin: bin("signal-call-tunnel"),
      groupTunnelBin: bin("signal-group-call-tunnel"),
    });
    cfg.channels!.signal!.cliPath = bin("signal-cli");
    const ok = await checkCallNotes(cfg, host(kit, { findKit }));
    expect(byId(ok, "kit")).toMatchObject({ status: "ok" });
    expect(byId(ok, "kit")?.detail).toContain(sha.slice(0, 12));
    expect(byId(ok, "cliPath")).toMatchObject({ status: "ok" });
    cfg.channels!.signal!.cliPath = "/usr/bin/signal-cli";
    const off = await checkCallNotes(cfg, host(kit, { findKit }));
    expect(byId(off, "cliPath")).toMatchObject({ status: "fail" });
  });

  it("cliPath outside the kit fails with the setup fix", async () => {
    const kit = fakeKit();
    const cfg = cfgFor(kit, await fakeDaemon(kit.run, KIT));
    cfg.channels!.signal!.cliPath = "/usr/bin/signal-cli";
    const r = await checkCallNotes(cfg, host(kit));
    expect(byId(r, "cliPath")).toMatchObject({ status: "fail" });
    expect(byId(r, "cliPath")?.fix).toContain("call-notes setup");
  });

  it("missing tunnel", async () => {
    const kit = fakeKit();
    fs.rmSync(kit.paths.groupTunnelBin);
    const r = await checkCallNotes(cfgFor(kit, await fakeDaemon(kit.run, KIT)), host(kit));
    const tunnels = byId(r, "tunnels");
    expect(tunnels?.status).toBe("fail");
    expect(tunnels?.detail).toContain("callNotes.groupTunnelBin");
    expect(r.ok).toBe(false);
  });

  it("runtime dir not 0700", async () => {
    const kit = fakeKit();
    const socketPath = await fakeDaemon(kit.run, KIT);
    fs.chmodSync(kit.run, 0o755);
    const r = await checkCallNotes(cfgFor(kit, socketPath), host(kit));
    const dir = byId(r, "runtime-dir");
    expect(dir?.status).toBe("fail");
    expect(dir?.detail).toContain("0755");
    expect(dir?.fix).toContain(`chmod 700 ${kit.run}`);
  });

  it("no audio server, and no recorder", async () => {
    const kit = fakeKit();
    const socketPath = await fakeDaemon(kit.run, KIT);
    const noServer = await checkCallNotes(
      cfgFor(kit, socketPath),
      host(kit, { runQuiet: async () => 1 }),
    );
    expect(byId(noServer, "audio")).toMatchObject({ status: "fail" });
    expect(byId(noServer, "audio")?.fix).toContain("pipewire-pulse");
    const noParec = await checkCallNotes(
      cfgFor(kit, socketPath),
      host(kit, { which: (n) => (n === "parec" ? null : `/usr/bin/${n}`) }),
    );
    expect(byId(noParec, "audio")?.detail).toContain("parec");
  });

  it("no transcriber", async () => {
    const kit = fakeKit();
    const cfg = cfgFor(kit, await fakeDaemon(kit.run, KIT));
    delete (cfg as { tools?: unknown }).tools;
    const r = await checkCallNotes(
      cfg,
      host(kit, {
        which: (n) => (n.includes("whisper") || n.includes("sherpa") ? null : `/usr/bin/${n}`),
      }),
    );
    expect(byId(r, "transcriber")).toMatchObject({ status: "fail" });
  });

  it("explicit enabled false: one skip, nothing else checked", async () => {
    const kit = fakeKit();
    const r = await checkCallNotes(
      cfgFor(kit, await fakeDaemon(kit.run, STOCK), { enabled: false }),
      host(kit),
    );
    expect(r.findings.map((f) => [f.id, f.status])).toEqual([["config", "skip"]]);
    expect(r.ok).toBe(true);
  });

  it("does not apply when Signal is not set up", async () => {
    const r = await checkCallNotes({} as OpenClawConfig);
    expect(r).toEqual({ applies: false, ok: true, findings: [] });
  });

  it("rpcErrorCode reads the client's error text", () => {
    expect(rpcErrorCode(new Error("Signal RPC -32601: Method not implemented"))).toBe(-32601);
    expect(rpcErrorCode(new Error("connect ENOENT"))).toBeNull();
  });
});

describe("the old build-from-source path is gone (§6.8.3)", () => {
  it("no build script for the fork or the tunnels in freeclaw", () => {
    for (const f of ["scripts/build-signal-cli-fork.sh", "scripts/build-call-tunnels.sh"]) {
      expect(fs.existsSync(path.join(process.cwd(), f))).toBe(false);
    }
  });
});
