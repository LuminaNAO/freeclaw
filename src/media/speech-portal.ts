import { openAsBlob } from "node:fs";
import { resolveUsableCustomProviderApiKey } from "../agents/model-auth.js";
import type { CallNotesTranscription } from "../call-notes/types.js";
import type { OpenClawConfig } from "../config/config.js";
import { fetchWithSsrFGuard } from "../infra/net/fetch-guard.js";
import { readResponseWithLimit } from "./read-response-with-limit.js";

// Accept ancillary chunks, but never partial/streaming WAVs or ambiguous formats.
function validatedPcm(wav: Buffer) {
  const invalid = new Error("invalid speech audio");
  if (
    wav.toString("latin1", 0, 4) !== "RIFF" ||
    wav.readUInt32LE(4) !== wav.length - 8 ||
    wav.toString("latin1", 8, 12) !== "WAVE"
  ) {
    throw invalid;
  }
  let format = false;
  let pcm: Buffer | undefined;
  for (let i = 12; i < wav.length; ) {
    const id = wav.toString("latin1", i, i + 4);
    const length = wav.readUInt32LE(i + 4);
    i += 8;
    if (i + length + (length % 2) > wav.length) {
      throw invalid;
    }
    if (id === "fmt ") {
      if (
        format ||
        length < 16 ||
        wav.readUInt16LE(i) !== 1 ||
        wav.readUInt16LE(i + 2) !== 1 ||
        wav.readUInt32LE(i + 4) !== 24000 ||
        wav.readUInt32LE(i + 8) !== 48000 ||
        wav.readUInt16LE(i + 12) !== 2 ||
        wav.readUInt16LE(i + 14) !== 16
      ) {
        throw invalid;
      }
      format = true;
    } else if (id === "data") {
      if (!format || pcm || !length || length % 2) {
        throw invalid;
      }
      pcm = wav.subarray(i, i + length);
    }
    i += length + (length % 2);
  }
  if (!pcm || pcm.length > 2880000) {
    throw invalid;
  }
  return pcm;
}

type KokoroSettings = { voice: string; lang: string; speed: number };

export function speechPortal(cfg: OpenClawConfig, provider: string, log?: (line: string) => void) {
  async function post(
    endpoint: "speech" | "transcriptions",
    body: FormData | string,
    signal?: AbortSignal,
    timeoutMs = signal ? 30000 : 120000,
  ) {
    const start = performance.now();
    let status = "";
    try {
      signal?.throwIfAborted();
      const providers = cfg.models?.providers;
      if (!providers || !Object.hasOwn(providers, provider)) {
        throw new Error("missing provider");
      }
      const base = new URL(providers[provider].baseUrl);
      if (
        !["https:", "http:"].includes(base.protocol) ||
        base.username ||
        base.password ||
        base.search ||
        base.hash
      ) {
        throw new Error("invalid provider");
      }
      const key = resolveUsableCustomProviderApiKey({ cfg, provider })?.apiKey;
      if (!key || key.includes("${")) {
        throw new Error("missing key");
      }
      const synthesis = endpoint === "speech";
      const headers = new Headers({ Authorization: `Bearer ${key}` });
      if (synthesis) {
        headers.set("content-type", "application/json");
      }
      const prefix = base.pathname.replace(/\/+$/, "");
      base.pathname = `${prefix}${prefix.endsWith("/v1") ? "" : "/v1"}/audio/${endpoint}`;
      const { response, release } = await fetchWithSsrFGuard({
        url: base.href,
        init: { method: "POST", headers, body },
        policy: { allowedHostnames: [base.hostname] },
        maxRedirects: 0,
        // Cancel even a streaming redirect before the guard closes its dispatcher.
        fetchImpl: async (url, init) => {
          const response = await fetch(url, init);
          if (response.status >= 300 && response.status < 400) {
            await response.body?.cancel();
            throw new Error("speech redirect");
          }
          return response;
        },
        signal,
        timeoutMs,
      });
      try {
        const type = response.headers.get("content-type");
        status = `HTTP ${response.status}${response.status === 200 ? `, content type ${type ?? "missing"}, Node ${process.version}` : ""}`;
        if (
          response.status !== 200 ||
          type?.split(";")[0].trim().toLowerCase() !==
            (synthesis ? "audio/wav" : "application/json")
        ) {
          await response.body?.cancel();
          throw new Error("bad response");
        }
        const data = await readResponseWithLimit(response, synthesis ? 2896384 : 1048576);
        signal?.throwIfAborted();
        return data;
      } finally {
        await release();
      }
    } catch (err) {
      // Our own words, a status or a system error code: never a response body or a header.
      const { message, cause } = err as Error & { cause?: { code?: unknown } };
      const known = ["missing provider", "invalid provider", "missing key", "speech redirect"];
      const code = typeof cause?.code === "string" ? cause.code : undefined;
      const why = known.includes(message) ? message : status || code || "no answer";
      // oxlint-disable-next-line eslint/preserve-caught-error -- the original may quote the request
      throw new Error("speech request failed", { cause: new Error(why) });
    } finally {
      log?.(`voice why=portal-${endpoint} ms=${Math.round(performance.now() - start)}`);
    }
  }
  async function requestSpeech(
    input: string,
    signal: AbortSignal,
    { voice, lang, speed }: KokoroSettings,
    timeoutMs?: number,
  ) {
    const wav = await post(
      "speech",
      JSON.stringify({ model: "kokoro", input, voice, lang, speed, response_format: "wav" }),
      signal,
      timeoutMs,
    );
    signal.throwIfAborted();
    return { wav, pcm: validatedPcm(wav) };
  }
  return {
    async synthesizeWav(
      input: string,
      signal: AbortSignal,
      settings: KokoroSettings,
      timeoutMs: number,
    ) {
      return (await requestSpeech(input, signal, settings, timeoutMs)).wav;
    },
    async transcribe(file: string, signal?: AbortSignal): Promise<CallNotesTranscription> {
      try {
        signal?.throwIfAborted();
        const form = new FormData();
        form.set("file", await openAsBlob(file, { type: "audio/wav" }), "call.wav");
        form.set("model", "cohere-transcribe-2");
        form.set("language", "en");
        form.set("response_format", "json");
        const data = await post("transcriptions", form, signal);
        const { text } = JSON.parse(data.toString()) as { text: unknown };
        if (typeof text === "string") {
          return { text, outcome: text.trim() ? "transcribed" : "empty" };
        }
      } catch (err) {
        signal?.throwIfAborted();
        const { cause } = err as Error;
        const why = cause instanceof Error ? ` (${cause.message})` : "";
        return { text: undefined, outcome: "failed", reason: `speech transcription failed${why}` };
      }
      return { text: undefined, outcome: "failed", reason: "speech transcription failed" };
    },
    async synthesize(input: string, signal: AbortSignal, settings: KokoroSettings) {
      return (await requestSpeech(input, signal, settings)).pcm;
    },
  };
}
