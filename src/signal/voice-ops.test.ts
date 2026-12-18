import http from "node:http";
import { it, expect, vi } from "vitest";
import {
  createEmbeddedPiRunnerTestWorkspace,
  cleanupEmbeddedPiRunnerTestWorkspace,
} from "../agents/test-helpers/pi-embedded-runner-e2e-fixtures.js";
import { voiceOps } from "./voice-ops.js";

it("runs the classifier and routed embedded agent against only a loopback SSE fixture", async () => {
  const ws = await createEmbeddedPiRunnerTestWorkspace("voice-");
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (b) => {
      body += b;
    });
    req.on("end", () => {
      hits.push(body);
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const [delta, finish_reason] of [
        [{ role: "assistant", content: hits.length === 1 ? "YES" : "Here is the weather." }, null],
        [{}, "stop"],
      ]) {
        res.write(
          `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
        );
      }
      res.end("data: [DONE]\n\n");
    });
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const ops = voiceOps({
      root: ws.tempRoot,
      accountId: "test",
      settings: { classifierModel: "upstream/small" },
      conversation: { kind: "group", groupId: "Z3JvdXA=" },
      log: vi.fn(),
      fail: vi.fn(),
      allowed: async () => true,
      transcribe: async () => ({ text: "question" }),
      cfg: {
        agents: {
          list: [{ id: "main", agentDir: ws.agentDir, workspace: ws.workspaceDir }],
          defaults: { model: { primary: "upstream/large" } },
        },
        messages: { tts: { kokoro: { enabled: true, scriptPath: "/unused" } } },
        models: {
          providers: {
            upstream: {
              api: "openai-completions",
              apiKey: "fixture",
              baseUrl: `http://127.0.0.1:${port}/v1`,
              models: ["small", "large"].map((id) => ({
                id,
                name: id,
                input: ["text"],
                reasoning: false,
                contextWindow: 32000,
                maxTokens: 256,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              })),
            },
          },
        },
      },
    });
    const q = {
      speaker: "speaker-2",
      history: ["prior question"],
      text: "What is the weather?",
      signal: new AbortController().signal,
    };
    expect(await ops.addressed(q)).toBe(true);
    const clauses: string[] = [];
    await ops.answer(q, (t) => clauses.push(t));
    expect(clauses.join(" ")).toBe("Here is the weather.");
    expect(hits).toHaveLength(2);
    expect(hits[1]).toContain("speaker-2");
    expect(hits[1]).toContain("prior question");
    expect(JSON.parse(hits[1]).tools ?? []).toEqual([]);
  } finally {
    server.close();
    await cleanupEmbeddedPiRunnerTestWorkspace(ws);
  }
}, 60000);
