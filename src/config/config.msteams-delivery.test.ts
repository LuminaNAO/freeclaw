import { describe, expect, it } from "vitest";
import { validateConfigObject } from "./config.js";

describe("config msteams delivery", () => {
  it("leaves delivery unset by default (http)", () => {
    const res = validateConfigObject({ channels: { msteams: {} } });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.config.channels?.msteams?.delivery).toBeUndefined();
    }
  });

  it("accepts socket delivery with geos", () => {
    const res = validateConfigObject({
      channels: { msteams: { delivery: "socket", socket: { geos: ["amer", "emea"] } } },
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.config.channels?.msteams?.delivery).toBe("socket");
      expect(res.config.channels?.msteams?.socket?.geos).toEqual(["amer", "emea"]);
    }
  });

  it("rejects unknown delivery, unknown geo and empty geo list", () => {
    expect(validateConfigObject({ channels: { msteams: { delivery: "ws" } } }).ok).toBe(false);
    expect(validateConfigObject({ channels: { msteams: { socket: { geos: ["mars"] } } } }).ok).toBe(
      false,
    );
    expect(validateConfigObject({ channels: { msteams: { socket: { geos: [] } } } }).ok).toBe(
      false,
    );
  });
});
