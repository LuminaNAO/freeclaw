import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { validateConfigObject } from "../config/config.js";
import { FIELD_HELP } from "../config/schema.help.js";
import { FIELD_LABELS } from "../config/schema.labels.js";
import { PLAIN_UNAVAILABLE_TEXT, toPlainFailureText } from "./plain-failure.js";
import {
  beginProviderRetryAttempt,
  createProviderRetryBudget,
  ensureProviderRetryFetchGuard,
  guardProviderResponse,
  resolveProviderRetryLimits,
  retryAfterMsOf,
  runWithProviderRetryBudget,
} from "./provider-retry-guard.js";

const res = (status: number, headers: Record<string, string> = {}) =>
  new Response("{}", { status, headers });

describe("provider retry guard", () => {
  it("reads retry-after-ms, retry-after seconds and an HTTP date", () => {
    const now = Date.parse("2026-12-13T12:00:00Z");
    expect(retryAfterMsOf(new Headers({ "retry-after": "2" }), now)).toBe(2_000);
    expect(retryAfterMsOf(new Headers({ "retry-after-ms": "1500" }), now)).toBe(1_500);
    expect(
      retryAfterMsOf(new Headers({ "retry-after": "Sun, 13 Dec 2026 13:00:00 GMT" }), now),
    ).toBe(3_600_000);
    expect(retryAfterMsOf(new Headers({}), now)).toBeUndefined();
    expect(retryAfterMsOf(new Headers({ "retry-after": "soon" }), now)).toBeUndefined();
  });

  it("defaults: 30 s per wait, 120 s per turn; configurable", () => {
    expect(resolveProviderRetryLimits(undefined)).toEqual({
      maxWaitMs: 30_000,
      maxTotalMs: 120_000,
    });
    expect(
      resolveProviderRetryLimits({
        agents: { defaults: { providerRetry: { maxWaitSeconds: 5, maxTotalSeconds: 20 } } },
      }),
    ).toEqual({ maxWaitMs: 5_000, maxTotalMs: 20_000 });
  });

  it("a wait under the caps passes through and counts against the turn; over a cap gives up with x-should-retry: false", () => {
    const budget = createProviderRetryBudget({ provider: "p", fallbackConfigured: true });
    const ok = guardProviderResponse(budget, res(503, { "retry-after": "2" }));
    expect(ok.headers.get("x-should-retry")).toBeNull();
    expect(budget.waitedMs).toBe(2_000);
    const giveUps: string[] = [];
    budget.onGiveUp = (g) => giveUps.push(`${g.status} ${g.retryAfterSeconds} ${g.cap}`);
    const no = guardProviderResponse(budget, res(429, { "retry-after": "86400" }));
    expect(no.status).toBe(429);
    expect(no.headers.get("x-should-retry")).toBe("false");
    expect(giveUps).toEqual(["429 86400 wait"]);
    expect(budget.attemptGiveUps[0]?.action).toMatch(/configured model fallbacks/);
  });

  it("the turn total: waits that each fit stop once their sum would pass maxTotal", () => {
    const budget = createProviderRetryBudget({
      cfg: { agents: { defaults: { providerRetry: { maxWaitSeconds: 30, maxTotalSeconds: 3 } } } },
      provider: "p",
      fallbackConfigured: false,
    });
    expect(
      guardProviderResponse(budget, res(503, { "retry-after": "2" })).headers.get("x-should-retry"),
    ).toBeNull();
    const second = guardProviderResponse(budget, res(503, { "retry-after": "2" }));
    expect(second.headers.get("x-should-retry")).toBe("false");
    expect(budget.attemptGiveUps[0]).toMatchObject({
      cap: "total",
      status: 503,
      retryAfterSeconds: 2,
    });
    expect(budget.attemptGiveUps[0]?.action).toMatch(/plain unavailable error/);
  });

  it("success, non-retried statuses and answers without retry-after are untouched", () => {
    const budget = createProviderRetryBudget({ provider: "p", fallbackConfigured: false });
    for (const r of [
      res(200, { "retry-after": "86400" }),
      res(400, { "retry-after": "86400" }),
      res(503),
    ]) {
      expect(guardProviderResponse(budget, r)).toBe(r);
    }
    expect(budget.attemptGiveUps).toEqual([]);
  });

  describe("the fetch guard", () => {
    const original = globalThis.fetch;
    let calls: string[];
    beforeEach(() => {
      calls = [];
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        calls.push(
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        );
        return res(503, { "retry-after": "86400" });
      }) as unknown as typeof fetch;
      ensureProviderRetryFetchGuard();
    });
    afterEach(() => {
      globalThis.fetch = original;
    });

    it("guards only the current model's origin inside a run budget", async () => {
      const budget = createProviderRetryBudget({ provider: "p", fallbackConfigured: false });
      beginProviderRetryAttempt(budget, { provider: "p", baseUrl: "http://127.0.0.1:9/v1" });
      await runWithProviderRetryBudget(budget, async () => {
        const model = await fetch("http://127.0.0.1:9/v1/chat/completions");
        expect(model.headers.get("x-should-retry")).toBe("false");
        const tool = await fetch("http://127.0.0.1:10/other");
        expect(tool.headers.get("x-should-retry")).toBeNull();
      });
      const outside = await fetch("http://127.0.0.1:9/v1/chat/completions");
      expect(outside.headers.get("x-should-retry")).toBeNull();
      expect(calls).toHaveLength(3);
    });

    it("is installed once", () => {
      const first = globalThis.fetch;
      ensureProviderRetryFetchGuard();
      expect(globalThis.fetch).toBe(first);
    });
  });
});

describe("the plain unavailable line", () => {
  it("passes through as is (one plain sentence, no second log entry)", () => {
    expect(toPlainFailureText(PLAIN_UNAVAILABLE_TEXT)).toBe(PLAIN_UNAVAILABLE_TEXT);
    expect(PLAIN_UNAVAILABLE_TEXT).toBe("The model is unavailable right now, try again later.");
  });
});

describe("agents.defaults.providerRetry config", () => {
  it("accepts non-negative integer seconds; rejects anything else", () => {
    expect(
      validateConfigObject({
        agents: { defaults: { providerRetry: { maxWaitSeconds: 30, maxTotalSeconds: 120 } } },
      }).ok,
    ).toBe(true);
    expect(validateConfigObject({ agents: { defaults: { providerRetry: {} } } }).ok).toBe(true);
    expect(
      validateConfigObject({ agents: { defaults: { providerRetry: { maxWaitSeconds: -1 } } } }).ok,
    ).toBe(false);
    expect(
      validateConfigObject({ agents: { defaults: { providerRetry: { maxWaitSeconds: "30" } } } })
        .ok,
    ).toBe(false);
    expect(validateConfigObject({ agents: { defaults: { providerRetry: { other: 1 } } } }).ok).toBe(
      false,
    );
  });

  it("documents and labels every key", () => {
    for (const key of [
      "agents.defaults.providerRetry",
      "agents.defaults.providerRetry.maxWaitSeconds",
      "agents.defaults.providerRetry.maxTotalSeconds",
    ]) {
      expect(FIELD_HELP[key], key).toBeDefined();
      expect(FIELD_LABELS[key], key).toBeDefined();
    }
  });
});
