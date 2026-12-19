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
  "%s classifier and routed agent use loopback SSE and never send chat",
  async (kind) => {
    const question =
      kind === "direct" ? "What is two plus three?" : "Test Claw, what is two plus three?";
    const ws = await createEmbeddedPiRunnerTestWorkspace("voice-");
    let verdict = "YES",
      finish = "stop";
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
        const small = JSON.parse(body).model === "small";
        for (const [delta, finish_reason] of [
          [
            {
              role: "assistant",
              reasoning_content:
                "Consider whether YES applies to this question before returning the final decision.",
            },
            null,
          ],
          [{ content: small ? verdict : "Five." }, null],
          [{}, small ? finish : "stop"],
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
        await vi.waitFor(() => expect(log).toHaveBeenCalledWith("voice why=playback-complete"));
        log.mockClear();
        say(question);
        await vi.waitFor(() => expect(log).toHaveBeenCalledWith("voice why=playback-complete"), {
          timeout: 30000,
        });
        if (kind === "direct") {
          expect(hits).toHaveLength(1);
          expect(JSON.parse(hits[0]).model).toBe("large");
          expect(hits[0]).toContain(question);
          expect(synthesize.mock.calls.map(([text]) => text)).toEqual(["I am listening.", "Five."]);
          expect(send).not.toHaveBeenCalled();
          expect(fail).not.toHaveBeenCalled();
          return;
        }
        expect(hits).toHaveLength(2);
        const request = JSON.parse(hits[0]);
        expect(request.max_tokens ?? request.max_completion_tokens).toBe(256);
        expect(hits[0]).toContain("TestClaw");
        expect(hits[1]).toContain("speaker-2");
        expect(hits[1]).toContain(question);
        expect(hits[0]).toContain("quoted words");
        expect(hits[0].includes("same caller just switched")).toBe(kind === "group");
        expect(JSON.parse(hits[1]).tools ?? []).toEqual([]);
        expect(synthesize.mock.calls.map(([text]) => text)).toEqual(["I am listening.", "Five."]);
        expect(frame).toHaveBeenLastCalledWith(2, Buffer.alloc(1920, 1));
        for (const [answer, reason, outcome] of [
          ["NO", "stop", "no"],
          ["YES?", "stop", "invalid"],
          ["", "stop", "invalid"],
          ["YES", "length", "truncated"],
        ]) {
          verdict = answer;
          finish = reason;
          log.mockClear();
          say("They mentioned Test Claw yesterday.");
          await vi.waitFor(() =>
            expect(log).toHaveBeenCalledWith(`voice why=classification-${outcome}`),
          );
          expect(JSON.stringify(log.mock.calls)).not.toMatch(
            /speaker-2|Test Claw|Consider whether/,
          );
        }
        expect(hits).toHaveLength(6);
        expect(send).not.toHaveBeenCalled();
        expect(frame).toHaveBeenCalledTimes(2);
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
