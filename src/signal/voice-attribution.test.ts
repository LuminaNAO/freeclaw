import { it, expect } from "vitest";
import { mixedTrack } from "./voice-attribution.js";
function fixture() {
  const t = mixedTrack(new Set(["a", "b"]), "self");
  t.observe(
    {
      type: "participants",
      participants: [
        { aci: "a", demuxId: 1 },
        { aci: "b", demuxId: 2 },
        { aci: "self", demuxId: 3 },
      ],
    },
    10,
  );
  const edge = (aci: string, state: string, at: number, agoMs = 0) =>
    t.observe({ type: "speaking", aci, state, agoMs }, at);
  edge("a", "start", 200, 100);
  return { ...t, edge };
}
it("requires one continuous span, including delayed edges and debounce tails", () => {
  const t = fixture();
  expect(t.speaker(99, 900)).toBeUndefined();
  expect(t.speaker(100, 900)).toBe("a");
  t.edge("b", "start", 1100, 300);
  t.edge("b", "stop", 1500, 400);
  expect(t.speaker(100, 900)).toBeUndefined();
  expect(t.speaker(1200, 1600)).toBeUndefined();
  expect(t.speaker(1501, 1600)).toBe("a");
  t.edge("a", "stop", 1700);
  t.edge("a", "start", 1800);
  expect(t.speaker(1600, 1900)).toBeUndefined();
});
it("rejects self, unmapped devices, unknown ACI and conflicting demux", () => {
  for (const id of ["self", "unknown"]) {
    const t = fixture();
    t.edge(id, "start", 300);
    expect(t.speaker(200, 800)).toBeUndefined();
  }
  const t = fixture();
  t.observe({ type: "speaking", aci: "b", demuxId: 1, state: "start" }, 300);
  expect(t.speaker(200, 800)).toBeUndefined();
  const u = fixture();
  u.observe({ type: "participants", participants: [null] }, 350);
  expect(u.speaker(200, 800)).toBeUndefined();
});
