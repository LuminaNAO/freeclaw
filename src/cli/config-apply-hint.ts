import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  buildGatewayReloadPlan,
  diffConfigPaths,
  resolveGatewayReloadSettings,
} from "../gateway/config-reload.js";

const RESTART = "openclaw gateway restart";

/** What a running gateway does with a config change, and whether anyone has to restart it. */
export async function describeConfigApply(
  before: OpenClawConfig,
  after: OpenClawConfig,
): Promise<string> {
  const changed = diffConfigPaths(before, after);
  if (changed.length === 0) {
    return "Nothing changed.";
  }
  const { mode } = resolveGatewayReloadSettings(after);
  if (mode === "off") {
    return `The gateway needs a restart to apply it (gateway.reload.mode is off): ${RESTART}`;
  }
  if (changed.some((path) => path.startsWith("channels."))) {
    // The channels say which of their settings apply live.
    const { ensurePluginRegistryLoaded } = await import("./plugin-registry.js");
    ensurePluginRegistryLoaded();
  }
  const plan = buildGatewayReloadPlan(changed);
  if (plan.restartGateway && mode === "hot") {
    return `The gateway needs a restart to apply ${plan.restartReasons.join(", ")}: ${RESTART}`;
  }
  if (plan.restartGateway || mode === "restart") {
    return "A running gateway restarts itself to apply it; you do not have to.";
  }
  const channels = [...plan.restartChannels];
  return channels.length > 0
    ? `A running gateway applies it now and reconnects ${channels.join(", ")}; no restart needed.`
    : "A running gateway applies it now; no restart needed.";
}
