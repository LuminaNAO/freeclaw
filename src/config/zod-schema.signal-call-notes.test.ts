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

  it("accepts a complete enabled config", () => {
    const parsed = SignalConfigSchema.safeParse({
      callNotes: {
        enabled: true,
        allowFrom: [PEER, `uuid:${PEER}`],
        maxMinutes: 30,
        keepAudio: false,
        tunnelBin: TUNNEL,
      },
    });
    expect(parsed.success).toBe(true);
  });

  it("accepts enabled with an empty allowFrom (nobody)", () => {
    expect(
      SignalConfigSchema.safeParse({
        callNotes: { enabled: true, allowFrom: [], tunnelBin: TUNNEL },
      }).success,
    ).toBe(true);
  });

  it.each([
    [{ enabled: true, allowFrom: [PEER] }, "tunnelBin"],
    [{ enabled: true, tunnelBin: TUNNEL }, "allowFrom"],
    [{ enabled: true }, "allowFrom"],
    [{ enabled: true, allowFrom: [PEER], tunnelBin: "  " }, "tunnelBin"],
    [{ enabled: true, allowFrom: [PEER], tunnelBin: "signal-call-tunnel" }, "tunnelBin"],
    [{ enabled: true, allowFrom: ["+15550001111"], tunnelBin: TUNNEL }, "allowFrom"],
    [{ enabled: true, allowFrom: [PEER], tunnelBin: TUNNEL, maxMinutes: 0 }, "maxMinutes"],
    [{ enabled: true, allowFrom: [PEER], tunnelBin: TUNNEL, startCall: true }, ""],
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
        accounts: { work: { callNotes: { enabled: true, allowFrom: [PEER] } } },
      }).success,
    ).toBe(false);
  });

  it("is refused at config load when enabled without tunnelBin or allowFrom", () => {
    for (const callNotes of [
      { enabled: true, allowFrom: [PEER] },
      { enabled: true, tunnelBin: TUNNEL },
    ]) {
      const res = validateConfigObject({ channels: { signal: { callNotes } } });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.issues.some((issue) => issue.path.startsWith("channels.signal.callNotes"))).toBe(
          true,
        );
      }
    }
    expect(
      validateConfigObject({
        channels: {
          signal: { callNotes: { enabled: true, allowFrom: [PEER], tunnelBin: TUNNEL } },
        },
      }).ok,
    ).toBe(true);
  });

  describe("group calls (§6.3)", () => {
    const GROUP = "Z3JvdXAtaWQtMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDA=";
    const GROUP_TUNNEL = "/opt/tunnel/signal-group-call-tunnel";

    it("accepts groups with a group tunnel; absent or empty groups need no group tunnel", () => {
      for (const callNotes of [
        {
          enabled: true,
          allowFrom: [],
          tunnelBin: TUNNEL,
          groups: [GROUP],
          groupTunnelBin: GROUP_TUNNEL,
        },
        { enabled: true, allowFrom: [], tunnelBin: TUNNEL, groups: [] },
        { enabled: true, allowFrom: [], tunnelBin: TUNNEL },
      ]) {
        expect(SignalConfigSchema.safeParse({ callNotes }).success).toBe(true);
      }
    });

    it.each([
      [{ groups: [GROUP] }, "groupTunnelBin"],
      [{ groups: [GROUP], groupTunnelBin: "signal-group-call-tunnel" }, "groupTunnelBin"],
      [{ groups: ["not a group id!"], groupTunnelBin: GROUP_TUNNEL }, "groups"],
      [{ groups: [PEER], groupTunnelBin: GROUP_TUNNEL }, "groups"],
    ])("refuses %j", (extra, field) => {
      const parsed = SignalConfigSchema.safeParse({
        callNotes: { enabled: true, allowFrom: [], tunnelBin: TUNNEL, ...extra },
      });
      expect(parsed.success).toBe(false);
      expect(parsed.error?.issues.some((issue) => issue.path.includes(field))).toBe(true);
    });
  });
});
