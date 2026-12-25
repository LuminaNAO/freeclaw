import fs from "node:fs";
import path from "node:path";
import type { Command } from "commander";
import { readConfigFileSnapshot, writeConfigFile, type OpenClawConfig } from "../config/config.js";
import { withFileLock } from "../infra/file-lock.js";
import { routeLogsToStderr } from "../logging/console.js";
import { defaultRuntime } from "../runtime.js";
import { listSignalAccountIds, resolveSignalAccount } from "../signal/accounts.js";
import {
  applyCallNotesDefault,
  CALL_KIT_SHARED_ROOT,
  CALL_NOTES_SETUP_COMMAND,
  callKitPaths,
  callKitUserRoot,
  findCallKitBundle,
  findInstalledCallKit,
  installCallKit,
  noCallKitBundle,
  planCallNotesDefault,
  pruneCallKits,
  SIGNAL_CALL_KIT_PIN,
  type CallNotesDefaultPlan,
} from "../signal/call-kit.js";
import {
  callNotesVerdict,
  checkCallNotes,
  formatCallNotesFindings,
  LINK,
  readRunningGateway,
  SOCKET_TRANSPORT_FIX,
  type CallNotesFinding,
} from "../signal/call-notes-doctor.js";
import { CallSetupError, failureCause, missingCallPrograms } from "../signal/call-setup.js";
import { needsLocalSynthesis, setupCallVoice } from "../signal/call-voice-defaults.js";
import { signalRpcRequest } from "../signal/client.js";
import { resolveSignalCliConfigDir } from "../signal/link.js";
import { theme } from "../terminal/theme.js";
import { shortenHomePath } from "../utils.js";

export type CallNotesSetupResult = Pick<CallNotesDefaultPlan, "sets" | "kept"> & {
  /** The whole answer: calls were checked and work. */
  works: boolean;
  /** Calls are off by the operator's choice; nothing was done. */
  off?: boolean;
  /** The config was changed. */
  written: boolean;
  /** The step that failed, when one did. */
  step?: string;
  findings: CallNotesFinding[];
  /** One line: calls work, or what to do next. */
  line: string;
};

async function readConfig(): Promise<{ resolved: OpenClawConfig; config: OpenClawConfig }> {
  const snapshot = await readConfigFileSnapshot();
  if (!snapshot.valid) {
    throw new CallSetupError(
      "config",
      `${shortenHomePath(snapshot.path)} is not valid`,
      "openclaw doctor --fix",
    );
  }
  return snapshot;
}

/** The uuids of the linked accounts: signal-cli's own list, else asked from its daemon. */
async function accountUuids(cfg: OpenClawConfig, env: NodeJS.ProcessEnv) {
  const uuids = new Map<string, string>();
  try {
    const file = path.join(resolveSignalCliConfigDir(env), "data", "accounts.json");
    const list = JSON.parse(fs.readFileSync(file, "utf8")) as {
      accounts?: Array<{ number?: string; uuid?: string }>;
    };
    for (const { number, uuid } of list.accounts ?? []) {
      if (number && uuid) {
        uuids.set(number, uuid.toLowerCase());
      }
    }
  } catch {
    // another place, or not linked yet
  }
  for (const accountId of listSignalAccountIds(cfg)) {
    const { config, baseUrl } = resolveSignalAccount({ cfg, accountId });
    if (config.account && !config.accountUuid && !uuids.has(config.account)) {
      const status = await signalRpcRequest<Array<{ uuid?: string }>>(
        "getUserStatus",
        { account: config.account, recipient: [config.account] },
        { baseUrl, timeoutMs: 10_000 },
      ).catch(() => []);
      if (Array.isArray(status) && status[0]?.uuid) {
        uuids.set(config.account, status[0].uuid.toLowerCase());
      }
    }
  }
  return (account: string | undefined) =>
    account ? uuids.get(account) : uuids.size === 1 ? [...uuids.values()][0] : undefined;
}

/**
 * The whole setup of interactive calls: programs, call kit, speech, config, running gateway, check.
 * Every step leaves alone what is already right, so a second run continues where one failed.
 */
export async function runCallNotesSetup(
  opts: {
    url?: string;
    dryRun?: boolean;
    env?: NodeJS.ProcessEnv;
    log?: (line: string) => void;
  } = {},
): Promise<CallNotesSetupResult> {
  const env = opts.env ?? process.env;
  const log = opts.log ?? (() => {});
  const result: CallNotesSetupResult = {
    works: false,
    written: false,
    sets: [],
    kept: [],
    findings: [],
    line: "",
  };
  try {
    const { resolved } = await readConfig();
    const uuidOf = await accountUuids(resolved, env);
    const found = await findInstalledCallKit({ env });
    const dir = path.join(callKitUserRoot(env), SIGNAL_CALL_KIT_PIN.version);
    const { version } = SIGNAL_CALL_KIT_PIN;
    const plan = planCallNotesDefault(
      resolved,
      found.ok
        ? found
        : { ok: true, dir, version, bundleSha256: null, shared: false, paths: callKitPaths(dir) },
      uuidOf,
    );
    if (plan.off) {
      result.off = true;
      result.findings = (await checkCallNotes(resolved, { env })).findings;
      result.line = callNotesVerdict({ applies: true, ok: true, findings: result.findings }).line;
      return result;
    }
    if (plan.skipped) {
      throw new CallSetupError(
        "config",
        plan.skipped,
        plan.skipped.includes("transport") ? SOCKET_TRANSPORT_FIX : LINK,
      );
    }
    result.sets = plan.sets;
    result.kept = plan.kept;

    // Everything that is missing, before anything is installed.
    const missing = await missingCallPrograms(
      {
        localSpeech: needsLocalSynthesis(applyCallNotesDefault(resolved, plan)),
        installer: true,
      },
      { env },
    );
    const noBundle = !found.ok && !findCallKitBundle({ url: opts.url, env });
    if (missing || noBundle) {
      const again = `${CALL_NOTES_SETUP_COMMAND}${noBundle ? " --url <file or URL>" : ""}`;
      throw new CallSetupError(
        missing ? "programs" : "call kit",
        [
          ...(missing ? [`missing programs: ${missing.missing.join(", ")}`] : []),
          ...(noBundle ? [noCallKitBundle()] : []),
        ].join("\n"),
        missing ? `${missing.install} && ${again}` : again,
      );
    }
    if (opts.dryRun) {
      result.line = `Nothing changed (dry run). Next: ${CALL_NOTES_SETUP_COMMAND}`;
      return result;
    }

    const lock = path.join(callKitUserRoot(env), "setup");
    const wait = { retries: 3600, factor: 1, minTimeout: 1000, maxTimeout: 1000 };
    if (fs.existsSync(`${lock}.lock`)) {
      log("another setup is running; waiting for it");
    }
    return await withFileLock(lock, { retries: wait, stale: 3 * 3600_000 }, async () => {
      const kit = found.ok ? found : await installKit(opts.url, env, log);
      await setupCallVoice(applyCallNotesDefault(resolved, plan), env, log);

      // Installing takes minutes: plan again on the config as it is now.
      const latest = (await readConfig()).resolved;
      const final = planCallNotesDefault(latest, kit, uuidOf);
      result.sets = final.sets;
      result.kept = final.kept;
      const gatewayUp = await readRunningGateway(latest).then(
        () => true,
        () => false,
      );
      if (final.sets.length > 0) {
        await writeConfigFile(applyCallNotesDefault(latest, final));
        result.written = true;
      }
      // Now that a signal-cli is in place, linking works if it was never done.
      const unlinked = listSignalAccountIds(latest)
        .map((accountId) =>
          resolveSignalAccount({ cfg: applyCallNotesDefault(latest, final), accountId }),
        )
        .find((a) => a.enabled && a.config.callNotes?.enabled && !a.config.accountUuid);
      if (unlinked) {
        throw new CallSetupError(
          "Signal account",
          `signal-cli knows no linked account for ${unlinked.accountId}, so its uuid (accountUuid) cannot be read`,
          LINK,
        );
      }
      log("checking: gateway, signal-cli, speech, interactive worker, model");
      const { config } = await readConfig();
      const reloads = config.gateway?.reload?.mode !== "off";
      const check = await checkCallNotes(config, {
        env,
        settleMs: gatewayUp && reloads ? (result.written ? 90_000 : 15_000) : 0,
      });
      const verdict = callNotesVerdict(check);
      return { ...result, ...verdict, findings: check.findings };
    });
  } catch (err) {
    const { step, next } =
      err instanceof CallSetupError
        ? err
        : { step: "setup", next: `fix the cause, then ${CALL_NOTES_SETUP_COMMAND}` };
    const cause = failureCause(err).replaceAll("\n", " | ");
    return { ...result, step, line: `Setup stopped at ${step}: ${cause}. Next: ${next}` };
  }
}

async function installKit(
  url: string | undefined,
  env: NodeJS.ProcessEnv,
  log: (line: string) => void,
) {
  try {
    await installCallKit({ url, env, log: (line) => log(`call kit: ${line}`) });
  } catch (err) {
    throw new CallSetupError(
      "call kit",
      failureCause(err),
      `get the pinned bundle ${SIGNAL_CALL_KIT_PIN.version}, then ${CALL_NOTES_SETUP_COMMAND} --url <file or URL>`,
    );
  }
  const kit = await findInstalledCallKit({ env });
  if (!kit.ok) {
    throw new CallSetupError("call kit", kit.reason, CALL_NOTES_SETUP_COMMAND);
  }
  return kit;
}

async function setupAction(opts: { url?: string; dryRun?: boolean; json?: boolean }) {
  if (opts.json) {
    routeLogsToStderr();
  }
  const res = await runCallNotesSetup({
    ...opts,
    log: (line) => (opts.json ? defaultRuntime.error : defaultRuntime.log)(theme.muted(line)),
  });
  if (opts.json) {
    // Logs go to stderr now, defaultRuntime's too: this is the only line of stdout.
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else {
    for (const { path: at, value } of res.sets) {
      defaultRuntime.log(`${res.written ? "set" : "to set"} ${at} = ${JSON.stringify(value)}`);
    }
    for (const { path: at, value } of res.kept) {
      defaultRuntime.log(`left as is: ${at} = ${value} (set by the operator, not a call kit)`);
    }
    for (const line of res.off ? [] : formatCallNotesFindings(res)) {
      defaultRuntime.log(line);
    }
    defaultRuntime.log(res.works ? theme.success(res.line) : res.line);
  }
  // The model run of the check may leave handles open.
  defaultRuntime.exit(res.works || res.off || opts.dryRun ? 0 : 1);
}

/** `openclaw signal call-notes …`; returns the group so the status check can join it. */
export function registerSignalCallNotesCli(signal: Command): Command {
  const callNotes = signal
    .command("call-notes")
    .description("Signal voice calls and interactive mode: set up, check, remove old call kits");

  callNotes
    .command("setup")
    .description(
      "Set up interactive voice calls: installs what is needed, writes the config and checks that calls work",
    )
    .option("--url <url>", "Where the call kit bundle is (file or URL), when setup asks for it")
    .option("--dry-run", "Show what is missing and what would be set; change nothing", false)
    .option("--json", "Print JSON", false)
    .action(setupAction);

  callNotes
    .command("install")
    .description(
      `Only install the call kit ${SIGNAL_CALL_KIT_PIN.version}, for a host shared by several agents`,
    )
    .option("--shared", `Install once for every user into ${CALL_KIT_SHARED_ROOT} (as root)`, false)
    .option("--url <url>", "Where the call kit bundle is (file or URL)")
    .option("--no-setup", "For one user: install the kit and stop, without the rest of the setup")
    .action(async (opts: { shared?: boolean; url?: string; setup?: boolean }) => {
      if (!opts.shared && opts.setup !== false) {
        await setupAction({ url: opts.url });
        return;
      }
      const res = await installCallKit({
        shared: opts.shared,
        url: opts.url,
        log: (line) => defaultRuntime.log(theme.muted(`call kit: ${line}`)),
      });
      defaultRuntime.log(
        theme.success(
          `call kit ${res.version} ${res.status === "installed" ? "installed" : "already installed"}: ${shortenHomePath(res.dir)}`,
        ),
      );
    });

  callNotes
    .command("prune")
    .description(
      "Remove this user's call kit trees other than the pin once the config no longer uses them",
    )
    .action(async () => {
      const signalConfig = (await readConfigFileSnapshot()).resolved.channels?.signal;
      const removed = await pruneCallKits({
        root: callKitUserRoot(),
        keepVersion: SIGNAL_CALL_KIT_PIN.version,
        inUse: [signalConfig, ...Object.values(signalConfig?.accounts ?? {})].flatMap((section) => [
          section?.cliPath,
          section?.callNotes?.tunnelBin,
          section?.callNotes?.groupTunnelBin,
        ]),
      });
      defaultRuntime.log(
        removed.length > 0
          ? removed.map((d) => `removed ${shortenHomePath(d)}`).join("\n")
          : theme.muted("call kit: nothing to prune"),
      );
    });

  return callNotes;
}
