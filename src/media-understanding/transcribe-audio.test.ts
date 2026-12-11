import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/config.js";

const { runAudioTranscription } = vi.hoisted(() => {
  const runAudioTranscription = vi.fn();
  return { runAudioTranscription };
});

vi.mock("./audio-transcription-runner.js", () => ({
  runAudioTranscription,
}));

import { transcribeAudioFile } from "./transcribe-audio.js";

describe("transcribeAudioFile", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("does not force audio/wav when mime is omitted", async () => {
    runAudioTranscription.mockResolvedValue({ transcript: "hello", attachments: [] });

    const result = await transcribeAudioFile({
      filePath: "/tmp/note.mp3",
      cfg: {} as OpenClawConfig,
    });

    expect(runAudioTranscription).toHaveBeenCalledWith({
      ctx: {
        MediaPath: "/tmp/note.mp3",
        MediaType: undefined,
      },
      cfg: {} as OpenClawConfig,
      agentDir: undefined,
    });
    expect(result).toEqual({ text: "hello", outcome: "transcribed" });
  });

  it("returns undefined when helper returns no transcript", async () => {
    runAudioTranscription.mockResolvedValue({ transcript: undefined, attachments: [] });

    const result = await transcribeAudioFile({
      filePath: "/tmp/missing.wav",
      cfg: {} as OpenClawConfig,
    });

    expect(result).toEqual({ text: undefined, outcome: "failed", reason: "no audio attachment" });
  });

  it("passes extra local path roots through", async () => {
    runAudioTranscription.mockResolvedValue({ transcript: "hi", attachments: [] });
    await transcribeAudioFile({
      filePath: "/state/call-notes/1/call.wav",
      cfg: {} as OpenClawConfig,
      localPathRoots: ["/state/call-notes"],
    });
    expect(runAudioTranscription).toHaveBeenCalledWith(
      expect.objectContaining({ localPathRoots: ["/state/call-notes"] }),
    );
  });

  it("carries the chat context for scope rules", async () => {
    runAudioTranscription.mockResolvedValue({ transcript: "hi", attachments: [] });
    await transcribeAudioFile({
      filePath: "/tmp/a.wav",
      cfg: {} as OpenClawConfig,
      context: { sessionKey: "agent:main:signal:direct:x", channel: "signal", chatType: "direct" },
    });
    expect(runAudioTranscription).toHaveBeenCalledWith(
      expect.objectContaining({
        ctx: expect.objectContaining({
          SessionKey: "agent:main:signal:direct:x",
          Surface: "signal",
          ChatType: "direct",
        }),
      }),
    );
  });

  it("reports empty when a model ran and heard nothing", async () => {
    runAudioTranscription.mockResolvedValue({
      transcript: undefined,
      attachments: [],
      decision: {
        capability: "audio",
        outcome: "skipped",
        attachments: [
          {
            attachmentIndex: 0,
            attempts: [{ type: "cli", outcome: "skipped", reason: "empty output" }],
          },
        ],
      },
    });
    const result = await transcribeAudioFile({ filePath: "/tmp/a.wav", cfg: {} as OpenClawConfig });
    expect(result).toEqual({ text: undefined, outcome: "empty" });
  });

  it("reports failed with the model's reason when every model failed", async () => {
    runAudioTranscription.mockResolvedValue({
      transcript: undefined,
      attachments: [],
      decision: {
        capability: "audio",
        outcome: "skipped",
        attachments: [
          {
            attachmentIndex: 0,
            attempts: [{ type: "cli", outcome: "failed", reason: "Error: whisper exited 6" }],
          },
        ],
      },
    });
    const result = await transcribeAudioFile({ filePath: "/tmp/a.wav", cfg: {} as OpenClawConfig });
    expect(result).toEqual({
      text: undefined,
      outcome: "failed",
      reason: "Error: whisper exited 6",
    });
  });

  it("reports failed when no model is configured or audio is disabled", async () => {
    runAudioTranscription.mockResolvedValue({
      transcript: undefined,
      attachments: [],
      decision: { capability: "audio", outcome: "skipped", attachments: [] },
    });
    expect(
      await transcribeAudioFile({ filePath: "/tmp/a.wav", cfg: {} as OpenClawConfig }),
    ).toMatchObject({ outcome: "failed", reason: "no audio transcription model is configured" });
    runAudioTranscription.mockResolvedValue({
      transcript: undefined,
      attachments: [],
      decision: { capability: "audio", outcome: "disabled", attachments: [] },
    });
    expect(
      await transcribeAudioFile({ filePath: "/tmp/a.wav", cfg: {} as OpenClawConfig }),
    ).toMatchObject({ outcome: "failed", reason: "audio transcription is disabled" });
  });

  it("propagates helper errors", async () => {
    const cfg = {
      tools: { media: { audio: { timeoutSeconds: 10 } } },
    } as unknown as OpenClawConfig;
    runAudioTranscription.mockRejectedValue(new Error("boom"));

    await expect(
      transcribeAudioFile({
        filePath: "/tmp/note.wav",
        cfg,
      }),
    ).rejects.toThrow("boom");
  });
});
