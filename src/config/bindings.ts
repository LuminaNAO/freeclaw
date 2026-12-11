import type { OpenClawConfig } from "./config.js";
import type { AgentBinding, AgentRouteBinding } from "./types.agents.js";

export function isRouteBinding(binding: AgentBinding): binding is AgentRouteBinding {
  return binding.type === undefined || binding.type === "route";
}

export function listConfiguredBindings(cfg: OpenClawConfig): AgentBinding[] {
  return Array.isArray(cfg.bindings) ? cfg.bindings : [];
}

export function listRouteBindings(cfg: OpenClawConfig): AgentRouteBinding[] {
  return listConfiguredBindings(cfg).filter(isRouteBinding);
}
