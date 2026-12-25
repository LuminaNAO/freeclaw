import { createHash, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import type { OpenClawConfig } from "../config/config.js";
import type { SignalCallNotesConfig } from "../config/types.signal.js";
import { extractArchive } from "../infra/archive.js";
import { CONFIG_DIR } from "../utils.js";
import { listSignalAccountIds, resolveSignalAccount } from "./accounts.js";
import { callKitUserRoot } from "./call-kit-root.js";
import { CallSetupError, failureCause } from "./call-setup.js";
import { setupCallVoice } from "./call-voice-defaults.js";

/**
 * The Signal call kit (signal-call-notes §6.8): one pinned bundle with the signal-cli fork and the
 * call tunnels. FreeClaw downloads it, verifies its sha256 and unpacks it read-only, per user or once
 * into a shared root-owned prefix. Nothing is built here; the kit repo's build.sh builds bundles.
 */

/**
 * The one place the kit is pinned: version, and per architecture the bundle URL and sha256.
 * While the kit repo is private (§6.8.3) there is no public URL: the bundle comes from the artifact
 * store (`--url`, CALL_KIT_BUNDLE_ENV or a kit root) and is still checked against this sha256.
 * Once public, `url` is the repo's release asset.
 */
export const SIGNAL_CALL_KIT_PIN = {
  version: "0.14.10-fc7",
  assets: {
    x86_64: {
      url: null,
      sha256: "5179f014282ff96ceb5ae306c5e994e1477f43968199c46544e4a0b45be1fde7",
    },
  } as Partial<Record<CallKitArch, { url: string | null; sha256: string }>>,
};

export type CallKitArch = "x86_64" | "aarch64";
export type CallKitPin = typeof SIGNAL_CALL_KIT_PIN;

export const CALL_KIT_INSTALL_COMMAND = "openclaw signal call-notes install";
export const CALL_NOTES_SETUP_COMMAND = "openclaw signal call-notes setup";
/** Where to take the bundle from when `--url` is not given: a file or URL. */
export const CALL_KIT_BUNDLE_ENV = "OPENCLAW_SIGNAL_CALL_KIT_BUNDLE";
export const CALL_KIT_SHARED_ROOT = "/opt/freeclaw/signal-call-kit";
export const CALL_KIT_BINARIES = [
  "signal-cli",
  "signal-call-tunnel",
  "signal-group-call-tunnel",
] as const;
/** Written by the installer next to SHA256SUMS: the sha256 of the bundle the tree came from. */
export const CALL_KIT_BUNDLE_MARKER = "BUNDLE-SHA256";

export function callKitArch(arch: string = process.arch): CallKitArch | null {
  return arch === "x64" ? "x86_64" : arch === "arm64" ? "aarch64" : null;
}

export function callKitBundleName(version: string, arch: CallKitArch): string {
  return `signal-call-kit-${version}-linux-${arch}.tar.gz`;
}

export { callKitUserRoot };

export type CallKitPaths = { cliPath: string; tunnelBin: string; groupTunnelBin: string };

export function callKitPaths(dir: string): CallKitPaths {
  return {
    cliPath: path.join(dir, "bin", "signal-cli"),
    tunnelBin: path.join(dir, "bin", "signal-call-tunnel"),
    groupTunnelBin: path.join(dir, "bin", "signal-group-call-tunnel"),
  };
}

async function sha256OfFile(file: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(file), hash);
  return hash.digest("hex");
}

/** SHA256SUMS lines: `<64 hex>  <relative path>` (sha256sum format, `*` binary marker allowed). */
export function parseSha256Sums(text: string): Array<{ sha256: string; file: string }> {
  const out: Array<{ sha256: string; file: string }> = [];
  for (const line of text.split("\n")) {
    const m = /^([0-9a-f]{64}) [ *](.+)$/.exec(line.trim());
    if (m) {
      out.push({ sha256: m[1], file: m[2].replace(/^\.\//, "") });
    }
  }
  return out;
}

export type CallKitTreeState =
  | { ok: true; version: string; bundleSha256: string | null }
  | { ok: false; reason: string };

/**
 * A kit tree is good when its three binaries are executable and every file in its SHA256SUMS
 * matches. `want` adds the pin check: the directory is the pinned version and the installer's
 * marker names the pinned bundle sha256.
 */
export async function checkCallKitTree(
  dir: string,
  want?: { version: string; sha256?: string },
): Promise<CallKitTreeState> {
  const version = path.basename(dir);
  if (want && version !== want.version) {
    return { ok: false, reason: `${dir} is kit ${version}, the pin is ${want.version}` };
  }
  let sums: Array<{ sha256: string; file: string }>;
  try {
    sums = parseSha256Sums(await fs.readFile(path.join(dir, "SHA256SUMS"), "utf8"));
  } catch {
    return { ok: false, reason: `no SHA256SUMS in ${dir}` };
  }
  for (const bin of CALL_KIT_BINARIES) {
    try {
      await fs.access(path.join(dir, "bin", bin), fs.constants.X_OK);
    } catch {
      return { ok: false, reason: `bin/${bin} missing or not executable in ${dir}` };
    }
    if (!sums.some((s) => s.file === `bin/${bin}`)) {
      return { ok: false, reason: `SHA256SUMS in ${dir} does not list bin/${bin}` };
    }
  }
  for (const { sha256, file } of sums) {
    const abs = path.resolve(dir, file);
    if (!abs.startsWith(dir + path.sep)) {
      return { ok: false, reason: `SHA256SUMS names a path outside the tree: ${file}` };
    }
    const have = await sha256OfFile(abs).catch(() => null);
    if (have !== sha256) {
      return { ok: false, reason: `${file} does not match SHA256SUMS in ${dir}` };
    }
  }
  const marker = await fs
    .readFile(path.join(dir, CALL_KIT_BUNDLE_MARKER), "utf8")
    .then((t) => t.trim().split(/\s+/)[0] ?? null)
    .catch(() => null);
  if (want?.sha256 && marker !== want.sha256) {
    return {
      ok: false,
      reason: `${dir} came from bundle ${marker ?? "unknown"}, the pin is ${want.sha256}`,
    };
  }
  return { ok: true, version, bundleSha256: marker };
}

export type InstalledCallKit =
  | {
      ok: true;
      dir: string;
      version: string;
      bundleSha256: string | null;
      shared: boolean;
      paths: CallKitPaths;
    }
  | { ok: false; reason: string };

/** The pinned kit for this user: the per-user tree first, then the shared one. */
export async function findInstalledCallKit(
  opts: {
    env?: NodeJS.ProcessEnv;
    sharedRoot?: string;
    pin?: CallKitPin;
    arch?: CallKitArch | null;
  } = {},
): Promise<InstalledCallKit> {
  const pin = opts.pin ?? SIGNAL_CALL_KIT_PIN;
  const arch = opts.arch === undefined ? callKitArch() : opts.arch;
  const asset = arch ? pin.assets[arch] : undefined;
  if (!arch || !asset) {
    return { ok: false, reason: `no Signal call kit for ${arch ?? process.arch}` };
  }
  const reasons: string[] = [];
  const roots = [
    { root: callKitUserRoot(opts.env), shared: false },
    { root: opts.sharedRoot ?? CALL_KIT_SHARED_ROOT, shared: true },
  ];
  for (const { root, shared } of roots) {
    const dir = path.join(root, pin.version);
    const state = await checkCallKitTree(dir, { version: pin.version, sha256: asset.sha256 });
    if (state.ok) {
      return {
        ok: true,
        dir,
        version: state.version,
        bundleSha256: state.bundleSha256,
        shared,
        paths: callKitPaths(dir),
      };
    }
    reasons.push(state.reason);
  }
  return { ok: false, reason: `kit ${pin.version} not installed (${reasons.join("; ")})` };
}

/** Is this path a binary of a call kit, of any version, installed or since removed? */
export function isCallKitPath(bin: string): boolean {
  const dir = path.dirname(path.dirname(bin));
  return (
    (CALL_KIT_BINARIES as readonly string[]).includes(path.basename(bin)) &&
    path.basename(path.dirname(bin)) === "bin" &&
    (/\/signal-call-kit\/\d[^/]*-fc\d+$/.test(dir) || existsSync(path.join(dir, "SHA256SUMS")))
  );
}

// --- install -------------------------------------------------------------------------------

export type CallKitInstallResult = {
  status: "installed" | "already-installed";
  dir: string;
  version: string;
  sha256: string;
  shared: boolean;
  paths: CallKitPaths;
};

export type CallKitInstallOptions = {
  /** Install once into the shared root-owned prefix (run as root). */
  shared?: boolean;
  /** Bundle location instead of the pinned URL: https URL, file URL or local path. The sha256 is always the pin's. */
  url?: string;
  env?: NodeJS.ProcessEnv;
  pin?: CallKitPin;
  arch?: CallKitArch | null;
  sharedRoot?: string;
  isRoot?: () => boolean;
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
};

export function noCallKitBundle(name = callKitBundleName(SIGNAL_CALL_KIT_PIN.version, "x86_64")) {
  return `the call kit bundle ${name} is not on this machine and has no public download (an ordinary signal-cli, of any version, cannot replace it): get it from whoever runs your artifact store and pass it with --url <file or URL>`;
}

async function fetchBundle(source: string, dest: string, fetchImpl: typeof fetch): Promise<void> {
  if (/^https?:\/\//i.test(source)) {
    const res = await fetchImpl(source, { redirect: "follow" });
    if (!res.ok || !res.body) {
      throw new Error(`download failed: HTTP ${res.status} for ${source}`);
    }
    await pipeline(
      Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]),
      createWriteStream(dest, { mode: 0o600 }),
    );
    return;
  }
  const file = source.startsWith("file:") ? fileURLToPath(source) : path.resolve(source);
  await fs.copyFile(file, dest);
}

/**
 * Where the pinned bundle can be taken from: the option, the environment, a bundle file in the user's
 * or the shared kit root, the pinned URL. Undefined when there is none.
 */
export function findCallKitBundle(opts: CallKitInstallOptions = {}): string | undefined {
  const pin = opts.pin ?? SIGNAL_CALL_KIT_PIN;
  const arch = opts.arch === undefined ? callKitArch() : opts.arch;
  if (!arch) {
    return undefined;
  }
  const name = callKitBundleName(pin.version, arch);
  return (
    opts.url ||
    (opts.env ?? process.env)[CALL_KIT_BUNDLE_ENV]?.trim() ||
    [callKitUserRoot(opts.env), opts.sharedRoot ?? CALL_KIT_SHARED_ROOT]
      .map((root) => path.join(root, name))
      .find((file) => existsSync(file)) ||
    pin.assets[arch]?.url ||
    undefined
  );
}

/** Every file read-only (executables keep x), every directory r-x: nobody writes into the tree. */
async function makeReadOnly(dir: string, self = true): Promise<void> {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await makeReadOnly(p);
    } else {
      const mode = (await fs.stat(p)).mode;
      await fs.chmod(p, mode & 0o111 ? 0o555 : 0o444);
    }
  }
  if (self) {
    await fs.chmod(dir, 0o555);
  }
}

async function removeTree(dir: string): Promise<void> {
  const walk = async (p: string): Promise<void> => {
    const st = await fs.lstat(p).catch(() => null);
    if (st?.isDirectory()) {
      await fs.chmod(p, 0o700);
      for (const name of await fs.readdir(p)) {
        await walk(path.join(p, name));
      }
    }
  };
  await walk(dir);
  await fs.rm(dir, { recursive: true, force: true });
}

/** The unpacked bundle root: the staging dir itself, or its single top-level directory. */
async function bundleRoot(staging: string): Promise<string> {
  const entries = await fs.readdir(staging, { withFileTypes: true });
  if (entries.some((e) => e.name === "SHA256SUMS")) {
    return staging;
  }
  const dirs = entries.filter((e) => e.isDirectory());
  if (dirs.length === 1 && entries.length === 1) {
    return path.join(staging, dirs[0].name);
  }
  throw new Error("the bundle has no SHA256SUMS at its top level");
}

/**
 * Download the pinned bundle, verify its sha256 (a mismatch refuses and leaves nothing behind),
 * unpack it, check SHA256SUMS, make it read-only and move it into place in one rename. A second
 * run with the tree in place is a no-op. Never builds.
 */
export async function installCallKit(
  opts: CallKitInstallOptions = {},
): Promise<CallKitInstallResult> {
  const pin = opts.pin ?? SIGNAL_CALL_KIT_PIN;
  const arch = opts.arch === undefined ? callKitArch() : opts.arch;
  const asset = arch ? pin.assets[arch] : undefined;
  if (!arch || !asset) {
    throw new Error(`no Signal call kit ${pin.version} for ${arch ?? process.arch}`);
  }
  const log = opts.log ?? (() => {});
  const shared = opts.shared === true;
  const isRoot = opts.isRoot ?? (() => process.getuid?.() === 0);
  if (shared && !isRoot()) {
    throw new Error(
      `the shared install goes into a root-owned prefix: run it as root (sudo ${CALL_KIT_INSTALL_COMMAND} --shared)`,
    );
  }
  const root = shared ? (opts.sharedRoot ?? CALL_KIT_SHARED_ROOT) : callKitUserRoot(opts.env);
  const dir = path.join(root, pin.version);
  const result = (status: CallKitInstallResult["status"]): CallKitInstallResult => ({
    status,
    dir,
    version: pin.version,
    sha256: asset.sha256,
    shared,
    paths: callKitPaths(dir),
  });

  const existing = await checkCallKitTree(dir, { version: pin.version, sha256: asset.sha256 });
  if (existing.ok) {
    return result("already-installed");
  }

  const source = findCallKitBundle(opts);
  if (!source) {
    throw new Error(noCallKitBundle(callKitBundleName(pin.version, arch)));
  }
  await fs.mkdir(root, { recursive: true, mode: 0o755 });
  const work = path.join(root, `.install-${pin.version}-${randomBytes(4).toString("hex")}`);
  await fs.mkdir(work, { mode: 0o700 });
  try {
    const bundle = path.join(work, callKitBundleName(pin.version, arch));
    log(`taking the bundle from ${source.replace(/\/\/[^/@]+@/, "//").replace(/\?.*$/, "")}`);
    await fetchBundle(source, bundle, opts.fetchImpl ?? fetch);
    const got = await sha256OfFile(bundle);
    if (got !== asset.sha256) {
      throw new Error(
        `sha256 mismatch for ${path.basename(bundle)}: got ${got}, the pin is ${asset.sha256}; refusing to install`,
      );
    }
    const staging = path.join(work, "tree");
    await fs.mkdir(staging);
    await extractArchive({
      archivePath: bundle,
      destDir: staging,
      timeoutMs: 120_000,
      kind: "tar",
    });
    const tree = await bundleRoot(staging);
    await fs.writeFile(
      path.join(tree, CALL_KIT_BUNDLE_MARKER),
      `${got}  ${path.basename(bundle)}\n`,
    );
    const unpacked = path.join(work, pin.version);
    await fs.rename(tree, unpacked);
    const state = await checkCallKitTree(unpacked);
    if (!state.ok) {
      throw new Error(`the bundle does not check out: ${state.reason}`);
    }
    // The top directory stays writable until the rename (moving a directory updates its "..").
    await makeReadOnly(unpacked, false);
    if (await fs.stat(dir).catch(() => null)) {
      log(`replacing the incomplete tree ${dir} (${existing.reason})`);
      await removeTree(dir);
    }
    await fs.rename(unpacked, dir);
    await fs.chmod(dir, 0o555);
    log(`installed ${dir}`);
    return result("installed");
  } finally {
    await removeTree(work).catch(() => {});
  }
}

/**
 * Remove kit trees under `root` other than the pinned version that the config no longer points at
 * (§6.8.4: the old tree goes after the gateway runs on the new one).
 */
export async function pruneCallKits(params: {
  root: string;
  keepVersion: string;
  inUse: Array<string | undefined>;
}): Promise<string[]> {
  const removed: string[] = [];
  const used = new Set(params.inUse.filter(Boolean).map((p) => path.dirname(path.dirname(p!))));
  const names = await fs.readdir(params.root).catch(() => [] as string[]);
  for (const name of names) {
    const dir = path.join(params.root, name);
    if (name === params.keepVersion || name.startsWith(".install-") || used.has(dir)) {
      continue;
    }
    if (!(await fs.stat(path.join(dir, "SHA256SUMS")).catch(() => null))) {
      continue;
    }
    await removeTree(dir);
    removed.push(dir);
  }
  return removed;
}

// --- config default ------------------------------------------------------------------------

export type CallNotesDefaultPlan = {
  /** Config writes (path -> value), in an order that validates as one write. */
  sets: Array<{ path: string; value: unknown }>;
  /** Paths the operator pointed at something other than a call kit: left as they are. */
  kept: Array<{ path: string; value: string }>;
  /** Why call notes stay off, when they do. */
  skipped?: string;
  /** Calls are off because the operator said so. */
  off?: boolean;
};

/** A signal-cli nobody chose: the bare default, or the one onboarding downloaded. */
function isDefaultSignalCli(bin: string): boolean {
  return bin === "signal-cli" || bin.startsWith(path.join(CONFIG_DIR, "tools", "signal-cli") + "/");
}

/**
 * The call notes default (§6.8.4): when Signal is set up and the kit is installed, call notes are
 * on and every path that is unset or belongs to a call kit points at the pinned kit. An explicit
 * `callNotes.enabled: false`, a path the operator chose and a 1:1-only setup stay as they are.
 */
export function planCallNotesDefault(
  cfg: OpenClawConfig,
  kit: InstalledCallKit,
  /** The account's own UUID, for calls that speak; from signal-cli's account list. */
  uuidOf: (account: string | undefined) => string | undefined = () => undefined,
): CallNotesDefaultPlan {
  const sets: CallNotesDefaultPlan["sets"] = [];
  const kept: CallNotesDefaultPlan["kept"] = [];
  const skip = (skipped: string, off = false) => ({ sets: [], kept: [], skipped, off });
  const signal = cfg.channels?.signal;
  const accounts = listSignalAccountIds(cfg)
    .map((accountId) => resolveSignalAccount({ cfg, accountId }))
    .filter((account) => account.configured && account.enabled);
  if (!signal || accounts.length === 0) {
    return skip("the Signal channel is not set up");
  }
  const wanted = accounts.filter((account) => account.config.callNotes?.enabled !== false);
  if (wanted.length === 0) {
    return skip("channels.signal.callNotes.enabled is false (left as is)", true);
  }
  if (wanted.every((account) => account.transport?.kind === "http")) {
    return skip('call notes need the socket transport (channels.signal.transport "socket")');
  }
  if (!kit.ok) {
    return skip(`${kit.reason}; run: ${CALL_NOTES_SETUP_COMMAND}`);
  }
  const entries = Object.entries(signal.accounts ?? {});
  const accountsDecide = entries.some(([, account]) => account?.callNotes?.enabled);
  for (const [scope, section] of [
    ["channels.signal", signal] as const,
    ...entries.map(([id, account]) => [`channels.signal.accounts.${id}`, account] as const),
  ]) {
    const base = section === signal;
    const notes: SignalCallNotesConfig = section?.callNotes ?? {};
    const turnOn = base && notes.enabled === undefined && !accountsDecide;
    const point = (key: string, have: string | undefined, want: string, fill: boolean) => {
      const at = `${scope}.${key}`;
      const own = have?.trim();
      if (own ? isCallKitPath(own) || isDefaultSignalCli(own) : fill) {
        if (own !== want) {
          sets.push({ path: at, value: want });
        }
      } else if (own) {
        kept.push({ path: at, value: own });
      }
    };
    point("cliPath", section?.cliPath, kit.paths.cliPath, base);
    if (turnOn || notes.enabled) {
      // tunnelBin before enabled: enabled=true needs it in the same write.
      point("callNotes.tunnelBin", notes.tunnelBin, kit.paths.tunnelBin, turnOn);
      point("callNotes.groupTunnelBin", notes.groupTunnelBin, kit.paths.groupTunnelBin, turnOn);
    }
    if (turnOn) {
      sets.push({ path: `${scope}.callNotes.enabled`, value: true });
    }
    const uuid =
      !section?.accountUuid && (section?.account || (base && entries.length === 0))
        ? uuidOf(section?.account)
        : undefined;
    if (uuid) {
      sets.push({ path: `${scope}.accountUuid`, value: uuid });
    }
  }
  return { sets, kept };
}

/** Apply a plan to a config object (pure). */
export function applyCallNotesDefault(
  cfg: OpenClawConfig,
  plan: CallNotesDefaultPlan,
): OpenClawConfig {
  if (plan.sets.length === 0) {
    return cfg;
  }
  const next = structuredClone(cfg) as Record<string, unknown>;
  for (const { path: dotted, value } of plan.sets) {
    const keys = dotted.split(".");
    let node = next;
    for (const key of keys.slice(0, -1)) {
      const child = node[key];
      if (!child || typeof child !== "object" || Array.isArray(child)) {
        node[key] = {};
      }
      node = node[key] as Record<string, unknown>;
    }
    node[keys[keys.length - 1]] = value;
  }
  return next as OpenClawConfig;
}

/** Onboarding (the Signal setup step): apply the default and say what happened in one message. */
export async function onboardCallNotesDefault(
  cfg: OpenClawConfig,
  kit?: InstalledCallKit,
): Promise<{ cfg: OpenClawConfig; message: string }> {
  const plan = planCallNotesDefault(cfg, kit ?? (await findInstalledCallKit()));
  const next = applyCallNotesDefault(cfg, plan);
  const warning = await setupCallVoice(next).then(
    () => "",
    (err) =>
      `Interactive calls are not ready (${err instanceof CallSetupError ? err.step : "speech"}: ${failureCause(err)}). Run: ${CALL_NOTES_SETUP_COMMAND}`,
  );
  const message =
    next.channels?.signal?.callNotes?.enabled === true
      ? "Call notes on: the agent answers 1:1 calls and joins group calls, listens for spoken activation and posts the transcript. Turn off: openclaw config set channels.signal.callNotes.enabled false --strict-json"
      : `Call notes off: ${plan.skipped ?? "not set up"}.`;
  return { cfg: next, message: warning ? `${message} ${warning}` : message };
}
