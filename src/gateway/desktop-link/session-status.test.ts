import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import { resolveDesktopModelAlias } from "./session-status.js";

/** collaboration-mode §2: `modelAlias` in the desktop status. */

const cfg = {
  agents: {
    defaults: {
      models: {
        "provider-a/model-one": { alias: "one" },
        "provider-b/model-two": {},
        "provider-c/model-three": { alias: "three" },
        "provider-c/Model-Three": { alias: "three-again" },
      },
    },
  },
} as unknown as OpenClawConfig;

describe("resolveDesktopModelAlias", () => {
  it("returns the alias whose target equals the session's model", () => {
    expect(resolveDesktopModelAlias(cfg, "provider-a", "model-one")).toBe("one");
  });

  it("takes the first match", () => {
    expect(resolveDesktopModelAlias(cfg, "provider-c", "model-three")).toBe("three");
  });

  it("is null when no alias targets the model", () => {
    expect(resolveDesktopModelAlias(cfg, "provider-b", "model-two")).toBeNull();
    expect(resolveDesktopModelAlias(cfg, "provider-z", "model-one")).toBeNull();
    expect(resolveDesktopModelAlias({} as OpenClawConfig, "provider-a", "model-one")).toBeNull();
    expect(resolveDesktopModelAlias(cfg, undefined, undefined)).toBeNull();
  });
});
