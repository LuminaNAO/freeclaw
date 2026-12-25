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
import {
  callNotesVerdict,
  checkCallNotes,
  rpcErrorCode,
  signalUnitChange,
  type CallNotesCheckDeps,
} from "./call-notes-doctor.js";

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
  fs.writeFileSync(path.join(dir, "SHA256SUMS"), "");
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

const ALICE = "aaaaaaaa-0000-4000-8000-000000000001";
const BOB = "bbbbbbbb-0000-4000-8000-000000000002";
const CAROL = "cccccccc-0000-4000-8000-000000000003";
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
  fs.writeFileSync(
    path.join(kit.root, "trustgraph.yaml"),
    `profiles:\n  "uuid:${ALICE}": { trust: 5, name: Alice }\n  "uuid:${BOB}": { trust: 1 }\n  "uuid:${CAROL}": { trust: 3 }\n`,
  );
  return {
    agents: { defaults: { workspace: kit.root } },
    channels: {
      signal: {
        account: "+15555550100",
        cliPath: kit.paths.cliPath,
        socketPath,
        callNotes,
        dmPolicy: "allowlist",
        allowFrom: [`uuid:${ALICE}`, `uuid:${BOB}`],
      },
    },
    tools: { media: { audio: { enabled: true, models: [{ type: "cli", command: "whisper" }] } } },
  } as OpenClawConfig;
}

const host = (
  kit: ReturnType<typeof fakeKit>,
  over: CallNotesCheckDeps = {},
): CallNotesCheckDeps => ({
  which: (name) => `/usr/bin/${name}`,
  probe: async ([name]) => ({ code: 0, output: name.endsWith("java") ? 'version "25.0.1"' : "" }),
  findKit: kit.findKit,
  gateway: async () => ({
    version: "41",
    accounts: [
      {
        accountId: "default",
        running: true,
        callTunnels: [kit.paths.tunnelBin, kit.paths.groupTunnelBin],
      },
    ],
  }),
  live: async () => [],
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
    expect(daemon?.detail).toContain("cannot take calls");
    expect(daemon?.fix).toBe("openclaw gateway restart");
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
    expect(byId(r, "kit")?.fix).toContain("call-notes setup");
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
    expect(byId(ok, "cliPath")).toMatchObject({ status: "ok" });
    cfg.channels!.signal!.cliPath = "signal-cli";
    const off = await checkCallNotes(cfg, host(kit, { findKit }));
    expect(byId(off, "cliPath")).toMatchObject({ status: "fail" });
    expect(byId(off, "cliPath")?.fix).toContain("call-notes setup");
  });

  it("an operator's own cliPath is accepted when its daemon can do calls", async () => {
    const kit = fakeKit();
    const cfg = cfgFor(kit, await fakeDaemon(kit.run, KIT));
    cfg.channels!.signal!.cliPath = "/srv/own/signal-cli";
    const r = await checkCallNotes(cfg, host(kit));
    expect(byId(r, "cliPath")).toMatchObject({ status: "ok" });
    expect(byId(r, "cliPath")?.detail).toContain("/srv/own/signal-cli");
    expect(callNotesVerdict(r).works).toBe(true);
  });

  it("the running gateway or daemon is still on an old kit", async () => {
    const kit = fakeKit();
    const cfg = cfgFor(kit, await fakeDaemon(kit.run, KIT));
    const old = "/data/signal-call-kit/0.14.10-fc5";
    const gateway = await checkCallNotes(
      cfg,
      host(kit, {
        gateway: async () => ({
          accounts: [
            { accountId: "default", running: true, callTunnels: [`${old}/bin/signal-call-tunnel`] },
          ],
        }),
      }),
    );
    expect(byId(gateway, "gateway")).toMatchObject({
      status: "fail",
      fix: "openclaw gateway restart",
    });
    const daemon = await checkCallNotes(
      cfg,
      host(kit, {
        proc: {
          findSocketHolders: () => [7],
          readCmdline: () => ["java", "-classpath", `${old}/lib/signal-cli-0.14.10.jar:x`],
          readEnv: () => "",
        },
      }),
    );
    expect(byId(daemon, "daemon")).toMatchObject({ status: "fail" });
    expect(byId(daemon, "daemon")?.detail).toContain(old);
  });

  it.each(["40", "2026.3.13", "1.1.0"])(
    "names a running gateway that is too old: %s",
    async (v) => {
      const kit = fakeKit();
      const r = await checkCallNotes(
        cfgFor(kit, await fakeDaemon(kit.run, KIT)),
        host(kit, { gateway: async () => ({ version: v, accounts: [] }) }),
      );
      expect(callNotesVerdict(r).line).toContain(
        `the running gateway is FreeClaw ${v}; interactive calls need 41 or later`,
      );
    },
  );

  it("says who can call under the policy and trust in force, and names ignored keys", async () => {
    const kit = fakeKit();
    const cfg = cfgFor(kit, await fakeDaemon(kit.run, KIT));
    Object.assign(cfg.channels!.signal!.callNotes!, { allowFrom: [`uuid:${CAROL}`], groups: {} });
    const before = structuredClone(cfg);
    const r = await checkCallNotes(cfg, host(kit));
    const who = byId(r, "callers");
    expect(who?.status).toBe("ok");
    expect(who?.detail).toContain(`1:1 Alice (uuid:${ALICE}) (dmPolicy allowlist)`);
    expect(who?.detail).toContain(`in group calls Alice (uuid:${ALICE}) (groupPolicy allowlist;`);
    expect(who?.detail).toContain(`uuid:${BOB}: trust 1, calls need 2`);
    expect(who?.detail).toContain(`uuid:${CAROL}: dmPolicy=allowlist (not allowlisted)`);
    expect(byId(r, "ignored-keys")).toMatchObject({
      status: "note",
      detail: expect.stringContaining(
        "channels.signal.callNotes.allowFrom, channels.signal.callNotes.groups",
      ),
    });
    expect(callNotesVerdict(r).works).toBe(true);
    expect(cfg).toEqual(before);
  });

  it("nobody may call: does not say calls work, and leaves access to the operator", async () => {
    const kit = fakeKit();
    const cfg = cfgFor(kit, await fakeDaemon(kit.run, KIT));
    fs.writeFileSync(path.join(kit.root, "trustgraph.yaml"), "profiles: {}\n");
    const { works, line } = callNotesVerdict(await checkCallNotes(cfg, host(kit)));
    expect(works).toBe(false);
    expect(line).toContain("Next: ask the operator who may call");
  });

  it("no gateway: never says calls work", async () => {
    const kit = fakeKit();
    const r = await checkCallNotes(
      cfgFor(kit, await fakeDaemon(kit.run, KIT)),
      host(kit, { gateway: () => Promise.reject(new Error("connect ECONNREFUSED")) }),
    );
    const { works, line } = callNotesVerdict(r);
    expect(works).toBe(false);
    expect(line).toContain("Next: openclaw gateway start");
  });

  it("names the exact change for a unit that runs an old kit, and edits nothing", () => {
    const { root, dir } = fakeKit();
    const units = path.join(root, ".config/systemd/user");
    const dropIns = path.join(units, "signal-cli.service.d");
    fs.mkdirSync(dropIns, { recursive: true });
    const old = "/data/signal-call-kit/0.14.10-fc5";
    const unit = path.join(units, "signal-cli.service");
    const text = `[Service]\nExecStart=${old}/bin/signal-cli -a +15555550100 daemon\n`;
    fs.writeFileSync(unit, text);
    const dropIn = path.join(dropIns, "40.conf");
    fs.writeFileSync(dropIn, `Environment=SIGNAL_CALL_TUNNEL_BIN=${old}/bin/signal-call-tunnel\n`);
    const opts = { env: { HOME: root }, systemRoot: path.join(root, "etc") };
    expect(signalUnitChange(dir, opts)).toBe(
      `sed -i -e 's|${old}|${dir}|g' ${unit} && sed -i -e 's|${old}|${dir}|g' ${dropIn} && systemctl --user daemon-reload && systemctl --user restart signal-cli.service`,
    );
    expect(fs.readFileSync(unit, "utf8")).toBe(text);
    fs.rmSync(dropIns, { recursive: true });
    fs.writeFileSync(unit, "[Service]\nExecStart=/usr/bin/signal-cli daemon\n");
    expect(signalUnitChange(dir, opts)).toBeUndefined();
    expect(signalUnitChange(dir, { ...opts, stock: true })).toContain(
      `-e 's|/usr/bin/signal-cli|${dir}/bin/signal-cli|g'`,
    );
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
      host(kit, {
        probe: async ([name]) => ({
          code: 1,
          output: name.endsWith("java") ? 'version "25"' : "",
        }),
      }),
    );
    expect(byId(noServer, "audio")).toMatchObject({ status: "fail" });
    expect(byId(noServer, "audio")?.fix).toContain("pipewire-pulse");
    const noParec = await checkCallNotes(
      cfgFor(kit, socketPath),
      host(kit, { which: (n) => (n === "parec" ? null : `/usr/bin/${n}`) }),
    );
    expect(byId(noParec, "programs")?.detail).toContain("parec");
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
