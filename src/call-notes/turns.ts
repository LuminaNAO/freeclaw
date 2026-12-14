import fs from "node:fs";
import path from "node:path";
import {
  buildSpeakerSpans,
  snapSpansToPauses,
  type CallTranscriptTurn,
  type SpeakingMark,
} from "./format.js";
import type { CallNotesTranscription } from "./types.js";
import { type WavInfo, readWavInfo, readWavRms, wavDurationMs, writeWavSegment } from "./wav.js";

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
function hasSpeechEnergy(file: string, info: WavInfo, start: number, end: number) {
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

// Keep the overlap inside the 25 s budget. Centre it on the quietest 200 ms
// near the end of the window, preferring later pauses when equally quiet.
const MAX_WINDOW_MS = 25_000;
const HALF_OVERLAP_MS = 500;
function windowEnd(file: string, info: WavInfo, start: number, end: number): number {
  const limit = start + MAX_WINDOW_MS;
  if (end <= limit) {
    return end;
  }
  let cut = limit;
  let quietest = Infinity;
  for (const { rms, atMs } of readWavRms(file, info, limit - 5000, limit - HALF_OVERLAP_MS, 200)) {
    if (rms <= quietest) {
      quietest = rms;
      cut = Math.min(limit, Math.round(atMs) + HALF_OVERLAP_MS);
    }
  }
  return cut;
}

// Only adjacent windows of the same turn overlap. Compare a bounded number of
// words at that seam; keep the original spelling and punctuation in the output.
function withoutOverlap(previous: string, next: string): string {
  const words = next.split(/\s+/);
  const key = (word: string) => word.toLowerCase().replace(/^\p{P}+|\p{P}+$/gu, "");
  const tail = previous.split(/\s+/).slice(-8).map(key);
  const head = words.slice(0, 8).map(key);
  for (let n = Math.min(tail.length, head.length); n > 0; n--) {
    if (tail.slice(-n).every((word, i) => word && word === head[i])) {
      return words.slice(n).join(" ");
    }
  }
  return next;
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
  const transcribeSpan = async (
    wav: WavInfo,
    start: number,
    end: number,
    index: number,
  ): Promise<CallNotesTranscription> => {
    const parts: string[] = [];
    let previous = "";
    let piece = 0;
    for (let from = start; from < end; ) {
      const to = windowEnd(filePath, wav, from, end);
      let text = "";
      if (hasSpeechEnergy(filePath, wav, from, to)) {
        const segment = path.join(
          path.dirname(filePath),
          `turn-${index}${piece ? `-${piece}` : ""}.wav`,
        );
        writeWavSegment(filePath, wav, segment, from, to);
        try {
          const result = await run(segment);
          if (!result.text && (result.outcome ?? "failed") === "failed") {
            return { text: undefined, outcome: "failed", reason: result.reason ?? "no transcript" };
          }
          text = result.text ?? "";
        } finally {
          fs.rmSync(segment, { force: true });
        }
      }
      if (text) {
        parts.push(previous ? withoutOverlap(previous, text) : text);
      }
      previous = text;
      if (to === end) {
        break;
      }
      piece++;
      from = to - 2 * HALF_OVERLAP_MS;
    }
    return parts.length
      ? { text: parts.filter(Boolean).join(" "), outcome: "transcribed" }
      : { text: undefined, outcome: "empty" };
  };
  const oneBlock = async (why: string): Promise<CallTurnsResult> => {
    params.log(`speaker turns unavailable (${why}); one block`);
    const attribution = { unavailable: why };
    let wav: WavInfo | undefined;
    if (params.group) {
      try {
        wav = readWavInfo(filePath);
      } catch {
        // Preserve the existing uncut fallback for unsupported recordings.
      }
    }
    if (wav) {
      const duration = wavDurationMs(wav);
      if (duration > MAX_WINDOW_MS) {
        return { ...(await transcribeSpan(wav, 0, duration, 0)), attribution };
      }
      if (!hasSpeechEnergy(filePath, wav, 0, duration)) {
        return { text: undefined, outcome: "empty" };
      }
    }
    return { ...(await run(filePath)), attribution };
  };
  if (params.speaking.length === 0) {
    return await oneBlock("the call reported no speaking events");
  }
  let spans: ReturnType<typeof buildSpeakerSpans>;
  let info: WavInfo;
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
  for (const [index, span] of spans.entries()) {
    const result = await transcribeSpan(info, span.startMs, span.endMs, index);
    if (result.outcome === "failed") {
      return result;
    }
    if (result.text) {
      turns.push({
        speaker: params.speakerName(span.id),
        text: result.text,
        startMs: span.startMs,
      });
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
