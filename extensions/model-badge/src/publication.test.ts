// Items 1, 2 and 4: the publication policy with the shipped default (`publish:
// "request"`). Background events record desired state and status only; an explicit
// request (repaint, regenerate, restore, picture yes) publishes at once without opt-in;
// `targets.<id>.publish: "auto"` opts a target in to automatic publication; a target with
// no picture may be repaired; the unknown mark is never painted over a picture.
import { describe, expect, it } from "vitest";
import { publicationDecision } from "./core/publication.js";
import { resolveAvailability } from "./core/resolve.js";
import { createWorld, IDS, type WorldOpts } from "./test-helpers/world.js";

const { a: A, b: B } = IDS;
const OWN = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("their artwork")]);

describe("publication policy (pure)", () => {
  const base = {
    requested: false,
    mode: "request" as const,
    showsPicture: true,
    unknownMark: false,
  };
  it("blocks an automatic repaint of a live avatar", () => {
    expect(publicationDecision(base)).toEqual({ publish: false, why: "awaiting-request" });
  });
  it("allows an explicit request, an opt-in target and a repair", () => {
    expect(publicationDecision({ ...base, requested: true }).publish).toBe(true);
    expect(publicationDecision({ ...base, mode: "auto" }).publish).toBe(true);
    expect(publicationDecision({ ...base, showsPicture: false })).toEqual({
      publish: true,
      why: "repair",
    });
  });
  it("never publishes the unknown mark over a picture, request or opt-in alike", () => {
    for (const p of [base, { ...base, requested: true }, { ...base, mode: "auto" as const }]) {
      expect(publicationDecision({ ...p, unknownMark: true })).toEqual({
        publish: false,
        why: "unknown-model",
      });
    }
    // ...but a target with no picture at all gets it.
    expect(publicationDecision({ ...base, showsPicture: false, unknownMark: true }).publish).toBe(
      true,
    );
  });
});

for (const backend of ["signal", "fakechat"] as const) {
  describe(`publication policy in the engine (${backend})`, () => {
    async function started(o: WorldOpts = {}, avatars: string[] = []) {
      const w = await createWorld({ backend, publish: "request", targets: [], ...o });
      for (const id of [A, B]) {
        w.addTarget(id, avatars.includes(id) ? { avatar: OWN } : {});
      }
      const e = await w.startEngine();
      await w.settle();
      return { w, e };
    }

    it("a group with no picture is repaired; one showing its own artwork is left alone until asked", async () => {
      const { w, e } = await started({}, [A]);
      // B had no picture: repaired. A shows its own artwork: recorded, not published.
      expect(w.targetSends(B.toLowerCase()).length + w.targetSends(B).length).toBe(1);
      expect(w.targetSends(A.toLowerCase()).length + w.targetSends(A).length).toBe(0);
      expect(e.status().notices.withheld[w.tk(A)]).toMatchObject({
        why: "awaiting-request",
        desired: "rule:F",
      });
      // An explicit repaint publishes it now, without any opt-in.
      expect((await e.repaint(w.tk(A))).ok).toBe(true);
      await w.settle();
      expect(w.sends()).toHaveLength(2);
      expect(w.letterOf(w.sends().at(-1))).toBe("F");
      expect(e.status().notices.withheld[w.tk(A)]).toBeUndefined();
      await e.stop();
    });

    it("a model switch updates desired state and status only; an operator repaint publishes it", async () => {
      const { w, e } = await started();
      const n = w.sends().length;
      w.pin(A, "prov/k-model");
      await w.settle();
      expect(w.sends()).toHaveLength(n);
      expect(e.targetSummary(w.tk(A))!.desired).toMatchObject({ mark: "rule:KL" });
      expect(e.status().notices.withheld[w.tk(A)]).toMatchObject({
        why: "awaiting-request",
        model: "prov/k-model",
      });
      expect((await e.repaint(w.tk(A))).ok).toBe(true);
      await w.settle();
      expect(w.sends()).toHaveLength(n + 1);
      expect(w.letterOf(w.sends().at(-1))).toBe("KL");
      // The grant is consumed: the next switch is recorded again, not published.
      w.pin(A, "prov/opus-a");
      await w.settle();
      expect(w.sends()).toHaveLength(n + 1);
      await e.stop();
    });

    it("a catalogue change, a default-model change and periodic passes never repaint a live avatar", async () => {
      const { w, e } = await started();
      const n = w.sends().length;
      w.setModels({ prov: ["fable-model", "opus-a", "k-model", "zeta-new"] });
      await w.settle();
      w.setDefault("prov/k-model");
      await w.settle();
      for (let i = 0; i < 3; i++) {
        await e.runPass("periodic");
        await w.settle(600_000);
      }
      expect(w.sends()).toHaveLength(n);
      for (const k of [w.tk(A), w.tk(B)]) {
        expect(e.status().notices.withheld[k]?.why).toBe("awaiting-request");
      }
      await e.stop();
    });

    it("an opted-in target (targets.<id>.publish auto) follows a switch; its neighbour does not", async () => {
      const { w, e } = await started({
        plugin: { targets: { [A.toLowerCase()]: { publish: "auto" } } },
      });
      const n = w.sends().length;
      w.pin(A, "prov/k-model");
      w.pin(B, "prov/k-model");
      await w.settle();
      expect(w.sends()).toHaveLength(n + 1);
      expect(w.sends().at(-1)!.target.toLowerCase()).toBe(A.toLowerCase());
      expect(e.status().notices.withheld[w.tk(B)]?.why).toBe("awaiting-request");
      await e.stop();
    });

    it("item 1: the unknown mark is never published over an assigned picture, even on request", async () => {
      const { w, e } = await started({
        plugin: { targets: { [A.toLowerCase()]: { publish: "auto" } } },
      });
      const shown = w.applied()[w.tk(A)]!.hash;
      const n = w.sends().length;
      w.pin(A, "prov/never-heard-of");
      await w.settle();
      expect((await e.repaint(w.tk(A))).ok).toBe(true);
      await w.settle();
      expect(w.sends()).toHaveLength(n);
      expect(w.applied()[w.tk(A)]!.hash).toBe(shown);
      expect(e.status().notices.withheld[w.tk(A)]).toMatchObject({
        why: "unknown-model",
        desired: "unknown",
        model: "prov/never-heard-of",
      });
      await e.stop();
    });

    it("item 1: a target with no picture at all does get the '?' mark", async () => {
      const w = await createWorld({ backend, publish: "request", targets: [] });
      w.addTarget(A);
      w.pin(A, "prov/never-heard-of");
      const e = await w.startEngine();
      await w.settle();
      expect(w.sends()).toHaveLength(1);
      expect(w.letterOf(w.sends()[0])).toBe("?");
      await e.stop();
    });

    it("item 2: a session on a model newer than models.json keeps its mark (live config wins) and the drift is reported", async () => {
      const { w, e } = await started({
        plugin: { targets: { [A.toLowerCase()]: { publish: "auto" } } },
      });
      // The live config declares the provider with a new model; models.json lags.
      w.setGatewayExtra({
        models: { providers: { prov: { models: [{ id: "fable-model" }, { id: "fable-next" }] } } },
      });
      await w.settle();
      w.pin(A, "prov/fable-next");
      await w.settle();
      expect(w.letterOf(w.sends().at(-1))).toBe("F");
      expect(e.targetSummary(w.tk(A))!.desired).toMatchObject({ mark: "rule:F" });
      expect(e.status().notices.availability).toMatchObject({
        snapshotDrift: { missingFromSnapshot: ["prov/fable-next"] },
      });
      expect(e.status().health.modelsSnapshot).toMatch(/live config is used/);
      expect(e.status().notices.withheld[w.tk(A)]).toBeUndefined();
      await e.stop();
    });
  });
}

describe("item 2: availability from the live config, snapshot as fast path", () => {
  const snapshot = (ids: Record<string, string[]>) => ({
    providers: Object.fromEntries(
      Object.entries(ids).map(([p, m]) => [p, { models: m.map((id) => ({ id })) }]),
    ),
  });

  it("live config wins over a stale snapshot and reports the disagreement", () => {
    const a = resolveAvailability({
      gatewayConfig: {
        models: { providers: { prov: { models: [{ id: "new-model" }, { id: "old-model" }] } } },
        agents: { defaults: { model: { primary: "prov/new-model", fallbacks: ["other/fb"] } } },
      },
      modelsJson: snapshot({ prov: ["old-model"] }),
    });
    expect(a.available.has("prov/new-model")).toBe(true);
    expect(a.available.has("other/fb")).toBe(true);
    expect(a.snapshotLags).toEqual(["prov/new-model"]);
  });

  it("with models.mode replace, a model the config dropped is not available and is reported", () => {
    const a = resolveAvailability({
      gatewayConfig: {
        models: { mode: "replace", providers: { prov: { models: [{ id: "kept" }] } } },
      },
      modelsJson: snapshot({ prov: ["kept", "dropped"] }),
    });
    expect(a.available.has("prov/dropped")).toBe(false);
    expect(a.snapshotStale).toEqual(["prov/dropped"]);
  });

  it("the snapshot still contributes providers only it knows (fast path), and merge-mode implicit models", () => {
    const a = resolveAvailability({
      gatewayConfig: { models: { providers: { prov: { models: [{ id: "x" }] } } } },
      modelsJson: snapshot({ prov: ["x", "implicit"], discovered: ["d1"] }),
    });
    expect([...a.available].toSorted()).toEqual(["discovered/d1", "prov/implicit", "prov/x"]);
    expect(a.snapshotLags).toEqual([]);
    expect(a.snapshotStale).toEqual([]);
  });

  it("a session pin on a provider the snapshot does not know yet is available; on a known one it is not", () => {
    const a = resolveAvailability({
      gatewayConfig: {},
      modelsJson: snapshot({ prov: ["x"] }),
      store: {
        s1: { providerOverride: "fresh", modelOverride: "m1" },
        s2: { providerOverride: "prov", modelOverride: "removed" },
      },
    });
    expect(a.available.has("fresh/m1")).toBe(true);
    expect(a.sessions).toEqual(["fresh/m1"]);
    expect(a.available.has("prov/removed")).toBe(false);
  });

  it("the agent's own agents.list model and the defaults' model allowlist are live too", () => {
    const a = resolveAvailability({
      gatewayConfig: {
        agents: {
          defaults: { models: { "prov/allowed": {} } },
          list: [
            { id: "main", model: "prov/agent-own" },
            { id: "other", model: "prov/not-mine" },
          ],
        },
      },
      modelsJson: {},
      agentId: "main",
    });
    expect(a.available.has("prov/allowed")).toBe(true);
    expect(a.available.has("prov/agent-own")).toBe(true);
    expect(a.available.has("prov/not-mine")).toBe(false);
  });
});
