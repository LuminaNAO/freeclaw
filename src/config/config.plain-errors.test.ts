import { describe, expect, it } from "vitest";
import { validateConfigObject } from "./config.js";
import { FIELD_HELP } from "./schema.help.js";
import { FIELD_LABELS } from "./schema.labels.js";

// gateway-plain-errors §1 (operator, 16 Dec 2026): plainErrors is removed; old configs still load.
describe("removed plainErrors config", () => {
  it.each([true, false])("a config that still carries plainErrors %s loads (key ignored)", (v) => {
    expect(validateConfigObject({ agents: { defaults: { plainErrors: v } } }).ok).toBe(true);
    expect(validateConfigObject({ agents: { list: [{ id: "ops", plainErrors: v }] } }).ok).toBe(
      true,
    );
  });

  it("is no longer documented", () => {
    for (const key of ["agents.defaults.plainErrors", "agents.list[].plainErrors"]) {
      expect(FIELD_LABELS[key], key).toBeUndefined();
      expect(FIELD_HELP[key], key).toBeUndefined();
    }
  });
});
