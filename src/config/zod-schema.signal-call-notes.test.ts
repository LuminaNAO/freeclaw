import { describe, expect, it } from "vitest";
import { validateConfigObject } from "./config.js";
import { SignalConfigSchema } from "./zod-schema.providers-core.js";

const PEER = "11111111-2222-4333-8444-555555555555";
const TUNNEL = "/opt/tunnel/signal-call-tunnel";

describe("channels.signal.callNotes schema", () => {
  it("is optional and off when absent", () => {
    const parsed = SignalConfigSchema.safeParse({});
    expect(parsed.success).toBe(true);
    expect(parsed.data?.callNotes).toBeUndefined();
  });

  it("accepts a complete enabled config (no allow list: the channel policy decides)", () => {
    const parsed = SignalConfigSchema.safeParse({
      callNotes: {
        enabled: true,
        maxMinutes: 30,
        language: "fr",
        keepAudio: false,
        tunnelBin: TUNNEL,
      },
    });
    expect(parsed.success).toBe(true);
  });

  it.each([
    [{ language: "--bad" }, "language"],
    [{ enabled: true }, "tunnelBin"],
    [{ enabled: true, tunnelBin: "  " }, "tunnelBin"],
    [{ enabled: true, tunnelBin: "signal-call-tunnel" }, "tunnelBin"],
    [{ enabled: true, tunnelBin: TUNNEL, maxMinutes: 0 }, "maxMinutes"],
    [{ enabled: true, tunnelBin: TUNNEL, startCall: true }, ""],
  ])("refuses incomplete or invalid config %j", (callNotes, field) => {
    const parsed = SignalConfigSchema.safeParse({ callNotes });
    expect(parsed.success).toBe(false);
    if (field) {
      expect(parsed.error?.issues.some((issue) => issue.path.includes(field))).toBe(true);
    }
  });

  it("validates per-account callNotes too", () => {
    expect(
      SignalConfigSchema.safeParse({
        accounts: { work: { callNotes: { enabled: true } } },
      }).success,
    ).toBe(false);
  });

  it("is refused at config load when enabled without tunnelBin", () => {
    const res = validateConfigObject({ channels: { signal: { callNotes: { enabled: true } } } });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.issues.some((issue) => issue.path.startsWith("channels.signal.callNotes"))).toBe(
        true,
      );
    }
    expect(
      validateConfigObject({
        channels: { signal: { callNotes: { enabled: true, tunnelBin: TUNNEL } } },
      }).ok,
    ).toBe(true);
  });

  describe("removed allow lists (operator, 13 Dec 2026)", () => {
    const GROUP = "Z3JvdXAtaWQtMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDA=";

    it("an old config with allowFrom and groups still loads (keys accepted, ignored)", () => {
      for (const callNotes of [
        {
          enabled: true,
          allowFrom: [PEER, `uuid:${PEER}`],
          tunnelBin: TUNNEL,
          groups: [GROUP],
          groupTunnelBin: "/opt/tunnel/signal-group-call-tunnel",
        },
        { enabled: true, allowFrom: [], tunnelBin: TUNNEL, groups: [] },
        // Entries the old schema refused are ignored now, not errors.
        { enabled: true, allowFrom: ["+15550001111"], tunnelBin: TUNNEL, groups: ["x"] },
        // Old configs that set groups without a group tunnel: group calls stay off.
        { enabled: true, allowFrom: [PEER], tunnelBin: TUNNEL, groups: [GROUP] },
      ]) {
        expect(SignalConfigSchema.safeParse({ callNotes }).success).toBe(true);
        expect(validateConfigObject({ channels: { signal: { callNotes } } }).ok).toBe(true);
      }
      expect(
        SignalConfigSchema.safeParse({
          accounts: {
            work: { callNotes: { enabled: true, allowFrom: [PEER], tunnelBin: TUNNEL } },
          },
        }).success,
      ).toBe(true);
    });

    it("an enabled config no longer needs allowFrom", () => {
      expect(
        validateConfigObject({
          channels: { signal: { callNotes: { enabled: true, tunnelBin: TUNNEL } } },
        }).ok,
      ).toBe(true);
    });
  });

  describe("group calls (§6.3)", () => {
    const GROUP_TUNNEL = "/opt/tunnel/signal-group-call-tunnel";

    it("accepts a group tunnel (group calls on), or none (1:1 only)", () => {
      for (const callNotes of [
        { enabled: true, tunnelBin: TUNNEL, groupTunnelBin: GROUP_TUNNEL },
        { enabled: true, tunnelBin: TUNNEL },
      ]) {
        expect(SignalConfigSchema.safeParse({ callNotes }).success).toBe(true);
      }
    });

    it("refuses a relative group tunnel path", () => {
      const parsed = SignalConfigSchema.safeParse({
        callNotes: { enabled: true, tunnelBin: TUNNEL, groupTunnelBin: "signal-group-call-tunnel" },
      });
      expect(parsed.success).toBe(false);
      expect(parsed.error?.issues.some((issue) => issue.path.includes("groupTunnelBin"))).toBe(
        true,
      );
    });
  });
});

it("allows a provider ID but no inline speech URL, credential object or empty reference", () => {
  const parse = (speechPortal: unknown) =>
    SignalConfigSchema.safeParse({ callNotes: { speechPortal } }).success;
  expect(parse("cloudburst-speech")).toBe(true);
  for (const value of [" ", "https://example.invalid", { apiKey: "fixture" }]) {
    expect(parse(value)).toBe(false);
  }
});

it.each([true, false])(
  "drops the obsolete listener keys (enabled=%s) in channel and account",
  (enabled) => {
    const interactive = {
      python: "/custom/python",
      worker: "/custom/worker",
      name: "Sam",
    };
    const notes = {
      enabled: true,
      tunnelBin: TUNNEL,
      groupTunnelBin: "/kit/group",
      speechPortal: "speech",
      keepAudio: true,
      language: "de",
      maxMinutes: 25,
      interactive,
    };
    const callNotes = {
      ...notes,
      interactive: { ...interactive, enabled, classifierModel: "legacy" },
    };
    const signal = SignalConfigSchema.parse({ callNotes, accounts: { work: { callNotes } } });
    expect(signal.callNotes).toEqual(notes);
    expect(signal.accounts?.work?.callNotes).toEqual(notes);
    expect(
      SignalConfigSchema.safeParse({ callNotes: { interactive: { enabled: "false" } } }).success,
    ).toBe(false);
  },
);
