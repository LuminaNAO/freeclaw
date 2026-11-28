import net from "node:net";
import type { GatewayDesktopLinkConfig } from "./types.gateway.js";

/** docs/design/desktop-link.md §1: the listener path; there is no other route. */
export const DESKTOP_LINK_PATH = "/desktop";

export type ResolvedDesktopLinkConfig = {
  bind: string;
  port: number;
  certFile: string;
  keyFile: string;
};

/** True for 0.0.0.0, ::, and their mapped/expanded forms (all interfaces). */
export function isUnspecifiedAddress(address: string): boolean {
  const raw = address
    .trim()
    .replace(/^\[|\]$/g, "")
    .toLowerCase();
  if (net.isIP(raw) === 4) {
    return raw.split(".").every((part) => Number(part) === 0);
  }
  if (net.isIP(raw) === 6) {
    if (raw.startsWith("::ffff:")) {
      return isUnspecifiedAddress(raw.slice("::ffff:".length));
    }
    return raw.split(":").every((part) => part === "" || /^0+$/.test(part));
  }
  return false;
}

/**
 * §1 rules for an enabled link: an explicit IP bind (never 0.0.0.0 / ::), a valid port, and
 * TLS cert + key files. Returns the problems; an empty list means the config is usable.
 * A disabled (or absent) link has no problems: nothing listens.
 */
export function listDesktopLinkConfigIssues(
  cfg: GatewayDesktopLinkConfig | undefined,
): Array<{ path: string; message: string }> {
  if (!cfg || cfg.enabled !== true) {
    return [];
  }
  const issues: Array<{ path: string; message: string }> = [];
  const bind = typeof cfg.bind === "string" ? cfg.bind.trim() : "";
  if (!bind) {
    issues.push({ path: "bind", message: "desktopLink.bind must be an explicit IP address" });
  } else if (net.isIP(bind.replace(/^\[|\]$/g, "")) === 0) {
    issues.push({ path: "bind", message: "desktopLink.bind must be an IP address, not a name" });
  } else if (isUnspecifiedAddress(bind)) {
    issues.push({
      path: "bind",
      message: "desktopLink.bind must not be 0.0.0.0 or :: (use an explicit interface address)",
    });
  }
  if (typeof cfg.port !== "number" || !Number.isInteger(cfg.port) || cfg.port <= 0) {
    issues.push({ path: "port", message: "desktopLink.port must be a positive integer" });
  } else if (cfg.port > 65535) {
    issues.push({ path: "port", message: "desktopLink.port must be <= 65535" });
  }
  if (!cfg.tls?.certFile?.trim()) {
    issues.push({ path: "tls.certFile", message: "desktopLink requires TLS: tls.certFile" });
  }
  if (!cfg.tls?.keyFile?.trim()) {
    issues.push({ path: "tls.keyFile", message: "desktopLink requires TLS: tls.keyFile" });
  }
  return issues;
}

/** The usable config for an enabled link, or null when disabled or invalid. */
export function resolveDesktopLinkConfig(
  cfg: GatewayDesktopLinkConfig | undefined,
): ResolvedDesktopLinkConfig | null {
  if (!cfg || cfg.enabled !== true || listDesktopLinkConfigIssues(cfg).length > 0) {
    return null;
  }
  return {
    bind: cfg.bind!.trim().replace(/^\[|\]$/g, ""),
    port: cfg.port!,
    certFile: cfg.tls!.certFile!.trim(),
    keyFile: cfg.tls!.keyFile!.trim(),
  };
}
