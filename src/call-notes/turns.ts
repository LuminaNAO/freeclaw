import fs from "node:fs";
import path from "node:path";
import { snapSpansToPauses } from "./format.js";
import type { CallNotesTranscription } from "./types.js";
import { readWavInfo, readWavRms, wavDurationMs, writeWavSegment } from "./wav.js";

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * A 1:1 recording without live speech: one block of text. Any failed part fails the whole
 * transcript (the WAV is kept by the caller). Part files are always removed.
 */
export async function transcribeRecording(params: {
  filePath: string;
  transcribe: (filePath: string) => Promise<CallNotesTranscription>;
  log: (message: string) => void;
}): Promise<CallNotesTranscription> {
  const { filePath } = params;
  const run = async (file: string): Promise<CallNotesTranscription> => {
    try {
      return await params.transcribe(file);
    } catch (err) {
      return { text: undefined, outcome: "failed", reason: errorText(err) };
    }
  };
  let wav: ReturnType<typeof readWavInfo>;
  try {
    wav = readWavInfo(filePath);
  } catch {
    return run(filePath);
  }
  const duration = Math.ceil(wavDurationMs(wav));
  if (duration <= 25000) {
    return run(filePath);
  }
  // Keep complete, contiguous ranges below the recogniser's 30 second window.
  const count = Math.ceil(duration / 24000);
  const ranges = snapSpansToPauses(
    Array.from({ length: count }, (_, i) => ({
      startMs: Math.floor((duration * i) / count),
      endMs: Math.floor((duration * (i + 1)) / count),
    })),
    (a, b) => readWavRms(filePath, wav, a, b, 20),
  );
  const texts: string[] = [];
  const scratch = fs.mkdtempSync(path.join(path.dirname(filePath), ".direct-turns-"));
  try {
    for (const span of ranges) {
      const segment = path.join(scratch, "part.wav");
      writeWavSegment(filePath, wav, segment, span.startMs, span.endMs);
      const result = await run(segment);
      fs.rmSync(segment, { force: true });
      if (result.outcome === "failed" || (!result.text?.trim() && result.outcome !== "empty")) {
        return {
          text: undefined,
          outcome: "failed",
          reason: result.reason ?? "direct segment failed",
        };
      }
      if (result.text?.trim()) {
        texts.push(result.text.trim());
      }
    }
    params.log(
      `direct recording ${duration}ms: ${ranges.length} segments, ${texts.length} with text`,
    );
    return texts.length
      ? { text: texts.join("\n"), outcome: "transcribed" }
      : { text: undefined, outcome: "empty" };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
