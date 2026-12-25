import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as tar from "tar";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import {
  applyCallNotesDefault,
  callKitUserRoot,
  findInstalledCallKit,
  CALL_KIT_BUNDLE_ENV,
  callKitBundleName,
  findCallKitBundle,
  installCallKit,
  planCallNotesDefault,
  pruneCallKits,
  type CallKitPin,
  type InstalledCallKit,
} from "./call-kit.js";

const VERSION = "0.14.10-fc1";
const sha256 = (buf: Buffer | string) => createHash("sha256").update(buf).digest("hex");

let tmp: string;

/** A bundle laid out like the kit's build.sh output, built locally (no network). */
async function makeFakeBundle(): Promise<{ file: string; sha256: string }> {
  const src = path.join(tmp, "src");
  const files: Record<string, { body: string; mode: number }> = {
    "bin/signal-cli": { body: "#!/bin/sh\necho signal-cli\n", mode: 0o755 },
    "bin/signal-call-tunnel": { body: "#!/bin/sh\necho tunnel\n", mode: 0o755 },
    "bin/signal-group-call-tunnel": { body: "#!/bin/sh\necho group\n", mode: 0o755 },
    "lib/signal-cli-0.14.10.jar": { body: "jar bytes", mode: 0o644 },
    "BUILD-INFO": { body: `version=${VERSION}\nupstreamTag=v0.14.10\n`, mode: 0o644 },
    "LICENSE.signal-cli": { body: "AGPL-3.0", mode: 0o644 },
  };
  const sums: string[] = [];
  for (const [rel, { body, mode }] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(src, rel)), { recursive: true });
    await fs.writeFile(path.join(src, rel), body, { mode });
    sums.push(`${sha256(body)}  ${rel}`);
  }
  await fs.writeFile(path.join(src, "SHA256SUMS"), `${sums.join("\n")}\n`);
  const file = path.join(tmp, `signal-call-kit-${VERSION}-linux-x86_64.tar.gz`);
  // Flat, like build.sh: BUILD-INFO SHA256SUMS LICENSE.* bin lib at the top.
  await tar.c({ gzip: true, file, cwd: src, portable: true }, await fs.readdir(src));
  return { file, sha256: sha256(await fs.readFile(file)) };
}

function pinFor(bundleSha: string): CallKitPin {
  return {
    version: VERSION,
    assets: { x86_64: { url: "https://kit.invalid/never-fetched.tar.gz", sha256: bundleSha } },
  };
}

const noFetch = (() => {
  throw new Error("network used");
}) as unknown as typeof fetch;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "call-kit-"));
});

afterEach(async () => {
  // The installed trees are read-only; make them writable again so they can be removed.
  const unlock = async (p: string): Promise<void> => {
    const st = await fs.lstat(p).catch(() => null);
    if (st?.isDirectory()) {
      await fs.chmod(p, 0o700);
      await Promise.all((await fs.readdir(p)).map((n) => unlock(path.join(p, n))));
    }
  };
  await unlock(tmp);
  await fs.rm(tmp, { recursive: true, force: true });
});

describe("installCallKit (§6.8.3, §6.8.7)", () => {
  it("verifies and installs the pinned bundle read-only, and a second run is a no-op", async () => {
    const bundle = await makeFakeBundle();
    const env = { HOME: path.join(tmp, "home") };
    const opts = {
      env,
      pin: pinFor(bundle.sha256),
      arch: "x86_64" as const,
      url: bundle.file,
      fetchImpl: noFetch,
    };

    const first = await installCallKit(opts);
    const dir = path.join(env.HOME, ".local/share/freeclaw/signal-call-kit", VERSION);
    expect(first).toMatchObject({ status: "installed", dir, shared: false });
    expect(first.paths.cliPath).toBe(path.join(dir, "bin/signal-cli"));
    expect((await fs.stat(dir)).mode & 0o777).toBe(0o555);
    expect((await fs.stat(first.paths.tunnelBin)).mode & 0o777).toBe(0o555);
    expect((await fs.stat(path.join(dir, "lib/signal-cli-0.14.10.jar"))).mode & 0o777).toBe(0o444);
    await expect(fs.writeFile(path.join(dir, "x"), "")).rejects.toThrow();

    const inode = (await fs.stat(first.paths.cliPath)).ino;
    const second = await installCallKit(opts);
    expect(second.status).toBe("already-installed");
    expect((await fs.stat(first.paths.cliPath)).ino).toBe(inode);
    expect(await fs.readdir(path.dirname(dir))).toEqual([VERSION]);

    const found = await findInstalledCallKit({
      env,
      pin: opts.pin,
      arch: "x86_64",
      sharedRoot: path.join(tmp, "none"),
    });
    expect(found).toMatchObject({ ok: true, dir, shared: false });
  });

  it("refuses a wrong sha256 and leaves nothing behind", async () => {
    const bundle = await makeFakeBundle();
    const env = { XDG_DATA_HOME: path.join(tmp, "data") };
    await expect(
      installCallKit({
        env,
        pin: pinFor("f".repeat(64)),
        arch: "x86_64",
        url: bundle.file,
        fetchImpl: noFetch,
      }),
    ).rejects.toThrow(/sha256 mismatch.*refusing/);
    expect(await fs.readdir(callKitUserRoot(env))).toEqual([]);
  });

  it("without a bundle anywhere says so and touches nothing", async () => {
    const pin: CallKitPin = {
      version: VERSION,
      assets: { x86_64: { url: "", sha256: "a".repeat(64) } },
    };
    const env = { XDG_DATA_HOME: path.join(tmp, "data") };
    await expect(installCallKit({ env, pin, arch: "x86_64", fetchImpl: noFetch })).rejects.toThrow(
      /artifact store.*--url/,
    );
    await expect(fs.access(callKitUserRoot(env))).rejects.toThrow();
  });

  it("finds the bundle in the environment and in a kit root", async () => {
    const bundle = await makeFakeBundle();
    const pin = pinFor(bundle.sha256);
    pin.assets.x86_64!.url = null;
    const env = { XDG_DATA_HOME: path.join(tmp, "data") };
    const at = { pin, arch: "x86_64" as const, sharedRoot: path.join(tmp, "shared") };
    expect(findCallKitBundle({ ...at, env })).toBeUndefined();
    await fs.mkdir(at.sharedRoot);
    const file = path.join(at.sharedRoot, callKitBundleName(VERSION, "x86_64"));
    await fs.copyFile(bundle.file, file);
    expect(findCallKitBundle({ ...at, env })).toBe(file);
    const named = { ...env, [CALL_KIT_BUNDLE_ENV]: bundle.file };
    expect(findCallKitBundle({ ...at, env: named })).toBe(bundle.file);
    expect((await installCallKit({ ...at, env, fetchImpl: noFetch })).status).toBe("installed");
  });

  it("downloads from the pinned URL when no --url is given", async () => {
    const bundle = await makeFakeBundle();
    const body = await fs.readFile(bundle.file);
    const urls: string[] = [];
    const fetchImpl = (async (url: string) => {
      urls.push(url);
      return new Response(body);
    }) as unknown as typeof fetch;
    const res = await installCallKit({
      env: { XDG_DATA_HOME: path.join(tmp, "data") },
      pin: pinFor(bundle.sha256),
      arch: "x86_64",
      fetchImpl,
    });
    expect(res.status).toBe("installed");
    expect(urls).toEqual(["https://kit.invalid/never-fetched.tar.gz"]);
  });

  it("shared install: only as root, then read by two users without a per-user copy", async () => {
    const bundle = await makeFakeBundle();
    const sharedRoot = path.join(tmp, "opt/freeclaw/signal-call-kit");
    const pin = pinFor(bundle.sha256);
    const base = {
      pin,
      arch: "x86_64" as const,
      url: bundle.file,
      fetchImpl: noFetch,
      sharedRoot,
      shared: true,
    };

    await expect(installCallKit({ ...base, isRoot: () => false })).rejects.toThrow(
      /run it as root/,
    );
    const res = await installCallKit({ ...base, isRoot: () => true });
    expect(res).toMatchObject({
      status: "installed",
      shared: true,
      dir: path.join(sharedRoot, VERSION),
    });
    expect((await fs.stat(res.dir)).mode & 0o222).toBe(0);

    for (const user of ["agent-a", "agent-b"]) {
      const env = { HOME: path.join(tmp, "home", user) };
      const found = await findInstalledCallKit({ env, pin, arch: "x86_64", sharedRoot });
      expect(found).toMatchObject({ ok: true, shared: true, dir: res.dir });
      await fs.access(
        path.join(res.dir, "bin/signal-call-tunnel"),
        fs.constants.R_OK | fs.constants.X_OK,
      );
    }
  });

  it("a tree whose files do not match SHA256SUMS is not the kit", async () => {
    const bundle = await makeFakeBundle();
    const env = { XDG_DATA_HOME: path.join(tmp, "data") };
    const pin = pinFor(bundle.sha256);
    const res = await installCallKit({
      env,
      pin,
      arch: "x86_64",
      url: bundle.file,
      fetchImpl: noFetch,
    });
    await fs.chmod(path.join(res.dir, "bin"), 0o755);
    await fs.chmod(res.paths.tunnelBin, 0o755);
    await fs.writeFile(res.paths.tunnelBin, "#!/bin/sh\necho tampered\n");
    const found = await findInstalledCallKit({
      env,
      pin,
      arch: "x86_64",
      sharedRoot: path.join(tmp, "none"),
    });
    expect(found.ok).toBe(false);
    expect(found.ok ? "" : found.reason).toContain(
      "bin/signal-call-tunnel does not match SHA256SUMS",
    );
  });

  it("prune removes older trees the config no longer uses, keeps the pin and trees in use", async () => {
    const root = path.join(tmp, "kits");
    for (const v of ["0.14.9-fc1", "0.14.9-fc2", VERSION]) {
      await fs.mkdir(path.join(root, v, "bin"), { recursive: true });
      await fs.writeFile(path.join(root, v, "SHA256SUMS"), "");
    }
    const removed = await pruneCallKits({
      root,
      keepVersion: VERSION,
      inUse: [path.join(root, "0.14.9-fc2", "bin", "signal-cli")],
    });
    expect(removed).toEqual([path.join(root, "0.14.9-fc1")]);
    expect((await fs.readdir(root)).toSorted()).toEqual([VERSION, "0.14.9-fc2"].toSorted());
  });
});

describe("planCallNotesDefault (§6.8.4)", () => {
  const kit: InstalledCallKit = {
    ok: true,
    dir: "/kit/0.14.10-fc1",
    version: VERSION,
    bundleSha256: "a".repeat(64),
    shared: false,
    paths: {
      cliPath: "/kit/0.14.10-fc1/bin/signal-cli",
      tunnelBin: "/kit/0.14.10-fc1/bin/signal-call-tunnel",
      groupTunnelBin: "/kit/0.14.10-fc1/bin/signal-group-call-tunnel",
    },
  };
  const signalCfg = (signal: Record<string, unknown>) =>
    ({ channels: { signal: { account: "+15555550123", ...signal } } }) as OpenClawConfig;

  it("turns call notes on and points the config at the kit when Signal is set up", () => {
    const cfg = signalCfg({});
    const plan = planCallNotesDefault(cfg, kit);
    expect(plan.skipped).toBeUndefined();
    const next = applyCallNotesDefault(cfg, plan);
    expect(next.channels?.signal).toMatchObject({
      cliPath: kit.paths.cliPath,
      callNotes: {
        enabled: true,
        tunnelBin: kit.paths.tunnelBin,
        groupTunnelBin: kit.paths.groupTunnelBin,
      },
    });
    expect(planCallNotesDefault(next, kit).sets).toEqual([]);
  });

  it("moves every call kit path to the pin and leaves and names the operator's own", () => {
    const old = "/data/signal-call-kit/0.14.10-fc5/bin";
    const cfg = signalCfg({
      cliPath: "/custom/cli",
      callNotes: {
        enabled: true,
        tunnelBin: `${old}/signal-call-tunnel`,
        groupTunnelBin: `${old}/signal-group-call-tunnel`,
      },
      accounts: { work: { cliPath: `${old}/signal-cli` } },
    });
    const plan = planCallNotesDefault(cfg, kit);
    expect(plan.kept).toEqual([{ path: "channels.signal.cliPath", value: "/custom/cli" }]);
    expect(plan.sets).toEqual([
      { path: "channels.signal.callNotes.tunnelBin", value: kit.paths.tunnelBin },
      { path: "channels.signal.callNotes.groupTunnelBin", value: kit.paths.groupTunnelBin },
      { path: "channels.signal.accounts.work.cliPath", value: kit.paths.cliPath },
    ]);
    expect(planCallNotesDefault(applyCallNotesDefault(cfg, plan), kit).sets).toEqual([]);
  });

  it("keeps a 1:1-only setup 1:1-only", () => {
    const callNotes = { enabled: true, tunnelBin: "/custom/tunnel" };
    expect(
      planCallNotesDefault(signalCfg({ cliPath: "/custom/cli", callNotes }), kit).sets,
    ).toEqual([]);
  });

  it("writes the account's uuid and never turns a speech portal on for calls", () => {
    const cfg = signalCfg({});
    cfg.messages = { tts: { kokoro: { enabled: true, speechPortal: "speech" } } };
    const next = applyCallNotesDefault(
      cfg,
      planCallNotesDefault(cfg, kit, () => "the-uuid"),
    );
    expect(next.channels?.signal?.callNotes?.speechPortal).toBeUndefined();
    expect(next.channels?.signal?.accountUuid).toBe("the-uuid");
  });

  it("never touches an explicit enabled: false", () => {
    const cfg = signalCfg({ callNotes: { enabled: false }, cliPath: "/usr/bin/signal-cli" });
    const plan = planCallNotesDefault(cfg, kit);
    expect(plan.sets).toEqual([]);
    expect(plan.skipped).toMatch(/enabled is false/);
  });

  it("does nothing when Signal is not set up", () => {
    expect(planCallNotesDefault({} as OpenClawConfig, kit)).toMatchObject({
      sets: [],
      skipped: expect.stringMatching(/not set up/),
    });
    expect(planCallNotesDefault({ channels: { signal: {} } } as OpenClawConfig, kit).sets).toEqual(
      [],
    );
  });

  it("stays off without the kit and says how to install it", () => {
    const plan = planCallNotesDefault(signalCfg({}), {
      ok: false,
      reason: "kit 0.14.10-fc1 not installed",
    });
    expect(plan.sets).toEqual([]);
    expect(plan.skipped).toContain("openclaw signal call-notes setup");
  });
});
