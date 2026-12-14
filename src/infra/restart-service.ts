import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { resolveConfigPath, resolveStateDir } from "../config/paths.js";
import { extractDeliveryInfo, resolveMainSessionKeyFromConfig } from "../config/sessions.js";
import { execFileUtf8 } from "../daemon/exec-file.js";
import { resolveSystemdServiceName } from "../daemon/systemd.js";
import { resolveOpenClawPackageRootSync } from "./openclaw-root.js";
import {
  consumeRestartSentinel,
  formatDoctorNonInteractiveHint,
  type RestartSentinelPayload,
  writeRestartSentinel,
} from "./restart-sentinel.js";

export async function clearServiceRestart(restartId: string) {
  await consumeRestartSentinel(process.env, restartId);
}

export function validateServiceUnit(unit: string) {
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.@:-]*\.service$/.test(unit)) {
    throw new Error("Invalid gateway systemd service name");
  }
}

function workerCommand() {
  const root = resolveOpenClawPackageRootSync({ moduleUrl: import.meta.url });
  if (!root) {
    throw new Error("Cannot locate gateway restart worker");
  }
  const worker = path.join(root, "dist", "restart-service-worker.js");
  if (existsSync(worker)) {
    return [process.execPath, worker];
  }
  // Support running the CLI from a source checkout before the first build.
  const source = path.join(root, "src", "infra", "restart-service-worker.ts");
  if (!existsSync(source)) {
    throw new Error("Gateway restart worker missing; rebuild OpenClaw");
  }
  return [process.execPath, "--import", import.meta.resolve("tsx"), source];
}

export async function scheduleServiceRestart(params: {
  sessionKey?: string;
  delayMs?: number;
  note?: string;
  reason?: string;
  port: number;
  tls: boolean;
  fallback: (delayMs: number) => Promise<void> | void;
}) {
  const delayMs = params.delayMs ?? 8000;
  if (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > 60_000) {
    throw new Error("Restart delay must be between 0 and 60 seconds");
  }
  if (!Number.isInteger(params.port) || params.port < 1 || params.port > 65535) {
    throw new Error("Invalid gateway port");
  }
  const env = process.env;
  const unit = `${resolveSystemdServiceName(env)}.service`;
  validateServiceUnit(unit);
  const sessionKey = params.sessionKey?.trim() || resolveMainSessionKeyFromConfig();
  const reason = params.reason?.trim().slice(0, 200) || undefined;
  const restartId = randomUUID();
  const payload: RestartSentinelPayload = {
    kind: "restart",
    status: "ok",
    ts: Date.now(),
    restartId,
    sessionKey,
    ...extractDeliveryInfo(sessionKey),
    message: params.note?.trim() || reason || "Gateway restarted.",
    doctorHint: formatDoctorNonInteractiveHint(),
    stats: { mode: "gateway.restart.service", reason },
  };
  // Probe the direct user bus (not the system manager or a machine scope).
  const available =
    process.platform === "linux" &&
    (await execFileUtf8(
      "systemctl",
      ["--user", "show", "--property=LoadState", "--value", "--", unit],
      { timeout: 5000 },
    ).then(({ code, stdout }) => code === 0 && stdout.trim() === "loaded"));
  try {
    if (available) {
      await writeRestartSentinel(payload);
      // A detached child still belongs to the old gateway's cgroup. Only the
      // user manager starts this process, with no shell or chat text in argv.
      const args = [
        "--user",
        "--collect",
        "--quiet",
        "--service-type=exec",
        `--unit=openclaw-restart-${restartId}`,
        `--setenv=OPENCLAW_STATE_DIR=${resolveStateDir()}`,
        `--setenv=OPENCLAW_CONFIG_PATH=${resolveConfigPath()}`,
        ...(env.OPENCLAW_PROFILE ? [`--setenv=OPENCLAW_PROFILE=${env.OPENCLAW_PROFILE}`] : []),
        "--",
        ...workerCommand(),
        restartId,
        unit,
        String(delayMs),
        String(params.port),
        params.tls ? "https" : "http",
      ];
      const launched = await execFileUtf8("systemd-run", args, { timeout: 10000 });
      if (launched.code === 0) {
        return {
          ok: true,
          mode: "service",
          unit,
          delayMs,
          message: `Scheduled restart of ${unit} in a transient user unit.`,
        };
      }
      if (!/failed to connect to (?:user )?bus|systemd-run ENOENT/i.test(launched.stderr)) {
        throw new Error(`Could not schedule gateway restart: ${launched.stderr.trim()}`);
      }
    }
    await writeRestartSentinel({ ...payload, stats: { mode: "gateway.restart", reason } });
    await params.fallback(delayMs);
    return {
      ok: true,
      mode: "in-process",
      signal: "SIGUSR1",
      delayMs,
      message:
        "systemd user bus or gateway unit unavailable; using in-process SIGUSR1 restart instead. Service changes will not apply.",
    };
  } catch (error) {
    await clearServiceRestart(restartId);
    throw error;
  }
}
