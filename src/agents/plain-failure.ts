/**
 * docs/design/gateway-plain-errors-and-stale-cwd.md §1: every channel reply for a failed run is one
 * plain sentence with no paths, stack, error codes, file names, commands or log hints. Rate-limit
 * and timeout failures keep their own short plain wording. The full error stays in the gateway log,
 * unchanged, with the run id; the user-facing line carries no id.
 */
import { createSubsystemLogger } from "../logging/subsystem.js";
import { isRateLimitErrorMessage } from "./pi-embedded-helpers/failover-matches.js";

export const PLAIN_FAILURE_TEXT =
  "Sorry, something went wrong on my side and I couldn't answer. Please try again in a moment.";
export const PLAIN_RATE_LIMIT_TEXT = "I'm being rate-limited, please try again shortly.";
export const PLAIN_TIMEOUT_TEXT = "That took too long, so I stopped. Please try again in a moment.";

// Our own run-limit and stall texts (honest timeouts) are already one plain line: kept as they are.
const OWN_LIMIT_RE =
  /^(?:CLI )?[Rr]un exceeded configured limit of \d+s and was stopped\.$|^No progress for \d+s \(stalled\); run aborted\.$/;
const TIMEOUT_RE =
  /\btimed out\b|\btimeout\b|\bdeadline exceeded\b|\betimedout\b|\besockettimedout\b|exceeded configured limit|\(stalled\)/i;

export const plainFailureLog = createSubsystemLogger("agent/failure");

export type PlainFailureKind = "rate_limit" | "timeout" | "generic";

export function classifyFailure(raw: string): PlainFailureKind {
  const text = raw.trim();
  if (!text) {
    return "generic";
  }
  if (text === PLAIN_RATE_LIMIT_TEXT || isRateLimitErrorMessage(text)) {
    return "rate_limit";
  }
  if (text === PLAIN_TIMEOUT_TEXT || TIMEOUT_RE.test(text)) {
    return "timeout";
  }
  return "generic";
}

function plainLineFor(raw: string): string {
  const trimmed = raw.trim();
  if (OWN_LIMIT_RE.test(trimmed)) {
    return trimmed.replace(/^CLI run/, "Run");
  }
  const kind = classifyFailure(trimmed);
  return kind === "rate_limit"
    ? PLAIN_RATE_LIMIT_TEXT
    : kind === "timeout"
      ? PLAIN_TIMEOUT_TEXT
      : PLAIN_FAILURE_TEXT;
}

export type PlainFailureContext = {
  runId?: string;
  sessionKey?: string;
  /** Short label for the log line, e.g. "agent run" or "acp turn". */
  source?: string;
};

/**
 * The one line a channel gets for a failed run. Logs the full error (with its stack) unchanged,
 * with the run id, once; an already plain line passes through without a second log entry.
 */
export function toPlainFailureText(error: unknown, ctx?: PlainFailureContext): string {
  if (typeof error === "string" && isConvertedLine(error)) {
    return error.trim();
  }
  // Classify on the message only: stack frames carry file names and line numbers.
  const line = plainLineFor(errorMessage(error));
  const full = describeError(error);
  const where = [
    ctx?.source ?? "run",
    "failed",
    `runId=${ctx?.runId ?? "-"}`,
    ctx?.sessionKey ? `sessionKey=${ctx.sessionKey}` : undefined,
  ]
    .filter(Boolean)
    .join(" ");
  plainFailureLog.error(`${where}: ${full || "unknown error"}`, {
    runId: ctx?.runId,
    sessionKey: ctx?.sessionKey,
    error: full,
  });
  return line;
}

function isConvertedLine(text: string): boolean {
  const trimmed = text.trim();
  return (
    trimmed === PLAIN_FAILURE_TEXT ||
    trimmed === PLAIN_RATE_LIMIT_TEXT ||
    trimmed === PLAIN_TIMEOUT_TEXT ||
    (OWN_LIMIT_RE.test(trimmed) && !trimmed.startsWith("CLI "))
  );
}

/** The plain line for a failed-run text, without logging (the producer logged the full error). */
export function plainFailureLineFor(error: unknown): string {
  return plainLineFor(errorMessage(error));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : describeError(error);
}

function describeError(error: unknown): string {
  if (typeof error === "string") {
    return error;
  }
  if (error instanceof Error) {
    const stack = error.stack ?? "";
    return stack.includes(error.message) ? stack : `${error.message}\n${stack}`.trim();
  }
  if (error === undefined || error === null) {
    return "";
  }
  try {
    return JSON.stringify(error);
  } catch {
    return Object.prototype.toString.call(error);
  }
}

/**
 * Replaces the failed-run error payloads of a run result with one plain line (logged once with the
 * run id). Failed-tool warnings of an answered run and non-error payloads are kept unchanged.
 */
export function toPlainFailurePayloads<
  T extends { text?: string; isError?: boolean; isToolWarning?: boolean },
>(payloads: T[], ctx: PlainFailureContext): T[] {
  const failures = payloads.filter((p) => p.isError === true && !p.isToolWarning);
  if (failures.length === 0) {
    return payloads;
  }
  const raw = failures
    .map((p) => p.text?.trim())
    .filter(Boolean)
    .join("\n");
  const line = toPlainFailureText(raw, ctx);
  let placed = false;
  const out: T[] = [];
  for (const payload of payloads) {
    if (payload.isError !== true || payload.isToolWarning) {
      out.push(payload);
      continue;
    }
    if (!placed) {
      placed = true;
      out.push({ ...payload, text: line });
    }
  }
  return out;
}
