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

// 100 ms above about -48 dBFS. Scan in bounded chunks and stop early so a
// quiet pause or a long call cannot dilute a short word or exhaust memory.
function hasSpeechEnergy(
  file: string,
  info: ReturnType<typeof readWavInfo>,
  start: number,
  end: number,
) {
  if (info.bitsPerSample !== 16) {
    return true;
  }
  let active = 0;
  for (let from = start; from < end; from += 5000) {
    for (const { rms } of readWavRms(file, info, from, Math.min(from + 5000, end), 20)) {
      if (rms >= 128 && ++active >= 5) {
        return true;
      }
    }
  }
  return false;
}

// Some Whisper variants print diagnostics on stdout even with stderr separated.
const progress =
  /^(?:detecting language using\b|detected language\s*:|\d{1,3}%\s*\||whisper_\w+:|\[?progress\s*[:=]|\S+\.py:\d+: \w*Warning:)/i;
// Allow one character slip in longer repeats without conflating short replies.
function repeated(a: string, b: string) {
  if (a === b) {
    return true;
  }
  if (Math.min(a.length, b.length) < 7 || Math.abs(a.length - b.length) > 1) {
    return false;
  }
  let i = 0;
  while (i < a.length && a[i] === b[i]) {
    i++;
  }
  return a.slice(i + Number(a.length >= b.length)) === b.slice(i + Number(b.length >= a.length));
}

function cleanTranscript(text: string) {
  const lines = text
    .split(/[\r\n]+/)
    .map((line) => line.trim().replace(/^\[[\d:. ]+-->[\d:. ]+\]\s*/, ""))
    .filter((line) => line && !progress.test(line));
  const keys = lines.map((line) =>
    line
      .toLowerCase()
      .replace(/\d+/g, "#")
      .replace(/[^\p{L}#]+/gu, ""),
  );
  const kept: string[] = [];
  for (let i = 0; i < lines.length; ) {
    let j = i + 1;
    while (j < lines.length && keys[i] && repeated(keys[i], keys[j])) {
      j++;
    }
    if (j - i < 3) {
      kept.push(...lines.slice(i, j));
    }
    i = j;
  }
  return kept.join(" ");
}

export async function transcribeCallTurns(params: {
  filePath: string;
  speaking: SpeakingMark[];
  group?: boolean;
  transcribe: (filePath: string) => Promise<CallNotesTranscription>;
  speakerName: (id: string) => string;
  log: (message: string) => void;
}): Promise<CallTurnsResult> {
  const { filePath } = params;
  const run = async (file: string): Promise<CallNotesTranscription> => {
    try {
      const result = await params.transcribe(file);
      if (result.text === undefined) {
        return result;
      }
      const text = cleanTranscript(result.text);
      return text ? { ...result, text } : { text: undefined, outcome: "empty" };
    } catch (err) {
      return { text: undefined, outcome: "failed", reason: errorText(err) };
    }
  };
  const oneBlock = async (why: string): Promise<CallTurnsResult> => {
    if (params.group) {
      try {
        const wav = readWavInfo(filePath);
        if (!hasSpeechEnergy(filePath, wav, 0, wavDurationMs(wav))) {
          return { text: undefined, outcome: "empty" };
        }
      } catch {
        // Preserve the existing uncut fallback for unsupported recordings.
      }
    }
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
      if (!hasSpeechEnergy(filePath, info, span.startMs, span.endMs)) {
        continue;
      }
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
