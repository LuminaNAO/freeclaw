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
 * The transcript document: posted as a file, then handed to the session.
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
  const body =
    formatCallTranscriptBody(params.text, params.turns, { timestamps: true }) ||
    "no speech detected";
  const when =
    formatZonedTimestamp(params.startedAt, { timeZone: params.timeZone }) ??
    params.startedAt.toISOString();
  return `Call transcript (${when}, ${duration}${names})\n\n${body}\n`;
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

type Span = { startMs: number; endMs: number };

/** How far a boundary may move to reach a pause (§6.8 polish, operator 14 Dec). */
export const PAUSE_SNAP_MS = 1_500;

/**
 * §6.8: move each boundary between two parts to the quietest point within `maxShiftMs` of it
 * (a pause), so a sentence is not split. `loudness(fromMs, toMs)` returns
 * loudness samples (`atMs`, `rms`) over that range; nearer pauses win a tie. A boundary never
 * moves past the middle of its neighbouring parts, so no part disappears. Without samples the
 * spans are returned unchanged.
 */
export function snapSpansToPauses(
  spans: readonly Span[],
  loudness: (fromMs: number, toMs: number) => ReadonlyArray<{ atMs: number; rms: number }>,
  maxShiftMs: number = PAUSE_SNAP_MS,
): Span[] {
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
