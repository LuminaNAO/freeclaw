import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createVoiceSession } from "../call-notes/voice.js";
import { wavHeader } from "../call-notes/wav.js";
import { callAudio } from "../media/call-audio.js";
import { speechPortal } from "../media/speech-portal.js";
import { voiceOps } from "./voice-ops.js";

const pcm = Buffer.alloc(48000, 1);
pcm.writeInt16LE(-100, 0);
pcm.writeInt16LE(100, 2);
const wav = Buffer.concat([
  wavHeader(
    { dataOffset: 44, dataBytes: pcm.length, sampleRate: 24000, channels: 1, bitsPerSample: 16 },
    pcm.length,
  ),
  pcm,
]);
async function fixture(handler: http.RequestListener) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "portal-"));
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const cfg = {
    models: {
      providers: {
        fake: { baseUrl: `http://127.0.0.1:${port}/v1/`, apiKey: "fixture-key", models: [] },
      },
    },
  };
  const log = vi.fn();
  const portal = speechPortal(cfg, "fake", log);
  return {
    cfg,
    portal,
    root,
    log,
    async close() {
      server.close();
      server.closeAllConnections();
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}

it.each(["direct", "group"] as const)(
  "%s: VAD turns, activation, interruption and final notes use one provider",
  async (kind) => {
    const requests: { url?: string; method?: string; auth?: string; body: string }[] = [];
    const texts = ["before", "Hey TestClaw interactive mode", "after"];
    const f = await fixture((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (b) => chunks.push(b));
      req.on("end", () => {
        requests.push({
          url: req.url,
          method: req.method,
          auth: req.headers.authorization,
          body: Buffer.concat(chunks).toString("latin1"),
        });
        if (req.url === "/v1/audio/speech") {
          res.writeHead(200, { "content-type": "audio/wav" }).end(wav);
        } else {
          res
            .writeHead(200, { "content-type": "application/json" })
            .end(JSON.stringify({ text: texts.shift() }));
        }
      });
    });
    const frame = vi.fn(),
      human = vi.fn(),
      fail = vi.fn(),
      local = vi.fn(),
      stop = vi.fn();
    const ops = voiceOps({
      ...f,
      cfg: {
        ...f.cfg,
        ...(kind === "direct"
          ? { messages: { tts: { kokoro: { enabled: true, scriptPath: "/unused" } } } }
          : {}),
      },
      accountId: "test",
      settings: { name: "TestClaw" },
      conversation:
        kind === "direct" ? { kind, peer: { id: "speaker" } } : { kind, groupId: "Z3JvdXA=" },
      members: () => [],
      access: async () => ({ allowed: true }),
      label: (speaker) => speaker ?? "Unknown",
      log: () => {},
      fail,
      transcribe: local,
    });
    const session = createVoiceSession(
      { frame, stop },
      { ...ops, human, seed: () => new Promise(() => {}) },
    );
    const turn = async (from: number, to: number) => {
      const text = await ops.transcribe(pcm, new AbortController().signal);
      session.heard({ stream: 0, text, speaker: "speaker", from, to });
      session.endTurn(0);
    };
    try {
      await turn(1, 2);
      await session.drain();
      expect(frame).not.toHaveBeenCalled();
      expect(human).toHaveBeenCalledWith(1, 2, "speaker", "before", 0);
      await turn(3, 4);
      await vi.waitFor(() => expect(frame).toHaveBeenCalled());
      const first = frame.mock.calls[0][1] as Buffer;
      expect(first.length).toBe(1920);
      expect(first.equals(callAudio(pcm).subarray(0, 1920))).toBe(true);
      session.close();
      expect(stop).toHaveBeenCalled();
      const count = frame.mock.calls.length;
      const file = path.join(f.root, "final.wav");
      await fs.writeFile(file, wav);
      expect(await f.portal.transcribe(file)).toEqual({ text: "after", outcome: "transcribed" });
      expect(frame).toHaveBeenCalledTimes(count);
      expect(local).not.toHaveBeenCalled();
      expect(fail).not.toHaveBeenCalled();
      expect(requests).toHaveLength(4);
      for (const request of requests) {
        expect(request).toMatchObject({ method: "POST", auth: "Bearer fixture-key" });
        if (request.url === "/v1/audio/speech") {
          expect(JSON.parse(request.body)).toEqual({
            model: "kokoro",
            voice: "af_heart",
            lang: "a",
            speed: 1,
            input: "Interactive mode enabled, building context",
            response_format: "wav",
          });
        } else {
          expect(request.url).toBe("/v1/audio/transcriptions");
          expect(request.body).toContain('name="file"; filename="call.wav"');
          expect(request.body).toContain("audio/wav\r\n\r\nRIFF");
          for (const [name, value] of Object.entries({
            language: "en",
            model: "cohere-transcribe-2",
            response_format: "json",
          })) {
            expect(request.body).toContain(`name="${name}"\r\n\r\n${value}\r\n`);
          }
        }
      }
    } finally {
      session.close();
      await f.close();
    }
  },
);

it("fails closed on redirects, upstream errors, malformed responses and cancellation", async () => {
  let hits = 0;
  const f = await fixture((req, res) => {
    req.resume();
    hits++;
    if (hits === 1) {
      res.writeHead(307, { location: "/other" }).end();
    }
    if (hits === 2) {
      res.writeHead(503).end("fixture-key");
    }
    if (hits === 3) {
      res.writeHead(200, { "content-type": "application/json" }).end('{"text":42}');
    }
    if (hits === 4) {
      res.writeHead(200, { "content-type": "audio/wav" }).end(wav.subarray(0, 45));
    }
  });
  try {
    const file = path.join(f.root, "final.wav");
    await fs.writeFile(file, wav);
    for (let i = 1; i <= 3; i++) {
      expect(await f.portal.transcribe(file)).toMatchObject({
        outcome: "failed",
        reason: `speech transcription failed${["", " (speech redirect)", " (HTTP 503)", ""][i]}`,
      });
      expect(hits).toBe(i);
    }
    const controller = new AbortController();
    const speak = () =>
      f.portal.synthesize("private", controller.signal, { voice: "test", lang: "a", speed: 1 });
    await expect(speak()).rejects.toThrow("invalid speech audio");
    const pending = speak();
    await vi.waitFor(() => expect(hits).toBe(5));
    controller.abort();
    await expect(pending).rejects.toThrow("speech request failed");
    expect(JSON.stringify(f.log.mock.calls)).not.toMatch(/fixture-key|private/);
    expect((await speechPortal(f.cfg, "unknown", f.log).transcribe(file)).outcome).toBe("failed");
    expect(hits).toBe(5);
  } finally {
    await f.close();
  }
});
