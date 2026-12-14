import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createGatewayTool } from "../agents/tools/gateway-tool.js";
import { runDaemonRestart } from "../cli/daemon-cli/lifecycle.js";
import { execFileUtf8 } from "../daemon/exec-file.js";
import { deliverRestartFailure } from "../gateway/server-restart-sentinel.js";
import { signalVerifiedGatewayPidSync } from "./gateway-processes.js";
import { readRestartSentinel, writeRestartSentinel } from "./restart-sentinel.js";
import { runServiceRestartWorker } from "./restart-service-run.js";
import { scheduleServiceRestart } from "./restart-service.js";

vi.mock("./gateway-processes.js", () => ({
  findVerifiedGatewayListenerPidsOnPortSync: () => [4200],
  signalVerifiedGatewayPidSync: vi.fn(),
}));
vi.mock("../gateway/probe.js", () => ({
  probeGateway: async () => ({ ok: true, configSnapshot: {} }),
}));
vi.mock("../daemon/service.js", () => ({
  resolveGatewayService: () => ({ readCommand: async () => null }),
}));
vi.mock("../daemon/exec-file.js", () => ({ execFileUtf8: vi.fn() }));
vi.mock("../cli/plugin-registry.js", () => ({ ensurePluginRegistryLoaded: vi.fn() }));
vi.mock("../gateway/server-restart-sentinel.js", () => ({ deliverRestartFailure: vi.fn() }));
const loadSession = vi.hoisted(() => vi.fn());
vi.mock("../gateway/session-utils.js", () => ({ loadSessionEntry: loadSession }));

const execute = vi.mocked(execFileUtf8);
const ok = { code: 0, stdout: "loaded\n", stderr: "" };
const unavailable = { code: 1, stdout: "", stderr: "Failed to connect to bus" };
const sessionKey = "agent:ops:signal:group:abcdef";
const deliveryContext = { channel: "signal", to: "group:AbCdEf", accountId: "work" };
const options = {
  sessionKey,
  note: "Ready $HOME; 'abc'",
  port: 23456,
  tls: true,
  fallback: vi.fn(),
};
let stateDir: string;

beforeEach(async () => {
  vi.clearAllMocks();
  stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "restart-service-"));
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(stateDir, "openclaw.json"));
  vi.stubEnv("OPENCLAW_PROFILE", "test");
  vi.stubEnv("OPENCLAW_SYSTEMD_UNIT", "custom-gateway");
  vi.stubEnv("OPENCLAW_GATEWAY_PORT", "23456");
  execute.mockResolvedValue(ok);
  loadSession.mockReturnValue({});
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await fs.rm(stateDir, { recursive: true, force: true });
});

describe.runIf(process.platform === "linux")("service restart scheduling", () => {
  it("captures the calling agent's case-sensitive group before launching a transient unit", async () => {
    const dir = path.join(stateDir, "agents", "ops", "sessions");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, "sessions.json"),
      JSON.stringify({ [sessionKey]: { sessionId: "s1", updatedAt: 1, deliveryContext } }),
    );
    execute.mockResolvedValueOnce(ok).mockImplementationOnce(async () => {
      expect((await readRestartSentinel())?.payload).toMatchObject({
        sessionKey,
        deliveryContext,
        message: options.note,
        stats: { reason: "upgrade" },
      });
      return ok;
    });
    const result = await createGatewayTool({
      agentSessionKey: sessionKey,
      config: { gateway: { tls: { enabled: true } } },
    }).execute("test", {
      action: "restart",
      mode: "service",
      note: options.note,
      reason: "upgrade",
    });
    expect(result.details).toMatchObject({
      ok: true,
      mode: "service",
      unit: "custom-gateway.service",
    });
    const [command, args] = execute.mock.calls[1];
    expect(command).toBe("systemd-run");
    expect(args).toEqual(
      expect.arrayContaining([
        "--user",
        "--collect",
        process.execPath,
        `--setenv=OPENCLAW_STATE_DIR=${stateDir}`,
      ]),
    );
    expect(args.slice(-4)).toEqual(["custom-gateway.service", "8000", "23456", "https"]);
    expect(args.join(" ")).not.toMatch(/setsid|nohup|AbCdEf|Ready|upgrade/);
  });
  it("schedules the CLI note for the configured main session and converts seconds to milliseconds", async () => {
    await runDaemonRestart({ note: "Complete", delay: "1.25", json: true });
    expect(execute.mock.calls[1][1].slice(-3)).toEqual(["1250", "23456", "http"]);
    expect((await readRestartSentinel())?.payload).toMatchObject({
      message: "Complete",
      sessionKey: "agent:main:main",
    });
    expect(signalVerifiedGatewayPidSync).not.toHaveBeenCalled();
  });
  it("selects the profile unit and cleans up a failed launch", async () => {
    vi.stubEnv("OPENCLAW_SYSTEMD_UNIT", undefined);
    execute.mockResolvedValueOnce(ok).mockResolvedValueOnce({ ...unavailable, stderr: "denied" });
    await expect(scheduleServiceRestart(options)).rejects.toThrow("denied");
    expect(execute.mock.calls[1][1]).toContain("openclaw-gateway-test.service");
    expect(await readRestartSentinel()).toBeNull();
    expect(options.fallback).not.toHaveBeenCalled();
  });
  it("rejects service argument injection and invalid delays", async () => {
    await expect(scheduleServiceRestart({ ...options, delayMs: -1 })).rejects.toThrow("delay");
    vi.stubEnv("OPENCLAW_SYSTEMD_UNIT", "--all");
    await expect(scheduleServiceRestart(options)).rejects.toThrow("service name");
    expect(execute).not.toHaveBeenCalled();
  });
});

it("reports SIGUSR1 fallback and leaves the note for wake when there is no user bus", async () => {
  execute.mockResolvedValue(unavailable);
  const result = await scheduleServiceRestart({ ...options, delayMs: 250 });
  expect(options.fallback).toHaveBeenCalledWith(250);
  expect(result).toMatchObject({ mode: "in-process", message: expect.stringContaining("SIGUSR1") });
  expect((await readRestartSentinel())?.payload.message).toBe(options.note);
  expect(execute.mock.calls.some(([cmd]) => cmd === "systemd-run")).toBe(false);
});

it("signals the verified listener rather than the CLI itself on fallback", async () => {
  execute.mockResolvedValue(unavailable);
  await runDaemonRestart({ note: "Complete", session: sessionKey, delay: "0", json: true });
  expect(signalVerifiedGatewayPidSync).toHaveBeenCalledExactlyOnceWith(4200, "SIGUSR1");
  expect((await readRestartSentinel())?.payload).toMatchObject({ message: "Complete", sessionKey });
});

const args = ["job", "custom-gateway.service", "8000", "23456", "https"];
const payload = {
  kind: "restart",
  status: "ok",
  ts: 1,
  restartId: "job",
  sessionKey,
  deliveryContext,
  message: "Ready",
} as const;
describe("transient restart worker", () => {
  beforeEach(async () => {
    await writeRestartSentinel(payload);
  });
  it("reloads before restart, then leaves success delivery to startup", async () => {
    const deps = { sleep: vi.fn(async (_ms: number) => {}), probeHealth: vi.fn(async () => true) };
    await runServiceRestartWorker(args, deps);
    expect(deps.sleep).toHaveBeenCalledWith(8000);
    expect(execute.mock.calls.map(([cmd, argv]) => [cmd, ...argv])).toEqual([
      ["systemctl", "--user", "daemon-reload"],
      ["systemctl", "--user", "restart", "--", args[1]],
    ]);
    expect(deps.probeHealth).toHaveBeenCalledWith(23456, true, 3000);
    expect(deliverRestartFailure).not.toHaveBeenCalled();
    expect((await readRestartSentinel())?.payload).toEqual(payload);
  });
  it("waits for the calling transcript lock before restarting", async () => {
    loadSession.mockReturnValue({
      entry: { sessionId: "run" },
      storePath: path.join(stateDir, "sessions.json"),
    });
    const lock = path.join(stateDir, "run.jsonl.lock");
    await fs.writeFile(lock, "held");
    const sleep = vi.fn(async (ms: number) => {
      if (ms === 500) {
        expect(execute).not.toHaveBeenCalled();
        await fs.unlink(lock);
      }
    });
    await runServiceRestartWorker(args, { sleep, probeHealth: async () => true });
    expect(sleep.mock.calls.flat()).toEqual([8000, 500, 1000]);
    expect(execute).toHaveBeenCalledTimes(2);
  });
  it("reports a failed restart command without mistaking the previous gateway for a healthy replacement", async () => {
    execute.mockResolvedValueOnce(ok).mockResolvedValueOnce(unavailable);
    const probeHealth = vi.fn(async () => true);
    await runServiceRestartWorker(args, { sleep: async () => {}, probeHealth });
    expect(probeHealth).not.toHaveBeenCalled();
    expect(deliverRestartFailure).toHaveBeenCalledExactlyOnceWith(
      payload,
      expect.stringContaining("systemd"),
    );
  });
  it("sends one direct failure after three minutes, suppressing stale success", async () => {
    let now = 0;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const deps = {
      sleep: async (ms: number) => {
        now += ms;
      },
      probeHealth: vi.fn(async () => false),
    };
    await runServiceRestartWorker(args, deps);
    expect(now).toBe(188000);
    expect(deliverRestartFailure).toHaveBeenCalledExactlyOnceWith(
      payload,
      expect.stringMatching(/3 minutes[\s\S]*Ready/),
    );
    expect(await readRestartSentinel()).toBeNull();
  });
  it("does not restart if the request was superseded", async () => {
    await runServiceRestartWorker(["other", ...args.slice(1)]);
    expect(execute).not.toHaveBeenCalled();
    expect((await readRestartSentinel())?.payload).toEqual(payload);
  });
});
