import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { wavHeader } from "../call-notes/wav.js";
import type { OpenClawConfig } from "../config/config.js";

// Real reply path: Signal event -> dispatch -> embedded agent -> tts tool -> deliverReplies.
// Only the model server, the speech server and the Signal RPC are local fixtures.
const SENDER = "00000000-0000-4000-8000-00000000000a";
const SPOKEN = "This is the spoken answer.";

const rpc = vi.hoisted(() => vi.fn());
vi.mock("./client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./client.js")>()),
  signalRpcRequest: rpc,
}));
vi.mock("../pairing/pairing-store.js", () => ({
  readChannelAllowFromStore: vi.fn().mockResolvedValue([]),
  upsertChannelPairingRequest: vi.fn(),
}));
vi.mock("../gateway/desktop-link/trust-graph.js", () => ({ readSenderTrust: async () => 1 }));

let root: string;
let server: http.Server;
let cfg: OpenClawConfig;
let modelCalls = 0;
let holdFirst: Promise<void> | undefined;
let timestamp = 1_700_000_000_000;

function sse(delta: object, finish: string) {
  const chunk = (choice: object) =>
    `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, ...choice }] })}\n\n`;
  return `${chunk({ delta, finish_reason: null })}${chunk({ delta: {}, finish_reason: finish })}data: [DONE]\n\n`;
}

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "tts-tool-voice-"));
  const pcm = Buffer.alloc(24000);
  for (let i = 0; i < pcm.length; i += 2) {
    pcm.writeInt16LE(Math.round(12000 * Math.sin(i / 16)), i);
  }
  const wav = Buffer.concat([
    wavHeader(
      { dataOffset: 44, dataBytes: pcm.length, sampleRate: 24000, channels: 1, bitsPerSample: 16 },
      pcm.length,
    ),
    pcm,
  ]);
  server = http.createServer((req, res) => {
    req.resume();
    req.on("end", async () => {
      if (req.url?.endsWith("/audio/speech")) {
        res.writeHead(200, { "content-type": "audio/wav" }).end(wav);
        return;
      }
      const call = ++modelCalls;
      if (holdFirst && call === 1) {
        await holdFirst;
        res
          .writeHead(200, { "content-type": "text/event-stream" })
          .end(sse({ role: "assistant", content: "first answer" }, "stop"));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" }).end(
        call === (holdFirst ? 2 : 1)
          ? sse(
              {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: "call_1",
                    type: "function",
                    function: { name: "tts", arguments: JSON.stringify({ text: SPOKEN }) },
                  },
                ],
              },
              "tool_calls",
            )
          : sse({ role: "assistant", content: "NO_REPLY" }, "stop"),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${port}`;
  cfg = {
    agents: { defaults: { workspace: path.join(root, "ws"), model: { primary: "fixture/m" } } },
    session: { store: path.join(root, "sessions.json") },
    messages: {
      inbound: { debounceMs: 0 },
      tts: {
        provider: "kokoro",
        auto: "off",
        prefsPath: path.join(root, "tts.json"),
        kokoro: { enabled: true, speechPortal: "speech", voice: "bf_emma", lang: "b", speed: 1 },
      },
    },
    models: {
      providers: {
        speech: { baseUrl, apiKey: "fixture-key", models: [] },
        fixture: {
          api: "openai-completions",
          baseUrl: `${baseUrl}/v1`,
          apiKey: "fixture-key",
          models: [
            {
              id: "m",
              name: "m",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 200_000,
              maxTokens: 1024,
            },
          ],
        },
      },
    },
    channels: { signal: { account: "+15550001111", dmPolicy: "open", allowFrom: ["*"] } },
  } as OpenClawConfig;
});
afterAll(() => {
  server.close();
  server.closeAllConnections();
  fs.rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  modelCalls = 0;
  holdFirst = undefined;
  rpc.mockReset().mockResolvedValue({ timestamp: 1 });
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
});

async function setup() {
  const { createSignalEventHandler } = await import("./monitor/event-handler.js");
  const { createBaseSignalEventHandlerDeps, createSignalReceiveEvent } =
    await import("./monitor/event-handler.test-harness.js");
  const { deliverReplies } = await import("./monitor.js");
  const errors: unknown[] = [];
  const handler = createSignalEventHandler(
    createBaseSignalEventHandlerDeps({
      runtime: { log: () => {}, error: (e: unknown) => errors.push(e), exit: () => {} } as never,
      cfg,
      historyLimit: 0,
      mediaMaxBytes: 1024 * 1024,
      deliverReplies: (params) => deliverReplies({ ...params, chunkMode: "length" }),
    }),
  );
  return {
    errors,
    receive: (message: string, groupInfo?: object) =>
      handler(
        createSignalReceiveEvent({
          sourceUuid: SENDER,
          timestamp: ++timestamp,
          dataMessage: { timestamp, message, attachments: [], ...(groupInfo ? { groupInfo } : {}) },
        }),
      ),
  };
}

const sends = () => rpc.mock.calls.filter(([method]) => method === "send").map(([, p]) => p);

async function expectOneVoiceNote(target: object) {
  await vi.waitFor(() => expect(sends().some((p) => p.message === SPOKEN)).toBe(true), 30_000);
  expect(sends().filter((p) => p.message.includes(SPOKEN) || p.attachments)).toEqual([
    expect.objectContaining({ message: SPOKEN, voiceNote: true, ...target }),
  ]);
  const [attachment] = sends().find((p) => p.attachments).attachments;
  expect(attachment).toMatch(/^data:audio\/ogg;filename=[^;,]+\.opus;base64,/);
  const audio = attachment.startsWith("data:")
    ? Buffer.from(attachment.split(";base64,")[1], "base64")
    : fs.readFileSync(attachment);
  expect(audio.subarray(0, 4).toString()).toBe("OggS");
}

const group = { groupId: "fixture-group", groupName: "Fixture" };

it.each([
  ["direct", undefined, "off"],
  ["group", group, "off"],
  ["direct, verbose", undefined, "full"],
] as const)("tts tool audio arrives as one voice note: %s", async (_name, groupInfo, verbose) => {
  cfg.agents!.defaults!.verboseDefault = verbose;
  const { errors, receive } = await setup();
  await receive("say it", groupInfo);
  await vi.waitFor(() => expect(modelCalls).toBe(2), 30_000);
  await expectOneVoiceNote(groupInfo ? { groupId: group.groupId } : { recipient: [SENDER] });
  expect(errors).toEqual([]);
});

it("tts tool audio arrives when the message waited behind a running turn", async () => {
  cfg.agents!.defaults!.verboseDefault = "off";
  let release = () => {};
  holdFirst = new Promise((resolve) => (release = resolve));
  const { receive } = await setup();
  const first = receive("first", group);
  await vi.waitFor(() => expect(modelCalls).toBe(1), 30_000);
  await receive("say it", group);
  release();
  await first;
  await expectOneVoiceNote({ groupId: group.groupId });
});
