import { formatZonedTimestamp } from "../infra/format-time/format-datetime.js";

/** `m:ss` (minutes are not capped at 59). */
export function formatCallDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

export type CallTranscriptTurn = { speaker: string; text: string };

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
}): string {
  const duration = formatCallDuration(params.durationMs);
  const names = params.names?.length ? `, ${params.names.join(", ")}` : "";
  const body = formatCallTranscriptBody(params.text, params.turns) || "no speech detected";
  const when =
    formatZonedTimestamp(params.startedAt, { timeZone: params.timeZone }) ??
    params.startedAt.toISOString();
  return `Call transcript (${when}, ${duration}${names})\n\n${body}\n`;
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
export function formatCallTranscriptBody(
  text: string | undefined,
  turns?: readonly CallTranscriptTurn[],
): string {
  if (turns?.length) {
    return turns
      .map((turn) => ({ speaker: turn.speaker, text: turn.text.trim() }))
      .filter((turn) => turn.text)
      .map((turn) => `${turn.speaker}: ${turn.text}`)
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
  } = {},
): string {
  const label = options.label ?? "Signal voice call";
  const names = options.names?.length ? `, ${options.names.join(", ")}` : "";
  const body = formatCallTranscriptBody(text, options.turns) || "no speech detected";
  return `[${label}, ${formatCallDuration(durationMs)}${names}] ${body}`;
}

export type SpeakingMark = { atMs: number; id: string; speaking: boolean };
export type SpeakerSpan = { id: string; startMs: number; endMs: number };

/** Turns shorter than this are folded into a neighbour (one word is not worth a segment). */
export const MIN_SPEAKER_TURN_MS = 1_500;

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
