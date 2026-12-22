import fs from "node:fs";
import path from "node:path";
import {
  buildSpeakerSpans,
  snapSpansToPauses,
  type CallTranscriptTurn,
  type SpeakingMark,
} from "./format.js";
import type { CallNotesTranscription } from "./types.js";
import type { VoiceOutcome } from "./voice.js";
import { readWavInfo, readWavRms, wavDurationMs, writeWavSegment } from "./wav.js";

// Without a working VAD a span is only treated as plausible speech when at least
// SPEECH_WINDOWS 20 ms windows reach SPEECH_RMS (about -50 dBFS). Mic hiss and the
// quiet tail after "interactive mode off" stay far below that, so they are neither
// sent to the recogniser nor labelled as a gap.
const SPEECH_RMS = 100;
const SPEECH_WINDOWS = 5;
// Only discard a short burst already present at the boundary that settles
// into stationary noise within 160 ms. Estimate the floor from the quiet
// quarter of the remaining windows; cap it so sustained quiet speech survives.
function boundaryDecay(levels: { rms: number }[]) {
  const tail = levels.slice(8).map((p) => p.rms);
  if (tail.length < 5) {
    return false;
  }
  const floor = tail.toSorted((a, b) => a - b)[Math.floor(tail.length / 4)];
  const noise = Math.min(10, Math.max(6, 2 * floor));
  return levels[0].rms > 4 * noise && tail.every((rms) => rms <= noise);
}

// All times are relative to the independent recorder, never ASR completion time.
export function voiceNotes(
  epoch: number,
  name: (speaker: string) => string,
  detector?: () => { detect: (pcm: Buffer) => Promise<boolean>; close: () => void },
) {
  const covered: { start: number; end: number }[] = [];
  const turns: CallTranscriptTurn[] = [];
  // Only live attributed speech enters the ledger. Playback and tool receipts
  // are independent: hearing “done” never proves that an action happened.
  const requests = new Map<
    number,
    {
      speaker: string;
      text: string;
      emitted?: string[];
      observationOnly?: boolean;
      startMs?: number;
      reply: VoiceOutcome | "pending";
      action?: "tool-uncertain" | "send-confirmed" | "send-refused";
    }
  >();
  function request(seq: number, speaker: string, text: string, from?: number) {
    if (!requests.has(seq)) {
      requests.set(seq, {
        speaker,
        text,
        reply: "pending",
        startMs: from === undefined ? undefined : at(from),
      });
    }
  }
  // Playback is public evidence, not permission to promote a quote or an
  // unnamed group turn to a follow-up request.
  function observeAnswer(seq: number, from: number) {
    if (!requests.has(seq)) {
      requests.set(seq, {
        speaker: "",
        text: "",
        observationOnly: true,
        reply: "started",
        startMs: at(from),
      });
    }
  }
  function emittedClause(seq: number, text: string) {
    const item = requests.get(seq);
    if (item) {
      (item.emitted ??= []).push(text);
    }
  }
  function outcome(seq: number, result: VoiceOutcome) {
    const item = requests.get(seq);
    if (!item) {
      return;
    }
    if (result === "send-refused" || result === "tool-uncertain" || result === "send-confirmed") {
      item.action = result;
    } else {
      item.reply = result;
    }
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
    // The VAD is the authority on silence while it works. If it cannot start, the
    // recording format is unsupported, or it fails mid-way, degrade once to the RMS
    // judgement for the rest of the call instead of stamping a gap per segment.
    let vad: ReturnType<NonNullable<typeof detector>> | undefined;
    let vadDown = !detector;
    const heard = async (segment: string, loud: boolean) => {
      if (!vadDown && !vad) {
        try {
          const info = readWavInfo(segment);
          if (info.sampleRate !== 48000 || info.channels !== 1 || info.bitsPerSample !== 16) {
            throw new Error("unsupported recording");
          }
          vad = detector!();
        } catch {
          vadDown = true;
        }
      }
      if (vad) {
        try {
          return await vad.detect(fs.readFileSync(segment).subarray(44));
        } catch {
          vad.close();
          vad = undefined;
          vadDown = true;
        }
      }
      return loud;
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
              const levels = loudness(startMs, endMs);
              if (!levels.some((p) => p.rms > 0)) {
                continue;
              }
              // A clipped final consonant can spill past a live ASR boundary.
              // Do not independently decode a boundary-only burst followed by
              // near-silence. Keep quiet and later speech eligible for VAD.
              if (
                startMs === start &&
                start > 0 &&
                covered.some((turn) => turn.end === start && turn.end > turn.start) &&
                boundaryDecay(levels)
              ) {
                continue;
              }
              const loud = levels.filter((p) => p.rms >= SPEECH_RMS).length >= SPEECH_WINDOWS;
              writeWavSegment(file, wav, segment, startMs, endMs);
              // Silence (VAD says no, or too quiet when no VAD is available) is never a gap.
              if (!(await heard(segment, loud))) {
                continue;
              }
              let result: CallNotesTranscription;
              try {
                result = await transcribe(segment);
              } catch {
                result = { text: undefined, outcome: "failed" };
              }
              const text = result.text?.trim();
              if (text) {
                turns.push({
                  startMs,
                  speaker: direct ? "Caller" : span.id ? name(span.id) : "Unknown",
                  text,
                });
              } else if (result.outcome !== "empty") {
                // Plausible speech that recovery could not transcribe: label it honestly.
                gap(startMs);
              }
            } catch {
              // The recording itself could not be read or cut here, so speech cannot be ruled out.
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
    emittedClause,
    observeAnswer,
    outcome,
    takeRequests,
    human,
    played,
    finish,
    get used() {
      return covered.length > 0 || turns.length > 0;
    },
  };
}
