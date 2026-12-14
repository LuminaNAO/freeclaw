import fs from "node:fs";
import path from "node:path";
import {
  buildSpeakerSpans,
  snapSpansToPauses,
  type CallTranscriptTurn,
  type SpeakingMark,
} from "./format.js";
import type { CallNotesTranscription } from "./types.js";
import { readWavInfo, readWavRms, wavDurationMs, writeWavSegment } from "./wav.js";

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * §6.3/§6.8 speaker labels: with a speaking timeline, cut the recording into turns and transcribe
 * each; without one (or when the file cannot be cut), one block, and `attribution` says why there
 * are no speakers so the transcript can carry a warning line. Any failed turn fails the whole
 * transcript (the WAV is kept by the caller). Turn files are always removed.
 */
export type CallTurnsResult = CallNotesTranscription & {
  turns?: CallTranscriptTurn[];
  /** Why the transcript has no speaker turns (absent when it has them). */
  attribution?: { unavailable: string };
};

export async function transcribeCallTurns(params: {
  filePath: string;
  speaking: SpeakingMark[];
  transcribe: (filePath: string) => Promise<CallNotesTranscription>;
  speakerName: (id: string) => string;
  log: (message: string) => void;
}): Promise<CallTurnsResult> {
  const { filePath } = params;
  const run = async (file: string): Promise<CallNotesTranscription> => {
    try {
      return await params.transcribe(file);
    } catch (err) {
      return { text: undefined, outcome: "failed", reason: errorText(err) };
    }
  };
  const oneBlock = async (why: string): Promise<CallTurnsResult> => {
    params.log(`speaker turns unavailable (${why}); one block`);
    return { ...(await run(filePath)), attribution: { unavailable: why } };
  };
  if (params.speaking.length === 0) {
    return await oneBlock("the call reported no speaking events");
  }
  let spans: ReturnType<typeof buildSpeakerSpans>;
  let info: ReturnType<typeof readWavInfo>;
  try {
    info = readWavInfo(filePath);
    // §6.8: each boundary moves to the nearest pause, so a sentence stays with one speaker.
    const wav = info;
    spans = snapSpansToPauses(buildSpeakerSpans(params.speaking, wavDurationMs(wav)), (from, to) =>
      readWavRms(filePath, wav, from, to, 20),
    );
  } catch (err) {
    return await oneBlock(`the recording could not be cut: ${errorText(err)}`);
  }
  if (spans.length === 0) {
    return await oneBlock("no speaking turn started during the recording");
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
        turns.push({ speaker: params.speakerName(span.id), text, startMs: span.startMs });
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
  params.log(
    `speaker turns: ${turns.length} turn(s), ${new Set(turns.map((t) => t.speaker)).size} speaker(s)`,
  );
  return {
    text: turns.map((turn) => `${turn.speaker}: ${turn.text}`).join("\n"),
    outcome: "transcribed",
    turns,
  };
}
