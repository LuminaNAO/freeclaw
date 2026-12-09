import fs from "node:fs/promises";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  PLAIN_FAILURE_TEXT,
  PLAIN_RATE_LIMIT_TEXT,
  PLAIN_TIMEOUT_TEXT,
  plainFailureLog,
} from "../agents/plain-failure.js";
import type { OpenClawConfig } from "../config/config.js";
/**
 * docs/design/gateway-plain-errors-and-stale-cwd.md §1: every failed run reaches the channel as
 * one plain line (no paths, ids, commands or log hints); the full error stays in the log with the
 * run id. Drives the real dispatch + reply pipeline with the embedded runner mocked.
 */
// The harness installs its module mocks when evaluated: keep it the first import.
// oxlint-disable-next-line import/order
import {
  getRunEmbeddedPiAgentMock,
  installTriggerHandlingE2eTestHooks,
  makeCfg,
  requireSessionStorePath,
  withTempHome,
} from "./reply.triggers.trigger-handling.test-harness.js";
import type { ReplyDispatcher } from "./reply/reply-dispatcher.js";
import type { MsgContext } from "./templating.js";
import type { ReplyPayload } from "./types.js";

let dispatchReplyFromConfig: typeof import("./reply/dispatch-from-config.js").dispatchReplyFromConfig;
let finalizeInboundContext: typeof import("./reply/inbound-context.js").finalizeInboundContext;
let previousFastTestEnv: string | undefined;

beforeAll(async () => {
  previousFastTestEnv = process.env.OPENCLAW_TEST_FAST;
  process.env.OPENCLAW_TEST_FAST = "1";
  ({ dispatchReplyFromConfig } = await import("./reply/dispatch-from-config.js"));
  ({ finalizeInboundContext } = await import("./reply/inbound-context.js"));
});
afterAll(() => {
  if (previousFastTestEnv === undefined) {
    delete process.env.OPENCLAW_TEST_FAST;
  } else {
    process.env.OPENCLAW_TEST_FAST = previousFastTestEnv;
  }
});
afterEach(() => {
  vi.restoreAllMocks();
});

installTriggerHandlingE2eTestHooks();

const SESSION_KEY = "agent:main:whatsapp:direct:+1002";
const CHDIR_ERROR =
  "ENOENT: no such file or directory, chdir '/home/someone/.openclaw/workspace' -> '/home/someone/.openclaw/workspace-removed'";

function makePlainCfg(home: string): OpenClawConfig {
  const cfg = makeCfg(home);
  cfg.channels = { whatsapp: { allowFrom: ["*"] } };
  return cfg;
}

async function seedSession(cfg: OpenClawConfig) {
  await fs.writeFile(
    requireSessionStorePath(cfg),
    JSON.stringify({ [SESSION_KEY]: { sessionId: "plain-session", updatedAt: Date.now() } }),
  );
}

function directMessage(body: string): MsgContext {
  return {
    Body: body,
    RawBody: body,
    CommandBody: body,
    From: "+1002",
    To: "+2000",
    ChatType: "direct",
    Provider: "whatsapp",
    Surface: "whatsapp",
    SenderE164: "+1002",
    SenderId: "+1002",
    SessionKey: SESSION_KEY,
    CommandAuthorized: true,
  };
}

async function dispatch(cfg: OpenClawConfig, ctx: MsgContext) {
  const sent: ReplyPayload[] = [];
  const dispatcher: ReplyDispatcher = {
    sendToolResult: (payload) => (sent.push(payload), true),
    sendBlockReply: (payload) => (sent.push(payload), true),
    sendFinalReply: (payload) => (sent.push(payload), true),
    waitForIdle: async () => {},
    getQueuedCounts: () => ({ tool: 0, block: 0, final: 0 }),
    markComplete: () => {},
  };
  await dispatchReplyFromConfig({ ctx: finalizeInboundContext({ ...ctx }), cfg, dispatcher });
  return sent.map((payload) => payload.text ?? "");
}

function captureFailureLog() {
  const lines: string[] = [];
  vi.spyOn(plainFailureLog, "error").mockImplementation((message: string) => {
    lines.push(message);
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
  return lines;
}

/** No host path, error code, id, command or log hint may ever reach a channel. */
function expectNoInternals(texts: string[]) {
  for (const text of texts) {
    expect(text).not.toMatch(/\/home\/|\/tmp\/|[A-Z]:\\/);
    expect(text).not.toMatch(/\bE[A-Z]{3,}\b/);
    expect(text).not.toMatch(/openclaw logs|Logs:/i);
    expect(text).not.toMatch(/runId|request_id|\bchdir\b/i);
    expect(text).not.toMatch(/\n/);
  }
}

async function runFailure(rejection: unknown) {
  return await withTempHome(async (home) => {
    const cfg = makePlainCfg(home);
    await seedSession(cfg);
    const run = getRunEmbeddedPiAgentMock();
    run.mockReset();
    run.mockRejectedValue(rejection);
    const log = captureFailureLog();
    const texts = await dispatch(cfg, directMessage("hello"));
    expect(run).toHaveBeenCalled();
    return { texts, log };
  });
}

describe("failed runs reach the channel as one plain line (gateway-plain-errors §1)", () => {
  it("an ENOENT chdir failure: plain line on the channel, full error in the log", async () => {
    const { texts, log } = await runFailure(new Error(CHDIR_ERROR));
    expect(texts).toEqual([PLAIN_FAILURE_TEXT]);
    expectNoInternals(texts);
    expect(log.some((line) => line.includes(CHDIR_ERROR) && /runId=\S+/.test(line))).toBe(true);
  });

  it("a generic thrown error: plain line on the channel, full error in the log", async () => {
    const { texts, log } = await runFailure(new TypeError("Cannot read properties of undefined"));
    expect(texts).toEqual([PLAIN_FAILURE_TEXT]);
    expectNoInternals(texts);
    expect(log.some((line) => line.includes("Cannot read properties of undefined"))).toBe(true);
  });

  it("a rate-limit failure: its own plain line, full error in the log", async () => {
    const raw =
      '429 {"type":"error","error":{"type":"rate_limit_error","message":"Rate limit reached"},"request_id":"req_0123"}';
    const { texts, log } = await runFailure(new Error(raw));
    expect(texts).toEqual([PLAIN_RATE_LIMIT_TEXT]);
    expectNoInternals(texts);
    expect(log.some((line) => line.includes("req_0123"))).toBe(true);
  });

  it("a timeout failure: its own plain line", async () => {
    const { texts } = await runFailure(new Error("LLM request timed out after 600000ms"));
    expect(texts).toEqual([PLAIN_TIMEOUT_TEXT]);
  });

  it("an error payload from the runner (provider error text) becomes the plain line", async () => {
    await withTempHome(async (home) => {
      const cfg = makePlainCfg(home);
      await seedSession(cfg);
      const run = getRunEmbeddedPiAgentMock();
      run.mockReset();
      run.mockResolvedValue({
        payloads: [
          { text: `Something failed: ${CHDIR_ERROR}. Logs: openclaw logs --follow`, isError: true },
        ],
        meta: { durationMs: 1, agentMeta: { sessionId: "s", provider: "p", model: "m" } },
      });
      const log = captureFailureLog();
      const texts = await dispatch(cfg, directMessage("hello"));
      expect(texts).toEqual([PLAIN_FAILURE_TEXT]);
      expectNoInternals(texts);
      expect(log.some((line) => line.includes(CHDIR_ERROR))).toBe(true);
    });
  });

  it("a failed-tool warning in an answered run is not a failed run: kept", async () => {
    await withTempHome(async (home) => {
      const cfg = makePlainCfg(home);
      await seedSession(cfg);
      const run = getRunEmbeddedPiAgentMock();
      run.mockReset();
      run.mockResolvedValue({
        payloads: [
          { text: "Here is the answer." },
          { text: "⚠️ 🛠️ Write failed", isError: true, isToolWarning: true },
        ],
        meta: { durationMs: 1, agentMeta: { sessionId: "s", provider: "p", model: "m" } },
      });
      const texts = await dispatch(cfg, directMessage("hello"));
      expect(texts).toEqual(["Here is the answer.", "⚠️ 🛠️ Write failed"]);
    });
  });
});
