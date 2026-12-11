// Item 3: the operators' approved registry is the shipped default for `badges`. It is
// config data (openclaw.plugin.json default + registry-defaults.ts), not logic, and an
// operator's own `badges` replaces it entirely.
import fsp from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createMarkResolver } from "./core/badges.js";
import { normalizeConfig } from "./core/config.js";
import { DEFAULT_BADGES } from "./core/registry-defaults.js";
import { markLayerSvg } from "./core/render.js";

const ctx = { gatewayStateDir: "/state" };

function resolverFor(models: string[], badges?: unknown) {
  const r = normalizeConfig(badges === undefined ? {} : { badges }, ctx);
  if (!r.ok) {
    throw new Error(r.errors.join("; "));
  }
  return createMarkResolver(r.config.badges, new Set(models));
}

// One case per family: model id → expected letter and colour.
const CASES: Array<[string, string, string]> = [
  ["prov/claude-fable-1", "F", "#FFD700"],
  ["prov/Claude-Fable-2-Preview", "F", "#FFD700"],
  ["prov/gpt-6.1-sol", "S", "#F5E9CF"],
  ["prov/GPT-6-mini-sol", "S", "#F5E9CF"],
  ["prov/gpt-5.6-sol", "S", "#F5E9CF"],
  ["prov/GPT-5.6-Sol", "S", "#F5E9CF"],
  ["prov/kimi-k3-1m", "KH", "#2E6BD6"],
  ["prov/K3-1M", "KH", "#2E6BD6"],
  ["prov/kimi-k3", "KL", "#5DADE2"],
  ["prov/k3-turbo", "KL", "#5DADE2"],
  ["prov/Kimi-Latest", "KL", "#5DADE2"],
  ["prov/grok-4.7", "G", "#000000"],
  ["prov/grok-4.7-fast", "G", "#000000"],
  ["prov/grok-4.6", "G", "#000000"],
  ["prov/grok-4.6-fast", "G", "#000000"],
  ["prov/grok-build", "GB", "#7F8C8D"],
  ["prov/grok-build-4.7", "GB", "#7F8C8D"],
  ["prov/mimo-v2-pro", "M", "#2ECC71"],
  ["prov/MiMo-7B", "M", "#2ECC71"],
  ["prov/claude-opus-4-6", "O", "#9B59D0"],
  ["prov/claude-opus-5-5", "O", "#9B59D0"],
  ["prov/claude-sonnet-5-5", "SN", "#E67E22"],
  ["prov/claude-haiku-4-5", "H", "#1ABC9C"],
  ["prov/deepseek-v4-pro", "DS", "#4A6FA5"],
  ["prov/DeepSeek-V4.1-Pro", "DS", "#4A6FA5"],
  ["prov/deepseek-flash", "DF", "#8FB3D9"],
  ["prov/deepseek-v4-flash", "DF", "#8FB3D9"],
  ["prov/qwen-max", "QM", "#8A0303"],
  ["prov/qwen4-max", "QM", "#8A0303"],
  ["prov/qwen-27b", "QL", "#E74C3C"],
  ["prov/Qwen3.6-27B-local", "QL", "#E74C3C"],
];

describe("shipped default registry (item 3)", () => {
  it("each family gets the specified letter and colour, case-insensitively", () => {
    const markFor = resolverFor(CASES.map(([m]) => m));
    for (const [model, letter, color] of CASES) {
      const r = markFor(model);
      expect({ model, letter: r.mark.letter, color: r.mark.color, kind: r.kind }).toEqual({
        model,
        letter,
        color,
        kind: "rule",
      });
    }
  });

  it("grok's black mark carries the light outline, and the outline is rendered", () => {
    const markFor = resolverFor(["prov/grok-4.7"]);
    const { mark } = markFor("prov/grok-4.7");
    expect(mark.outline).toBe("#F5F5F5");
    expect(markLayerSvg(mark, 512)).toContain('stroke="#F5F5F5"');
    // No other default mark has one.
    const opus = resolverFor(["prov/claude-opus-5-5"])("prov/claude-opus-5-5").mark;
    expect(opus.outline).toBeUndefined();
    expect(markLayerSvg(opus, 512)).not.toContain('stroke="#F5F5F5"');
  });

  it("grok-4.6 and grok-build carry the light outline too", () => {
    const markFor = resolverFor(["prov/grok-4.6", "prov/grok-build"]);
    expect(markFor("prov/grok-4.6").mark).toMatchObject({ letter: "G", outline: "#F5F5F5" });
    expect(markFor("prov/grok-build").mark).toMatchObject({ letter: "GB", outline: "#F5F5F5" });
  });

  it("astra is no longer in the registry (operator: never used again)", () => {
    expect(DEFAULT_BADGES.some((r) => /astra/i.test(r.pattern))).toBe(false);
    const r = resolverFor(["prov/gpt-6.2-astra"])("prov/gpt-6.2-astra");
    expect(r.kind).toBe("unknown");
    expect(r.mark.letter).toBe("?");
  });

  it("grok-build is tried before the generic grok rule", () => {
    const build = DEFAULT_BADGES.findIndex((r) => r.pattern === "grok-build");
    const grok = DEFAULT_BADGES.findIndex((r) => r.letter === "G");
    expect(build).toBeGreaterThanOrEqual(0);
    expect(build).toBeLessThan(grok);
  });

  it("anything the registry does not name resolves to the grey '?' (unknown), not a guessed letter", () => {
    const markFor = resolverFor(["prov/some-new-model", "prov/gpt-5"]);
    for (const m of ["prov/some-new-model", "prov/gpt-5"]) {
      const r = markFor(m);
      expect(r.kind).toBe("unknown");
      expect(r.mark.letter).toBe("?");
      expect(r.mark.color).toBe("#95A5A6");
    }
  });

  it("is config-driven: an operator's `badges` replaces the defaults entirely", () => {
    const own = [{ pattern: "claude-opus", letter: "X", color: "#123456" }];
    const markFor = resolverFor(["prov/claude-opus-5-5", "prov/claude-fable-1"], own);
    expect(markFor("prov/claude-opus-5-5").mark).toMatchObject({ letter: "X", color: "#123456" });
    // Defaults are not merged in: fable falls to the generated fallback mark.
    expect(markFor("prov/claude-fable-1").kind).toBe("auto");
    // An explicit empty list means no rules at all.
    expect(resolverFor(["prov/claude-fable-1"], [])("prov/claude-fable-1").kind).toBe("auto");
  });

  it("the plugin manifest ships the same registry as the schema default", async () => {
    const manifest = JSON.parse(
      await fsp.readFile(path.join(import.meta.dirname, "..", "openclaw.plugin.json"), "utf8"),
    );
    const schema = manifest.configSchema.properties.badges;
    expect(schema.default).toEqual(DEFAULT_BADGES.map((r) => ({ ...r })));
    expect(Object.keys(schema.items.properties)).toContain("outline");
    // Every default pattern compiles and is accepted by normalizeConfig unchanged.
    const r = normalizeConfig({ badges: schema.default }, ctx);
    expect(r.ok).toBe(true);
    expect(r.ok && r.config.badges.length).toBe(DEFAULT_BADGES.length);
  });

  it("a bad outline or pattern in an operator rule is a config error", () => {
    expect(
      normalizeConfig(
        { badges: [{ pattern: "x", letter: "X", color: "#000000", outline: "w" }] },
        ctx,
      ).ok,
    ).toBe(false);
    expect(
      normalizeConfig({ badges: [{ pattern: "(", letter: "X", color: "#000000" }] }, ctx).ok,
    ).toBe(false);
  });
});
