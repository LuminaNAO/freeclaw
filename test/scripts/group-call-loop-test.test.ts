import { describe, expect, it } from "vitest";
// @ts-expect-error -- plain .mjs script without types
import {
  checkTranscript,
  parseTranscript,
  wordMatch,
} from "../../scripts/group-call-loop-test.mjs";

// The loop test's verdict: each sentence (>= 80% of its words, fuzzy) on its speaker's lines.

const FLUX = { label: "Flux", lines: ["the quarterly budget meeting moves to thursday"] };
const DEV = { label: "devclaw128", lines: ["please send the slides before noon"] };

describe("group call loop test verdict", () => {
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
