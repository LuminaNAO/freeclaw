import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeOutboundPayloads } from "../infra/outbound/payloads.js";
import {
  PLAIN_FAILURE_TEXT,
  PLAIN_RATE_LIMIT_TEXT,
  PLAIN_TIMEOUT_TEXT,
  classifyFailure,
  plainFailureLog,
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
