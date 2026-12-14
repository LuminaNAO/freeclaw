import { describe, expect, it } from "vitest";
import {
  buildSpeakerSpans,
  formatCallDuration,
  formatCallNotesNotice,
  formatCallSessionTurn,
  formatCallTranscriptDocument,
  formatCallTranscriptPost,
  formatSpeakerAttributionWarning,
  memberLabel,
  snapSpansToPauses,
} from "./format.js";

describe("call notes formatting", () => {
  it("formats m:ss", () => {
    expect(formatCallDuration(0)).toBe("0:00");
    expect(formatCallDuration(65_400)).toBe("1:05");
    expect(formatCallDuration(61 * 60_000)).toBe("61:00");
  });

  it("formats the 1:1 post and session turn exactly as milestone 1", () => {
    // Operator 12 Dec 2026: the chat gets a header line only; the transcript itself is a file.
    expect(
      formatCallTranscriptPost({
        text: " hello there ",
        startedAt: new Date("2026-12-01T03:04:00Z"),
        durationMs: 75_000,
        timeZone: "UTC",
      }),
    ).toBe("Call transcript (2026-12-01 03:04 UTC, 1:15)");
    expect(
      formatCallTranscriptDocument({
        text: " hello there ",
        startedAt: new Date("2026-12-01T03:04:00Z"),
        durationMs: 75_000,
        timeZone: "UTC",
      }),
    ).toBe("Call transcript (2026-12-01 03:04 UTC, 1:15)\n\nhello there\n");
    expect(formatCallNotesNotice({ durationMs: 75_000 })).toBe(
      "Call notes (1:15): transcript attached.",
    );
    expect(
      formatCallTranscriptPost({ text: "  ", startedAt: new Date(0), durationMs: 9_000 }),
    ).toBe("Call transcript: no speech detected (0:09)");
    expect(formatCallSessionTurn("hi", 5_000)).toBe("[Signal voice call, 0:05] hi");
    expect(formatCallSessionTurn(" ", 5_000)).toBe("[Signal voice call, 0:05] no speech detected");
  });

  it("formats the group post with names and speaker turns", () => {
    expect(
      formatCallTranscriptPost({
        text: "ignored",
        turns: [
          { speaker: "Alice", text: " one " },
          { speaker: "Bob", text: "" },
          { speaker: "Bob", text: "two" },
        ],
        names: ["Alice", "Bob"],
        startedAt: new Date("2026-12-01T03:04:00Z"),
        durationMs: 75_000,
        timeZone: "UTC",
      }),
    ).toBe("Call transcript (2026-12-01 03:04 UTC, 1:15, Alice, Bob)");
    expect(
      formatCallTranscriptDocument({
        text: "ignored",
        turns: [
          { speaker: "Alice", text: " one " },
          { speaker: "Bob", text: "" },
          { speaker: "Bob", text: "two" },
        ],
        names: ["Alice", "Bob"],
        startedAt: new Date("2026-12-01T03:04:00Z"),
        durationMs: 75_000,
        timeZone: "UTC",
      }),
    ).toBe("Call transcript (2026-12-01 03:04 UTC, 1:15, Alice, Bob)\n\nAlice: one\nBob: two\n");
    // §6.8: turns with their start in the call get `[m:ss] Name: text`; a blank name is Unknown.
    expect(
      formatCallTranscriptDocument({
        text: "ignored",
        turns: [
          { speaker: "Alice", text: "one", startMs: 0 },
          { speaker: " ", text: "two", startMs: 65_400 },
        ],
        names: ["Alice"],
        startedAt: new Date("2026-12-01T03:04:00Z"),
        durationMs: 75_000,
        timeZone: "UTC",
      }),
    ).toBe(
      "Call transcript (2026-12-01 03:04 UTC, 1:15, Alice)\n\n[0:00] Alice: one\n[1:05] Unknown: two\n",
    );
    // The session turn keeps `Name: text` (no times) and carries the warning when given.
    expect(
      formatCallSessionTurn("all of it", 9_000, {
        label: "Signal group call",
        names: ["Alice", "Bob"],
        speakerWarning: formatSpeakerAttributionWarning("no speaking events"),
      }),
    ).toBe(
      "[Signal group call, 0:09, Alice, Bob] Warning: speaker attribution unavailable (no speaking events); the transcript is one block.\nall of it",
    );
    expect(
      formatCallTranscriptDocument({
        text: "all of it",
        names: ["Alice", "Bob"],
        startedAt: new Date("2026-12-01T03:04:00Z"),
        durationMs: 9_000,
        timeZone: "UTC",
        speakerWarning: formatSpeakerAttributionWarning("no speaking events"),
      }),
    ).toBe(
      "Call transcript (2026-12-01 03:04 UTC, 0:09, Alice, Bob)\n\n" +
        "Warning: speaker attribution unavailable (no speaking events); the transcript is one block.\n\nall of it\n",
    );
    expect(
      formatCallSessionTurn("x", 1_000, { label: "Signal group call", names: ["Alice"] }),
    ).toBe("[Signal group call, 0:01, Alice] x");
  });
});

describe("speaker spans from the speaking timeline", () => {
  const A = "a";
  const B = "b";

  it("runs each turn until the next speaker starts; the first starts at 0, the last ends with the call", () => {
    expect(
      buildSpeakerSpans(
        [
          { atMs: 1_000, id: A, speaking: true },
          { atMs: 4_000, id: A, speaking: false },
          { atMs: 5_000, id: B, speaking: true },
          { atMs: 9_000, id: A, speaking: true },
        ],
        12_000,
      ),
    ).toEqual([
      { id: A, startMs: 0, endMs: 5_000 },
      { id: B, startMs: 5_000, endMs: 9_000 },
      { id: A, startMs: 9_000, endMs: 12_000 },
    ]);
  });

  it("folds short interjections into the previous turn and merges same-speaker neighbours", () => {
    expect(
      buildSpeakerSpans(
        [
          { atMs: 0, id: A, speaking: true },
          { atMs: 5_000, id: B, speaking: true },
          { atMs: 5_400, id: A, speaking: true },
        ],
        10_000,
      ),
    ).toEqual([{ id: A, startMs: 0, endMs: 10_000 }]);
  });

  it("a short first turn joins the next speaker; no marks = no spans", () => {
    expect(
      buildSpeakerSpans(
        [
          { atMs: 0, id: A, speaking: true },
          { atMs: 300, id: B, speaking: true },
        ],
        6_000,
      ),
    ).toEqual([{ id: B, startMs: 0, endMs: 6_000 }]);
    expect(buildSpeakerSpans([], 6_000)).toEqual([]);
    expect(buildSpeakerSpans([{ atMs: 0, id: A, speaking: false }], 6_000)).toEqual([]);
  });

  it("§6.8: memberLabel is a short stable hash of the id, never the id", () => {
    const id = "d5d5d5d5-0000-4000-8000-000000000005";
    expect(memberLabel(id)).toBe("Member 4bae");
    expect(memberLabel(id.toUpperCase())).toBe("Member 4bae");
    expect(memberLabel(` ${id} `)).toBe("Member 4bae");
    expect(memberLabel("b2b2b2b2-0000-4000-8000-000000000002")).toBe("Member bdbb");
    expect(memberLabel(id)).not.toContain("d5d5");
  });

  it("§6.8: a turn boundary moves to the nearest pause, within the limit, never past a neighbour's middle", () => {
    const A = "a";
    const B = "b";
    const spans = [
      { id: A, startMs: 0, endMs: 5_000 },
      { id: B, startMs: 5_000, endMs: 10_000 },
    ];
    // Loud everywhere but a pause at 5.8 s (the speaking edge came 800 ms early).
    const loud = (pause: number[]) => (from: number, to: number) => {
      const out = [];
      for (let t = Math.ceil(from / 20) * 20; t < to; t += 20) {
        out.push({ atMs: t, rms: pause.some((p) => Math.abs(p - t) < 10) ? 10 : 3_000 });
      }
      return out;
    };
    expect(snapSpansToPauses(spans, loud([5_800]))).toEqual([
      { id: A, startMs: 0, endMs: 5_800 },
      { id: B, startMs: 5_800, endMs: 10_000 },
    ]);
    // Already in a pause: stays.
    expect(snapSpansToPauses(spans, loud([5_000, 5_800]))).toEqual(spans);
    // Two pauses as quiet: the nearer one wins.
    expect(snapSpansToPauses(spans, loud([4_200, 5_400]))[1]?.startMs).toBe(5_400);
    // A pause beyond 1.5 s is out of reach, and nothing in reach is quieter: unchanged.
    expect(snapSpansToPauses(spans, loud([7_000]))).toEqual(spans);
    // A short next turn: the boundary may not pass its middle.
    const short = [
      { id: A, startMs: 0, endMs: 5_000 },
      { id: B, startMs: 5_000, endMs: 6_000 },
    ];
    expect(snapSpansToPauses(short, loud([5_900]))[1]?.startMs).toBeLessThanOrEqual(5_500);
    // No loudness data: unchanged.
    expect(snapSpansToPauses(spans, () => [])).toEqual(spans);
    // One span: nothing to move.
    expect(snapSpansToPauses([spans[0]], loud([1_000]))).toEqual([spans[0]]);
  });
});
