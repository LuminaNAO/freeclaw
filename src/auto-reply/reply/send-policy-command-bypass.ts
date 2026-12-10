import type { OpenClawConfig } from "../../config/config.js";
import {
  isCommandEnabled,
  maybeResolveTextAlias,
  shouldHandleTextCommands,
} from "../commands-registry.js";
import type { FinalizedMsgContext } from "../templating.js";

function resolveCommandCandidateText(ctx: FinalizedMsgContext): string {
  for (const key of ["CommandBody", "BodyForCommands", "RawBody", "Body"] as const) {
    const value = ctx[key];
    if (typeof value === "string") {
      return value.trim();
    }
  }
  return "";
}

/**
 * True when the inbound text is a command this surface handles (a text command alias, or an
 * authorized `!` bash command), so it still runs when the session's send policy is "deny".
 */
export function isCommandAllowedThroughSendPolicy(
  ctx: FinalizedMsgContext,
  cfg: OpenClawConfig,
): boolean {
  const candidate = resolveCommandCandidateText(ctx);
  if (!candidate) {
    return false;
  }
  const allowTextCommands = shouldHandleTextCommands({
    cfg,
    surface: ctx.Surface ?? ctx.Provider ?? "",
    commandSource: ctx.CommandSource,
  });
  if (maybeResolveTextAlias(candidate, cfg) != null) {
    return allowTextCommands;
  }
  if (!candidate.startsWith("!")) {
    return false;
  }
  if (!ctx.CommandAuthorized) {
    return false;
  }
  if (!isCommandEnabled(cfg, "bash")) {
    return false;
  }
  return allowTextCommands;
}
