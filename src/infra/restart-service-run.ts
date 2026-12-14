import { existsSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { setTimeout as sleep } from "node:timers/promises";
import { ensurePluginRegistryLoaded } from "../cli/plugin-registry.js";
import {
  resolveAgentIdFromSessionKey,
  resolveSessionFilePath,
  resolveSessionFilePathOptions,
} from "../config/sessions.js";
import { execFileUtf8 } from "../daemon/exec-file.js";
import { deliverRestartFailure } from "../gateway/server-restart-sentinel.js";
import { loadSessionEntry } from "../gateway/session-utils.js";
import { readRestartSentinel } from "./restart-sentinel.js";
import { clearServiceRestart, validateServiceUnit } from "./restart-service.js";

const HEALTH_WINDOW_MS = 180_000;

async function waitForTurn(sessionKey: string | undefined, pause: (ms: number) => Promise<void>) {
  if (!sessionKey) {
    return;
  }
  // Embedded turns hold the transcript lock through the model/tool loop.
  const { entry, storePath } = loadSessionEntry(sessionKey);
  if (!entry?.sessionId) {
    return;
  }
  const options = resolveSessionFilePathOptions({
    storePath,
    agentId: resolveAgentIdFromSessionKey(sessionKey),
  });
  const lock = `${resolveSessionFilePath(entry.sessionId, entry, options)}.lock`;
  const deadline = Date.now() + 90_000;
  if (existsSync(lock)) {
    while (existsSync(lock) && Date.now() < deadline) {
      await pause(500);
    }
    await pause(1000); // Allow the final channel reply to flush after lock release.
  }
}

function probeHealth(port: number, tls: boolean, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    // No credentials, redirects or remote hosts; local gateways can use a self-signed certificate.
    const req = (tls ? https : http).request(
      {
        host: "127.0.0.1",
        port,
        path: "/healthz",
        method: "HEAD",
        rejectUnauthorized: false,
        signal: AbortSignal.timeout(timeoutMs),
      },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      },
    );
    req.on("error", () => resolve(false));
    req.end();
  });
}

export async function runServiceRestartWorker(
  args: string[],
  deps: { sleep: (ms: number) => Promise<void>; probeHealth: typeof probeHealth } = {
    sleep,
    probeHealth,
  },
) {
  const [restartId, unit, delay, rawPort, scheme] = args;
  const port = Number(rawPort);
  const delayMs = Number(delay);
  if (
    !restartId ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    !Number.isInteger(delayMs) ||
    delayMs < 0 ||
    delayMs > 60000
  ) {
    throw new Error("Invalid service restart worker arguments");
  }
  validateServiceUnit(unit);
  const payload = (await readRestartSentinel())?.payload;
  if (payload?.restartId !== restartId) {
    return; // Already consumed or superseded before the worker started.
  }
  await deps.sleep(delayMs);
  await waitForTurn(payload.sessionKey, deps.sleep).catch(() => {}); // Best effort if the session store is unavailable.
  if ((await readRestartSentinel())?.payload.restartId !== restartId) {
    return;
  }
  let failure = "Gateway restart failed: the service did not become healthy within 3 minutes.";
  try {
    const reload = await execFileUtf8("systemctl", ["--user", "daemon-reload"], { timeout: 15000 });
    if (reload.code !== 0) {
      throw new Error("daemon-reload failed");
    }
    const deadline = Date.now() + HEALTH_WINDOW_MS;
    const restart = await execFileUtf8("systemctl", ["--user", "restart", "--", unit], {
      timeout: HEALTH_WINDOW_MS,
    });
    if (restart.code !== 0) {
      throw new Error("restart failed");
    }
    while (Date.now() < deadline) {
      if (
        await deps.probeHealth(
          port,
          scheme === "https",
          Math.max(1, Math.min(3000, deadline - Date.now())),
        )
      ) {
        return; // Only the new gateway sends the success note.
      }
      await deps.sleep(Math.max(0, Math.min(3000, deadline - Date.now())));
    }
  } catch {
    failure = "Gateway restart failed: systemd could not reload or restart the service.";
  }
  await clearServiceRestart(restartId);
  ensurePluginRegistryLoaded();
  await deliverRestartFailure(payload, `${failure}\nRequested note: ${payload.message}`);
}
