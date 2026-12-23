import fs from "node:fs";
import path from "node:path";
import { snapSpansToPauses, type CallTranscriptTurn } from "./format.js";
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

/** One recorded audio stream; `startMs` is where it begins in the call. */
export type CallRecording = {
  file: string;
  stream: number;
  startMs: number;
  speaker?: string;
  /** Several people take turns: cut at pauses, so that each utterance gets its own time. */
  utterances?: boolean;
};

const PAUSE_MS = 1000;
const ONSET_MS = 300; // a quiet beginning precedes the measured one

/** Cuts just before speech resumes after a pause; quiet words in the pause stay whole. */
function cutAtPauses(levels: { atMs: number; rms: number }[], startMs: number, endMs: number) {
  const cuts = [startMs];
  let last = startMs;
  for (const { atMs, rms } of levels) {
    if (rms >= SPEECH_RMS) {
      if (atMs - last >= PAUSE_MS) {
        cuts.push(atMs - ONSET_MS);
      }
      last = atMs;
    }
  }
  return cuts.map((cut, i) => ({ startMs: cut, endMs: cuts[i + 1] ?? endMs }));
}

// All times are relative to the independent recorder, never ASR completion time.
export function voiceNotes(
  epoch: number,
  name: (speaker: string | undefined) => string,
  detector?: (sampleRate: number) => {
    detect: (pcm: Buffer) => Promise<boolean>;
    close: () => void;
  },
) {
  const covered: { stream: number; start: number; end: number; turn?: CallTranscriptTurn }[] = [];
  const speakers = new Set<string | undefined>();
  const turns: CallTranscriptTurn[] = [];
  // What the agent did with each turn it was given, for the notes under the transcript.
  const agent = new Map<
    number,
    {
      startMs: number;
      reply: VoiceOutcome | "pending";
      tools: Map<string, { name: string; ok?: boolean }>;
    }
  >();
  function request(seq: number, from: number) {
    agent.set(seq, { startMs: at(from), reply: "pending", tools: new Map() });
  }
  function outcome(seq: number, result: VoiceOutcome) {
    const turn = agent.get(seq);
    if (turn) {
      turn.reply = result;
    }
  }
  /** A tool the agent ran for a turn; `ok` stays undefined until its result is known. */
  function tool(seq: number, id: string, name: string, ok?: boolean) {
    agent.get(seq)?.tools.set(id, { name, ok });
  }
  let partial = false;
  const at = (time: number) => Math.max(0, Math.round(time - epoch));
  function human(from: number, to: number, speaker: string | undefined, text: string, stream = 0) {
    const turn = text ? { startMs: at(from), speaker: name(speaker), text } : undefined;
    covered.push({ stream, start: at(from), end: at(to), turn });
    if (turn) {
      turns.push(turn);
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
    recordings: CallRecording[],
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
          if (info.sampleRate % 16000 || info.channels !== 1 || info.bitsPerSample !== 16) {
            throw new Error("unsupported recording");
          }
          vad = detector!(info.sampleRate);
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
    async function reconcile({
      file,
      stream,
      startMs: offset,
      speaker,
      utterances,
    }: CallRecording) {
      const live = covered.filter((c) => c.stream === stream);
      for (const { turn } of live) {
        // The member of a stream may have become known after they first spoke.
        if (turn) {
          speakers.add(speaker);
          turn.speaker = name(speaker);
        }
      }
      const scratch = fs.mkdtempSync(path.join(path.dirname(file), ".recover-"));
      try {
        const wav = readWavInfo(file),
          duration = Math.ceil(wavDurationMs(wav));
        const loudness = (a: number, b: number) => readWavRms(file, wav, a, b, 20);
        const heardLive = live
          .map(({ start, end }) => ({ start: start - offset, end: end - offset }))
          .toSorted((a, b) => a.start - b.start);
        // Partition the complement of the live ASR windows. Do not replay the whole
        // file and dedupe by string: a repeated phrase may be a real second turn.
        async function recover(start: number, end: number) {
          const parts = utterances
            ? cutAtPauses(loudness(start, end), start, end)
            : [{ startMs: start, endMs: end }];
          for (const part of parts) {
            const length = part.endMs - part.startMs;
            const count = Math.ceil(length / 24000);
            const ranges = snapSpansToPauses(
              Array.from({ length: count }, (_, i) => ({
                startMs: part.startMs + Math.floor((length * i) / count),
                endMs: part.startMs + Math.floor((length * (i + 1)) / count),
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
                  heardLive.some((turn) => turn.end === start && turn.end > turn.start) &&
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
                  speakers.add(speaker);
                  turns.push({ startMs: offset + startMs, speaker: name(speaker), text });
                } else if (result.outcome !== "empty") {
                  // Plausible speech that recovery could not transcribe: label it honestly.
                  gap(offset + startMs);
                }
              } catch {
                // The recording itself could not be read or cut here, so speech cannot be ruled out.
                gap(offset + startMs);
              } finally {
                fs.rmSync(segment, { force: true });
              }
            }
          }
        }
        let cursor = 0;
        for (const { start, end } of heardLive) {
          if (start > cursor) {
            await recover(cursor, start);
          }
          cursor = Math.max(cursor, end);
        }
        if (cursor < duration) {
          await recover(cursor, duration);
        }
      } catch {
        gap(Math.max(0, offset));
      } finally {
        fs.rmSync(scratch, { recursive: true, force: true });
      }
    }
    try {
      for (const recording of recordings) {
        await reconcile(recording);
      }
    } finally {
      vad?.close();
    }
    turns.sort((a, b) => (a.startMs ?? 0) - (b.startMs ?? 0));
    return { turns, text: turns.map((t) => t.text).join("\n"), partial };
  }
  return {
    name,
    request,
    outcome,
    tool,
    agentTurns: () => [...agent.values()],
    human,
    played,
    finish,
    /** After finish: everyone with a line in the transcript; undefined for an unknown member. */
    speakers,
    get used() {
      return covered.length > 0 || turns.length > 0;
    },
  };
}
