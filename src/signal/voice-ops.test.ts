import fs from "node:fs/promises";
import http from "node:http";
import { it, expect, vi } from "vitest";
import {
  createEmbeddedPiRunnerTestWorkspace,
  cleanupEmbeddedPiRunnerTestWorkspace,
} from "../agents/test-helpers/pi-embedded-runner-e2e-fixtures.js";
import { createVoiceSession } from "../call-notes/voice.js";
import { resolveSignalInboundRoute } from "./inbound-route.js";
import { visibleSignalTurns } from "./voice-context.js";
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
    let revoked = false;
    await fs.writeFile(`${ws.workspaceDir}/sessions.jsonl`, "fixture-content");
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (b) => {
        body += b;
      });
      req.on("end", () => {
        hits.push(body);
        res.writeHead(200, { "content-type": "text/event-stream" });
        const tool = hits.length === 4 || hits.length === 6 || hits.length === 8;
        if (hits.length === 8) {
          revoked = true;
        }
        for (const [delta, finish_reason] of tool
          ? [
              [
                {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: `call_${hits.length}`,
                      type: "function",
                      function: {
                        name: "read",
                        arguments: JSON.stringify({
                          path:
                            hits.length === 6 ? `${ws.tempRoot}/existing.jsonl` : "sessions.jsonl",
                        }),
                      },
                    },
                  ],
                },
                null,
              ],
              [{}, "tool_calls"],
            ]
          : [
              [
                {
                  role: "assistant",
                  content:
                    hits.length === 1
                      ? "chat summary"
                      : hits.length === 2
                        ? "call summary"
                        : "Five.",
                },
                null,
              ],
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
      const store = `${ws.tempRoot}/sessions.json`;
      const key = resolveSignalInboundRoute({
        cfg: {},
        accountId: "test",
        isGroup: kind === "group",
        groupId: kind === "group" ? "Z3JvdXA=" : undefined,
        senderPeerId: "uuid:speaker-2",
      }).sessionKey;
      await fs.writeFile(
        store,
        JSON.stringify({
          [key]: { sessionId: "existing", updatedAt: 1, summary: "private-summary" },
        }),
      );
      await fs.writeFile(`${ws.tempRoot}/existing.jsonl`, "private-unsent");
      const before = visibleSignalTurns("test");
      const target = kind === "group" ? "group:Z3JvdXA=" : "signal:uuid:SPEAKER-2";
      before.append(store, key, target, "peer", "visible-context");
      before.append(store, key, "signal:another", "peer", "foreign-peer");
      visibleSignalTurns("other").append(store, key, target, "peer", "other-account");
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
        allowed: async () => !revoked,
        visible: visibleSignalTurns("test").read,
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
          session: { store },
          tools: { allow: ["read", "message"], deny: ["write"] },
          agents: {
            list: [{ id: "main", agentDir: ws.agentDir, workspace: ws.workspaceDir }],
            defaults: { model: { primary: "upstream/normal-chat" } },
          },
          messages: { tts: { kokoro: { enabled: true, scriptPath: "/unused" } } },
          models: {
            providers: {
              "cloudburst-deepseek-flash": {
                api: "openai-completions",
                apiKey: "fixture",
                baseUrl: `http://127.0.0.1:${port}/v1`,
                models: ["deepseek-flash"].map((id) => ({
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
        expect(hits).toHaveLength(3);
        expect(JSON.parse(hits[2]).model).toBe("deepseek-flash");
        expect(hits[2]).toContain(question);
        expect(synthesize.mock.calls.map(([text]) => text)).toEqual([
          "Interactive mode enabled, building context",
          "I’m listening",
          "Five.",
        ]);
        expect(hits[0]).toContain("visible-context");
        expect(hits[1]).toContain("call so far");
        expect(hits[2]).not.toContain("visible-context");
        expect(hits[2]).toContain("chat summary");
        expect(hits[2]).toContain("call summary");
        expect(hits[2]).not.toMatch(/private-summary|private-unsent|foreign-peer|other-account/);
        expect(hits[2]).toContain("never search files");
        expect(hits[2]).toContain("Do not greet");
        const names = JSON.parse(hits[2]).tools.map(
          (tool: { function: { name: string } }) => tool.function.name,
        );
        expect(names).toContain("read");
        expect(names).toContain("message");
        expect(names).not.toContain("write");
        log.mockClear();
        say("read sample");
        await vi.waitFor(() => expect(hits.length).toBe(5), { timeout: 5000 });
        expect(hits[4]).toContain("fixture-content");
        expect(hits[4]).toContain(question);
        await vi.waitFor(() => expect(log).toHaveBeenCalledWith("voice why=playback-complete"));
        say("what was in chat?");
        await vi.waitFor(() => expect(hits.length).toBe(7));
        expect(hits[6]).toContain("Session lookup unavailable");
        await vi.waitFor(() =>
          expect(
            log.mock.calls.filter(([line]) => line === "voice why=playback-complete"),
          ).toHaveLength(2),
        );
        say("read after revocation");
        await vi.waitFor(() => expect(hits.length).toBe(9), { timeout: 5000 });
        expect(hits[8]).toContain("revoked");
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
