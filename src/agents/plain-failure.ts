/**
 * docs/design/gateway-plain-errors-and-stale-cwd.md §1: every channel reply for a failed run is one
 * plain sentence with no paths, stack, error codes, file names, commands or log hints. Rate-limit
 * and timeout failures keep their own short plain wording. The full error stays in the gateway log,
 * unchanged, with the run id; the user-facing line carries no id.
 */
import type { OpenClawConfig } from "../config/config.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { classifySessionKeyShape } from "../routing/session-key.js";
import { resolveAgentConfig, resolveAgentIdFromSessionKey } from "./agent-scope.js";
import { MODEL_NOT_ALLOWED_REASON, isModelNotAllowedError } from "./model-not-allowed.js";
import { isRateLimitErrorMessage } from "./pi-embedded-helpers/failover-matches.js";

export const PLAIN_FAILURE_TEXT =
  "Sorry, something went wrong on my side and I couldn't answer. Please try again in a moment.";
export const PLAIN_RATE_LIMIT_TEXT = "I'm being rate-limited, please try again shortly.";
export const PLAIN_TIMEOUT_TEXT = "That took too long, so I stopped. Please try again in a moment.";
/** A provider asked for a wait longer than the retry cap (provider-retry-guard.ts). */
export const PLAIN_UNAVAILABLE_TEXT = "The model is unavailable right now, try again later.";

// Our own run-limit and stall texts (honest timeouts) are already one plain line: kept as they are.
const OWN_LIMIT_RE =
  /^(?:CLI )?[Rr]un exceeded configured limit of \d+s and was stopped\.$|^No progress for \d+s \(stalled\); run aborted\.$/;
const TIMEOUT_RE =
  /\btimed out\b|\btimeout\b|\bdeadline exceeded\b|\betimedout\b|\besockettimedout\b|exceeded configured limit|\(stalled\)/i;

export const plainFailureLog = createSubsystemLogger("agent/failure");

export type PlainFailureKind = "rate_limit" | "timeout" | "unavailable" | "generic";

/**
 * The structured cause of a failed run, as recorded by the code that failed it (a FailoverError,
 * a ModelNotAllowedError, or the run result's meta.failure). Never parsed from error text here.
 */
export type PlainFailureCause = {
  reason: string;
  provider?: string;
  model?: string;
  status?: number;
};

/*
 * Cause sentences (gateway-plain-errors §1, `plainErrors: false`).
 *
 * NO-PROSE RULE: every sentence below is a fixed literal. The only values ever placed in one are a
 * provider id and a model id, and each must match its strict shape first (closed charset, bounded
 * length, must contain a letter, no "/", spaces, dots in provider ids or anything path-like). A
 * value that fails its shape is left out (model) or drops the sentence to the generic line
 * (provider). No upstream error text, provider message, path, stack, command or log hint can reach
 * a channel through this mapping. Provider refusals have no structured record yet, so they keep the
 * generic line.
 */
export const PLAIN_MODEL_NOT_ALLOWED_TEXT = "That model is not allowed in this configuration.";
const PROVIDER_ID_SHAPE = /^[a-z][a-z0-9_-]{0,31}$/;
const MODEL_ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const PROVIDER_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  "openai-codex": "OpenAI",
  google: "Google",
  "google-gemini-cli": "Google",
  "google-vertex": "Google",
  mistral: "Mistral",
  xai: "xAI",
  groq: "Groq",
  openrouter: "OpenRouter",
  deepseek: "DeepSeek",
  "amazon-bedrock": "Amazon Bedrock",
  "github-copilot": "GitHub Copilot",
};

/** A model id that may be named in a channel sentence (strict shape, see the no-prose rule). */
export function isSafeModelIdForChannel(value: unknown): value is string {
  return typeof value === "string" && MODEL_ID_SHAPE.test(value) && /[A-Za-z]/.test(value);
}

/** A provider id that may be named in a channel sentence (strict shape, see the no-prose rule). */
export function isSafeProviderIdForChannel(value: unknown): value is string {
  return typeof value === "string" && PROVIDER_ID_SHAPE.test(value);
}

function modelNotAllowedSentence(model: unknown): string {
  return isSafeModelIdForChannel(model)
    ? `That model is not allowed in this configuration (${model}).`
    : PLAIN_MODEL_NOT_ALLOWED_TEXT;
}

function credentialsSentence(provider: string): string {
  return `${PROVIDER_DISPLAY_NAMES[provider] ?? provider} rejected the credentials.`;
}

/** The cause sentence for a structured cause, or undefined (the caller keeps today's line). */
export function plainCauseSentence(cause: PlainFailureCause | undefined): string | undefined {
  if (!cause) {
    return undefined;
  }
  if (cause.reason === MODEL_NOT_ALLOWED_REASON) {
    return modelNotAllowedSentence(cause.model);
  }
  if (
    (cause.reason === "auth" || cause.reason === "auth_permanent") &&
    (cause.status === 401 || cause.status === 403) &&
    isSafeProviderIdForChannel(cause.provider)
  ) {
    return credentialsSentence(cause.provider);
  }
  return undefined;
}

/** The structured cause carried by a thrown run error, if any (the error itself only). */
export function plainCauseFromError(error: unknown): PlainFailureCause | undefined {
  if (isModelNotAllowedError(error)) {
    return { reason: MODEL_NOT_ALLOWED_REASON, provider: error.provider, model: error.model };
  }
  // A FailoverError's own fields, read by shape: importing failover-error here would pull the
  // provider helpers into every module that formats a failure line (and reorder their loading).
  if (error instanceof Error && error.name === "FailoverError") {
    const fields = error as Error & {
      reason?: unknown;
      provider?: unknown;
      model?: unknown;
      status?: unknown;
    };
    if (typeof fields.reason !== "string") {
      return undefined;
    }
    return {
      reason: fields.reason,
      provider: typeof fields.provider === "string" ? fields.provider : undefined,
      model: typeof fields.model === "string" ? fields.model : undefined,
      status: typeof fields.status === "number" ? fields.status : undefined,
    };
  }
  return undefined;
}

/**
 * `plainErrors` of the agent that owns the session: agents.list[] entry, else agents.defaults,
 * else true. Only an agent-shaped session key names an owner; anything else keeps today's line.
 */
export function resolvePlainErrorsForSession(
  cfg: OpenClawConfig | undefined,
  sessionKey: string | undefined,
): boolean {
  if (!cfg || !sessionKey || classifySessionKeyShape(sessionKey) !== "agent") {
    return true;
  }
  const agentId = resolveAgentIdFromSessionKey(sessionKey);
  const own = resolveAgentConfig(cfg, agentId)?.plainErrors;
  if (typeof own === "boolean") {
    return own;
  }
  const fallback = cfg.agents?.defaults?.plainErrors;
  return typeof fallback === "boolean" ? fallback : true;
}

// Later hops (reply normalisation, outbound delivery) see the line again without agent context.
// There a cause sentence passes through only if this process built it for a plainErrors=false
// agent; a producer never trusts text that looks like one (it decides from the structured cause).
const emittedCauseSentences = new Set<string>();
const MAX_EMITTED_CAUSE_SENTENCES = 256;

function rememberCauseSentence(line: string): string {
  if (emittedCauseSentences.size >= MAX_EMITTED_CAUSE_SENTENCES) {
    emittedCauseSentences.clear();
  }
  emittedCauseSentences.add(line);
  return line;
}

export function classifyFailure(raw: string): PlainFailureKind {
  const text = raw.trim();
  if (!text) {
    return "generic";
  }
  if (text === PLAIN_UNAVAILABLE_TEXT) {
    return "unavailable";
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
  return kind === "unavailable"
    ? PLAIN_UNAVAILABLE_TEXT
    : kind === "rate_limit"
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
  /**
   * The config and the session whose agent owns the run, to read its `plainErrors` setting.
   * `sessionKey` defaults to ctx.sessionKey. Without it the generic wording applies (today's).
   */
  agent?: { cfg?: OpenClawConfig; sessionKey?: string };
  /** Structured cause from the run result, when the failure came back as payloads, not a throw. */
  cause?: PlainFailureCause;
};

function causeLineFor(error: unknown, ctx: PlainFailureContext | undefined): string | undefined {
  if (!ctx?.agent) {
    return undefined;
  }
  if (resolvePlainErrorsForSession(ctx.agent.cfg, ctx.agent.sessionKey ?? ctx.sessionKey)) {
    return undefined;
  }
  const sentence = plainCauseSentence(ctx.cause ?? plainCauseFromError(error));
  return sentence ? rememberCauseSentence(sentence) : undefined;
}

/**
 * The one line a channel gets for a failed run. Logs the full error (with its stack) unchanged,
 * with the run id, once; an already plain line passes through without a second log entry.
 */
export function toPlainFailureText(error: unknown, ctx?: PlainFailureContext): string {
  if (typeof error === "string" && isConvertedLine(error, ctx)) {
    return error.trim();
  }
  // Classify on the message only: stack frames carry file names and line numbers.
  // plainErrors=false: a structured cause sentence (fixed literal, see the no-prose rule) first.
  const line = causeLineFor(error, ctx) ?? plainLineFor(errorMessage(error));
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

function isConvertedLine(text: string, ctx?: PlainFailureContext): boolean {
  const trimmed = text.trim();
  // The producer (agent context known) always decides from the structured cause; only a later
  // hop passes through a cause sentence, and only one this process built.
  const causeSentencePassThrough = !ctx?.agent && emittedCauseSentences.has(trimmed);
  return (
    trimmed === PLAIN_FAILURE_TEXT ||
    trimmed === PLAIN_RATE_LIMIT_TEXT ||
    trimmed === PLAIN_TIMEOUT_TEXT ||
    trimmed === PLAIN_UNAVAILABLE_TEXT ||
    causeSentencePassThrough ||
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
