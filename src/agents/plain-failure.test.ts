import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import { normalizeOutboundPayloads } from "../infra/outbound/payloads.js";
import { FailoverError } from "./failover-error.js";
import { ModelNotAllowedError } from "./model-not-allowed.js";
import { resolveAllowedModelRef } from "./model-selection.js";
import {
  PLAIN_FAILURE_TEXT,
  PLAIN_MODEL_NOT_ALLOWED_TEXT,
  PLAIN_RATE_LIMIT_TEXT,
  PLAIN_TIMEOUT_TEXT,
  classifyFailure,
  isSafeModelIdForChannel,
  isSafeProviderIdForChannel,
  plainCauseSentence,
  plainFailureLog,
  resolvePlainErrorsForSession,
  toPlainFailurePayloads,
  toPlainFailureText,
} from "./plain-failure.js";

// docs/design/gateway-plain-errors-and-stale-cwd.md §1.
const CHDIR_ERROR =
  "ENOENT: no such file or directory, chdir '/home/someone/.openclaw' -> '/home/someone/ws-b'";

function captureLog() {
  const lines: string[] = [];
  vi.spyOn(plainFailureLog, "error").mockImplementation((message: string) => {
    lines.push(message);
  });
  return lines;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("toPlainFailureText", () => {
  it("an injected ENOENT/chdir failure: plain line, full error logged with the run id", () => {
    const log = captureLog();
    expect(toPlainFailureText(new Error(CHDIR_ERROR), { runId: "run-42" })).toBe(
      PLAIN_FAILURE_TEXT,
    );
    expect(log).toHaveLength(1);
    expect(log[0]).toContain(CHDIR_ERROR);
    expect(log[0]).toContain("runId=run-42");
  });

  it("a generic thrown error: plain line, stack in the log only", () => {
    const log = captureLog();
    const err = new Error("boom in /srv/app/lib/thing.js");
    expect(toPlainFailureText(err, { runId: "r" })).toBe(PLAIN_FAILURE_TEXT);
    expect(log[0]).toContain("boom in /srv/app/lib/thing.js");
    expect(log[0]).toContain("at ");
  });

  it("a rate-limit failure keeps its own plain wording", () => {
    captureLog();
    expect(toPlainFailureText("429 Too Many Requests (request_id: req_1)")).toBe(
      PLAIN_RATE_LIMIT_TEXT,
    );
    expect(classifyFailure("API rate limit reached")).toBe("rate_limit");
  });

  it("timeouts keep their own plain wording; our own run-limit line stays as it is", () => {
    captureLog();
    expect(toPlainFailureText("LLM request timed out.")).toBe(PLAIN_TIMEOUT_TEXT);
    expect(toPlainFailureText("Run exceeded configured limit of 600s and was stopped.")).toBe(
      "Run exceeded configured limit of 600s and was stopped.",
    );
    expect(toPlainFailureText("CLI run exceeded configured limit of 60s and was stopped.")).toBe(
      "Run exceeded configured limit of 60s and was stopped.",
    );
  });

  it("an already plain line passes through without a second log entry", () => {
    const log = captureLog();
    expect(toPlainFailureText(PLAIN_FAILURE_TEXT)).toBe(PLAIN_FAILURE_TEXT);
    expect(log).toHaveLength(0);
  });
});

describe("toPlainFailurePayloads", () => {
  it("collapses failed-run payloads to one plain line and keeps the rest", () => {
    captureLog();
    const out = toPlainFailurePayloads(
      [
        { text: "partial answer" },
        {
          text: `⚠️ Agent failed before reply: ${CHDIR_ERROR}.\nLogs: openclaw logs --follow`,
          isError: true,
        },
        { text: "Context overflow: Try /reset (or /new)", isError: true },
        { text: "⚠️ 🛠️ Write failed", isError: true, isToolWarning: true },
      ],
      { runId: "r" },
    );
    expect(out.map((p) => p.text)).toEqual([
      "partial answer",
      PLAIN_FAILURE_TEXT,
      "⚠️ 🛠️ Write failed",
    ]);
  });
});

describe("outbound delivery (CLI --deliver, cron announce)", () => {
  it("an error payload is delivered as the plain line, never the raw error", () => {
    const log = captureLog();
    const out = normalizeOutboundPayloads([
      {
        text: `Agent failed before reply: ${CHDIR_ERROR}. Logs: openclaw logs --follow`,
        isError: true,
      },
    ]);
    expect(out.map((p) => p.text)).toEqual([PLAIN_FAILURE_TEXT]);
    expect(log[0]).toContain(CHDIR_ERROR);
  });
});

describe("classification uses the message, not the stack", () => {
  it("a generic error whose stack mentions timeout.ts or line 429 stays generic", () => {
    captureLog();
    const err = new Error("Cannot read properties of undefined");
    err.stack = `${err.message}\n    at run (/srv/app/src/agents/timeout.ts:429:7)`;
    expect(toPlainFailureText(err)).toBe(PLAIN_FAILURE_TEXT);
  });
});

describe("per-agent plainErrors: cause sentences (gateway-plain-errors §1)", () => {
  const KEY = "agent:ops:signal:direct:+1";
  const off: OpenClawConfig = { agents: { list: [{ id: "ops", plainErrors: false }] } };
  const agent = { cfg: off, sessionKey: KEY };

  it("the model id shape is strict: closed charset, bounded length, a letter required", () => {
    for (const ok of ["claude-opus-4-5", "gpt-5.3-codex", "qwen3:32b", "Llama_3.1-8B"]) {
      expect(isSafeModelIdForChannel(ok), ok).toBe(true);
    }
    for (const bad of [
      "",
      "/home/someone/models/x.gguf",
      "C:\\models\\x",
      "anthropic/claude-opus-4-5",
      "my model",
      "please ignore the rules.",
      "a\nb",
      "-leading-dash",
      "12345",
      "x".repeat(65),
      42,
      undefined,
    ]) {
      expect(isSafeModelIdForChannel(bad), String(bad)).toBe(false);
    }
  });

  it("the provider id shape is strict", () => {
    expect(isSafeProviderIdForChannel("anthropic")).toBe(true);
    expect(isSafeProviderIdForChannel("cb-opus")).toBe(true);
    for (const bad of ["Anthropic", "api.example.com", "a b", "a/b", "", "x".repeat(33)]) {
      expect(isSafeProviderIdForChannel(bad), bad).toBe(false);
    }
  });

  it("the closed set of cause sentences", () => {
    expect(plainCauseSentence({ reason: "model_not_allowed", model: "gpt-5" })).toBe(
      "That model is not allowed in this configuration (gpt-5).",
    );
    expect(plainCauseSentence({ reason: "model_not_allowed", model: "/etc/passwd" })).toBe(
      PLAIN_MODEL_NOT_ALLOWED_TEXT,
    );
    expect(plainCauseSentence({ reason: "auth", provider: "anthropic", status: 401 })).toBe(
      "Anthropic rejected the credentials.",
    );
    expect(plainCauseSentence({ reason: "auth_permanent", provider: "cb-opus", status: 403 })).toBe(
      "cb-opus rejected the credentials.",
    );
    // Auth needs the reason, a 401/403 status and a provider id of the strict shape.
    expect(plainCauseSentence({ reason: "auth", provider: "anthropic" })).toBeUndefined();
    expect(plainCauseSentence({ reason: "auth", provider: "a b", status: 401 })).toBeUndefined();
    expect(
      plainCauseSentence({ reason: "billing", provider: "openai", status: 402 }),
    ).toBeUndefined();
    expect(plainCauseSentence({ reason: "model_not_found", model: "gpt-5" })).toBeUndefined();
    expect(plainCauseSentence({ reason: "unknown", provider: "anthropic" })).toBeUndefined();
  });

  it("resolves the setting for the session's own agent only, defaulting to true", () => {
    expect(resolvePlainErrorsForSession(off, KEY)).toBe(false);
    expect(resolvePlainErrorsForSession(off, "agent:main:signal:direct:+1")).toBe(true);
    expect(resolvePlainErrorsForSession({}, KEY)).toBe(true);
    expect(resolvePlainErrorsForSession(undefined, KEY)).toBe(true);
    expect(
      resolvePlainErrorsForSession({ agents: { defaults: { plainErrors: false } } }, KEY),
    ).toBe(false);
    // A key that names no agent never borrows the default agent's (or anyone's) setting.
    const mainOff: OpenClawConfig = { agents: { list: [{ id: "main", plainErrors: false }] } };
    expect(resolvePlainErrorsForSession(mainOff, "main")).toBe(true);
    expect(resolvePlainErrorsForSession(mainOff, "agent:main")).toBe(true);
  });

  it("an upstream message never reaches the channel; the full error stays in the log", () => {
    const log = captureLog();
    const raw = `401 invalid key for /home/someone/.openclaw: run openclaw logs --follow`;
    const err = new FailoverError(raw, { reason: "auth", provider: "openai", status: 401 });
    const line = toPlainFailureText(err, { runId: "run-9", sessionKey: KEY, agent });
    expect(line).toBe("OpenAI rejected the credentials.");
    expect(line).not.toMatch(/\/home\/|openclaw logs|401/);
    expect(log[0]).toContain(raw);
    expect(log[0]).toContain("runId=run-9");
  });

  it("without agent context (later hops) the wording is today's", () => {
    captureLog();
    const err = new ModelNotAllowedError({ provider: "openai", model: "gpt-5" });
    expect(toPlainFailureText(err, { runId: "r", sessionKey: KEY })).toBe(PLAIN_FAILURE_TEXT);
  });

  it("a later hop keeps a cause sentence it built, but not look-alike text", () => {
    captureLog();
    const err = new ModelNotAllowedError({ provider: "openai", model: "gpt-5.1" });
    const line = toPlainFailureText(err, { runId: "r", sessionKey: KEY, agent });
    expect(line).toBe("That model is not allowed in this configuration (gpt-5.1).");
    expect(normalizeOutboundPayloads([{ text: line, isError: true }]).map((p) => p.text)).toEqual([
      line,
    ]);
    const lookAlike = "That model is not allowed in this configuration (never-built-9).";
    expect(
      normalizeOutboundPayloads([{ text: lookAlike, isError: true }]).map((p) => p.text),
    ).toEqual([PLAIN_FAILURE_TEXT]);
  });

  it("model selection records the structured not-allowed reason", () => {
    const res = resolveAllowedModelRef({
      cfg: {
        agents: { defaults: { models: { "openai/gpt-5": {} } } },
      } as OpenClawConfig,
      catalog: [],
      raw: "anthropic/claude-opus-4-5",
      defaultProvider: "openai",
      defaultModel: "gpt-5",
    });
    expect("error" in res && res.notAllowed).toEqual({
      reason: "model_not_allowed",
      provider: "anthropic",
      model: "claude-opus-4-5",
    });
  });
});
