import { afterEach, beforeEach, expect, it } from "vitest";
import { signalPlugin } from "../../extensions/signal/src/channel.js";
import type { OpenClawConfig } from "../config/config.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import { createTestRegistry } from "../test-utils/channel-plugins.js";
import { describeConfigApply } from "./config-apply-hint.js";

beforeEach(() =>
  setActivePluginRegistry(
    createTestRegistry([{ pluginId: "signal", plugin: signalPlugin, source: "test" }]),
  ),
);
afterEach(() => setActivePluginRegistry(createTestRegistry([])));

const calls = (callNotes: object, rest: OpenClawConfig = {}): OpenClawConfig => ({
  ...rest,
  channels: { signal: { callNotes } },
});

it("asks for a restart only when the gateway will not apply the change itself", async () => {
  const live = "A running gateway applies it now; no restart needed.";
  expect(await describeConfigApply(calls({}), calls({ maxMinutes: 5 }))).toBe(live);
  const voice = { messages: { tts: { kokoro: { voice: "am_michael" } } } };
  expect(await describeConfigApply({}, voice)).toBe(live);
  expect(await describeConfigApply(calls({}), calls({ tunnelBin: "/kit/tunnel" }))).toContain(
    "reconnects signal; no restart needed",
  );
  expect(await describeConfigApply({}, { gateway: { port: 1234 } })).toContain("restarts itself");
  const hot = { gateway: { reload: { mode: "hot" as const } } };
  expect(await describeConfigApply(hot, { gateway: { ...hot.gateway, port: 1234 } })).toBe(
    "The gateway needs a restart to apply gateway.port: openclaw gateway restart",
  );
  const off = { gateway: { reload: { mode: "off" as const } } };
  expect(await describeConfigApply(off, { ...off, ...voice })).toContain(
    "openclaw gateway restart",
  );
});
