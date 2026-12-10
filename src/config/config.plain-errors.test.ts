import { describe, expect, it } from "vitest";
import { resolveAgentConfig } from "../agents/agent-scope.js";
import { validateConfigObject } from "./config.js";
import { FIELD_HELP } from "./schema.help.js";
import { buildConfigSchema, lookupConfigSchema } from "./schema.js";
import { FIELD_LABELS } from "./schema.labels.js";

// gateway-plain-errors §1: agents.defaults.plainErrors / agents.list[].plainErrors (boolean).

describe("plainErrors config", () => {
  it.each([true, false])("accepts agents.defaults.plainErrors %s", (value) => {
    expect(validateConfigObject({ agents: { defaults: { plainErrors: value } } }).ok).toBe(true);
  });

  it("accepts a per-agent plainErrors and resolves it for that agent only", () => {
    const cfg = { agents: { list: [{ id: "main" }, { id: "ops", plainErrors: false }] } };
    expect(validateConfigObject(cfg).ok).toBe(true);
    expect(resolveAgentConfig(cfg, "ops")?.plainErrors).toBe(false);
    expect(resolveAgentConfig(cfg, "main")?.plainErrors).toBeUndefined();
  });

  it("rejects non-boolean values", () => {
    expect(validateConfigObject({ agents: { defaults: { plainErrors: "off" } } }).ok).toBe(false);
    expect(validateConfigObject({ agents: { list: [{ id: "main", plainErrors: 0 }] } }).ok).toBe(
      false,
    );
  });

  it("documents both keys and appears in the generated schema", () => {
    for (const key of ["agents.defaults.plainErrors", "agents.list[].plainErrors"]) {
      expect(FIELD_LABELS[key], key).toBeDefined();
      expect(FIELD_HELP[key], key).toBeDefined();
    }
    expect(FIELD_HELP["agents.defaults.plainErrors"]).toMatch(/default/);
    const schema = buildConfigSchema();
    for (const path of ["agents.defaults.plainErrors", "agents.list.0.plainErrors"]) {
      expect(lookupConfigSchema(schema, path), path).not.toBeNull();
      expect(lookupConfigSchema(schema, path)?.hint?.label, path).toBeDefined();
    }
  });
});
