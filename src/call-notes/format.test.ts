import { describe, expect, it } from "vitest";
import {
  buildSpeakerSpans,
  formatCallDuration,
  formatCallNotesNotice,
  formatCallSessionTurn,
  formatCallTranscriptDocument,
  formatCallTranscriptPost,
  formatSpeakerAttributionWarning,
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
});
