// Item 5: the startup sweep is the one place a full generate/prune happens. On start it
// compares the required asset set (every live target × every mark of every available
// model from the live config, plus "?") against the cache: it generates for newly
// available models and prunes for models that are gone, respecting the grace period and
// never pruning an asset a target shows. Mid-run triggers only build desired assets.
import { describe, expect, it } from "vitest";
import { createWorld, IDS, MODELS } from "./test-helpers/world.js";

const { a: A } = IDS;
const asset = (w: { paths: { stateDir: string } }, h: string) =>
  `${w.paths.stateDir}/assets/${h}.png`;

for (const backend of ["signal", "fakechat"] as const) {
  describe(`startup sweep (${backend})`, () => {
    it("generates for a model added to the live config while down, for every live target", async () => {
      const w = await createWorld({ backend, publish: "request" });
      const e = await w.startEngine();
      await w.settle();
      const sends = w.sends().length;
      await e.stop();
      // Added in the live config only; models.json has not been regenerated yet.
      w.setGatewayExtra({ models: { providers: { other: { models: [{ id: "opus-new" }] } } } });
      const renders = w.renderCalls();
      const e2 = await w.startEngine({ instanceId: "second" });
      await w.settle();
      // Two live targets × one new mark (O, the opus rule).
      expect(w.renderCalls() - renders).toBe(2);
      expect(e2.status().cache.sweep).toMatchObject({ added: ["other/opus-new"], removed: [] });
      expect(w.sends()).toHaveLength(sends);
      await e2.stop();
    });

    it("prunes the assets of a removed model after the grace period, never one a target shows", async () => {
      const w = await createWorld({
        backend,
        publish: "request",
        timing: { pruneGraceMs: 3_600_000 },
      });
      w.pin(A, "prov/k-model");
      const e = await w.startEngine();
      await w.settle();
      const shown = w.applied()[w.tk(A)]!.hash;
      const view = e.view()!;
      const ref = e.refs().find((r) => r.idLower !== A.toLowerCase())!;
      const otherK = view.requiredFor(ref).find((j) => j.mark.letter === "KL")!.hash;
      expect(w.fs.exists(asset(w, otherK))).toBe(true);
      await e.stop();

      // k-model is gone from the live config (replace mode: the config is exact).
      w.setModels({ prov: MODELS.filter((m) => m !== "k-model") });
      w.setGatewayExtra({
        models: {
          mode: "replace",
          providers: {
            prov: { models: MODELS.filter((m) => m !== "k-model").map((id) => ({ id })) },
          },
        },
      });
      // Inside the grace period the sweep keeps it.
      const e2 = await w.startEngine({ instanceId: "second" });
      await w.settle();
      expect(e2.status().cache.sweep).toMatchObject({ removed: ["prov/k-model"] });
      expect(w.fs.exists(asset(w, otherK))).toBe(true);
      await e2.stop();

      await w.clock.advance(3_600_001);
      const e3 = await w.startEngine({ instanceId: "third" });
      await w.settle();
      // The unused KL asset is gone; the one A shows (applied) stays, and A keeps it.
      expect(w.fs.exists(asset(w, otherK))).toBe(false);
      expect(w.fs.exists(asset(w, shown))).toBe(true);
      expect(w.applied()[w.tk(A)]!.hash).toBe(shown);
      expect(e3.status().notices.withheld[w.tk(A)]?.why).toBe("unknown-model");
      await e3.stop();
    });

    it("mid-run triggers never sweep: a catalogue change neither generates for every target nor prunes", async () => {
      const w = await createWorld({ backend, publish: "request", timing: { pruneGraceMs: 0 } });
      const e = await w.startEngine();
      await w.settle();
      const files = w.assets().toSorted();
      const renders = w.renderCalls();
      w.setModels({ prov: ["fable-model", "zeta-new"] });
      await w.settle();
      for (let i = 0; i < 3; i++) {
        await e.runPass("periodic");
        await w.settle(600_000);
      }
      expect(w.renderCalls()).toBe(renders);
      expect(w.assets().toSorted()).toEqual(files);
      await e.stop();
    });

    it("the periodic pass repairs a missing desired asset (and only that)", async () => {
      const w = await createWorld({ backend, publish: "request" });
      const e = await w.startEngine();
      await w.settle();
      const shown = w.applied()[w.tk(A)]!.hash;
      w.fs.files.delete(asset(w, shown));
      const renders = w.renderCalls();
      await e.runPass("periodic");
      await w.settle();
      expect(w.fs.exists(asset(w, shown))).toBe(true);
      expect(w.renderCalls() - renders).toBe(1);
      await e.stop();
    });
  });
}
