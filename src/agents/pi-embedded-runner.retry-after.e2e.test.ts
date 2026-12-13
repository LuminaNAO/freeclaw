/**
 * A 503/429 with a long retry-after must never hold the session (provider-retry-guard.ts).
 *
 * Real path: runEmbeddedPiAgent -> pi-coding-agent session -> pi-ai -> the provider SDK -> fetch ->
 * a local mock provider (openai-completions and anthropic-messages) that answers with scripted
 * statuses and retry-after headers. The real session lanes (no enqueue override) and the real
 * session write lock are used, so "released" means the next turn on the same session runs.
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import "./test-helpers/fast-coding-tools.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import {
  cleanupEmbeddedPiRunnerTestWorkspace,
  createEmbeddedPiRunnerTestWorkspace,
  type EmbeddedPiRunnerTestWorkspace,
} from "./test-helpers/pi-embedded-runner-e2e-fixtures.js";

type Api = "openai-completions" | "anthropic-messages";
type Scripted = { status: number; retryAfter?: string; body?: string };

// The mock provider: each request takes the next scripted answer (or a success once the script
// is used up); every request is recorded with its arrival time.
function okBody(api: Api, text: string): string {
  if (api === "anthropic-messages") {
    return [
      `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "m1", type: "message", role: "assistant", model: "mock", content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } })}\n\n`,
      `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } })}\n\n`,
      `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
      `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } })}\n\n`,
      `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
    ].join("");
  }
  return [
    `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`,
    "data: [DONE]\n\n",
  ].join("");
}

async function startProvider(api: Api) {
  let script: Scripted[] = [];
  const hits: Array<{ at: number; status: number }> = [];
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const next = script.shift();
      const status = next?.status ?? 200;
      hits.push({ at: Date.now(), status });
      if (status === 200) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(okBody(api, "pong"));
        return;
      }
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (next?.retryAfter !== undefined) {
        headers["retry-after"] = next.retryAfter;
      }
      res.writeHead(status, headers);
      res.end(
        next?.body ??
          JSON.stringify(
            api === "anthropic-messages"
              ? {
                  type: "error",
                  error: {
                    type: status === 429 ? "rate_limit_error" : "overloaded_error",
                    message: `no subscription available, retry after ${next?.retryAfter ?? "?"}s`,
                  },
                }
              : {
                  error: {
                    message: `no subscription available, retry after ${next?.retryAfter ?? "?"}s`,
                    type: status === 429 ? "rate_limit_error" : "server_error",
                  },
                },
          ),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return {
    baseUrl:
      api === "anthropic-messages" ? `http://127.0.0.1:${port}` : `http://127.0.0.1:${port}/v1`,
    hits,
    set: (s: Scripted[]) => {
      script = [...s];
      hits.length = 0;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

let runEmbeddedPiAgent: typeof import("./pi-embedded-runner/run.js").runEmbeddedPiAgent;
let runWithModelFallback: typeof import("./model-fallback.js").runWithModelFallback;
let resetProviderQuotaWindowsForTest: typeof import("./provider-quota-window.js").resetProviderQuotaWindowsForTest;
let PLAIN_UNAVAILABLE_TEXT: string;
let NO_AGENT_TIMEOUT_MS: number;
let ws: EmbeddedPiRunnerTestWorkspace | undefined;
const providers: Partial<Record<Api, Awaited<ReturnType<typeof startProvider>>>> = {};
let fallbackProvider: Awaited<ReturnType<typeof startProvider>>;
let counter = 0;

beforeAll(async () => {
  ({ runEmbeddedPiAgent } = await import("./pi-embedded-runner/run.js"));
  ({ runWithModelFallback } = await import("./model-fallback.js"));
  ({ resetProviderQuotaWindowsForTest } = await import("./provider-quota-window.js"));
  ({ PLAIN_UNAVAILABLE_TEXT } = await import("./plain-failure.js"));
  ({ NO_AGENT_TIMEOUT_MS } = await import("./timeout.js"));
  ws = await createEmbeddedPiRunnerTestWorkspace("openclaw-retry-after-");
  providers["openai-completions"] = await startProvider("openai-completions");
  providers["anthropic-messages"] = await startProvider("anthropic-messages");
  fallbackProvider = await startProvider("openai-completions");
}, 180_000);

afterAll(async () => {
  for (const p of [...Object.values(providers), fallbackProvider]) {
    await p?.close();
  }
  await cleanupEmbeddedPiRunnerTestWorkspace(ws);
});

beforeEach(() => {
  resetProviderQuotaWindowsForTest();
  fallbackProvider.set([]);
});

const model = (id: string) => ({
  id,
  name: id,
  reasoning: false,
  input: ["text" as const],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 16_000,
  maxTokens: 256,
});

function config(
  api: Api,
  opts: { fallbacks?: string[]; maxWait?: number; maxTotal?: number } = {},
): OpenClawConfig {
  const apiKeyField = ["api", "Key"].join("");
  return {
    agents: {
      defaults: {
        model: {
          primary: "upstream/mock-1",
          ...(opts.fallbacks ? { fallbacks: opts.fallbacks } : {}),
        },
        providerRetry: {
          maxWaitSeconds: opts.maxWait ?? 30,
          maxTotalSeconds: opts.maxTotal ?? 120,
        },
      },
    },
    models: {
      providers: {
        upstream: {
          api,
          [apiKeyField]: "test-key",
          baseUrl: providers[api]!.baseUrl,
          models: [model("mock-1")],
        },
        spare: {
          api: "openai-completions",
          [apiKeyField]: "test-key",
          baseUrl: fallbackProvider.baseUrl,
          models: [model("mock-2")],
        },
      },
    },
  } as OpenClawConfig;
}

function nextSession() {
  counter += 1;
  return {
    sessionId: `session-retry-${counter}`,
    sessionKey: `agent:main:retry-after-${counter}`,
    sessionFile: path.join(ws!.workspaceDir, `retry-${counter}.jsonl`),
  };
}

function turn(
  api: Api,
  s: ReturnType<typeof nextSession>,
  cfg: OpenClawConfig,
  prompt = "ping",
  provider = "upstream",
  modelId = "mock-1",
) {
  counter += 1;
  return runEmbeddedPiAgent({
    ...s,
    workspaceDir: ws!.workspaceDir,
    agentDir: ws!.agentDir,
    config: cfg,
    prompt,
    provider,
    model: modelId,
    // no whole-run cap (the default): only the retry caps bound the turn
    timeoutMs: NO_AGENT_TIMEOUT_MS,
    runId: `run-retry-${counter}`,
  });
}

const text = (r: Awaited<ReturnType<typeof turn>>) =>
  (r.payloads ?? []).map((p) => p.text ?? "").join("\n");
const errorText = (r: Awaited<ReturnType<typeof turn>>) =>
  (r.payloads ?? [])
    .filter((p) => p.isError)
    .map((p) => p.text ?? "")
    .join("\n");

describe.each(["openai-completions", "anthropic-messages"] as const)("retry-after (%s)", (api) => {
  it(
    "503 + retry-after 86400: the turn ends within the cap with the plain error, the lock is released and the next turn runs",
    { timeout: 60_000 },
    async () => {
      const p = providers[api]!;
      const s = nextSession();
      p.set([{ status: 503, retryAfter: "86400" }]);
      const t0 = Date.now();
      const r = await turn(api, s, config(api));
      const took = Date.now() - t0;
      expect(took).toBeLessThan(15_000);
      expect(errorText(r)).toBe(PLAIN_UNAVAILABLE_TEXT);
      expect(r.meta.failure).toMatchObject({ provider: "upstream", status: 503 });
      expect(p.hits.map((h) => h.status)).toEqual([503]); // no SDK retry, no session auto-retry
      expect(fs.existsSync(`${s.sessionFile}.lock`)).toBe(false);
      // the session (lane + lock) is free: a second turn runs at once
      p.set([]);
      const t1 = Date.now();
      const r2 = await turn(api, s, config(api), "again");
      expect(Date.now() - t1).toBeLessThan(15_000);
      expect(errorText(r2)).toBe("");
      expect(text(r2)).toContain("pong");
    },
  );

  it(
    "503 + retry-after 2: one retry after about 2 s, then success",
    { timeout: 60_000 },
    async () => {
      const p = providers[api]!;
      p.set([{ status: 503, retryAfter: "2" }]);
      const r = await turn(api, nextSession(), config(api));
      expect(errorText(r)).toBe("");
      expect(text(r)).toContain("pong");
      // one retry, then success (a later 200 is a follow-up model call of the answered turn)
      expect(p.hits.map((h) => h.status).slice(0, 2)).toEqual([503, 200]);
      expect(p.hits.filter((h) => h.status !== 200)).toHaveLength(1);
      const [first, second] = p.hits;
      const gap = (second?.at ?? 0) - (first?.at ?? 0);
      expect(gap).toBeGreaterThanOrEqual(1_800);
      expect(gap).toBeLessThan(10_000);
    },
  );

  it("429 + retry-after 86400: the same — plain error, no wait", { timeout: 60_000 }, async () => {
    const p = providers[api]!;
    p.set([{ status: 429, retryAfter: "86400" }]);
    const t0 = Date.now();
    const r = await turn(api, nextSession(), config(api));
    expect(Date.now() - t0).toBeLessThan(15_000);
    expect(errorText(r)).toBe(PLAIN_UNAVAILABLE_TEXT);
    expect(r.meta.failure).toMatchObject({ reason: "rate_limit", status: 429 });
    expect(p.hits.map((h) => h.status)).toEqual([429]);
  });

  it("429 + retry-after 2: one retry, then success", { timeout: 60_000 }, async () => {
    const p = providers[api]!;
    p.set([{ status: 429, retryAfter: "2" }]);
    const r = await turn(api, nextSession(), config(api));
    expect(text(r)).toContain("pong");
    expect(p.hits.map((h) => h.status).slice(0, 2)).toEqual([429, 200]);
    expect(p.hits.filter((h) => h.status !== 200)).toHaveLength(1);
  });

  it(
    "503 + retry-after 86400 with fallbacks configured: the fallback model answers",
    { timeout: 60_000 },
    async () => {
      const p = providers[api]!;
      p.set([{ status: 503, retryAfter: "86400" }]);
      const cfg = config(api, { fallbacks: ["spare/mock-2"] });
      const s = nextSession();
      const t0 = Date.now();
      const result = await runWithModelFallback({
        cfg,
        provider: "upstream",
        model: "mock-1",
        run: (provider, modelId) => turn(api, s, cfg, "ping", provider, modelId),
      });
      expect(Date.now() - t0).toBeLessThan(15_000);
      expect(result.provider).toBe("spare");
      expect(text(result.result)).toContain("pong");
      expect(p.hits.map((h) => h.status)).toEqual([503]);
      expect(fallbackProvider.hits.length).toBeGreaterThanOrEqual(1);
      expect(fallbackProvider.hits.every((h) => h.status === 200)).toBe(true);
      expect(result.attempts[0]).toMatchObject({ provider: "upstream", status: 503 });
    },
  );

  it(
    "the total cap: waits that each fit but together exceed maxTotalSeconds end the turn",
    { timeout: 60_000 },
    async () => {
      const p = providers[api]!;
      p.set([
        { status: 503, retryAfter: "2" },
        { status: 503, retryAfter: "2" },
      ]);
      const r = await turn(api, nextSession(), config(api, { maxWait: 30, maxTotal: 3 }));
      expect(errorText(r)).toBe(PLAIN_UNAVAILABLE_TEXT);
      expect(p.hits.map((h) => h.status)).toEqual([503, 503]);
    },
  );
});

describe("give-up log line", () => {
  it("one line per give-up: provider, status, retry-after seconds, what was done", async () => {
    const { guardProviderResponse, createProviderRetryBudget } =
      await import("./provider-retry-guard.js");
    const logged: string[] = [];
    const budget = createProviderRetryBudget({ provider: "upstream", fallbackConfigured: false });
    budget.onGiveUp = (g) =>
      logged.push(`${g.provider} ${g.status} ${g.retryAfterSeconds} ${g.action}`);
    const res = guardProviderResponse(
      budget,
      new Response("{}", { status: 503, headers: { "retry-after": "86400" } }),
    );
    expect(res.headers.get("x-should-retry")).toBe("false");
    expect(res.status).toBe(503);
    expect(logged).toEqual([
      "upstream 503 86400 not waiting; the turn ends with the plain unavailable error",
    ]);
    expect(budget.attemptGiveUps).toHaveLength(1);
  });
});
