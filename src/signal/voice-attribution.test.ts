import { expect, it } from "vitest";
import { speakerTrack } from "./voice-attribution.js";

function call() {
  const track = speakerTrack("self");
  const join = (at: number, ...acis: string[]) =>
    track.observe({ type: "participants", participants: acis.map((aci) => ({ aci })) }, at);
  const edge = (aci: string, state: string, at: number, agoMs = 0) =>
    track.observe({ type: "speaking", aci, state, agoMs }, at);
  join(0, "a", "b", "self");
  return { ...track, join, edge };
}

it("labels the longest overlap and keeps everyone who could have spoken as a candidate", () => {
  const t = call();
  t.edge("self", "start", 50);
  t.edge("a", "start", 300, 200);
  expect(t.attribute(0, 1000)).toEqual({ speaker: "a", candidates: ["a"] });
  t.edge("b", "start", 700);
  t.edge("b", "stop", 900);
  expect(t.attribute(0, 1000)).toEqual({ speaker: "a", candidates: ["a", "b"] });
  expect(t.overlaps(0, 1000)).toEqual([
    ["a", 900],
    ["b", 200],
  ]);
  t.edge("a", "stop", 1100);
  expect(t.attribute(850, 1000)).toEqual({ speaker: "a", candidates: ["a", "b"] });
});

it("falls back to everyone in the call at the time when no edge matches", () => {
  const t = call();
  expect(t.attribute(100, 500)).toEqual({ candidates: ["a", "b"] });
  t.join(600, "b", "self");
  expect(t.attribute(100, 500)).toEqual({ candidates: ["a", "b"] });
  expect(t.attribute(700, 900)).toEqual({ candidates: ["b"] });
});

it("ends the open edge of someone who left", () => {
  const t = call();
  t.edge("a", "start", 100);
  t.join(500, "b", "self");
  expect(t.attribute(600, 900)).toEqual({ candidates: ["b"] });
});
