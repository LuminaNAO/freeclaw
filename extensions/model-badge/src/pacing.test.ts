// Item 6: per-target cooldown and a write budget. When publication is explicitly
// requested for several targets, writes are paced and coalesced instead of bursting:
// at most `limits.writeBudget` writes per `timing.writeWindowMs`, at least
// `timing.queueSpacingMs` apart, and a target is written at most once per
// `timing.targetCooldownMs` (requests inside it coalesce into one write of the latest
// desired state when it ends).
import { describe, expect, it } from "vitest";
import { DEFAULT_LIMITS, DEFAULT_TIMING } from "./core/config.js";
import { createWorld } from "./test-helpers/world.js";

const id = (n: number) =>
  `FakeTargetPacing${String(n).padStart(2, "0")}xxxxxxxxxxxxxxxxxxxxxxxxxx=`;

for (const backend of ["signal", "fakechat"] as const) {
  describe(`pacing (${backend})`, () => {
    async function world(
      n: number,
      extra: { timing?: Record<string, number>; limits?: Record<string, number> } = {},
    ) {
      const ids = Array.from({ length: n }, (_, i) => id(i));
      const w = await createWorld({
        backend,
        publish: "request",
        targets: ids,
        // The shipped defaults unless a test sets one.
        timing: {
          targetCooldownMs: DEFAULT_TIMING.targetCooldownMs,
          ...extra.timing,
        },
        limits: { writeBudget: DEFAULT_LIMITS.writeBudget, ...extra.limits },
      });
      return { w, ids };
    }

    it("N requested targets are written within the budget per window, paced, none twice", async () => {
      const { w, ids } = await world(12, {
        limits: { writeBudget: 4 },
        timing: { writeWindowMs: 600_000 },
      });
      const e = await w.startEngine();
      // First sight: no target had a picture, so the startup repairs are paced too.
      await w.clock.advance(60_000);
      expect(w.sends()).toHaveLength(4);
      await w.clock.advance(600_000);
      expect(w.sends()).toHaveLength(8);
      await w.clock.advance(600_000);
      expect(w.sends()).toHaveLength(12);
      // Spacing held throughout; no target twice.
      const at = w.sends().map((s) => s.at);
      for (let i = 1; i < at.length; i++) {
        expect(at[i]! - at[i - 1]!).toBeGreaterThanOrEqual(DEFAULT_TIMING.queueSpacingMs);
      }
      expect(new Set(w.sends().map((s) => s.target.toLowerCase())).size).toBe(12);
      // Now an explicit repaint of all 12: paced through the budget again, one write each.
      w.setDefault("prov/k-model");
      await w.settle();
      const n = w.sends().length;
      for (const x of ids) {
        expect((await e.repaint(w.tk(x))).ok).toBe(true);
      }
      const windows: number[] = [];
      for (let i = 0; i < 4; i++) {
        await w.clock.advance(600_000);
        windows.push(w.sends().length - n);
      }
      expect(windows[0]).toBeLessThanOrEqual(4);
      expect(windows.at(-1)).toBe(12);
      expect(e.status().pacing).toBeUndefined();
      await e.stop();
    });

    it("repeated requests for one target inside its cooldown coalesce into one write of the latest state", async () => {
      const { w, ids } = await world(1);
      const e = await w.startEngine();
      await w.settle();
      const k = w.tk(ids[0]!);
      const n = w.sends().length;
      expect(n).toBe(1);
      // Three switches and three repaints inside the cooldown.
      for (const m of ["prov/k-model", "prov/opus-a", "prov/k-model"]) {
        w.pin(ids[0]!, m);
        await w.settle(5_000);
        await e.repaint(k);
        await w.settle(5_000);
      }
      expect(w.sends()).toHaveLength(n);
      expect(e.status().triggers["cooldown-coalesced"]?.count).toBeGreaterThan(0);
      await w.clock.advance(DEFAULT_TIMING.targetCooldownMs);
      expect(w.sends()).toHaveLength(n + 1);
      expect(w.letterOf(w.sends().at(-1))).toBe("KL");
      await w.settle(600_000);
      expect(w.sends()).toHaveLength(n + 1);
      await e.stop();
    });

    it("the shipped defaults: 10 writes per 10 minutes, a 2-minute per-target cooldown", () => {
      expect(DEFAULT_LIMITS.writeBudget).toBe(10);
      expect(DEFAULT_TIMING.writeWindowMs).toBe(600_000);
      expect(DEFAULT_TIMING.targetCooldownMs).toBe(120_000);
    });
  });
}
