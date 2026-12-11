import fs from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initSessionState } from "../auto-reply/reply/session.js";
import type { MsgContext } from "../auto-reply/templating.js";
import type { OpenClawConfig } from "../config/config.js";
import { loadSessionStore, resolveMainSessionKey } from "../config/sessions.js";
import { runHeartbeatOnce } from "./heartbeat-runner.js";
import { withTempTelegramHeartbeatSandbox } from "./heartbeat-runner.test-utils.js";
import { enqueueSystemEvent, resetSystemEventsForTest } from "./system-events.js";

// Avoid pulling optional runtime deps during isolated runs.
vi.mock("jiti", () => ({ createJiti: () => () => ({}) }));

// Operator ruling A (6 Dec 2026): a heartbeat turn that runs in a session other than the
// heartbeat session replies to that session's own chat, never to heartbeat.to, and never
// rewrites that session's route to heartbeat.to.

const HEARTBEAT_GROUP = "-100900";
const OWN_GROUP = "-100222";
const GROUP_SESSION_KEY = `agent:main:telegram:group:${OWN_GROUP}`;

beforeEach(() => {
  resetSystemEventsForTest();
});

afterEach(() => {
  resetSystemEventsForTest();
  vi.restoreAllMocks();
});

function buildConfig(tmpDir: string, storePath: string): OpenClawConfig {
  return {
    agents: {
      defaults: {
        workspace: tmpDir,
        // Compaction is covered elsewhere; keep it out of these routing tests.
        heartbeat: { every: "5m", target: "telegram", to: HEARTBEAT_GROUP, compactAt: "off" },
      },
    },
    channels: { telegram: { botToken: "test-token", allowFrom: ["*"] } },
    session: { store: storePath },
  };
}

async function writeStore(storePath: string, store: Record<string, unknown>) {
  await fs.writeFile(storePath, JSON.stringify(store));
}

function heartbeatSessionEntry() {
  return {
    sessionId: "sid-main",
    updatedAt: Date.now(),
    lastChannel: "telegram",
    lastTo: HEARTBEAT_GROUP,
  };
}

function ownGroupEntry() {
  return {
    sessionId: "sid-group",
    updatedAt: Date.now(),
    chatType: "group",
    lastChannel: "telegram",
    lastTo: OWN_GROUP,
    deliveryContext: { channel: "telegram", to: OWN_GROUP },
  };
}

function telegramSender() {
  return vi.fn().mockResolvedValue({ messageId: "m1", chatId: OWN_GROUP });
}

describe("heartbeat delivery for a session other than the heartbeat session", () => {
  it("delivers a wake-triggered reply to the session's own group, not heartbeat.to", async () => {
    await withTempTelegramHeartbeatSandbox(async ({ tmpDir, storePath, replySpy }) => {
      const cfg = buildConfig(tmpDir, storePath);
      await writeStore(storePath, {
        [resolveMainSessionKey(cfg)]: heartbeatSessionEntry(),
        [GROUP_SESSION_KEY]: ownGroupEntry(),
      });
      enqueueSystemEvent("Reminder: water the plants", {
        sessionKey: GROUP_SESSION_KEY,
        contextKey: "cron:plants",
      });
      replySpy.mockResolvedValue({ text: "Time to water the plants" });
      const sendTelegram = telegramSender();

      const res = await runHeartbeatOnce({
        cfg,
        sessionKey: GROUP_SESSION_KEY,
        reason: "cron:plants",
        deps: { sendTelegram, getQueueSize: () => 0, nowMs: () => 0 },
      });

      expect(res).toEqual({ status: "ran", durationMs: expect.any(Number) });
      expect(sendTelegram).toHaveBeenCalledTimes(1);
      expect(sendTelegram.mock.calls[0]?.[0]).toBe(OWN_GROUP);
      const ctx = replySpy.mock.calls[0]?.[0] as MsgContext;
      expect(ctx.SessionKey).toBe(GROUP_SESSION_KEY);
      expect(ctx.OriginatingTo).toBe(OWN_GROUP);
    });
  });

  it("keeps the group session's lastTo and deliveryContext unchanged", async () => {
    await withTempTelegramHeartbeatSandbox(async ({ tmpDir, storePath, replySpy }) => {
      const cfg = buildConfig(tmpDir, storePath);
      await writeStore(storePath, {
        [resolveMainSessionKey(cfg)]: heartbeatSessionEntry(),
        [GROUP_SESSION_KEY]: ownGroupEntry(),
      });
      enqueueSystemEvent("Reminder: stand-up", {
        sessionKey: GROUP_SESSION_KEY,
        contextKey: "cron:standup",
      });
      // Run the real session bookkeeping for the heartbeat ctx, then stop.
      replySpy.mockImplementation(async (ctx: MsgContext) => {
        await initSessionState({ ctx, cfg, commandAuthorized: false });
        return { text: "Stand-up in five minutes" };
      });

      await runHeartbeatOnce({
        cfg,
        sessionKey: GROUP_SESSION_KEY,
        reason: "wake",
        deps: { sendTelegram: telegramSender(), getQueueSize: () => 0, nowMs: () => 0 },
      });

      const entry = loadSessionStore(storePath, { skipCache: true })[GROUP_SESSION_KEY];
      expect(entry?.lastChannel).toBe("telegram");
      expect(entry?.lastTo).toBe(OWN_GROUP);
      expect(entry?.deliveryContext?.to).toBe(OWN_GROUP);
      expect(entry?.origin?.to).not.toBe(HEARTBEAT_GROUP);
    });
  });

  it("falls back to heartbeat.to when the session has no deliverable context of its own", async () => {
    await withTempTelegramHeartbeatSandbox(async ({ tmpDir, storePath, replySpy }) => {
      const cfg = buildConfig(tmpDir, storePath);
      const webchatKey = "agent:main:dashboard:abc";
      await writeStore(storePath, {
        [resolveMainSessionKey(cfg)]: heartbeatSessionEntry(),
        [webchatKey]: {
          sessionId: "sid-webchat",
          updatedAt: Date.now(),
          lastChannel: "webchat",
          lastTo: "session:abc",
        },
      });
      enqueueSystemEvent("Reminder: check the build", {
        sessionKey: webchatKey,
        contextKey: "cron:build",
      });
      replySpy.mockImplementation(async (ctx: MsgContext) => {
        await initSessionState({ ctx, cfg, commandAuthorized: false });
        return { text: "Build check is due" };
      });
      const sendTelegram = telegramSender();

      await runHeartbeatOnce({
        cfg,
        sessionKey: webchatKey,
        reason: "cron:build",
        deps: { sendTelegram, getQueueSize: () => 0, nowMs: () => 0 },
      });

      expect(sendTelegram).toHaveBeenCalledTimes(1);
      expect(sendTelegram.mock.calls[0]?.[0]).toBe(HEARTBEAT_GROUP);
      // The fallback delivery must not become this session's route.
      const entry = loadSessionStore(storePath, { skipCache: true })[webchatKey];
      expect(entry?.lastTo).not.toBe(HEARTBEAT_GROUP);
      expect(entry?.deliveryContext?.to).not.toBe(HEARTBEAT_GROUP);
    });
  });

  it("delivers a cron wakeMode=now turn (target last merged over heartbeat.to) to the own group", async () => {
    await withTempTelegramHeartbeatSandbox(async ({ tmpDir, storePath, replySpy }) => {
      const cfg = buildConfig(tmpDir, storePath);
      await writeStore(storePath, {
        [resolveMainSessionKey(cfg)]: heartbeatSessionEntry(),
        [GROUP_SESSION_KEY]: ownGroupEntry(),
      });
      enqueueSystemEvent("Reminder: renew the domain", {
        sessionKey: GROUP_SESSION_KEY,
        contextKey: "cron:domain",
      });
      replySpy.mockResolvedValue({ text: "Renew the domain today" });
      const sendTelegram = telegramSender();

      // Same shape the gateway cron wiring passes: agent heartbeat config + { target: "last" }.
      await runHeartbeatOnce({
        cfg,
        sessionKey: GROUP_SESSION_KEY,
        reason: "cron:domain",
        heartbeat: { ...cfg.agents!.defaults!.heartbeat, target: "last" },
        deps: { sendTelegram, getQueueSize: () => 0, nowMs: () => 0 },
      });

      expect(sendTelegram).toHaveBeenCalledTimes(1);
      expect(sendTelegram.mock.calls[0]?.[0]).toBe(OWN_GROUP);
    });
  });

  it("respects target none for other sessions too", async () => {
    await withTempTelegramHeartbeatSandbox(async ({ tmpDir, storePath, replySpy }) => {
      const cfg = buildConfig(tmpDir, storePath);
      cfg.agents!.defaults!.heartbeat = { every: "5m", target: "none" };
      await writeStore(storePath, {
        [resolveMainSessionKey(cfg)]: heartbeatSessionEntry(),
        [GROUP_SESSION_KEY]: ownGroupEntry(),
      });
      replySpy.mockResolvedValue({ text: "Handled internally" });
      const sendTelegram = telegramSender();

      await runHeartbeatOnce({
        cfg,
        sessionKey: GROUP_SESSION_KEY,
        reason: "exec-event",
        deps: { sendTelegram, getQueueSize: () => 0, nowMs: () => 0 },
      });

      expect(sendTelegram).not.toHaveBeenCalled();
    });
  });
});

describe("heartbeat delivery for the heartbeat session itself (unchanged)", () => {
  it("sends an interval beat to heartbeat.to", async () => {
    await withTempTelegramHeartbeatSandbox(async ({ tmpDir, storePath, replySpy }) => {
      const cfg = buildConfig(tmpDir, storePath);
      await writeStore(storePath, {
        [resolveMainSessionKey(cfg)]: {
          ...heartbeatSessionEntry(),
          lastTo: "-100555",
        },
        [GROUP_SESSION_KEY]: ownGroupEntry(),
      });
      replySpy.mockResolvedValue({ text: "Something needs attention" });
      const sendTelegram = telegramSender();

      await runHeartbeatOnce({
        cfg,
        reason: "interval",
        deps: { sendTelegram, getQueueSize: () => 0, nowMs: () => 0 },
      });

      expect(sendTelegram).toHaveBeenCalledTimes(1);
      expect(sendTelegram.mock.calls[0]?.[0]).toBe(HEARTBEAT_GROUP);
    });
  });

  it("sends a wake forced onto the heartbeat session to heartbeat.to", async () => {
    await withTempTelegramHeartbeatSandbox(async ({ tmpDir, storePath, replySpy }) => {
      const cfg = buildConfig(tmpDir, storePath);
      const mainKey = resolveMainSessionKey(cfg);
      await writeStore(storePath, {
        [mainKey]: { ...heartbeatSessionEntry(), lastTo: "-100555" },
      });
      replySpy.mockResolvedValue({ text: "Wake alert" });
      const sendTelegram = telegramSender();

      await runHeartbeatOnce({
        cfg,
        sessionKey: mainKey,
        reason: "wake",
        deps: { sendTelegram, getQueueSize: () => 0, nowMs: () => 0 },
      });

      expect(sendTelegram).toHaveBeenCalledTimes(1);
      expect(sendTelegram.mock.calls[0]?.[0]).toBe(HEARTBEAT_GROUP);
    });
  });

  it("treats heartbeat.session as the heartbeat session", async () => {
    await withTempTelegramHeartbeatSandbox(async ({ tmpDir, storePath, replySpy }) => {
      const cfg = buildConfig(tmpDir, storePath);
      cfg.agents!.defaults!.heartbeat!.session = GROUP_SESSION_KEY;
      await writeStore(storePath, {
        [resolveMainSessionKey(cfg)]: heartbeatSessionEntry(),
        [GROUP_SESSION_KEY]: ownGroupEntry(),
      });
      replySpy.mockResolvedValue({ text: "Configured session beat" });
      const sendTelegram = telegramSender();

      await runHeartbeatOnce({
        cfg,
        sessionKey: GROUP_SESSION_KEY,
        reason: "wake",
        deps: { sendTelegram, getQueueSize: () => 0, nowMs: () => 0 },
      });

      expect(sendTelegram).toHaveBeenCalledTimes(1);
      expect(sendTelegram.mock.calls[0]?.[0]).toBe(HEARTBEAT_GROUP);
    });
  });
});
