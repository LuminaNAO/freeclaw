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

// All times are relative to the independent recorder, never ASR completion time.
export function voiceNotes(
  epoch: number,
  name: (speaker: string) => string,
  detector?: () => { detect: (pcm: Buffer) => Promise<boolean>; close: () => void },
) {
  let vad: ReturnType<NonNullable<typeof detector>> | undefined;
  const covered: { start: number; end: number }[] = [];
  const turns: CallTranscriptTurn[] = [];
  // Only verified live speech can create a request. Claim before dispatch:
  // an interrupted or failed execution may already have committed effects.
  const requests = new Map<number, { speaker: string; text: string }>();
  function request(seq: number, speaker: string, text: string) {
    requests.set(seq, { speaker, text });
  }
  function claim(seq: number) {
    requests.delete(seq);
  }
  function takeRequests() {
    const pending = [...requests.values()];
    requests.clear();
    return pending;
  }
  let partial = false;
  const at = (time: number) => Math.max(0, Math.round(time - epoch));
  function human(from: number, to: number, speaker: string, text: string) {
    covered.push({ start: at(from), end: at(to) });
    if (text) {
      turns.push({ startMs: at(from), speaker: name(speaker), text });
    }
  }
  let prefixes = Promise.resolve(),
    pending = 0;
  function played(
    start: number,
    pcm: Buffer,
    completeText: string | undefined,
    asr: (audio: Buffer) => Promise<string>,
  ) {
    const turn = {
      startMs: at(start),
      speaker: "Agent",
      text: completeText ?? "[interrupted; transcript gap]",
    };
    turns.push(turn);
    if (completeText) {
      return;
    }
    if (pending >= 4) {
      partial = true;
      return;
    }
    pending++;
    prefixes = prefixes.then(async () => {
      try {
        const text = (await asr(pcm)).trim();
        if (text) {
          turn.text = `${text} [interrupted]`;
        } else {
          partial = true;
        }
      } catch {
        partial = true;
      } finally {
        pending--;
      }
    });
  }
  async function finish(
    file: string,
    speaking: SpeakingMark[],
    direct: boolean,
    transcribe: (file: string) => Promise<CallNotesTranscription>,
  ) {
    await prefixes;
    const gap = (startMs: number) => {
      partial = true;
      turns.push({ startMs, speaker: "Notes", text: "[transcript gap]" });
    };
    const scratch = fs.mkdtempSync(path.join(path.dirname(file), ".recover-"));
    try {
      const wav = readWavInfo(file),
        duration = Math.ceil(wavDurationMs(wav));
      const loudness = (a: number, b: number) => readWavRms(file, wav, a, b, 20);
      const spans = direct
        ? []
        : snapSpansToPauses(buildSpeakerSpans(speaking, duration), loudness);
      if (!spans.length) {
        spans.push({ startMs: 0, endMs: duration, id: "" });
      }
      // Partition the complement of the live ASR windows. Do not replay the whole
      // file and dedupe by string: a repeated phrase may be a real second turn.
      async function recover(start: number, end: number) {
        for (const span of spans) {
          const lo = Math.max(start, span.startMs),
            hi = Math.min(end, span.endMs);
          if (hi <= lo) {
            continue;
          }
          const count = Math.ceil((hi - lo) / 24000);
          const ranges = snapSpansToPauses(
            Array.from({ length: count }, (_, i) => ({
              id: span.id,
              startMs: lo + Math.floor(((hi - lo) * i) / count),
              endMs: lo + Math.floor(((hi - lo) * (i + 1)) / count),
            })),
            loudness,
          );
          for (const { startMs, endMs } of ranges) {
            const segment = path.join(scratch, "part.wav");
            try {
              if (!loudness(startMs, endMs).some((p) => p.rms > 0)) {
                continue;
              }
              writeWavSegment(file, wav, segment, startMs, endMs);
              if (detector) {
                if (wav.sampleRate !== 48000 || wav.channels !== 1 || wav.bitsPerSample !== 16) {
                  throw new Error("unsupported recording");
                }
                vad ??= detector();
                if (!(await vad.detect(fs.readFileSync(segment).subarray(44)))) {
                  continue;
                }
              }
              const result = await transcribe(segment);
              const text = result.text?.trim();
              if (text) {
                turns.push({
                  startMs,
                  speaker: direct ? "Caller" : span.id ? name(span.id) : "Unknown",
                  text,
                });
              } else if (result.outcome !== "empty") {
                gap(startMs);
              }
            } catch {
              gap(startMs);
            } finally {
              fs.rmSync(segment, { force: true });
            }
          }
        }
      }
      let cursor = 0;
      for (const { start, end } of covered.toSorted((a, b) => a.start - b.start)) {
        if (start > cursor) {
          await recover(cursor, start);
        }
        cursor = Math.max(cursor, end);
      }
      if (cursor < duration) {
        await recover(cursor, duration);
      }
    } catch {
      gap(0);
    } finally {
      vad?.close();
      fs.rmSync(scratch, { recursive: true, force: true });
    }
    turns.sort((a, b) => (a.startMs ?? 0) - (b.startMs ?? 0));
    return { turns, text: turns.map((t) => t.text).join("\n"), partial };
  }
  return {
    request,
    claim,
    takeRequests,
    human,
    played,
    finish,
    get used() {
      return covered.length > 0 || turns.length > 0;
    },
  };
}
