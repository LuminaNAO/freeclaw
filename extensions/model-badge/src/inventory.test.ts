// Item 7 (salvage): `/badge inventory` and the `inventory` tool action list every target,
// its assigned picture, its base source and sha, and where the base and composite live,
// and can export the assigned artwork to a caller-supplied directory. Nothing of the
// engine's state, cache or the provider is modified; export only writes new files in the
// directory the operator names.
import { describe, expect, it } from "vitest";
import { createActions } from "./actions.js";
import { createBadgeCommand } from "./commands.js";
import type { Engine } from "./core/engine.js";
import { createWorld, IDS, type World } from "./test-helpers/world.js";
import { createBadgeTool } from "./tool.js";

const OP = "+10000000002";
const MEMBER = "+10000000077";
const OWN = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("their artwork")]);
const OUT = "/virtual/baseline";

function snapshot(w: World) {
  const files = new Map<string, string>();
  for (const [p, f] of w.fs.files) {
    if (!p.startsWith(`${OUT}/`)) {
      files.set(p, `${f.mtimeMs}:${f.data.toString("base64")}`);
    }
  }
  return { files, sends: w.sends().length, rpcs: w.backend.rpcLog().length };
}

for (const backend of ["signal", "fakechat"] as const) {
  describe(`inventory (${backend})`, () => {
    async function world() {
      const w = await createWorld({ backend, publish: "request", targets: [] });
      w.addTarget(IDS.a, { avatar: OWN });
      w.addTarget(IDS.b);
      const e = await w.startEngine();
      await w.settle();
      // A shows its own (adopted) artwork under our mark after an explicit repaint; B was
      // repaired with a generated (vector) base.
      await e.repaint(w.tk(IDS.a));
      await w.settle();
      const deps = {
        engines: () => [e] as Engine[],
        steering: () => null,
        operators: () => [OP],
        allowGroupMembers: () => true,
        purge: async () => {},
        now: () => w.clock.now(),
      };
      return { w, e, deps };
    }

    it("lists every target with its assigned picture, base source/sha and file locations", async () => {
      const { w, e } = await world();
      const inv = await e.inventory();
      expect(inv.stateDir).toBe(w.paths.stateDir);
      const a = inv.targets.find((r) => r.target === w.tk(IDS.a))!;
      const b = inv.targets.find((r) => r.target === w.tk(IDS.b))!;
      expect(a.assigned).toMatchObject({ mark: "rule:F", model: "prov/fable-model", onDisk: true });
      expect(a.assigned!.file).toBe(
        `${w.paths.stateDir}/assets/${w.applied()[w.tk(IDS.a)]!.hash}.png`,
      );
      expect(a.base).toMatchObject({ source: "adopted" });
      expect(a.base!.sha).toMatch(/^[0-9a-f]{64}$/);
      expect(a.base!.file).toMatch(new RegExp(`^${w.paths.stateDir}/adopted/`));
      expect(a.baseOnDisk).toBe(true);
      expect(a.adopted).toMatchObject({ active: true, sha: a.base!.sha });
      expect(b.assigned).toMatchObject({ mark: "rule:F", onDisk: true });
      expect(b.base).toEqual({ source: "vector", sha: null, file: null });
      expect(b.adopted).toMatchObject({ none: "no-avatar", sha: null });
      await e.stop();
    });

    it("listing and exporting modify nothing: no state file, asset, avatar or RPC", async () => {
      const { w, e, deps } = await world();
      const before = snapshot(w);
      const run = createActions(deps);
      const listed = await run("inventory", {}, { senderId: OP, engine: e, here: null });
      expect(listed.ok).toBe(true);
      const exported = await run(
        "inventory",
        { exportDir: OUT },
        { senderId: OP, engine: e, here: null },
      );
      expect(exported.ok).toBe(true);
      // No clock advance: anything that changed was changed by the inventory itself.
      const after = snapshot(w);
      expect(after.sends).toBe(before.sends);
      expect(after.rpcs).toBe(before.rpcs);
      expect(after.files).toEqual(before.files);
      expect(w.fs.list(`${OUT}/`).length).toBeGreaterThan(0);
      await e.stop();
    });

    it("exports each target's assigned composite and base, byte for byte, plus inventory.json", async () => {
      const { w, e } = await world();
      const r = await e.exportInventory(OUT);
      expect(r.ok).toBe(true);
      const dir = `${OUT}/${e.provider.id}`;
      const inv = await e.inventory();
      for (const row of inv.targets) {
        const name = row.target.replace(/[^a-z0-9._=-]+/gi, "_");
        expect(
          w.fs.files
            .get(`${dir}/${name}.png`)!
            .data.equals(w.fs.files.get(row.assigned!.file!)!.data),
        ).toBe(true);
      }
      const a = inv.targets.find((x) => x.target === w.tk(IDS.a))!;
      const aName = a.target.replace(/[^a-z0-9._=-]+/gi, "_");
      expect(
        w.fs.files
          .get(`${dir}/${aName}.base.img`)!
          .data.equals(w.fs.files.get(a.base!.file!)!.data),
      ).toBe(true);
      expect(w.fs.getJson<{ targets: unknown[] }>(`${dir}/inventory.json`).targets).toHaveLength(2);
      // A second export into the same directory never overwrites the baseline.
      const again = await e.exportInventory(OUT);
      expect(again.ok).toBe(false);
      await e.stop();
    });

    it("refuses a relative directory or one inside the plugin state", async () => {
      const { w, e } = await world();
      expect((await e.exportInventory("relative/dir")).ok).toBe(false);
      expect((await e.exportInventory(`${w.paths.rootDir}/copy`)).ok).toBe(false);
      await e.stop();
    });

    it("is operator-only by slash command and tool alike; parses `inventory export <dir>`", async () => {
      const { w, e, deps } = await world();
      const slash = createBadgeCommand(deps);
      const inGroup = { channel: backend, from: `${backend}:group:${IDS.a}`, to: `group:${IDS.a}` };
      const refused = await slash({ ...inGroup, senderId: MEMBER, args: "inventory" });
      expect(refused.text).toMatch(/^Refused: .*operators only/);
      const tool = createBadgeTool({ ...deps, senderId: MEMBER, sessionKey: w.sk(IDS.a) });
      const viaTool = (await tool.execute("c", { action: "inventory" })) as {
        details: { refused?: boolean };
      };
      expect(viaTool.details.refused).toBe(true);
      const ok = await slash({ ...inGroup, senderId: OP, args: `inventory export ${OUT}` });
      // A: composite + adopted base; B: composite (a vector base has no file).
      expect(ok.text).toMatch(/exported 3 file\(s\)/);
      expect((await slash({ ...inGroup, senderId: OP, args: "inventory frob" })).text).toMatch(
        /^Usage: \/badge inventory/,
      );
      await e.stop();
    });
  });
}
