import fs from "node:fs";
import path from "node:path";
import { buildSpeakerSpans, type CallTranscriptTurn, type SpeakingMark } from "./format.js";
import type { CallNotesTranscription } from "./types.js";
import { readWavInfo, wavDurationMs, writeWavSegment } from "./wav.js";

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * §6.3 speaker labels: with a speaking timeline, cut the recording into turns and transcribe
 * each; without one (or when the file cannot be cut), one block. Any failed turn fails the
 * whole transcript (the WAV is kept by the caller). Turn files are always removed.
 */
export async function transcribeCallTurns(params: {
  filePath: string;
  speaking: SpeakingMark[];
  transcribe: (filePath: string) => Promise<CallNotesTranscription>;
  speakerName: (id: string) => string;
  log: (message: string) => void;
}): Promise<CallNotesTranscription & { turns?: CallTranscriptTurn[] }> {
  const { filePath } = params;
  const run = async (file: string): Promise<CallNotesTranscription> => {
    try {
      return await params.transcribe(file);
    } catch (err) {
      return { text: undefined, outcome: "failed", reason: errorText(err) };
    }
  };
  if (params.speaking.length === 0) {
    return await run(filePath);
  }
  let spans: ReturnType<typeof buildSpeakerSpans>;
  let info: ReturnType<typeof readWavInfo>;
  try {
    info = readWavInfo(filePath);
    spans = buildSpeakerSpans(params.speaking, wavDurationMs(info));
  } catch (err) {
    params.log(`speaker turns unavailable (${errorText(err)}); one block`);
    return await run(filePath);
  }
  if (spans.length === 0) {
    return await run(filePath);
  }
  const turns: CallTranscriptTurn[] = [];
  const segmentPaths: string[] = [];
  try {
    for (const [index, span] of spans.entries()) {
      const segment = path.join(path.dirname(filePath), `turn-${index}.wav`);
      writeWavSegment(filePath, info, segment, span.startMs, span.endMs);
      segmentPaths.push(segment);
      const result = await run(segment);
      const text = result.text?.trim();
      if (text) {
        turns.push({ speaker: params.speakerName(span.id), text });
      } else if ((result.outcome ?? "failed") === "failed") {
        return { text: undefined, outcome: "failed", reason: result.reason ?? "no transcript" };
      }
    }
  } finally {
    for (const segment of segmentPaths) {
      fs.rmSync(segment, { force: true });
    }
  }
  if (turns.length === 0) {
    return { text: undefined, outcome: "empty" };
  }
  return {
    text: turns.map((turn) => `${turn.speaker}: ${turn.text}`).join("\n"),
    outcome: "transcribed",
    turns,
  };
}
