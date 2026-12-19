import { describe, expect, it } from "vitest";
// @ts-expect-error -- plain .mjs script without types
import {
  agentTranscriptFile,
  checkTranscript,
  parseTranscript,
  verifiedGone,
  wordMatch,
} from "../../scripts/group-call-loop-test.mjs";

// The loop test's verdict: each sentence (>= 80% of its words, fuzzy) on its speaker's lines.

const FLUX = { label: "Flux", lines: ["the quarterly budget meeting moves to thursday"] };
const DEV = { label: "devclaw128", lines: ["please send the slides before noon"] };

describe("group call loop test verdict", () => {
  it("scores only the agent's current captioned text file, not a gateway post or inline reply", () => {
    const file = { id: "1", filename: "meeting-notes.txt" };
    const post = { timestamp: 120, message: "Cleaned notes", attachments: [file] };
    expect(agentTranscriptFile(post, 100)).toEqual(file);
    const raw = { ...post, message: "Call notes (0:42, Alice): transcript attached." };
    expect(agentTranscriptFile(raw, 100, true)).toEqual(file);
    expect(agentTranscriptFile(raw, 121, true)).toBeUndefined();
    expect(agentTranscriptFile(post, 100, true)).toBeUndefined();
    expect(agentTranscriptFile(post, 121)).toBeUndefined();
    expect(agentTranscriptFile({ ...post, attachments: [] }, 100)).toBeUndefined();
    expect(
      agentTranscriptFile({ ...post, attachments: [{ id: "2", filename: "photo.jpg" }] }, 100),
    ).toBeUndefined();
    for (const message of ["", "caption\ninline", "Call notes (0:42): transcript attached."]) {
      expect(agentTranscriptFile({ ...post, message }, 100)).toBeUndefined();
    }
  });

  it("uses the final round's speaker and rejects diagnostics anywhere in the file", () => {
    const speakers = [
      { label: "A", lines: ["first topic", "last five words are here"] },
      { label: "B", lines: ["next topic"] },
    ];
    const body = "[0:00] A: first topic\n[0:02] B: next topic\n[0:04] A: last five words are";
    expect(checkTranscript(body, speakers).lastScore).toBe(0.8);
    expect(checkTranscript(body, speakers).pass).toBe(true);
    expect(checkTranscript(body.slice(0, -4), speakers).pass).toBe(false);
    for (const noise of [
      "Detected language: English",
      "Detecting language using up to the first 30 seconds.",
      "99%|...",
    ]) {
      expect(checkTranscript(`${body}\n${noise}`, speakers).pass).toBe(false);
    }
  });

  it("requires a timely successful other-account peek, not cached absence or a failed peek", () => {
    const gone = (at: number, acis: string[] | null) => verifiedGone({ at, acis }, "N", 1000, "A");
    expect(gone(6000, ["A"])).toBe(true);
    expect(gone(6001, ["A"])).toBe(false);
    expect(gone(999, ["A"])).toBe(false);
    expect(gone(1100, ["A", "N"])).toBe(false);
    expect(gone(1100, null)).toBe(false);
    expect(gone(1100, [])).toBe(false);
  });

  it("parses transcript lines with speakers", () => {
    expect(
      parseTranscript(
        "Call transcript (x, 0:20, Flux, devclaw128)\n\n[0:00] Flux: hello there\n[0:09] devclaw128: hi\n",
      ),
    ).toEqual([
      { speaker: "Flux", text: "hello there" },
      { speaker: "devclaw128", text: "hi" },
    ]);
  });

  it("preserves wrapped utterances and recognises numeric speech without merging speakers", () => {
    expect(parseTranscript("[0:00] A: One\ncontinued\n[0:02] B: Two\n\nfooter")).toEqual([
      { speaker: "A", text: "One continued" },
      { speaker: "B", text: "Two" },
    ]);
    expect(wordMatch("two plus three", "2+3")).toBe(1);
    expect(wordMatch("two plus three", "2-3")).toBeLessThan(0.8);
  });

  it("fuzzy word match tolerates one-letter slips and ignores case and punctuation", () => {
    expect(wordMatch("The quarterly budget meeting", "the quartely budget. Meeting!")).toBe(1);
    expect(wordMatch("move it to thursday", "move it to friday")).toBe(0.75);
    expect(wordMatch("", "anything")).toBe(0);
  });

  it("passes when every sentence is on its own speaker's lines", () => {
    const body =
      "[0:00] Flux: The quarterly budget meeting moves to Thursday.\n[0:06] devclaw128: Please send the slides before noon.\n";
    const v = checkTranscript(body, [FLUX, DEV]);
    expect(v.pass).toBe(true);
    expect(v.results.map((r: { score: number }) => r.score)).toEqual([1, 1]);
  });

  it("fails when a sentence is attributed to the wrong speaker, or missing", () => {
    const swapped =
      "[0:00] devclaw128: The quarterly budget meeting moves to Thursday.\n[0:06] Flux: Please send the slides before noon.\n";
    const v = checkTranscript(swapped, [FLUX, DEV]);
    expect(v.pass).toBe(false);
    expect(v.results[0].elsewhere).toBe(1);
    expect(checkTranscript("[0:00] Flux: something else\n", [FLUX]).pass).toBe(false);
    expect(checkTranscript("", [FLUX]).pass).toBe(false);
  });

  it("a sentence split across two lines of the same speaker still counts", () => {
    const body = "[0:00] Flux: the quarterly budget\n[0:03] Flux: meeting moves to thursday\n";
    expect(checkTranscript(body, [FLUX]).pass).toBe(true);
  });
});
