import fs from "node:fs/promises";
import http from "node:http";
import { it, expect, vi } from "vitest";
import {
  createEmbeddedPiRunnerTestWorkspace,
  cleanupEmbeddedPiRunnerTestWorkspace,
} from "../agents/test-helpers/pi-embedded-runner-e2e-fixtures.js";
import { createVoiceSession } from "../call-notes/voice.js";
import { voiceOps } from "./voice-ops.js";

const send = vi.hoisted(() => vi.fn());
vi.mock("./send.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./send.js")>()),
  sendMessageSignal: send,
}));

it.each(["direct", "group"] as const)(
  "%s routed agent use loopback SSE and never send chat",
  async (kind) => {
    const question =
      kind === "direct" ? "What is two plus three?" : "Test Claw, what is two plus three?";
    const ws = await createEmbeddedPiRunnerTestWorkspace("voice-");
    const log = vi.fn(),
      fail = vi.fn();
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
          [{ role: "assistant", content: "Five." }, null],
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
        settings: { name: "TestClaw", classifierModel: "upstream/small" },
        conversation:
          kind === "direct"
            ? { kind, peer: { id: "speaker-2" } }
            : { kind: "group", groupId: "Z3JvdXA=" },
        log,
        fail,
        allowed: async () => true,
        transcribe: async (file) => {
          const wav = await fs.readFile(file);
          expect(wav.readUInt32LE(40)).toBe(16002);
          expect(
            wav
              .subarray(44)
              .equals(
                Buffer.concat([Buffer.alloc(8000), Buffer.from([12, 34]), Buffer.alloc(8000)]),
              ),
          ).toBe(true);
          return { text: "question" };
        },
        cfg: {
          agents: {
            list: [{ id: "main", agentDir: ws.agentDir, workspace: ws.workspaceDir }],
            defaults: { model: { primary: "upstream/sonnet" } },
          },
          messages: { tts: { kokoro: { enabled: true, scriptPath: "/unused" } } },
          models: {
            providers: {
              upstream: {
                api: "openai-completions",
                apiKey: "fixture",
                baseUrl: `http://127.0.0.1:${port}/v1`,
                models: ["small", "sonnet"].map((id) => ({
                  id,
                  name: id,
                  input: ["text"],
                  reasoning: id === "small",
                  contextWindow: 32000,
                  maxTokens: 256,
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                })),
              },
            },
          },
        },
      });
      await expect(
        ops.transcribe(Buffer.from([12, 34]), new AbortController().signal),
      ).resolves.toBe("question");
      const frame = vi.fn(),
        synthesize = vi.fn(async (_text: string) => Buffer.alloc(1920, 1));
      const session = createVoiceSession(
        { speaker: () => "speaker-2", frame, stop: vi.fn(), settleMs: 0 },
        {
          ...ops,
          transcribe: async (pcm) => pcm.toString(),
          synthesize,
        },
      );
      const say = (text: string) => {
        session.interrupt();
        session.turn(Buffer.from(text), 0, 100);
      };
      try {
        say("interactive mode on");
        await vi.waitFor(() => expect(log).toHaveBeenCalledWith("voice why=ready"));
        log.mockClear();
        say(question);
        await vi.waitFor(() => expect(log).toHaveBeenCalledWith("voice why=playback-complete"), {
          timeout: 30000,
        });
        expect(hits).toHaveLength(1);
        expect(JSON.parse(hits[0]).model).toBe("sonnet");
        expect(hits[0]).toContain(question);
        expect(synthesize.mock.calls.map(([text]) => text)).toEqual([
          "Interactive mode enabled, building context",
          "Agent ready",
          "Five.",
        ]);
        expect(send).not.toHaveBeenCalled();
        expect(fail).not.toHaveBeenCalled();
      } finally {
        session.close();
      }
    } finally {
      server.close();
      await cleanupEmbeddedPiRunnerTestWorkspace(ws);
    }
  },
  60000,
);
