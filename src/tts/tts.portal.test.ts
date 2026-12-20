import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { wavHeader } from "../call-notes/wav.js";
import type { OpenClawConfig } from "../config/config.js";
import { TtsConfigSchema } from "../config/zod-schema.core.js";
import { generatedVoice } from "../media/generated-voice.js";
import {
  isTtsProviderConfigured,
  maybeApplyTtsToPayload,
  resolveTtsConfig,
  textToSpeech,
} from "./tts.js";

const text = "A short ordinary voice reply.";
const settings = { voice: "bf_emma", lang: "b", speed: 1.2 };
const kokoro = { enabled: true, speechPortal: "cloudburst-speech", ...settings };
it("accepts only a provider reference, not routing or credentials", () => {
  expect(TtsConfigSchema.parse({ kokoro })).toEqual({ kokoro });
  for (const extra of [
    { speechPortal: " " },
    { speechPortal: "https://example.org" },
    { speechPortal: { provider: "speech" } },
    { apiKey: "dummy" },
    { baseUrl: "http://example.org" },
  ]) {
    expect(TtsConfigSchema.safeParse({ kokoro: { ...kokoro, ...extra } }).success).toBe(false);
  }
});

async function fixture(handler: http.RequestListener) {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  const provider = { baseUrl: `http://127.0.0.1:${port}`, apiKey: "fixture-key", models: [] };
  const tts = {
    provider: "kokoro",
    auto: "always",
    prefsPath: path.join(os.tmpdir(), `unused-prefs-${port}.json`),
    kokoro,
  } as const;
  const cfg: OpenClawConfig = {
    messages: { tts },
    models: { providers: { [kokoro.speechPortal]: provider } },
  };
  return {
    cfg,
    provider,
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}

it.each(["signal", "telegram", "discord"])(
  "%s: ordinary reply produces decodable audio without a script",
  async (channel) => {
    const pcm = Buffer.alloc(24000);
    for (let i = 0; i < pcm.length; i += 2) {
      pcm.writeInt16LE(Math.round(12000 * Math.sin(i / 16)), i);
    }
    const header = wavHeader(
      { dataOffset: 44, dataBytes: pcm.length, sampleRate: 24000, channels: 1, bitsPerSample: 16 },
      pcm.length,
    );
    const requests: unknown[] = [];
    const f = await fixture((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        requests.push([
          req.method,
          req.url,
          req.headers.authorization,
          JSON.parse(Buffer.concat(chunks).toString()),
        ]);
        res.writeHead(200, { "content-type": "audio/wav" }).end(Buffer.concat([header, pcm]));
      });
    });
    let file: string | undefined;
    try {
      expect(isTtsProviderConfigured(resolveTtsConfig(f.cfg), "kokoro")).toBe(true);
      const reply = await maybeApplyTtsToPayload({
        cfg: f.cfg,
        payload: { text },
        channel,
        kind: "final",
      });
      file = reply.mediaUrl;
      expect(requests).toEqual([
        [
          "POST",
          "/v1/audio/speech",
          "Bearer fixture-key",
          { model: "kokoro", input: text, ...settings, response_format: "wav" },
        ],
      ]);
      const voice = channel !== "discord";
      expect(reply.text).toBe(text);
      expect(Boolean(reply.audioAsVoice)).toBe(voice);
      expect(Reflect.get(reply, generatedVoice)).toBe(channel === "signal" ? file : undefined);
      if (!file) {
        throw new Error("missing audio");
      }
      expect(path.extname(file)).toBe(voice ? ".opus" : ".mp3");
      const decoded = execFileSync("ffmpeg", ["-v", "error", "-i", file, "-f", "s16le", "-"]);
      expect(decoded.length).toBeGreaterThan(10000);
      expect(decoded.some((byte) => byte !== 0)).toBe(true);
    } finally {
      f.close();
      if (file) {
        rmSync(path.dirname(file), { recursive: true, force: true });
      }
    }
  },
);

it("fails closed for missing provider, missing/unresolved key, cancellation and HTTP 401", async () => {
  let calls = 0;
  const f = await fixture((_req, res) => {
    calls++;
    res.writeHead(401).end(`fixture-key ${text}`);
  });
  try {
    const cfg = {
      ...f.cfg,
      messages: {
        tts: {
          ...f.cfg.messages?.tts,
          kokoro: { ...kokoro, scriptPath: "unused.py" },
          qwen3: { enabled: true, scriptPath: "unused.py" },
        },
      },
    };
    const failure = {
      success: false,
      error: "TTS conversion failed: kokoro: speech request failed",
    };
    expect(await textToSpeech({ cfg: { messages: cfg.messages }, text })).toEqual(failure);
    expect(await textToSpeech({ cfg, text, signal: AbortSignal.abort() })).toEqual(failure);
    for (const key of ["", "${UNRESOLVED}", "fixture-key"]) {
      f.provider.apiKey = key;
      expect(await textToSpeech({ cfg, text })).toEqual(failure);
    }
    expect(calls).toBe(1);
  } finally {
    f.close();
  }
});
