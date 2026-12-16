/**
 * docs/design/gateway-plain-errors-and-stale-cwd.md §1: a failed run posts its real error to the
 * channel; the gateway log keeps the full error (with its stack) and the run id.
 */
import { createSubsystemLogger } from "../logging/subsystem.js";

export const runFailureLog = createSubsystemLogger("agent/failure");

export type RunFailureContext = {
  runId?: string;
  sessionKey?: string;
  /** Short label for the log line, e.g. "agent run" or "chat.send". */
  source?: string;
};

/** Logs the full error (with its stack) unchanged, with the run id. */
export function logRunFailure(error: unknown, ctx?: RunFailureContext): void {
  const full = describeError(error);
  const where = [
    ctx?.source ?? "run",
    "failed",
    `runId=${ctx?.runId ?? "-"}`,
    ctx?.sessionKey ? `sessionKey=${ctx.sessionKey}` : undefined,
  ]
    .filter(Boolean)
    .join(" ");
  runFailureLog.error(`${where}: ${full || "unknown error"}`, {
    runId: ctx?.runId,
    sessionKey: ctx?.sessionKey,
    error: full,
  });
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

/** Logs the failed-run error payloads of a run result (not failed-tool warnings of an answered run). */
export function logRunFailurePayloads(
  payloads: Array<{ text?: string; isError?: boolean; isToolWarning?: boolean }>,
  ctx: RunFailureContext,
): void {
  const raw = payloads
    .filter((p) => p.isError === true && !p.isToolWarning)
    .map((p) => p.text?.trim())
    .filter(Boolean)
    .join("\n");
  if (raw) {
    logRunFailure(raw, ctx);
  }
}
