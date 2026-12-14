import { createHash } from "node:crypto";
import { formatZonedTimestamp } from "../infra/format-time/format-datetime.js";

/** `m:ss` (minutes are not capped at 59). */
export function formatCallDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

/** One speaker turn; `startMs` is where it starts in the call (§6.8: `[m:ss] Name: text`). */
export type CallTranscriptTurn = { speaker: string; text: string; startMs?: number };

/** The name of a speaker the core cannot name and has no id for (§6.8). */
export const UNKNOWN_SPEAKER = "Unknown";

/**
 * §6.8 (operator, 14 Dec): a call member with no name from the channel (e.g. one the agent never
 * chatted with) is labelled with a short stable hash of their id, the same for the whole
 * transcript and every call: "Member 3f9a". No lookups; the id itself is never shown.
 */
export function memberLabel(id: string): string {
  return `Member ${createHash("sha256").update(id.trim().toLowerCase()).digest("hex").slice(0, 4)}`;
}

/**
 * §6.8: the warning line a group transcript carries when it could not be split by speaker. The
 * transcript is then one block; the header already lists who was in the call.
 */
export function formatSpeakerAttributionWarning(reason: string): string {
  return `Warning: speaker attribution unavailable (${reason}); the transcript is one block.`;
}

/**
 * The transcript file. Operator (12 Dec 2026): the raw transcript is not pasted into the chat; it goes
 * out as a file and the chat gets only a short summary. 1:1 and group alike carry the same header and
 * the speaker turns, so the file is the record and the message is the digest.
 */
export function formatCallTranscriptDocument(params: {
  text: string | undefined;
  turns?: readonly CallTranscriptTurn[];
  names?: readonly string[];
  startedAt: Date;
  durationMs: number;
  timeZone?: string;
  /** §6.8: a group call that could not be split by speaker says so in one line. */
  speakerWarning?: string;
}): string {
  const duration = formatCallDuration(params.durationMs);
  const names = params.names?.length ? `, ${params.names.join(", ")}` : "";
  const body =
    formatCallTranscriptBody(params.text, params.turns, { timestamps: true }) ||
    "no speech detected";
  const when =
    formatZonedTimestamp(params.startedAt, { timeZone: params.timeZone }) ??
    params.startedAt.toISOString();
  const warning = params.speakerWarning ? `${params.speakerWarning}\n\n` : "";
  return `Call transcript (${when}, ${duration}${names})\n\n${warning}${body}\n`;
}

/**
 * The chat post. Operator (12 Dec 2026): a short header line only - the transcript itself is a file
 * (`formatCallTranscriptDocument`). Kept as the fallback when no file could be written.
 */
export function formatCallTranscriptPost(params: {
  text: string | undefined;
  turns?: readonly CallTranscriptTurn[];
  names?: readonly string[];
  startedAt: Date;
  durationMs: number;
  timeZone?: string;
}): string {
  const duration = formatCallDuration(params.durationMs);
  const names = params.names?.length ? `, ${params.names.join(", ")}` : "";
  const body = formatCallTranscriptBody(params.text, params.turns);
  if (!body) {
    return `Call transcript: no speech detected (${duration}${names})`;
  }
  const when =
    formatZonedTimestamp(params.startedAt, { timeZone: params.timeZone }) ??
    params.startedAt.toISOString();
  return `Call transcript (${when}, ${duration}${names})`;
}

/** The short chat line that accompanies the transcript file. */
export function formatCallNotesNotice(params: {
  durationMs: number;
  names?: readonly string[];
}): string {
  const names = params.names?.length ? `, ${params.names.join(", ")}` : "";
  return `Call notes (${formatCallDuration(params.durationMs)}${names}): transcript attached.`;
}
/**
 * The transcript text: one line per speaker turn (`Name: text`; with `timestamps`, §6.8's
 * `[m:ss] Name: text` where m:ss is the turn's start in the call), or the plain text without
 * turns. A turn with no name is `Unknown`, never an unlabelled line.
 */
export function formatCallTranscriptBody(
  text: string | undefined,
  turns?: readonly CallTranscriptTurn[],
  options: { timestamps?: boolean } = {},
): string {
  if (turns?.length) {
    return turns
      .map((turn) => ({
        ...turn,
        speaker: turn.speaker.trim() || UNKNOWN_SPEAKER,
        text: turn.text.trim(),
      }))
      .filter((turn) => turn.text)
      .map((turn) => {
        const at =
          options.timestamps && typeof turn.startMs === "number"
            ? `[${formatCallDuration(turn.startMs)}] `
            : "";
        return `${at}${turn.speaker}: ${turn.text}`;
      })
      .join("\n");
  }
  return text?.trim() ?? "";
}

/** The session turn: `[<label>, <m:ss>] <transcript>` (group: `[<label>, <m:ss>, <names>] ...`). */
export function formatCallSessionTurn(
  text: string | undefined,
  durationMs: number,
  options: {
    label?: string;
    turns?: readonly CallTranscriptTurn[];
    names?: readonly string[];
    /** §6.8: the agent is told when the speakers are unknown, so it does not guess. */
    speakerWarning?: string;
  } = {},
): string {
  const label = options.label ?? "Signal voice call";
  const names = options.names?.length ? `, ${options.names.join(", ")}` : "";
  const body = formatCallTranscriptBody(text, options.turns) || "no speech detected";
  const warning = options.speakerWarning ? `${options.speakerWarning}\n` : "";
  return `[${label}, ${formatCallDuration(durationMs)}${names}] ${warning}${body}`;
}

export type SpeakingMark = { atMs: number; id: string; speaking: boolean };
export type SpeakerSpan = { id: string; startMs: number; endMs: number };

/** Turns shorter than this are folded into a neighbour (one word is not worth a segment). */
export const MIN_SPEAKER_TURN_MS = 1_500;

/** How far a turn boundary may move to reach a pause (§6.8 polish, operator 14 Dec). */
export const PAUSE_SNAP_MS = 1_500;

/**
 * §6.8: move each boundary between two speakers to the quietest point within `maxShiftMs` of it
 * (a pause), so a sentence is not split across two speakers. `loudness(fromMs, toMs)` returns
 * loudness samples (`atMs`, `rms`) over that range; nearer pauses win a tie. A boundary never
 * moves past the middle of its neighbouring turns, so no turn disappears. Without samples the
 * spans are returned unchanged.
 */
export function snapSpansToPauses(
  spans: readonly SpeakerSpan[],
  loudness: (fromMs: number, toMs: number) => ReadonlyArray<{ atMs: number; rms: number }>,
  maxShiftMs: number = PAUSE_SNAP_MS,
): SpeakerSpan[] {
  const out = spans.map((span) => ({ ...span }));
  for (let i = 1; i < out.length; i += 1) {
    const prev = out[i - 1];
    const cur = out[i];
    const boundary = cur.startMs;
    const lo = Math.max(boundary - maxShiftMs, (prev.startMs + boundary) / 2);
    const hi = Math.min(boundary + maxShiftMs, (boundary + cur.endMs) / 2);
    if (hi <= lo) {
      continue;
    }
    let best: { atMs: number; rms: number } | undefined;
    let atBoundary: { atMs: number; rms: number } | undefined;
    for (const sample of loudness(lo, hi)) {
      if (sample.atMs < lo || sample.atMs > hi) {
        continue;
      }
      if (!atBoundary || Math.abs(sample.atMs - boundary) < Math.abs(atBoundary.atMs - boundary)) {
        atBoundary = sample;
      }
      if (
        !best ||
        sample.rms < best.rms ||
        (sample.rms === best.rms &&
          Math.abs(sample.atMs - boundary) < Math.abs(best.atMs - boundary))
      ) {
        best = sample;
      }
    }
    // Move only to a real pause: clearly quieter than where the boundary already is.
    if (best && atBoundary && best.rms < atBoundary.rms * 0.5) {
      const at = Math.round(best.atMs);
      prev.endMs = at;
      cur.startMs = at;
    }
  }
  return out;
}

/**
 * §6.3 speaker labels: split the recording into turns by the speaking timeline. A turn starts
 * when a different member starts speaking and runs until the next one does (pauses stay with
 * the last speaker, so no audio is dropped); the first turn starts at 0 and the last ends with
 * the call. Short turns are folded into the previous one, then same-speaker neighbours merge.
 */
export function buildSpeakerSpans(
  marks: readonly SpeakingMark[],
  totalMs: number,
  minTurnMs: number = MIN_SPEAKER_TURN_MS,
): SpeakerSpan[] {
  const end = Math.max(0, totalMs);
  const starts = marks
    .filter((mark) => mark.speaking)
    .map((mark) => ({ ...mark, atMs: Math.min(Math.max(0, mark.atMs), end) }))
    .toSorted((a, b) => a.atMs - b.atMs);
  const spans: SpeakerSpan[] = [];
  for (const start of starts) {
    const last = spans.at(-1);
    if (last && last.id === start.id) {
      continue;
    }
    if (last) {
      last.endMs = start.atMs;
    }
    spans.push({ id: start.id, startMs: spans.length === 0 ? 0 : start.atMs, endMs: end });
  }
  // Fold short turns into the previous speaker (or the next one when it is the first).
  const folded: SpeakerSpan[] = [];
  for (const span of spans) {
    const prev = folded.at(-1);
    if (prev && (span.endMs - span.startMs < minTurnMs || prev.id === span.id)) {
      prev.endMs = span.endMs;
      continue;
    }
    if (prev && prev.endMs - prev.startMs < minTurnMs) {
      // The previous one was short and first: it joins this turn.
      folded[folded.length - 1] = { id: span.id, startMs: prev.startMs, endMs: span.endMs };
      continue;
    }
    folded.push({ ...span });
  }
  const merged: SpeakerSpan[] = [];
  for (const span of folded) {
    const prev = merged.at(-1);
    if (prev && prev.id === span.id) {
      prev.endMs = span.endMs;
    } else if (span.endMs > span.startMs) {
      merged.push(span);
    }
  }
  return merged;
}
