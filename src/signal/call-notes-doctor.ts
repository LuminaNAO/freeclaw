import fs from "node:fs";
import path from "node:path";
import type { OpenClawConfig } from "../config/config.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { note } from "../terminal/note.js";
import { resolveSignalAccount, type ResolvedSignalAccount } from "./accounts.js";
import {
  CALL_KIT_INSTALL_COMMAND,
  CALL_NOTES_SETUP_COMMAND,
  findInstalledCallKit,
  SIGNAL_CALL_KIT_PIN,
} from "./call-kit.js";
import { callVoiceDefaults } from "./call-voice-defaults.js";
import { signalRpcRequest } from "./client.js";

/**
 * signal-call-notes §6.8.5: the call notes check behind `openclaw doctor`. Kit version and sha256,
 * cliPath is the kit, the daemon answers getGroupCallAuth, the runtime dir is 0700, the audio server
 * and recorder answer, a transcriber is configured. Each finding that is not ok carries its fix.
 */
export type CallNotesCheckId =
  | "config"
  | "kit"
  | "cliPath"
  | "tunnels"
  | "daemon"
  | "runtime-dir"
  | "audio"
  | "transcriber";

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

export type CallNotesCheckDeps = {
  rpc?: (
    method: string,
    params: Record<string, unknown>,
    account: ResolvedSignalAccount,
  ) => Promise<unknown>;
  /** Exit code of a short command (pactl info), or null when it cannot run. */
  runQuiet?: (argv: string[]) => Promise<number | null>;
  which?: (name: string) => string | null;
  findKit?: typeof findInstalledCallKit;
  getuid?: () => number;
};

/** A group id no account is in: the kit answers "Group not found" (-1), stock answers -32601. */
const PROBE_GROUP_ID = Buffer.alloc(32).toString("base64");
export const METHOD_NOT_FOUND = -32601;

const INSTALL_FIX = `${CALL_KIT_INSTALL_COMMAND} && ${CALL_NOTES_SETUP_COMMAND}, then restart the gateway`;

function whichOnPath(name: string, env: NodeJS.ProcessEnv = process.env): string | null {
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!dir) {
      continue;
    }
    const file = path.join(dir, name);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) {
        return file;
      }
    } catch {
      // next
    }
  }
  return null;
}

async function runQuietDefault(argv: string[]): Promise<number | null> {
  try {
    const res = await runCommandWithTimeout(argv, { timeoutMs: 5_000 });
    return res.code ?? null;
  } catch {
    return null;
  }
}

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

function samePath(a: string | undefined, b: string): boolean {
  if (!a) {
    return false;
  }
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return path.resolve(a) === path.resolve(b);
  }
}

function isTranscriberConfigured(cfg: OpenClawConfig): boolean {
  const audio = cfg.tools?.media?.audio;
  return Boolean(audio && audio.enabled !== false && (audio.models?.length ?? 0) > 0);
}

export async function checkCallNotes(
  cfg: OpenClawConfig,
  deps: CallNotesCheckDeps = {},
): Promise<CallNotesCheckResult> {
  const which = deps.which ?? ((name: string) => whichOnPath(name));
  const runQuiet = deps.runQuiet ?? runQuietDefault;
  const account = resolveSignalAccount({ cfg });
  if (!cfg.channels?.signal || !account.configured || !account.enabled) {
    return { applies: false, ok: true, findings: [] };
  }
  const findings: CallNotesFinding[] = [];
  const push = (f: CallNotesFinding) => findings.push(f);
  const notes = account.config.callNotes;

  // 1. config: an explicit enabled false is the operator's choice; nothing else to check.
  if (notes?.enabled === false) {
    push({
      id: "config",
      status: "skip",
      detail: "call notes are off (channels.signal.callNotes.enabled is false)",
      fix: `to turn them on: openclaw config set channels.signal.callNotes.enabled true --strict-json, then: ${CALL_NOTES_SETUP_COMMAND}`,
    });
    return { applies: true, ok: true, findings };
  }
  if (account.transport?.kind === "http") {
    push({
      id: "config",
      status: "fail",
      detail: "call notes need the socket transport; channels.signal uses HTTP",
      fix: "openclaw config set channels.signal.transport '\"socket\"' --strict-json (and drop httpUrl/httpPort), then restart the gateway",
    });
  }

  // 2. kit: the pinned version is installed and every file matches its sha256.
  const kit = await (deps.findKit ?? findInstalledCallKit)();
  const version = SIGNAL_CALL_KIT_PIN.version;
  push(
    kit.ok
      ? {
          id: "kit",
          status: "ok",
          detail: `Signal call kit ${kit.version} (sha256 ${(kit.bundleSha256 ?? "unknown").slice(0, 12)}) at ${kit.dir}`,
        }
      : {
          id: "kit",
          status: "fail",
          detail: `the Signal call kit ${version} is not installed (${kit.reason}): messages work, calls are off`,
          fix: INSTALL_FIX,
        },
  );

  // 3. cliPath is the kit's signal-cli; the tunnels are configured and present.
  const cliPath = account.config.cliPath?.trim();
  if (kit.ok) {
    push(
      samePath(cliPath, kit.paths.cliPath)
        ? { id: "cliPath", status: "ok", detail: "cliPath is the kit's signal-cli" }
        : {
            id: "cliPath",
            status: "fail",
            detail: `cliPath (${cliPath || "signal-cli on PATH"}) is not the kit's signal-cli: group calls cannot be joined`,
            fix: `${CALL_NOTES_SETUP_COMMAND}, then restart the gateway`,
          },
    );
  }
  const missing = (["tunnelBin", "groupTunnelBin"] as const).filter(
    (key) => !isExecutable(notes?.[key]?.trim()),
  );
  push(
    notes?.enabled === true && missing.length === 0
      ? { id: "tunnels", status: "ok", detail: "call notes on: 1:1 and group call tunnels present" }
      : {
          id: "tunnels",
          status: "fail",
          detail:
            notes?.enabled !== true
              ? "call notes are not on for this Signal channel (on by default when the kit is installed)"
              : missing
                  .map(
                    (key) =>
                      `callNotes.${key} (${notes?.[key] || "unset"}) is missing or not executable`,
                  )
                  .join("; "),
          fix: kit.ok ? CALL_NOTES_SETUP_COMMAND : INSTALL_FIX,
        },
  );

  // 4. the daemon answers getGroupCallAuth (stock signal-cli answers -32601).
  const rpc =
    deps.rpc ??
    (async (method: string, params: Record<string, unknown>, acct: ResolvedSignalAccount) =>
      await signalRpcRequest(method, params, { baseUrl: acct.baseUrl, timeoutMs: 5_000 }));
  const autoStart = account.config.autoStart !== false;
  const externalFix =
    "start the external signal-cli daemon from the kit's bin/signal-cli (docs/channels/signal.md)";
  try {
    await rpc(
      "getGroupCallAuth",
      {
        groupId: PROBE_GROUP_ID,
        ...(account.config.account ? { account: account.config.account } : {}),
      },
      account,
    );
    push({ id: "daemon", status: "ok", detail: "signal-cli answers getGroupCallAuth (the kit)" });
  } catch (err) {
    const code = rpcErrorCode(err);
    if (code === METHOD_NOT_FOUND) {
      push({
        id: "daemon",
        status: "fail",
        detail:
          "the running signal-cli answers getGroupCallAuth with -32601: it is a stock signal-cli, so messages work and calls are off",
        fix: autoStart ? INSTALL_FIX : `${CALL_KIT_INSTALL_COMMAND}, then ${externalFix}`,
      });
    } else if (code !== null) {
      // Any other RPC error means the method exists (the probe group does not).
      push({ id: "daemon", status: "ok", detail: "signal-cli answers getGroupCallAuth (the kit)" });
    } else {
      push({
        id: "daemon",
        status: "warn",
        detail: `signal-cli daemon not reachable (${err instanceof Error ? err.message : String(err)}); getGroupCallAuth not checked`,
        fix: autoStart
          ? "start the gateway (it starts the daemon), then rerun: openclaw doctor"
          : externalFix,
      });
    }
  }

  // 5. the daemon's runtime dir (the socket's directory) is ours and 0700 (0710 with socketGroup).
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
        fix: `chmod ${want.toString(8)} ${dir} (owned by this user), then restart the gateway`,
      });
    } else {
      push({
        id: "runtime-dir",
        status: "ok",
        detail: `${dir} is ${want.toString(8).padStart(4, "0")}`,
      });
    }
  }

  // 6. audio server and recorder
  if (!which("pactl") || !which("parec") || !which("ffmpeg")) {
    push({
      id: "audio",
      status: "fail",
      detail: "pactl/parec/ffmpeg not found (the tunnels' audio devices and the recorder)",
      fix: "install ffmpeg and the PulseAudio tools for PipeWire (pipewire-pulse, libpulse)",
    });
  } else if ((await runQuiet(["pactl", "info"])) !== 0) {
    push({
      id: "audio",
      status: "fail",
      detail: "no PulseAudio/PipeWire server answers for this user",
      fix: "systemctl --user enable --now pipewire-pulse.socket (headless: loginctl enable-linger $USER)",
    });
  } else {
    push({ id: "audio", status: "ok", detail: "audio server answers (pactl info)" });
  }

  // 7. transcriber
  const installed = callVoiceDefaults(cfg, notes ?? {}).transcription;
  const transcriber = notes?.speechPortal
    ? cfg.models?.providers?.[notes.speechPortal]?.apiKey && "Signal speech portal"
    : (isTranscriberConfigured(installed) &&
        (installed === cfg ? "tools.media.audio" : "installed Whisper")) ||
      ["whisper-cli", "whisper", "sherpa-onnx-offline"].find((b) => which(b));
  push(
    transcriber
      ? { id: "transcriber", status: "ok", detail: `transcriber: ${transcriber}` }
      : {
          id: "transcriber",
          status: "fail",
          detail: notes?.speechPortal
            ? "missing Signal speech provider or key"
            : "no transcriber (whisper, whisper-cli, sherpa-onnx or tools.media.audio models)",
          fix: notes?.speechPortal
            ? "check callNotes.speechPortal and models.providers credentials"
            : "run openclaw signal call-notes setup or configure tools.media.audio models",
        },
  );

  return { applies: true, ok: findings.every((f) => f.status !== "fail"), findings };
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
