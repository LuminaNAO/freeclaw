import type { OpenClawConfig } from "../config/config.js";
import { runAudioTranscription } from "./audio-transcription-runner.js";
import type { MediaUnderstandingDecision } from "./types.js";

export type TranscribeAudioFileOutcome = "transcribed" | "empty" | "failed";

/**
 * Classify a finished audio run: `empty` when a model ran and heard nothing (or the file holds
 * no audio), `failed` when nothing could transcribe it (disabled, no model, every model failed).
 */
function classifyTranscription(
  text: string | undefined,
  decision: MediaUnderstandingDecision | undefined,
): { outcome: TranscribeAudioFileOutcome; reason?: string } {
  if (text) {
    return { outcome: "transcribed" };
  }
  if (!decision) {
    return { outcome: "failed", reason: "no audio attachment" };
  }
  switch (decision.outcome) {
    case "disabled":
      return { outcome: "failed", reason: "audio transcription is disabled" };
    case "scope-deny":
      return { outcome: "failed", reason: "audio transcription is not allowed here (scope)" };
    case "no-attachment":
      return { outcome: "failed", reason: "no audio attachment" };
    default:
      break;
  }
  const attempts = decision.attachments.flatMap((entry) => entry.attempts);
  if (attempts.length === 0) {
    return { outcome: "failed", reason: "no audio transcription model is configured" };
  }
  const heardNothing = attempts.some(
    (attempt) =>
      attempt.outcome === "skipped" &&
      (attempt.reason === "empty output" || attempt.reason?.startsWith("tooSmall")),
  );
  if (heardNothing) {
    return { outcome: "empty" };
  }
  const last = attempts.at(-1);
  return { outcome: "failed", reason: last?.reason ?? "audio transcription failed" };
}

/**
 * Transcribe an audio file using the configured media-understanding provider.
 *
 * Reads provider/model/apiKey from `tools.media.audio` in the openclaw config,
 * falling back through configured models until one succeeds.
 *
 * This is the runtime-exposed entry point for external plugins (e.g. marmot)
 * that need STT without importing internal media-understanding modules directly.
 */
export async function transcribeAudioFile(params: {
  filePath: string;
  cfg: OpenClawConfig;
  agentDir?: string;
  mime?: string;
  /** Extra directories the file may live in (beyond the default media roots). */
  localPathRoots?: readonly string[];
  /** Chat context so `tools.media.audio.scope` rules apply as for media in that chat. */
  context?: { sessionKey?: string; channel?: string; chatType?: "direct" | "group" | "channel" };
  /** Ends a transcription command that is still running, with everything it started. */
  signal?: AbortSignal;
}): Promise<{
  text: string | undefined;
  /** transcribed | empty (a model ran and heard nothing) | failed (see reason). */
  outcome?: TranscribeAudioFileOutcome;
  reason?: string;
}> {
  const ctx = {
    MediaPath: params.filePath,
    MediaType: params.mime,
    ...(params.context?.sessionKey ? { SessionKey: params.context.sessionKey } : {}),
    ...(params.context?.channel
      ? { Provider: params.context.channel, Surface: params.context.channel }
      : {}),
    ...(params.context?.chatType ? { ChatType: params.context.chatType } : {}),
  };
  const { transcript, decision } = await runAudioTranscription({
    ctx,
    cfg: params.cfg,
    agentDir: params.agentDir,
    ...(params.localPathRoots ? { localPathRoots: params.localPathRoots } : {}),
    ...(params.signal ? { signal: params.signal } : {}),
  });
  const { outcome, reason } = classifyTranscription(transcript, decision);
  return { text: transcript, outcome, ...(reason ? { reason } : {}) };
}
