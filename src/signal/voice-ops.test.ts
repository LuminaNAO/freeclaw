import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { describe, it, expect, vi } from "vitest";
import {
  createEmbeddedPiRunnerTestWorkspace,
  cleanupEmbeddedPiRunnerTestWorkspace,
} from "../agents/test-helpers/pi-embedded-runner-e2e-fixtures.js";
import { createVoiceSession } from "../call-notes/voice.js";
import { resolveSignalInboundRoute } from "./inbound-route.js";
import { createSignalEventHandler } from "./monitor/event-handler.js";
import { createBaseSignalEventHandlerDeps } from "./monitor/event-handler.test-harness.js";
import { retireVisibleSidecars } from "./retire-visible.js";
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
        const tool = [4, 6, 8, 10].includes(hits.length);
        if (hits.length === 10) {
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
                        name: hits.length === 6 ? "message" : "read",
                        arguments: JSON.stringify(
                          hits.length === 6
                            ? {
                                action: "send",
                                channel: "signal",
                                accountId: "wrong-account",
                                target: "uuid:speaker-2",
                                message: "fixture only",
                              }
                            : {
                                path:
                                  hits.length === 8
                                    ? `${ws.tempRoot}/existing.jsonl`
                                    : "sessions.jsonl",
                              },
                        ),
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
      await fs.writeFile(
        `${ws.tempRoot}/existing.jsonl`,
        ' {"type":"session","id":"existing"}\n{"type":"message","id":"private","message":{"role":"assistant","content":"private-unsent"}}\n',
      );
      const before = visibleSignalTurns("test");
      const target = kind === "group" ? "group:Z3JvdXA=" : "signal:uuid:SPEAKER-2";
      before.append(store, key, target, "peer", "visible-context".repeat(110));
      before.append(store, key, target, "assistant", "Which station for our picnic?", undefined, 1);
      before.append(
        store,
        key,
        target,
        "peer",
        `Meet at ${kind === "direct" ? "Oak" : "Elm"} Station.`,
      );
      before.append(store, key, target, "assistant", "I will bring peaches.", undefined, 2);
      before.append(
        store,
        key,
        kind === "direct" ? "group:Z3JvdXA=" : "uuid:speaker-2",
        "peer",
        "foreign-scope",
      );
      before.append(store, key, "signal:another", "peer", "foreign-peer");
      visibleSignalTurns("other").append(store, key, target, "peer", "other-account");
      const ops = voiceOps({
        root: ws.tempRoot,
        accountId: "test",
        settings: {
          model: "cloudburst-deepseek-flash/deepseek-flash",
          name: "TestClaw",
          classifierModel: "upstream/small",
        },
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
          channels: { signal: { dmHistoryLimit: 1, historyLimit: 1 } },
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
      const stops = vi.fn(),
        frame = vi.fn(),
        synthesize = vi.fn(async (_text: string) => Buffer.alloc(1920, 1));
      const session = createVoiceSession(
        { speaker: () => "speaker-2", frame, stop: stops, settleMs: 0 },
        {
          ...ops,
          transcribe: async (pcm) => pcm.toString(),
          synthesize,
        },
      );
      const say = (text: string) => {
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
        expect(hits[2]).toContain("peaches");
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
        say("Send me a fixture DM.");
        await vi.waitFor(() => expect(hits.length).toBe(7));
        expect(hits[6]).toContain("No scoped send request");
        await vi.waitFor(() =>
          expect(synthesize).toHaveBeenCalledWith("I couldn’t verify delivery.", expect.anything()),
        );
        await vi.waitFor(() =>
          expect(
            log.mock.calls.filter(([line]) => line === "voice why=playback-complete"),
          ).toHaveLength(2),
        );
        say("Summarize our written conversation before this call.");
        await vi.waitFor(() => expect(hits.length).toBe(9));
        expect(hits[8]).toContain("Session lookup unavailable");
        for (const body of hits.slice(2, 9)) {
          const messages = JSON.parse(body).messages;
          const users = JSON.stringify(messages.filter((m: { role: string }) => m.role === "user"));
          expect(users.match(/callSoFar/g)).toHaveLength(1);
          expect(users.match(/peaches/g)).toHaveLength(1);
          expect(users).toContain(kind === "direct" ? "Oak Station" : "Elm Station");
          expect(body).not.toMatch(/foreign-scope|foreign-peer|other-account|private-unsent/);
          expect(body).toContain(kind === "direct" ? "written Signal DM" : "written Signal group");
          if (kind === "direct") {
            expect(body).not.toContain("## Group Chat Context");
          }
        }
        expect(hits[5]).not.toContain("fixture-content");
        expect(hits[7]).not.toContain("wrong-account");
        expect(hits[7]).toContain("Send me a fixture DM.");
        expect(hits[7]).not.toContain("read sample");
        expect(hits[7]).toContain("Summarize our written conversation");
        await vi.waitFor(() =>
          expect(
            log.mock.calls.filter(([line]) => line === "voice why=playback-complete"),
          ).toHaveLength(3),
        );
        stops.mockClear();
        say("read after revocation");
        await vi.waitFor(() => expect(hits.length).toBe(11), { timeout: 5000 });
        expect(hits[10]).toContain("revoked");
        await vi.waitFor(() => expect(stops).toHaveBeenCalledTimes(1));
        revoked = false;
        say("interactive mode off");
        await vi.waitFor(() => expect(log).toHaveBeenCalledWith("voice why=goodbye-complete"));
        await fs.writeFile(
          store,
          JSON.stringify({ [key]: { sessionId: "explicit-reset", updatedAt: 2 } }),
        );
        log.mockClear();
        say("interactive mode on");
        await vi.waitFor(() => expect(log).toHaveBeenCalledWith("voice why=ready"));
        expect(log).toHaveBeenCalledWith("voice why=summary-skipped stage=chat fault=no-input");
        say("What was written?");
        await vi.waitFor(() => expect(log).toHaveBeenCalledWith("voice why=playback-complete"));
        expect(hits).toHaveLength(13);
        expect(hits[12]).not.toMatch(/peaches|Oak Station|Elm Station|chat summary/);
        expect(hits[12]).toContain("unavailable");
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

type Reply = Array<Record<string, unknown>> | { status: number } | "hang";
async function summaryRig(
  replies: Reply[],
  visible: readonly string[] | ReturnType<typeof visibleSignalTurns>["read"],
  direct = false,
  peer = "alice",
) {
  const ws = await createEmbeddedPiRunnerTestWorkspace("voice-summary-");
  const bodies: string[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (b) => {
      body += b;
    });
    req.on("end", () => {
      bodies.push(body);
      const reply = replies.shift() ?? { status: 500 };
      if (reply === "hang") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        return;
      }
      if (!Array.isArray(reply)) {
        res.writeHead(reply.status, { "content-type": "application/json" });
        res.end(
          JSON.stringify({ error: { message: "fixture upstream down", type: "server_error" } }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const [delta, finish_reason] of [...reply.map((d) => [d, null]), [{}, "stop"]]) {
        res.write(
          `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
        );
      }
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const log = vi.fn();
  const ops = voiceOps({
    root: ws.tempRoot,
    accountId: "test",
    settings: { model: "cloudburst-deepseek-flash/deepseek-flash", name: "TestClaw" },
    conversation: direct
      ? { kind: "direct", peer: { id: peer } }
      : { kind: "group", groupId: "Z3JvdXA=" },
    log,
    fail: vi.fn(),
    allowed: async () => true,
    visible: typeof visible === "function" ? visible : () => visible,
    transcribe: async () => ({ text: "" }),
    cfg: {
      session: { store: `${ws.tempRoot}/sessions.json` },
      agents: { list: [{ id: "main", agentDir: ws.agentDir, workspace: ws.workspaceDir }] },
      messages: { tts: { kokoro: { enabled: true, scriptPath: "/unused" } } },
      models: {
        providers: {
          "cloudburst-deepseek-flash": {
            api: "openai-completions",
            apiKey: "fixture",
            baseUrl: `http://127.0.0.1:${port}/v1`,
            models: [
              {
                id: "deepseek-flash",
                name: "deepseek-flash",
                input: ["text"],
                // As deployed: a reasoning model that streams reasoning_content before its answer.
                reasoning: true,
                contextWindow: 32000,
                maxTokens: 256,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              },
            ],
          },
        },
      },
    },
  });
  const leftovers = async () =>
    (await fs.readdir(ws.tempRoot)).filter((name) => name.startsWith(".voice"));
  return {
    ops,
    log,
    bodies,
    leftovers,
    store: `${ws.tempRoot}/sessions.json`,
    close: async () => {
      server.close();
      await cleanupEmbeddedPiRunnerTestWorkspace(ws);
    },
  };
}
const logged = (log: ReturnType<typeof vi.fn>) => log.mock.calls.map(([line]) => String(line));

describe("embedded summary runner", () => {
  it("does not run the model for missing chat input and reports it as missing", async () => {
    const rig = await summaryRig([[{ role: "assistant", content: "call summary" }]], []);
    try {
      const signal = new AbortController().signal;
      await expect(rig.ops.prepare!(signal)).resolves.toBe(false);
      expect(rig.bodies).toHaveLength(0);
      await rig.ops.catchUp!(signal, ['{"speaker":"a","text":"interactive mode on"}']);
      expect(rig.bodies).toHaveLength(1);
      expect(logged(rig.log)).toContain("voice why=summary-skipped stage=chat fault=no-input");
    } finally {
      await rig.close();
    }
  });

  it("does not run the model for an empty call so far", async () => {
    const rig = await summaryRig([], []);
    try {
      const signal = new AbortController().signal;
      await rig.ops.prepare!(signal);
      await rig.ops.catchUp!(signal, []);
      expect(rig.bodies).toHaveLength(0);
    } finally {
      await rig.close();
    }
  });

  it.each([
    [
      "reasoning then answer",
      [{ role: "assistant", reasoning_content: "hmm" }, { content: "SUM" }],
    ],
    ["think tags", [{ role: "assistant", content: "<think>hmm</think>SUM" }]],
    // Suppressed answers still have scoped source data.
    ["silence token appended", [{ role: "assistant", content: "SUM NO_REPLY" }]],
    ["silence token leading", [{ role: "assistant", content: "NO_REPLY\nSUM" }]],
  ])("completes summary preparation for %s", async (_name, reply) => {
    const rig = await summaryRig([reply, [{ role: "assistant", content: "CALL" }]], ["line"]);
    try {
      const signal = new AbortController().signal;
      await expect(rig.ops.prepare!(signal)).resolves.toBe(true);
      await rig.ops.catchUp!(signal, ["said"]);
      expect(rig.bodies[1]).toBeDefined();
      const lines = logged(rig.log);
      expect(lines.filter((l) => l.startsWith("voice why=summary-done"))).toHaveLength(2);
      expect(lines.join("\n")).not.toMatch(/SUM|CALL|hmm|line|said/);
    } finally {
      await rig.close();
    }
  });

  it.each([
    ["reasoning only", [{ role: "assistant", reasoning_content: "SECRET THOUGHT" }]],
    ["empty answer", [{ role: "assistant", content: "" }]],
    ["only the silence token", [{ role: "assistant", content: "NO_REPLY" }]],
    ["unclosed think", [{ role: "assistant", content: "<think>SECRET THOUGHT" }]],
  ])("extracts authorized data on %s without leaking reasoning", async (_name, reply) => {
    const rig = await summaryRig(
      [reply, reply, [{ role: "assistant", content: "Blue." }]],
      ["chat-amber"],
    );
    try {
      const signal = new AbortController().signal;
      await expect(rig.ops.prepare!(signal)).resolves.toBe(true);
      await rig.ops.catchUp!(signal, ['{"speaker":"alice","text":"marker blue"}']);
      await rig.ops.answer(
        { activation: signal, signal, speaker: "alice", text: "Which marker?" },
        vi.fn(),
      );
      expect(rig.bodies[2]).toContain("chat-amber");
      expect(rig.bodies[2]).toContain("marker blue");
      expect(rig.bodies[2]).not.toContain("SECRET");
      expect(logged(rig.log).join(" ")).not.toMatch(/SECRET|amber|blue/);
    } finally {
      await rig.close();
    }
  });

  it.each(["direct", "group"])(
    "%s first request retains preactivation speech across reactivation",
    async (kind) => {
      const direct = kind === "direct";
      const replies: Reply[] = [];
      const visible: string[] = [];
      const rig = await summaryRig(replies, visible, direct);
      try {
        for (const marker of ["blue", "violet"]) {
          const life = new AbortController();
          const signal = life.signal;
          if (visible.length) {
            replies.push([{ role: "assistant", content: "chat-amber" }]);
          }
          replies.push([
            { role: "assistant", content: direct ? "NO_REPLY" : "Interactive mode requested." },
          ]);
          const start = rig.bodies.length;
          expect(await rig.ops.prepare!(signal)).toBe(Boolean(visible.length));
          await rig.ops.catchUp!(signal, [
            JSON.stringify({ speaker: "alice", text: `The marker is ${marker}.` }),
            JSON.stringify({ speaker: "alice", text: "interactive mode on" }),
          ]);
          const question = {
            activation: signal,
            signal,
            speaker: "alice",
            text: "What marker did I say before activation?",
          };
          const spoken: string[] = [];
          replies.push([{ role: "assistant", content: `${marker}.` }]);
          await rig.ops.answer(question, (t) => spoken.push(t));
          const first = rig.bodies.at(-1)!;
          const messages = JSON.parse(first).messages;
          expect(messages.at(-1).content[0].text).toBe(
            JSON.stringify({ speaker: "alice", text: question.text }),
          );
          const content = messages.find((m: { role: string }) => m.role === "user").content;
          const seed = JSON.parse(typeof content === "string" ? content : content[0].text);
          expect(seed.visibleChat).toContain(visible.length ? "chat-amber" : "unavailable");
          expect(seed.callSoFar).toContain(marker);
          expect(
            JSON.stringify(messages.filter((m: { role: string }) => m.role === "user")).match(
              /callSoFar/g,
            ),
          ).toHaveLength(1);
          expect(spoken.join("").trim()).toBe(`${marker}.`);
          for (const body of rig.bodies.slice(start, -1)) {
            expect(body).not.toMatch(/Silent Replies|NO_REPLY|## Project Context/i);
          }
          replies.push([{ role: "assistant", content: "Okay." }]);
          await rig.ops.answer({ ...question, text: "Thank you." }, () => {});
          const followup = JSON.parse(rig.bodies.at(-1)!).messages.filter(
            (m: { role: string }) => m.role === "user",
          );
          expect(JSON.stringify(followup).match(/callSoFar/g)).toHaveLength(1);
          expect(followup.at(-1).content[0].text).toBe(
            JSON.stringify({ speaker: "alice", text: "Thank you." }),
          );
          life.abort();
          visible.push("chat-amber");
        }
      } finally {
        await rig.close();
      }
    },
    60000,
  );

  it("throws on a provider error in catch-up and removes the session", async () => {
    const rig = await summaryRig([[{ role: "assistant", content: "SUM" }]], ["line"]);
    try {
      const signal = new AbortController().signal;
      await expect(rig.ops.prepare!(signal)).resolves.toBe(true);
      await expect(rig.ops.catchUp!(signal, ["said"])).rejects.toThrow();
      expect(await rig.leftovers()).toEqual([]);
      expect(
        logged(rig.log).some((l) =>
          l.startsWith("voice why=summary-failed stage=call fault=provider"),
        ),
      ).toBe(true);
      expect(logged(rig.log).join("\n")).not.toContain("fixture upstream down");
    } finally {
      await rig.close();
    }
  }, 60000);

  it("throws on abort and allows an immediate fresh retry", async () => {
    const rig = await summaryRig(["hang", [{ role: "assistant", content: "SUM" }]], ["line"]);
    try {
      const first = new AbortController();
      const pending = rig.ops.prepare!(first.signal);
      await vi.waitFor(() => expect(rig.bodies).toHaveLength(1));
      first.abort();
      await expect(pending).rejects.toThrow();
      await vi.waitFor(async () => expect(await rig.leftovers()).toEqual([]));
      await expect(rig.ops.prepare!(new AbortController().signal)).resolves.toBe(true);
    } finally {
      await rig.close();
    }
  }, 30000);
});

it.each([true, false])(
  "second activation recalls a delivered document with no typed turns (direct=%s)",
  async (direct) => {
    const rig = await summaryRig(
      [[{ role: "assistant", content: "Notes" }], [{ role: "assistant", content: "Saffron." }]],
      visibleSignalTurns("test").read,
      direct,
    );
    const first = new AbortController(),
      second = new AbortController();
    try {
      expect(await rig.ops.prepare!(first.signal)).toBe(false);
      first.abort();
      const target = direct ? "uuid:alice" : "group:Z3JvdXA=";
      const route = resolveSignalInboundRoute({
        cfg: {},
        accountId: "test",
        isGroup: !direct,
        groupId: direct ? undefined : "Z3JvdXA=",
        senderPeerId: target,
      });
      const receipt = await visibleSignalTurns("test").bindNotes(
        rig.store,
        route.sessionKey,
        target,
      );
      receipt(33, "Caller: the marker is saffron");
      expect(await rig.ops.prepare!(second.signal)).toBe(true);
      await rig.ops.catchUp!(second.signal, []);
      const say = vi.fn();
      await rig.ops.answer(
        {
          speaker: "alice",
          signal: second.signal,
          activation: second.signal,
          text: "What marker was in the previous notes?",
        },
        say,
      );
      expect(rig.bodies[0]).toContain("marker is saffron");
      expect(rig.bodies[1].match(/marker is saffron/g)).toHaveLength(1);
      expect(say).toHaveBeenCalledWith("Saffron.");
    } finally {
      second.abort();
      await rig.close();
    }
  },
  30000,
);

const peerId = "a1a1a1a1-0000-4000-8000-000000000001";
vi.mock("../gateway/desktop-link/trust-graph.js", async (original) => ({
  ...(await original<typeof import("../gateway/desktop-link/trust-graph.js")>()),
  readSenderTrust: async () => 2,
}));
vi.mock("../auto-reply/dispatch.js", async (original) => ({
  ...(await original<typeof import("../auto-reply/dispatch.js")>()),
  dispatchInboundMessage: async ({
    ctx,
    cfg,
    replyOptions,
  }: Parameters<typeof import("../auto-reply/dispatch.js").dispatchInboundMessage>[0]) => {
    replyOptions?.onAgentRunStart?.("fixture");
    // Simulate ordinary runner persistence after the start callback. No custom entries.
    await fs.appendFile(
      path.join(path.dirname(cfg.session!.store!), "existing.jsonl"),
      JSON.stringify({
        type: "message",
        id: ctx.InputProvenance ? "review" : "fresh",
        message: {
          role: "user",
          provenance: ctx.InputProvenance,
          content: [{ type: "text", text: `private prefix: ${ctx.RawBody} private suffix` }],
        },
      }) + "\n",
    );
    return { queuedFinal: false, counts: { tool: 0, block: 0, final: 0 } };
  },
}));
it.each([
  [true, false],
  [false, false],
  [true, true],
  [false, true],
])(
  "recalls verified Signal traffic on first activation after restart (direct=%s legacy=%s)",
  async (direct, legacy) => {
    let monitor: ReturnType<typeof createSignalEventHandler>;
    const rig = await summaryRig(
      [
        [{ role: "assistant", content: "The marker is indigo." }],
        [{ role: "assistant", content: "Indigo." }],
        [{ role: "assistant", content: "Still indigo." }],
      ],
      (...args) => monitor.visible!(...args),
      direct,
      peerId,
    );
    const controller = new AbortController();
    try {
      const groupId = direct ? undefined : "Z3JvdXA=";
      const deps = createBaseSignalEventHandlerDeps({
        voiceContext: true,
        accountId: "test",
        cfg: { session: { store: rig.store } },
        historyLimit: 0,
      });
      deps.runtime.log = rig.log;
      const key = resolveSignalInboundRoute({
        cfg: deps.cfg,
        accountId: "test",
        isGroup: !direct,
        groupId,
        senderPeerId: `uuid:${peerId}`,
      }).sessionKey;
      await fs.writeFile(
        rig.store,
        JSON.stringify({ [key]: { sessionId: "existing", updatedAt: Date.now() } }),
      );
      const file = path.join(path.dirname(rig.store), "existing.jsonl");
      await fs.writeFile(
        file,
        [
          { type: "session", id: "existing", version: 3 },
          {
            type: "message",
            id: "a",
            message: {
              role: "user",
              content: legacy ? "[Signal] marker is indigo" : "[Signal] unverified-old",
            },
          },
          { type: "message", id: "b", message: { role: "assistant", content: "unsent-private" } },
        ]
          .map((row) => JSON.stringify(row))
          .join("\n") + "\n",
      );
      monitor = createSignalEventHandler(deps);
      expect(
        monitor.visible!(key, direct ? `uuid:${peerId}` : `group:${groupId}`, rig.store),
      ).toEqual([]);
      expect(rig.log).toHaveBeenCalledWith("voice why=history-skipped fault=unverified-messages");
      const sidecars = async () =>
        (await fs.readdir(path.dirname(rig.store))).filter((name) =>
          name.includes("signal-visible"),
        );
      expect(await sidecars()).toEqual([]);
      if (legacy) {
        const digest = createHash("sha256")
          .update(JSON.stringify(["test", null, null, key, direct ? peerId : `group:${groupId}`]))
          .digest("hex");
        await fs.writeFile(
          `${rig.store}.signal-visible-${digest}`,
          JSON.stringify({
            id: "existing",
            lines: [
              JSON.stringify({ speaker: `uuid:${peerId}`, text: "marker is indigo" }),
              JSON.stringify({ speaker: "assistant", text: "unsent-private" }),
            ],
          }),
          { mode: 0o600 },
        );
      }
      retireVisibleSidecars(deps.cfg, { OPENCLAW_STATE_DIR: path.dirname(rig.store) });
      if (!legacy) {
        await monitor({
          event: "receive",
          data: JSON.stringify({
            envelope: {
              sourceUuid: peerId,
              timestamp: Date.now(),
              dataMessage: {
                message: "marker is indigo",
                attachments: [],
                ...(groupId
                  ? { groupInfo: { groupId, groupName: "Fixture", type: "DELIVER" } }
                  : {}),
              },
            },
          }),
        });
      }
      const raw = await fs.readFile(file, "utf8");
      expect(raw.match(/marker is indigo/g)).toHaveLength(1);
      const receipt = JSON.parse(raw.trimEnd().split("\n").at(-1)!);
      expect(receipt.data).toMatchObject({
        messageId: legacy ? "a" : "fresh",
        hash: createHash("sha256").update("marker is indigo").digest("hex"),
      });
      expect(receipt.data.text).toBeUndefined();
      expect(await sidecars()).toEqual([]);
      retireVisibleSidecars(deps.cfg, { OPENCLAW_STATE_DIR: path.dirname(rig.store) });
      monitor = createSignalEventHandler(deps);
      expect(await rig.ops.prepare!(controller.signal)).toBe(legacy ? true : "partial");
      await rig.ops.catchUp!(controller.signal, []);
      const say = vi.fn();
      await rig.ops.answer(
        {
          speaker: peerId,
          signal: controller.signal,
          activation: controller.signal,
          text: "What is the marker?",
        },
        say,
      );
      expect(rig.bodies[0]).toContain("marker is indigo");
      expect(rig.bodies[1]).toContain("indigo");
      expect(rig.bodies.join("")).not.toMatch(
        /unverified-old|unsent-private|private prefix|private suffix/u,
      );
      expect(say).toHaveBeenCalledWith("Indigo.");
      controller.abort();
      const review = { text: "hidden review", readOnly: true };
      expect(
        await (groupId
          ? monitor.injectGroupCallTranscript({ ...review, groupId, starter: { uuid: peerId } })
          : monitor.injectCallTranscript({ ...review, peer: { uuid: peerId } })),
      ).toBe(true);
      const row = JSON.parse((await fs.readFile(file, "utf8")).trimEnd().split("\n").at(-1)!);
      expect(row.message.provenance.kind).toBe("internal_system");
      monitor = createSignalEventHandler(deps);
      const second = new AbortController();
      try {
        expect(await rig.ops.prepare!(second.signal)).toBe(legacy ? true : "partial");
        expect(rig.bodies.at(-1)).toContain("marker is indigo");
        expect(rig.bodies.at(-1)).not.toContain("hidden review");
      } finally {
        second.abort();
      }
    } finally {
      controller.abort();
      await rig.close();
    }
  },
  30000,
);

it.each([true, false])(
  "provides a live clock without no_action and speaks once on a silent question (direct=%s)",
  async (direct) => {
    const rig = await summaryRig(
      Array.from({ length: 3 }, () => [{ role: "assistant", content: "NO_REPLY" }]),
      [],
      direct,
    );
    const controller = new AbortController();
    try {
      const signal = controller.signal;
      await rig.ops.prepare!(signal);
      await rig.ops.catchUp!(signal, []);
      const say = vi.fn(),
        action = vi.fn();
      const turn = { signal, activation: signal, speaker: "alice", action };
      await rig.ops.answer(
        { ...turn, text: direct ? "What time is it?" : "Do you know the time?" },
        say,
      );
      expect(rig.bodies[0]).toContain("Current local clock reading for this turn:");
      expect(rig.bodies[0]).not.toContain("run session_status");
      expect(
        JSON.parse(rig.bodies[0]).tools?.map(
          (t: { function: { name: string } }) => t.function.name,
        ) ?? [],
      ).not.toContain("no_action");
      expect(
        JSON.parse(rig.bodies[0]).tools.map(
          (tool: { function: { name: string } }) => tool.function.name,
        ),
      ).not.toContain("tts");
      expect(say).toHaveBeenCalledExactlyOnceWith("I couldn’t answer that just now.");
      await rig.ops.answer({ ...turn, text: "I was thinking about" }, say);
      expect(say).toHaveBeenCalledTimes(1);
      expect(action).not.toHaveBeenCalled();
    } finally {
      controller.abort();
      await rig.close();
    }
  },
  30000,
);

it.each([true, false])(
  "answers a full-stop recall question once after silent output (direct=%s)",
  async (direct) => {
    const rig = await summaryRig(
      ["Tuesday", "NO_REPLY", "Tuesday."].map((content) => [{ role: "assistant", content }]),
      ["launch Tuesday"],
      direct,
    );
    const controller = new AbortController();
    try {
      const signal = controller.signal;
      await rig.ops.prepare!(signal);
      await rig.ops.catchUp!(signal, []);
      const say = vi.fn(),
        action = vi.fn();
      await rig.ops.answer(
        {
          signal,
          activation: signal,
          speaker: "alice",
          text: direct ? "Which day is the launch." : "Sam, which day is the launch.",
          action,
        },
        say,
      );
      expect(rig.bodies).toHaveLength(3);
      expect(rig.bodies[2]).toContain("Tuesday");
      expect(JSON.parse(rig.bodies[2]).tools ?? []).toEqual([]);
      expect(say).toHaveBeenCalledExactlyOnceWith("Tuesday.");
      expect(action).not.toHaveBeenCalled();
    } finally {
      controller.abort();
      await rig.close();
    }
  },
  30000,
);

it.each([true, false])(
  "keeps the clock out of repeated missing-event questions and retries (direct=%s)",
  async (direct) => {
    const replies: Reply[] = [];
    const rig = await summaryRig(replies, [], direct);
    const controller = new AbortController();
    try {
      const signal = controller.signal;
      await rig.ops.prepare!(signal);
      await rig.ops.catchUp!(signal, []);
      const say = vi.fn();
      for (const text of [
        "which day of the week is the launch.",
        "Sam, what date is the launch?",
        "What time is the meeting?",
        "What time is it scheduled for?",
      ]) {
        replies.push(
          [{ role: "assistant", content: "NO_REPLY" }],
          [{ role: "assistant", content: "The date is unavailable." }],
        );
        await rig.ops.answer({ signal, activation: signal, speaker: "alice", text }, say);
      }
      expect(say).toHaveBeenCalledTimes(4);
      expect(rig.bodies).toHaveLength(8);
      for (const body of rig.bodies) {
        expect(body).not.toMatch(/Current local clock reading for this turn:|Current time: /u);
        expect(body).toContain("Never infer the date or weekday of an event");
      }
    } finally {
      controller.abort();
      await rig.close();
    }
  },
  30000,
);

it("supplies a time-only clock for varied wording on both live and retry requests", async () => {
  const replies: Reply[] = [];
  const rig = await summaryRig(replies, [], true);
  const controller = new AbortController();
  try {
    const signal = controller.signal;
    await rig.ops.prepare!(signal);
    await rig.ops.catchUp!(signal, []);
    for (const text of [
      "What's the time?",
      "Can you tell me what time it is?",
      "Do you know what time it is?",
      "What time is it in Perth?",
      "Hey, what time is it, Sam?",
    ]) {
      replies.push(
        [{ role: "assistant", content: "NO_REPLY" }],
        [{ role: "assistant", content: "Clock answer." }],
      );
      await rig.ops.answer({ signal, activation: signal, speaker: "alice", text }, vi.fn());
    }
    expect(rig.bodies).toHaveLength(10);
    for (const body of rig.bodies) {
      expect(body).toMatch(/Current local clock reading for this turn: \d{2}:\d{2} \(/u);
    }
  } finally {
    controller.abort();
    await rig.close();
  }
}, 30000);

it("provides the local calendar for loose date questions in live and recovery turns", async () => {
  const replies: Reply[] = [];
  const rig = await summaryRig(replies, [], true);
  const controller = new AbortController();
  try {
    const signal = controller.signal;
    await rig.ops.prepare!(signal);
    await rig.ops.catchUp!(signal, []);
    for (const text of [
      "What's today?",
      "What month is it?",
      "What day is tomorrow?",
      "What day are we on?",
      "Is it Wednesday today?",
    ]) {
      replies.push(
        [{ role: "assistant", content: "NO_REPLY" }],
        [{ role: "assistant", content: "Calendar answer." }],
      );
      await rig.ops.answer({ signal, activation: signal, speaker: "alice", text }, vi.fn());
    }
    expect(rig.bodies).toHaveLength(10);
    for (const body of rig.bodies) {
      expect(body).toMatch(
        /Current local clock reading for this turn: [A-Za-z]+day, [A-Za-z]+ \d/u,
      );
    }
  } finally {
    controller.abort();
    await rig.close();
  }
}, 30000);

it.each([true, false])(
  "withholds calendar evidence on picnic follow-ups in live and retry turns (direct=%s)",
  async (direct) => {
    const replies: Reply[] = [
      [{ role: "assistant", content: "The picnic fruit is mango." }],
      [{ role: "assistant", content: "Mango." }],
    ];
    const rig = await summaryRig(replies, ["The picnic fruit is mango."], direct);
    const controller = new AbortController();
    try {
      const signal = controller.signal;
      await rig.ops.prepare!(signal);
      await rig.ops.catchUp!(signal, []);
      const turn = { signal, activation: signal, speaker: "alice" };
      await rig.ops.answer({ ...turn, text: "Which fruit is for the picnic?" }, vi.fn());
      for (const text of [
        "What date is it on?",
        "What day is it on?",
        "What date did we pick?",
        "What day did we agree on?",
      ]) {
        replies.push(
          [{ role: "assistant", content: "NO_REPLY" }],
          [{ role: "assistant", content: "The date is unavailable." }],
        );
        await rig.ops.answer({ ...turn, text }, vi.fn());
      }
      expect(rig.bodies).toHaveLength(10);
      for (const body of rig.bodies.slice(2)) {
        expect(body).toContain("No clock reading is supplied");
        expect(body).not.toContain("Current local clock reading for this turn:");
        expect(body).toContain("mango");
      }
    } finally {
      controller.abort();
      await rig.close();
    }
  },
  30000,
);
