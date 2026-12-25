import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ChannelAccountSnapshot } from "../channels/plugins/types.core.js";
import type { OpenClawConfig } from "../config/config.js";
import { callGateway } from "../gateway/call.js";
import { note } from "../terminal/note.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../utils/message-channel.js";
import { VERSION } from "../version.js";
import {
  listSignalAccountIds,
  resolveSignalAccount,
  type ResolvedSignalAccount,
} from "./accounts.js";
import {
  CALL_NOTES_SETUP_COMMAND,
  findInstalledCallKit,
  isCallKitPath,
  SIGNAL_CALL_KIT_PIN,
  type InstalledCallKit,
} from "./call-kit.js";
import { failureCause, missingCallPrograms, probe, type CallProgramDeps } from "./call-setup.js";
import { needsLocalSynthesis } from "./call-voice-defaults.js";
import { signalRpcRequest } from "./client.js";
import { createLinuxProcTable, type ProcTable } from "./proc-table.js";

/**
 * signal-call-notes §6.8.5: the call check behind `openclaw doctor` and the end of
 * `signal call-notes setup`. It looks at the installed kit, the programs, the config, what the
 * running gateway and signal-cli use, and tries speech, the interactive worker and the call model
 * once each. Each finding that is not ok carries its fix.
 */
export type CallNotesCheckId =
  | "config"
  | "kit"
  | "cliPath"
  | "tunnels"
  | "programs"
  | "audio"
  | "gateway"
  | "daemon"
  | "runtime-dir"
  | "worker"
  | "synthesis"
  | "recognition"
  | "model";

export type CallNotesFinding = {
  id: CallNotesCheckId;
  status: "ok" | "warn" | "fail" | "skip";
  detail: string;
  fix?: string;
};

export type CallNotesCheckResult = {
  /** False when Signal is not set up: nothing to check. */
  applies: boolean;
  ok: boolean;
  findings: CallNotesFinding[];
};

export type RunningGateway = { version?: string; accounts: ChannelAccountSnapshot[] };

export type CallNotesCheckDeps = CallProgramDeps & {
  rpc?: (
    method: string,
    params: Record<string, unknown>,
    account: ResolvedSignalAccount,
  ) => Promise<unknown>;
  findKit?: typeof findInstalledCallKit;
  getuid?: () => number;
  /** The running gateway's version and Signal accounts; throws when no gateway answers. */
  gateway?: (cfg: OpenClawConfig) => Promise<RunningGateway>;
  /** Speech, the worker and the call model, each used once for real. */
  live?: (cfg: OpenClawConfig, account: ResolvedSignalAccount) => Promise<CallNotesFinding[]>;
  proc?: Pick<ProcTable, "findSocketHolders" | "readCmdline"> & {
    readEnv: (pid: number) => string;
  };
  /** How long a gateway that was just reconfigured may take to run on the new settings. */
  settleMs?: number;
};

/** A group id no account is in: the kit answers "Group not found" (-1), stock answers -32601. */
const PROBE_GROUP_ID = Buffer.alloc(32).toString("base64");
/** The first release whose calls have interactive mode. */
const INTERACTIVE_SINCE = 41;
export const METHOD_NOT_FOUND = -32601;
const RESTART = "openclaw gateway restart";
export const LINK = `openclaw signal link --write-config, then ${CALL_NOTES_SETUP_COMMAND}`;
export const SOCKET_TRANSPORT_FIX = `openclaw config set channels.signal.transport '"socket"' --strict-json (after removing httpUrl and httpPort), then ${CALL_NOTES_SETUP_COMMAND}`;

/** Signal RPC error code from the client's error text ("Signal RPC -32601: ..."). */
export function rpcErrorCode(err: unknown): number | null {
  const text = err instanceof Error ? err.message : String(err);
  const match = /Signal RPC (-?\d+):/.exec(text);
  return match ? Number(match[1]) : null;
}

function isExecutable(file: string | undefined): boolean {
  if (!file) {
    return false;
  }
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function realPath(file: string): string {
  try {
    return fs.realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

export async function readRunningGateway(cfg: OpenClawConfig): Promise<RunningGateway> {
  const call = <T>(method: string, params?: unknown) =>
    callGateway<T>({
      config: cfg,
      method,
      params,
      timeoutMs: 10_000,
      clientName: GATEWAY_CLIENT_NAMES.CLI,
      mode: GATEWAY_CLIENT_MODES.CLI,
    });
  const status = await call<{ channelAccounts?: Record<string, ChannelAccountSnapshot[]> }>(
    "channels.status",
    { probe: false },
  );
  const { runtimeVersion } = await call<{ runtimeVersion?: string | null }>("status");
  return { version: runtimeVersion ?? undefined, accounts: status.channelAccounts?.signal ?? [] };
}

/** Releases are whole numbers; the older 1.x and dated versions came before them. */
function hasInteractiveCalls(version: string): boolean {
  return Number(/^v?(\d{2,3})(?!\d)/.exec(version)?.[1] ?? 0) >= INTERACTIVE_SINCE;
}

/**
 * The change that puts a signal-cli unit the gateway does not own on the pinned kit, as one command.
 * Units are only read. `stock`: the daemon has no call support, so any signal-cli in a unit counts.
 */
export function signalUnitChange(
  kitDir: string,
  opts: { stock?: boolean; env?: NodeJS.ProcessEnv; systemRoot?: string; user?: string } = {},
): string | undefined {
  const env = opts.env ?? process.env;
  const home = env.HOME?.trim() || os.homedir();
  const etc = path.join(opts.systemRoot ?? "/etc", "systemd");
  const user = opts.user ?? os.userInfo().username;
  const read = (file: string) => {
    try {
      return fs.readFileSync(file, "utf8");
    } catch {
      return "";
    }
  };
  const list = (dir: string) => {
    try {
      return fs.readdirSync(dir).toSorted();
    } catch {
      return [];
    }
  };
  for (const [dir, mine] of [
    [path.join(env.XDG_CONFIG_HOME?.trim() || path.join(home, ".config"), "systemd/user"), true],
    [path.join(etc, "user"), true],
    [path.join(etc, "system"), false],
  ] as const) {
    const names = list(dir);
    const units = new Set(names.flatMap((n) => /^(.+\.service)(?:\.d)?$/.exec(n)?.[1] ?? []));
    for (const unit of units) {
      const files = [
        path.join(dir, unit),
        ...list(path.join(dir, `${unit}.d`)).map((n) => path.join(dir, `${unit}.d`, n)),
      ];
      // Another user's daemon on this machine is not ours to report.
      if (!mine && !files.some((f) => new RegExp(`^User=${user}\\s*$`, "m").test(read(f)))) {
        continue;
      }
      const edits = files.flatMap((file) => {
        const lines = read(file)
          .split("\n")
          .filter((line) => /^\s*(ExecStart|Environment)=/.test(line));
        const bins = lines.flatMap(
          (line) =>
            line.match(/[^\s="']*\/signal-(?:cli|(?:group-)?call-tunnel)(?=[\s"']|$)/g) ?? [],
        );
        const swaps = [...new Set(bins)].flatMap((bin) => {
          const old = path.dirname(path.dirname(bin));
          if (isCallKitPath(bin)) {
            return realPath(old.replace("%h", home)) === realPath(kitDir) ? [] : [[old, kitDir]];
          }
          return opts.stock && bin.endsWith("/signal-cli")
            ? [[bin, path.join(kitDir, "bin", "signal-cli")]]
            : [];
        });
        const scripts = [...new Set(swaps.map(([from, to]) => `-e 's|${from}|${to}|g'`))];
        return scripts.length ? [`${mine ? "" : "sudo "}sed -i ${scripts.join(" ")} ${file}`] : [];
      });
      if (edits.length > 0) {
        const ctl = mine ? "systemctl --user" : "sudo systemctl";
        return [...edits, `${ctl} daemon-reload`, `${ctl} restart ${unit}`].join(" && ");
      }
    }
  }
  return undefined;
}

/** The kit tree the process behind the socket runs from, and the call tunnel it was given. */
function runningDaemon(socketPath: string, deps: CallNotesCheckDeps) {
  const linux = createLinuxProcTable();
  const proc = deps.proc ?? {
    ...linux,
    readEnv: (pid: number) => fs.readFileSync(`/proc/${pid}/environ`, "utf8"),
  };
  for (const pid of proc.findSocketHolders(socketPath) ?? []) {
    const command = proc.readCmdline(pid)?.join(" ") ?? "";
    const dir = /(\/[^\s:]*)\/lib\/signal-cli-[^/:\s]*\.jar/.exec(command)?.[1];
    let tunnel: string | undefined;
    try {
      const prefix = "SIGNAL_CALL_TUNNEL_BIN=";
      const vars = proc.readEnv(pid).split("\0");
      tunnel = vars.find((v) => v.startsWith(prefix))?.slice(prefix.length);
    } catch {
      // another user's process
    }
    if (dir || tunnel) {
      return { dir, tunnel };
    }
  }
  return {};
}

/** Do the running gateway and the running daemon use the paths in the config? */
async function checkRunning(
  cfg: OpenClawConfig,
  account: ResolvedSignalAccount,
  kit: InstalledCallKit,
  deps: CallNotesCheckDeps,
): Promise<CallNotesFinding[]> {
  const findings: CallNotesFinding[] = [];
  const notes = account.config.callNotes;
  let gatewayUp = true;
  try {
    const { version, accounts } = await (deps.gateway ?? readRunningGateway)(cfg);
    const running = accounts.find((entry) => entry.accountId === account.accountId);
    const want = [notes?.tunnelBin ?? "", notes?.groupTunnelBin ?? ""];
    const problem =
      version && !hasInteractiveCalls(version)
        ? `the running gateway is FreeClaw ${version}; interactive calls need ${INTERACTIVE_SINCE} or later (installed: ${VERSION})`
        : !running?.running
          ? `the gateway is up but its Signal channel is not running${running?.lastError ? ` (${failureCause(running.lastError)})` : ""}`
          : running.callTunnels?.join("\n") !== want.join("\n")
            ? `the running gateway (FreeClaw ${version ?? "unknown"}, installed: ${VERSION}) does not use these call settings yet`
            : undefined;
    const unlinked = /not registered/i.test(running?.lastError ?? "");
    findings.push(
      problem
        ? { id: "gateway", status: "fail", detail: problem, fix: unlinked ? LINK : RESTART }
        : {
            id: "gateway",
            status: "ok",
            detail: `the running gateway (FreeClaw ${version ?? VERSION}) uses these call settings`,
          },
    );
  } catch (err) {
    gatewayUp = false;
    findings.push({
      id: "gateway",
      status: "warn",
      detail: `no running gateway answers (${failureCause(err).split("\n")[0]}); calls are answered only while it runs`,
      fix: RESTART,
    });
  }

  // The daemon answers getGroupCallAuth (stock signal-cli answers -32601).
  const own = account.config.cliPath?.trim();
  const ownCli = own && own !== "signal-cli" && !isCallKitPath(own) ? own : undefined;
  const external = account.config.autoStart === false;
  const unit = (stock: boolean) =>
    external && kit.ok ? signalUnitChange(kit.dir, { stock, env: deps.env }) : undefined;
  const move = (stock: boolean) =>
    !external
      ? stock && ownCli
        ? `openclaw config unset channels.signal.cliPath && ${CALL_NOTES_SETUP_COMMAND}`
        : RESTART
      : (unit(stock) ??
        `restart the external signal-cli daemon, with its own arguments, from ${kit.ok ? kit.paths.cliPath : "the call kit"}`);
  const rpc =
    deps.rpc ??
    (async (method: string, params: Record<string, unknown>, acct: ResolvedSignalAccount) =>
      await signalRpcRequest(method, params, { baseUrl: acct.baseUrl, timeoutMs: 5_000 }));
  let code: number | null = 0;
  let unreachable = "";
  try {
    await rpc(
      "getGroupCallAuth",
      {
        groupId: PROBE_GROUP_ID,
        ...(account.config.account ? { account: account.config.account } : {}),
      },
      account,
    );
  } catch (err) {
    // Any other RPC error means the method exists (the probe group does not).
    code = rpcErrorCode(err);
    unreachable = err instanceof Error ? err.message : String(err);
  }
  const running = account.socketPath ? runningDaemon(account.socketPath, deps) : {};
  const other =
    kit.ok && !ownCli
      ? [
          running.dir,
          running.tunnel &&
            isCallKitPath(running.tunnel) &&
            path.dirname(path.dirname(running.tunnel)),
        ].find((dir) => dir && realPath(dir) !== realPath(kit.dir))
      : undefined;
  if (code === METHOD_NOT_FOUND) {
    findings.push({
      id: "daemon",
      status: "fail",
      detail: `the running signal-cli${ownCli && !external ? ` (cliPath ${ownCli}, set by the operator)` : ""} answers getGroupCallAuth with -32601: it is a stock signal-cli, so messages work and calls are off`,
      fix: kit.ok ? move(true) : CALL_NOTES_SETUP_COMMAND,
    });
  } else if (other) {
    findings.push({
      id: "daemon",
      status: "fail",
      detail: `the running signal-cli still uses another call kit: ${other}`,
      fix: move(false),
    });
  } else if (code === null) {
    findings.push({
      id: "daemon",
      status: "warn",
      detail: `signal-cli daemon not reachable (${unreachable}); getGroupCallAuth not checked`,
      fix: external
        ? move(false)
        : gatewayUp
          ? "openclaw channels status --probe (the gateway starts the daemon; this shows why it did not)"
          : RESTART,
    });
  } else {
    const pending = unit(false);
    findings.push(
      pending
        ? {
            id: "daemon",
            status: "fail",
            detail: "the unit that runs signal-cli still names an old call kit",
            fix: pending,
          }
        : { id: "daemon", status: "ok", detail: "signal-cli answers getGroupCallAuth (the kit)" },
    );
  }
  return findings;
}

/** The accounts calls are for: those with calls on, else those that may still get them. */
function callAccounts(cfg: OpenClawConfig) {
  const accounts = listSignalAccountIds(cfg)
    .map((accountId) => resolveSignalAccount({ cfg, accountId }))
    .filter((account) => cfg.channels?.signal && account.configured && account.enabled);
  const on = accounts.filter((account) => account.config.callNotes?.enabled === true);
  const open = accounts.filter((account) => account.config.callNotes?.enabled !== false);
  return { accounts, wanted: on.length ? on : open };
}

export async function checkCallNotes(
  cfg: OpenClawConfig,
  deps: CallNotesCheckDeps = {},
): Promise<CallNotesCheckResult> {
  const { accounts, wanted } = callAccounts(cfg);
  if (accounts.length === 0) {
    return { applies: false, ok: true, findings: [] };
  }
  // An explicit enabled false is the operator's choice; nothing else to check.
  if (wanted.length === 0) {
    return {
      applies: true,
      ok: true,
      findings: [
        {
          id: "config",
          status: "skip",
          detail: "calls are switched off (channels.signal.callNotes.enabled is false)",
          fix: `to turn them on: openclaw config unset channels.signal.callNotes.enabled && ${CALL_NOTES_SETUP_COMMAND}`,
        },
      ],
    };
  }
  const findings: CallNotesFinding[] = [];

  // The pinned version is installed and every file matches its sha256.
  const kit = await (deps.findKit ?? findInstalledCallKit)({ env: deps.env });
  findings.push(
    kit.ok
      ? {
          id: "kit",
          status: "ok",
          detail: `Signal call kit ${kit.version} (sha256 ${(kit.bundleSha256 ?? "unknown").slice(0, 12)}) at ${kit.dir}`,
        }
      : {
          id: "kit",
          status: "fail",
          detail: `the Signal call kit ${SIGNAL_CALL_KIT_PIN.version} is not installed (${kit.reason}): messages work, calls are off`,
          fix: CALL_NOTES_SETUP_COMMAND,
        },
  );

  const missing = await missingCallPrograms(
    { localSpeech: needsLocalSynthesis(cfg), installer: false },
    deps,
  );
  if (missing) {
    findings.push({
      id: "programs",
      status: "fail",
      detail: `missing programs: ${missing.missing.join(", ")}`,
      fix: missing.install,
    });
  } else if ((await (deps.probe ?? probe)(["pactl", "info"], deps.env)).code !== 0) {
    findings.push({
      id: "audio",
      status: "fail",
      detail: "no PulseAudio/PipeWire server answers for this user",
      fix: "systemctl --user enable --now pipewire-pulse.socket (headless: loginctl enable-linger $USER)",
    });
  } else {
    findings.push({ id: "audio", status: "ok", detail: "audio server answers (pactl info)" });
  }

  for (const account of wanted) {
    const found = await checkAccount(cfg, account, kit, deps);
    findings.push(
      ...(wanted.length > 1
        ? found.map((f) => ({ ...f, detail: `${account.accountId}: ${f.detail}` }))
        : found),
    );
  }
  return { applies: true, ok: findings.every((f) => f.status !== "fail"), findings };
}

async function checkAccount(
  cfg: OpenClawConfig,
  account: ResolvedSignalAccount,
  kit: InstalledCallKit,
  deps: CallNotesCheckDeps,
): Promise<CallNotesFinding[]> {
  const findings: CallNotesFinding[] = [];
  const push = (f: CallNotesFinding) => findings.push(f);
  const notes = account.config.callNotes;
  if (account.transport?.kind === "http") {
    push({
      id: "config",
      status: "fail",
      detail: "calls need the socket transport; channels.signal uses HTTP",
      fix: SOCKET_TRANSPORT_FIX,
    });
  }

  // cliPath is the kit's signal-cli or the operator's own; the daemon check says what it can do.
  const cliPath = account.config.cliPath?.trim() || "signal-cli";
  if (kit.ok) {
    const pinned = realPath(cliPath) === realPath(kit.paths.cliPath);
    push(
      pinned || (cliPath !== "signal-cli" && !isCallKitPath(cliPath))
        ? {
            id: "cliPath",
            status: "ok",
            detail: pinned
              ? "cliPath is the kit's signal-cli"
              : `cliPath is the operator's own (${cliPath})`,
          }
        : {
            id: "cliPath",
            status: "fail",
            detail: `cliPath (${cliPath}) is not the pinned kit's signal-cli`,
            fix: CALL_NOTES_SETUP_COMMAND,
          },
    );
  }
  const bad = (["tunnelBin", "groupTunnelBin"] as const).flatMap((key) => {
    const bin = notes?.[key]?.trim();
    if (!bin) {
      return key === "tunnelBin" ? [`callNotes.${key} is unset`] : [];
    }
    if (!isExecutable(bin)) {
      return [`callNotes.${key} (${bin}) is missing or not executable`];
    }
    return kit.ok && isCallKitPath(bin) && realPath(bin) !== realPath(kit.paths[key])
      ? [`callNotes.${key} (${bin}) is from another call kit`]
      : [];
  });
  const on = notes?.enabled === true;
  push(
    on && bad.length === 0
      ? {
          id: "tunnels",
          status: "ok",
          detail: notes.groupTunnelBin
            ? "calls on: 1:1 and group call tunnels present"
            : "calls on for 1:1 calls only (no callNotes.groupTunnelBin)",
        }
      : {
          id: "tunnels",
          status: "fail",
          detail: on ? bad.join("; ") : "calls are not set up for this Signal channel",
          fix: CALL_NOTES_SETUP_COMMAND,
        },
  );

  const until = Date.now() + (deps.settleMs ?? 0);
  let running = await checkRunning(cfg, account, kit, deps);
  while (running.some((f) => f.status !== "ok") && Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    running = await checkRunning(cfg, account, kit, deps);
  }
  findings.push(...running);

  // The daemon's runtime dir (the socket's directory) is ours and 0700 (0710 with socketGroup).
  if (account.socketPath) {
    const dir = path.dirname(account.socketPath);
    const want = account.config.socketGroup?.trim() ? 0o710 : 0o700;
    const getuid = deps.getuid ?? process.getuid?.bind(process);
    let st: fs.Stats | null = null;
    try {
      st = fs.lstatSync(dir);
    } catch {
      // not created yet
    }
    if (!st) {
      push({
        id: "runtime-dir",
        status: "warn",
        detail: `${dir} does not exist yet (the gateway creates it when it starts the daemon)`,
        fix: RESTART,
      });
    } else if (
      !st.isDirectory() ||
      (st.mode & 0o7777) !== want ||
      (getuid !== undefined && st.uid !== getuid())
    ) {
      push({
        id: "runtime-dir",
        status: "fail",
        detail: `${dir} is mode ${(st.mode & 0o7777).toString(8).padStart(4, "0")}${getuid && st.uid !== getuid() ? `, owner uid ${st.uid}` : ""}; it must be ours and ${want.toString(8).padStart(4, "0")}`,
        fix: `chmod ${want.toString(8)} ${dir} && ${RESTART}`,
      });
    } else {
      push({
        id: "runtime-dir",
        status: "ok",
        detail: `${dir} is ${want.toString(8).padStart(4, "0")}`,
      });
    }
  }

  if (on) {
    const live = deps.live ?? (await import("./call-notes-live-check.js")).checkCallSpeechAndModel;
    findings.push(...(await live(cfg, account)));
  }
  return findings;
}

/** The one line a check ends with: calls work, or what to do next. */
export function callNotesVerdict(result: CallNotesCheckResult): { works: boolean; line: string } {
  if (!result.applies) {
    return {
      works: false,
      line: `Calls do not work yet: the Signal channel is not set up. Next: ${LINK}`,
    };
  }
  const problem =
    result.findings.find((f) => f.status === "fail") ??
    result.findings.find((f) => f.status !== "ok");
  if (!problem) {
    return {
      works: true,
      line: 'Calls work. Call this agent on Signal and say "interactive mode on".',
    };
  }
  const detail = problem.detail.replace(/\s*\n\s*/g, " | ");
  return problem.status === "skip"
    ? { works: false, line: `Nothing changed: ${detail}; ${problem.fix}` }
    : { works: false, line: `Calls do not work yet: ${detail}. Next: ${problem.fix}` };
}

export function formatCallNotesFindings(result: CallNotesCheckResult): string[] {
  return result.findings
    .filter((f) => f.status === "fail" || f.status === "warn")
    .map((f) => `- ${f.detail}${f.fix ? `\n  Fix: ${f.fix}` : ""}`);
}

/** `openclaw doctor`: one note with what is missing for call notes and how to fix it. */
export async function noteSignalCallNotesHealth(
  cfg: OpenClawConfig,
  deps: CallNotesCheckDeps = {},
): Promise<void> {
  const lines = formatCallNotesFindings(await checkCallNotes(cfg, deps));
  if (lines.length > 0) {
    note(lines.join("\n"), "Signal call notes");
  }
}
