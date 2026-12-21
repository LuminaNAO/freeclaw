import type { Command } from "commander";
import { readConfigFileSnapshot, writeConfigFile } from "../config/config.js";
import { defaultRuntime } from "../runtime.js";
import {
  applyCallNotesDefault,
  CALL_KIT_SHARED_ROOT,
  callKitUserRoot,
  findInstalledCallKit,
  installCallKit,
  planCallNotesDefault,
  pruneCallKits,
  SIGNAL_CALL_KIT_PIN,
  type CallNotesDefaultPlan,
} from "../signal/call-kit.js";
import { setupCallVoice } from "../signal/call-voice-defaults.js";
import { migrateCallVoice } from "../signal/call-voice-migration.js";
import { theme } from "../terminal/theme.js";
import { shortenHomePath } from "../utils.js";

export type CallNotesSetupResult = CallNotesDefaultPlan & {
  written: boolean;
  configPath: string;
  warning?: string;
  migrated: boolean;
};

/**
 * signal-call-notes §6.8.4: point channels.signal at the installed call kit and turn call notes on,
 * when Signal is set up. Never touches an explicit callNotes.enabled false. One validated write.
 */
export async function runCallNotesSetup(
  opts: { dryRun?: boolean; env?: NodeJS.ProcessEnv } = {},
): Promise<CallNotesSetupResult> {
  const snapshot = await readConfigFileSnapshot();
  if (!snapshot.valid) {
    throw new Error(
      `Config invalid at ${shortenHomePath(snapshot.path)}; fix it first (openclaw doctor).`,
    );
  }
  const cfg = snapshot.resolved;
  const plan = planCallNotesDefault(cfg, await findInstalledCallKit({ env: opts.env }));
  const planned = applyCallNotesDefault(cfg, plan);
  const next = migrateCallVoice(planned);
  const warning = opts.dryRun ? undefined : await setupCallVoice(next, opts.env);
  const written = !opts.dryRun && next !== cfg;
  if (written) {
    await writeConfigFile(next);
  }
  return { ...plan, migrated: next !== planned, warning, written, configPath: snapshot.path };
}

/** `openclaw signal call-notes …`; returns the group so the status check can join it. */
export function registerSignalCallNotesCli(signal: Command): Command {
  const callNotes = signal
    .command("call-notes")
    .description("Signal call notes: install the call kit, set up the default, check it");

  callNotes
    .command("install")
    .description(
      `Download, verify and unpack the pinned Signal call kit ${SIGNAL_CALL_KIT_PIN.version} (read-only; never builds)`,
    )
    .option("--shared", `Install once for every user into ${CALL_KIT_SHARED_ROOT} (as root)`, false)
    .option("--url <url>", "Bundle location instead of the pinned URL (same sha256 pin)")
    .option("--no-setup", "Do not write the call notes config afterwards")
    .action(async (opts: { shared?: boolean; url?: string; setup?: boolean }) => {
      const res = await installCallKit({
        shared: opts.shared,
        url: opts.url,
        log: (line) => defaultRuntime.log(theme.muted(`call kit: ${line}`)),
      });
      defaultRuntime.log(
        theme.success(
          res.status === "installed"
            ? `call kit ${res.version} installed: ${shortenHomePath(res.dir)}`
            : `call kit ${res.version} already installed: ${shortenHomePath(res.dir)}`,
        ),
      );
      if (opts.shared || opts.setup === false) {
        return;
      }
      const setup = await runCallNotesSetup();
      if (setup.warning) {
        defaultRuntime.error(setup.warning);
      }
      defaultRuntime.log(
        setup.written
          ? theme.success("call notes on; the gateway picks it up on its next channel restart")
          : theme.muted(`call notes: ${setup.skipped ?? "already set up"}`),
      );
    });

  callNotes
    .command("setup")
    .description("Set up call notes and speech dependencies, preserving active call transports")
    .option("--dry-run", "Show what would be written; write nothing", false)
    .option("--json", "Print JSON", false)
    .action(async (opts: { dryRun?: boolean; json?: boolean }) => {
      const res = await runCallNotesSetup({ dryRun: opts.dryRun });
      if (opts.json) {
        defaultRuntime.log(JSON.stringify(res, null, 2));
        return;
      }
      if (res.warning) {
        defaultRuntime.error(res.warning);
      }
      if (res.migrated) {
        defaultRuntime.log(
          `${res.written ? "Removed" : "Would remove"} obsolete call voice boolean`,
        );
      }
      if (res.skipped) {
        defaultRuntime.log(theme.muted(`call notes: not set up: ${res.skipped}`));
      }
      for (const s of res.sets) {
        defaultRuntime.log(
          `${res.written ? "set" : "would set"} ${s.path} = ${JSON.stringify(s.value)}`,
        );
      }
      if (res.written) {
        defaultRuntime.log(
          theme.success(
            `call notes config updated (${shortenHomePath(res.configPath)}); the gateway picks it up on its next channel restart`,
          ),
        );
      } else if (!res.skipped && !res.migrated && !res.warning && res.sets.length === 0) {
        defaultRuntime.log(theme.success("call notes: already set up"));
      }
    });

  callNotes
    .command("prune")
    .description(
      "Remove this user's call kit trees other than the pin once the config no longer uses them",
    )
    .action(async () => {
      const signal = (await readConfigFileSnapshot()).resolved.channels?.signal;
      const removed = await pruneCallKits({
        root: callKitUserRoot(),
        keepVersion: SIGNAL_CALL_KIT_PIN.version,
        inUse: [signal?.cliPath, signal?.callNotes?.tunnelBin, signal?.callNotes?.groupTunnelBin],
      });
      defaultRuntime.log(
        removed.length > 0
          ? removed.map((d) => `removed ${shortenHomePath(d)}`).join("\n")
          : theme.muted("call kit: nothing to prune"),
      );
    });

  return callNotes;
}
