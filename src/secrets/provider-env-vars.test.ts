import { describe, expect, it } from "vitest";
import { listKnownSecretEnvVarNames } from "./provider-env-vars.js";

describe("provider env vars", () => {
  it("lists provider secret env vars without the local OpenClaw bridge key", () => {
    expect(listKnownSecretEnvVarNames()).toContain("OPENAI_API_KEY");
    expect(listKnownSecretEnvVarNames()).not.toContain("OPENCLAW_API_KEY");
  });
});
