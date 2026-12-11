import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import { resolveAuthProfileOrder } from "./order.js";
import type { AuthProfileStore } from "./types.js";

describe("resolveAuthProfileOrder", () => {
  it("accepts base-provider credentials for volcengine-plan auth lookup", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "volcengine:default": {
          type: "api_key",
          provider: "volcengine",
          key: "sk-test",
        },
      },
    };

    const order = resolveAuthProfileOrder({
      store,
      provider: "volcengine-plan",
    });

    expect(order).toEqual(["volcengine:default"]);
  });

  describe("models.providers.<id>.apiKey in config", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "custom:default": { type: "api_key", provider: "custom", key: "sk-stale" }, // pragma: allowlist secret
        "custom:token": { type: "token", provider: "custom", token: "tok-live" },
      },
    };
    const cfgWithKey = (apiKey: string): OpenClawConfig => ({
      models: {
        providers: {
          custom: { baseUrl: "https://config.example/v1", apiKey, models: [] },
        },
      },
    });

    it("skips stored api_key profiles so the config key is used", () => {
      const order = resolveAuthProfileOrder({
        cfg: cfgWithKey("sk-config"), // pragma: allowlist secret
        store,
        provider: "custom",
      });
      expect(order).toEqual(["custom:token"]);
    });

    it("keeps api_key profiles when the config apiKey is only an env marker", () => {
      const order = resolveAuthProfileOrder({
        cfg: cfgWithKey("OPENAI_API_KEY"),
        store,
        provider: "custom",
      });
      expect(order).toContain("custom:default");
    });

    it("keeps api_key profiles when config does not set an apiKey", () => {
      const order = resolveAuthProfileOrder({ cfg: {}, store, provider: "custom" });
      expect(order).toContain("custom:default");
    });

    it("keeps an explicit auth order and a preferred profile", () => {
      const ordered = resolveAuthProfileOrder({
        cfg: { ...cfgWithKey("sk-config"), auth: { order: { custom: ["custom:default"] } } }, // pragma: allowlist secret
        store,
        provider: "custom",
      });
      expect(ordered).toEqual(["custom:default"]);
      const preferred = resolveAuthProfileOrder({
        cfg: cfgWithKey("sk-config"), // pragma: allowlist secret
        store,
        provider: "custom",
        preferredProfile: "custom:default",
      });
      expect(preferred[0]).toBe("custom:default");
    });
  });
});
