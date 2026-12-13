/**
 * A 429/5xx with a long `retry-after` must never hold a session.
 *
 * The provider SDKs (openai, anthropic) retry 408/409/429/5xx inside one request and sleep for the
 * server's `retry-after` (the openai SDK for any value, without an abort signal). An upstream that
 * answers "no subscription available, retry after <hours>" therefore parked the run, its session
 * lane and its session write lock for hours. This guard bounds every such wait for model requests
 * made inside an embedded run:
 *
 * - one wait at most `maxWaitSeconds` (default 30 s), all waits of a turn at most `maxTotalSeconds`
 *   (default 120 s);
 * - above either cap the response is handed to the SDK with `x-should-retry: false` (both SDKs obey
 *   it), so the request fails at once with the provider's own error; the run then counts it as
 *   "unavailable now": no retry of the turn, the configured model fallbacks, else one plain line;
 * - one log line per give-up: provider, status, retry-after seconds, what was done.
 *
 * Scope: only requests to the current model's origin, only inside a run's budget (AsyncLocalStorage),
 * so a tool's own HTTP calls are never touched.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { OpenClawConfig } from "../config/config.js";
import { createSubsystemLogger } from "../logging/subsystem.js";

export const DEFAULT_PROVIDER_RETRY_MAX_WAIT_SECONDS = 30;
export const DEFAULT_PROVIDER_RETRY_MAX_TOTAL_SECONDS = 120;

const log = createSubsystemLogger("agent/provider-retry");

// Statuses the provider SDKs retry on their own (see their shouldRetry).
const SDK_RETRIED_STATUS = (status: number) =>
  status === 408 || status === 409 || status === 429 || status >= 500;

export type ProviderRetryGiveUp = {
  provider: string;
  status: number;
  retryAfterSeconds: number;
  /** "wait" = this one wait is over the cap; "total" = the turn's waits would exceed the total. */
  cap: "wait" | "total";
  action: string;
};

export type ProviderRetryBudget = {
  readonly maxWaitMs: number;
  readonly maxTotalMs: number;
  /** Waits allowed so far in this turn (ms). */
  waitedMs: number;
  /** Set per attempt by the runner. */
  provider: string;
  modelOrigin: string | null;
  fallbackConfigured: boolean;
  /** Give-ups of the current attempt (reset by beginAttempt). */
  attemptGiveUps: ProviderRetryGiveUp[];
  /** Called on a give-up (the attempt turns its own auto-retry off). */
  onGiveUp?: (giveUp: ProviderRetryGiveUp) => void;
};

function positiveSeconds(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

export function resolveProviderRetryLimits(cfg: OpenClawConfig | undefined): {
  maxWaitMs: number;
  maxTotalMs: number;
} {
  const raw = cfg?.agents?.defaults?.providerRetry;
  return {
    maxWaitMs: positiveSeconds(raw?.maxWaitSeconds, DEFAULT_PROVIDER_RETRY_MAX_WAIT_SECONDS) * 1000,
    maxTotalMs:
      positiveSeconds(raw?.maxTotalSeconds, DEFAULT_PROVIDER_RETRY_MAX_TOTAL_SECONDS) * 1000,
  };
}

export function createProviderRetryBudget(params: {
  cfg?: OpenClawConfig;
  provider: string;
  fallbackConfigured: boolean;
}): ProviderRetryBudget {
  const { maxWaitMs, maxTotalMs } = resolveProviderRetryLimits(params.cfg);
  return {
    maxWaitMs,
    maxTotalMs,
    waitedMs: 0,
    provider: params.provider,
    modelOrigin: null,
    fallbackConfigured: params.fallbackConfigured,
    attemptGiveUps: [],
  };
}

/** Start an attempt: the provider and model origin it calls; its give-ups start empty. */
export function beginProviderRetryAttempt(
  budget: ProviderRetryBudget,
  params: { provider: string; baseUrl?: string },
): void {
  budget.provider = params.provider;
  budget.modelOrigin = originOf(params.baseUrl);
  budget.attemptGiveUps = [];
  budget.onGiveUp = undefined;
}

const scope = new AsyncLocalStorage<ProviderRetryBudget>();

/** Run `fn` with `budget` as the provider retry budget of every model request it makes. */
export function runWithProviderRetryBudget<T>(budget: ProviderRetryBudget, fn: () => T): T {
  return scope.run(budget, fn);
}

export function currentProviderRetryBudget(): ProviderRetryBudget | undefined {
  return scope.getStore();
}

function originOf(url: unknown): string | null {
  if (typeof url !== "string" || !url) {
    return null;
  }
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function requestUrl(input: RequestInfo | URL): string | null {
  if (typeof input === "string") {
    return input;
  }
  if (input instanceof URL) {
    return input.href;
  }
  return typeof input.url === "string" ? input.url : null;
}

/**
 * The wait a response asks for, in ms (`retry-after-ms`, else `retry-after` as seconds or an
 * HTTP date), or undefined when it names none.
 */
export function retryAfterMsOf(headers: Headers, now = Date.now()): number | undefined {
  const ms = headers.get("retry-after-ms");
  if (ms !== null && ms.trim() !== "") {
    const n = Number(ms);
    if (Number.isFinite(n) && n >= 0) {
      return n;
    }
  }
  const raw = headers.get("retry-after");
  if (raw === null || raw.trim() === "") {
    return undefined;
  }
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) {
    return Math.max(0, seconds * 1000);
  }
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
}

const GUARDED = Symbol.for("openclaw.providerRetryGuard.fetch");
const GAVE_UP = Symbol.for("openclaw.providerRetryGuard.gaveUp");

type GuardedFetch = typeof fetch & { [GUARDED]?: true };

function giveUpAction(budget: ProviderRetryBudget): string {
  return budget.fallbackConfigured
    ? "not waiting; the turn moves to the configured model fallbacks"
    : "not waiting; the turn ends with the plain unavailable error";
}

/**
 * Decide one response. Returns the response the caller gets: unchanged, or (a give-up) the same
 * status and body with `x-should-retry: false`.
 */
export function guardProviderResponse(
  budget: ProviderRetryBudget,
  response: Response,
  now = Date.now(),
): Response {
  if (response.ok || !SDK_RETRIED_STATUS(response.status) || (response as never)[GAVE_UP]) {
    return response;
  }
  const waitMs = retryAfterMsOf(response.headers, now);
  if (waitMs === undefined) {
    return response; // the SDK's own short backoff (bounded)
  }
  const overWait = waitMs > budget.maxWaitMs;
  const overTotal = !overWait && budget.waitedMs + waitMs > budget.maxTotalMs;
  if (!overWait && !overTotal) {
    budget.waitedMs += waitMs;
    return response;
  }
  const giveUp: ProviderRetryGiveUp = {
    provider: budget.provider,
    status: response.status,
    retryAfterSeconds: Math.round(waitMs / 1000),
    cap: overWait ? "wait" : "total",
    action: giveUpAction(budget),
  };
  budget.attemptGiveUps.push(giveUp);
  log.warn(
    `provider ${giveUp.provider} answered ${giveUp.status} with retry-after ${giveUp.retryAfterSeconds}s ` +
      `(over the ${overWait ? `${Math.round(budget.maxWaitMs / 1000)}s wait` : `${Math.round(budget.maxTotalMs / 1000)}s turn`} cap): ${giveUp.action}`,
  );
  try {
    budget.onGiveUp?.(giveUp);
  } catch {
    // the attempt's hook never decides the response
  }
  const headers = new Headers(response.headers);
  headers.set("x-should-retry", "false");
  const out = new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
  Object.defineProperty(out, GAVE_UP, { value: true });
  return out;
}

/**
 * Install the guard on the process fetch (idempotent; re-installs over a fetch that replaced it).
 * Outside a run budget, or for any request that is not to the current model's origin, it is a
 * plain pass-through.
 */
export function ensureProviderRetryFetchGuard(): void {
  const current = globalThis.fetch as GuardedFetch | undefined;
  if (typeof current !== "function" || current[GUARDED]) {
    return;
  }
  const inner = current;
  const guarded = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await inner(input, init);
    const budget = scope.getStore();
    if (!budget || !budget.modelOrigin) {
      return response;
    }
    if (originOf(requestUrl(input)) !== budget.modelOrigin) {
      return response;
    }
    return guardProviderResponse(budget, response);
  }) as GuardedFetch;
  Object.assign(guarded, inner);
  Object.defineProperty(guarded, GUARDED, { value: true });
  globalThis.fetch = guarded;
}
