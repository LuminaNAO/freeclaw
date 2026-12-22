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

it("never trims through overlap, unknown devices or a nonzero sample", () => {
  const t = fixture();
  const pcm = Buffer.alloc(3200);
  pcm[900] = 1;
  t.edge("a", "stop", 300, 140);
  expect(t.attribute(80, 180, pcm).pcm).toEqual(pcm.subarray(640, 2560));
  pcm[639] = 1;
  expect(t.attribute(80, 180, pcm)).toEqual({ reason: "uncovered-start-nonzero", gapMs: 20 });
  pcm[639] = 0;
  pcm[2560] = 1;
  expect(t.attribute(80, 180, pcm)).toEqual({ reason: "uncovered-end-nonzero", gapMs: 20 });
  pcm[2560] = 0;
  t.edge("b", "start", 310, 225);
  t.edge("b", "stop", 320, 230);
  expect(t.attribute(80, 180, pcm)).toEqual({ reason: "multiple-spans" });
  t.edge("unknown", "start", 330);
  expect(t.attribute(80, 180, pcm)).toEqual({ reason: "unknown-roster-or-device" });
});

it("covers late start only with a stable sole decrypted device", () => {
  const t = mixedTrack(new Set(["a", "b"]), "self");
  const device = { aci: "a", demuxId: 7 };
  const roster = { type: "participants", participants: [device] };
  t.observe(roster, 10);
  const edge = { type: "speaking", state: "start", ...device };
  const pcm = Buffer.alloc(32000, 1);
  t.observe(edge, 395);
  expect(t.attribute(300, 1300, pcm).speaker).toBeUndefined();
  t.observe({ type: "audio", ...device }, 400);
  expect(t.attribute(300, 1300, pcm).speaker).toBeUndefined();
  expect(t.attribute(401, 1401, pcm).speaker).toBe("a");
  t.observe({ ...edge, state: "stop" }, 1500);
  t.observe(edge, 2095);
  expect(t.attribute(2000, 3000, pcm).reason).toBe("sole-decrypted-remote");
  t.observe({ ...roster, participants: [device, { aci: "b", demuxId: 8 }] }, 3100);
  expect(t.attribute(2000, 3000, pcm).speaker).toBeUndefined();
  t.observe(roster, 3200);
  t.observe(edge, 4095);
  expect(t.attribute(4000, 5000, pcm).speaker).toBeUndefined();
});
it("rejects another speaker anywhere in the 384 ms pre-roll even when the command itself is covered", () => {
  const t = fixture();
  t.edge("a", "stop", 750);
  t.edge("b", "start", 800);
  expect(t.speaker(1000, 1800)).toBe("b");
  expect(t.attribute(616, 1800, Buffer.alloc(1184 * 32, 1))).toEqual({ reason: "multiple-spans" });
});
