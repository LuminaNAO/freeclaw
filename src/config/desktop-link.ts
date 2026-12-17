import net from "node:net";
import type { GatewayDesktopLinkConfig } from "./types.gateway.js";

/** docs/design/desktop-link.md §1: the listener path; there is no other route. */
export const DESKTOP_LINK_PATH = "/desktop";

/**
 * §7: agentdesk's default `portRange` (VNC + web pairs). Desk k uses lo+2k (VNC) and lo+2k+1
 * (web viewer); only the web ports are valid in a desk link.
 */
export const DEFAULT_DESK_PORTS: [number, number] = [40830, 40839];

export type ResolvedDesktopLinkConfig = {
  /** Explicit bind, or null: a private address is picked at start (§1). */
  bind: string | null;
  /** Explicit port, or null: picked once and kept in `<state>/desktop/link.json` (§1). */
  port: number | null;
  /** Explicit TLS files, or null: a self-signed pair in `<state>/desktop/` (§1). */
  certFile: string | null;
  keyFile: string | null;
  /** §7: addresses a desk link may point at besides `bind` (brackets stripped). */
  deskHosts: string[];
  /** §7: the agentdesk VNC + web port block, inclusive. */
  deskPorts: [number, number];
};

function parseIpv4Bytes(text: string): number[] | null {
  if (!net.isIPv4(text)) {
    return null;
  }
  const parts = text.split(".").map((part) => Number(part));
  return parts.length === 4 && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
    ? parts
    : null;
}

/** Expand an IPv6 address (no zone id) to its 16 bytes; null when it is not one. */
function parseIpv6Bytes(text: string): number[] | null {
  if (!net.isIPv6(text) || text.includes("%")) {
    return null;
  }
  let head = text;
  const tailBytes: number[] = [];
  // An embedded IPv4 tail (::ffff:1.2.3.4, ::1.2.3.4) is the last 4 bytes.
  const lastColon = head.lastIndexOf(":");
  const maybeV4 = head.slice(lastColon + 1);
  if (maybeV4.includes(".")) {
    const v4 = parseIpv4Bytes(maybeV4);
    if (!v4) {
      return null;
    }
    tailBytes.push(...v4);
    head = head.slice(0, lastColon + 1);
    if (head.endsWith("::")) {
      // keep the "::" marker intact
    } else {
      head = head.slice(0, -1);
    }
  }
  const groupsNeeded = 8 - tailBytes.length / 2;
  const [left, right] = head.includes("::") ? head.split("::") : [head, undefined];
  const leftGroups = left ? left.split(":") : [];
  const rightGroups = right === undefined ? [] : right ? right.split(":") : [];
  let groups: string[];
  if (right === undefined) {
    groups = leftGroups;
  } else {
    const fill = groupsNeeded - leftGroups.length - rightGroups.length;
    if (fill < 1) {
      return null;
    }
    groups = [...leftGroups, ...Array.from({ length: fill }, () => "0"), ...rightGroups];
  }
  if (groups.length !== groupsNeeded) {
    return null;
  }
  const bytes: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(group)) {
      return null;
    }
    const value = Number.parseInt(group, 16);
    bytes.push(value >> 8, value & 0xff);
  }
  return [...bytes, ...tailBytes];
}

/**
 * True when binding `address` would listen on every interface, judged on the address bytes,
 * not its spelling: 0.0.0.0, :: (any spelling, e.g. ::0.0.0.0 or 0:0::0), and the
 * IPv4-mapped or IPv4-compatible forms of 0.0.0.0 (::ffff:0:0). A zone id (`%eth0`) is never
 * an explicit address here, so it counts as unsafe too, as does anything that does not parse.
 */
export function isUnspecifiedAddress(address: string): boolean {
  const raw = address
    .trim()
    .replace(/^\[|\]$/g, "")
    .toLowerCase();
  if (!raw || raw.includes("%")) {
    return true;
  }
  const v4 = parseIpv4Bytes(raw);
  if (v4) {
    return v4.every((b) => b === 0);
  }
  const v6 = parseIpv6Bytes(raw);
  if (!v6) {
    return true;
  }
  if (v6.every((b) => b === 0)) {
    return true;
  }
  const prefixZero = v6.slice(0, 10).every((b) => b === 0);
  const embeddedV4Zero = v6.slice(12).every((b) => b === 0);
  const mapped = prefixZero && v6[10] === 0xff && v6[11] === 0xff;
  const compatible = prefixZero && v6[10] === 0 && v6[11] === 0;
  return (mapped || compatible) && embeddedV4Zero;
}

/**
 * §1 rules for an enabled link (on by default; every key optional). An explicit `bind` is used
 * as written; only 0.0.0.0 / :: (and names, zone ids) are refused. A set `port` must be valid.
 * TLS is required: `tls` unset means a self-signed pair is created; set, it needs both files.
 * Returns the problems; an empty list means the config is usable. A disabled link has none.
 */
export function listDesktopLinkConfigIssues(
  cfg: GatewayDesktopLinkConfig | undefined,
): Array<{ path: string; message: string }> {
  if (!isDesktopLinkEnabled(cfg) || !cfg) {
    return [];
  }
  const issues: Array<{ path: string; message: string }> = [];
  const bind = typeof cfg.bind === "string" ? cfg.bind.trim() : undefined;
  if (bind === undefined) {
    // unset: a private address is picked at start
  } else if (!bind) {
    issues.push({ path: "bind", message: "desktopLink.bind must be an explicit IP address" });
  } else if (bind.includes("%")) {
    issues.push({
      path: "bind",
      message: "desktopLink.bind must not carry a zone id (%iface); use an explicit address",
    });
  } else if (net.isIP(bind.replace(/^\[|\]$/g, "")) === 0) {
    issues.push({ path: "bind", message: "desktopLink.bind must be an IP address, not a name" });
  } else if (isUnspecifiedAddress(bind)) {
    issues.push({
      path: "bind",
      message: "desktopLink.bind must not be 0.0.0.0 or :: (use an explicit interface address)",
    });
  }
  if (cfg.port !== undefined) {
    if (typeof cfg.port !== "number" || !Number.isInteger(cfg.port) || cfg.port <= 0) {
      issues.push({ path: "port", message: "desktopLink.port must be a positive integer" });
    } else if (cfg.port > 65535) {
      issues.push({ path: "port", message: "desktopLink.port must be <= 65535" });
    }
  }
  if (cfg.tls !== undefined) {
    if (!cfg.tls?.certFile?.trim()) {
      issues.push({ path: "tls.certFile", message: "desktopLink requires TLS: tls.certFile" });
    }
    if (!cfg.tls?.keyFile?.trim()) {
      issues.push({ path: "tls.keyFile", message: "desktopLink requires TLS: tls.keyFile" });
    }
  }
  if (cfg.deskHosts !== undefined) {
    if (!Array.isArray(cfg.deskHosts)) {
      issues.push({ path: "deskHosts", message: "desktopLink.deskHosts must be a list of IPs" });
    } else {
      for (const host of cfg.deskHosts) {
        const raw = typeof host === "string" ? host.trim().replace(/^\[|\]$/g, "") : "";
        if (!raw || raw.includes("%") || net.isIP(raw) === 0 || isUnspecifiedAddress(raw)) {
          issues.push({
            path: "deskHosts",
            message: `desktopLink.deskHosts entries must be explicit IP addresses (not names, 0.0.0.0 or ::): ${host}`,
          });
        }
      }
    }
  }
  if (cfg.deskPorts !== undefined) {
    const range = cfg.deskPorts;
    const ok =
      Array.isArray(range) &&
      range.length === 2 &&
      range.every((n) => Number.isInteger(n) && n >= 1 && n <= 65535) &&
      range[0] <= range[1] &&
      (range[1] - range[0] + 1) % 2 === 0;
    if (!ok) {
      issues.push({
        path: "deskPorts",
        message:
          "desktopLink.deskPorts must be [low, high] holding whole VNC + web pairs (an even number of ports)",
      });
    }
  }
  return issues;
}

/**
 * §1 (operator 17 Dec 2026): the link is on by default on every install; `enabled: false` is the
 * only way to turn it off.
 */
export function isDesktopLinkEnabled(cfg: GatewayDesktopLinkConfig | undefined): boolean {
  return cfg?.enabled !== false;
}

/**
 * The usable config for an enabled link (on by default), or null when `enabled: false` or
 * invalid. Unset keys stay null and are filled at start (§1).
 */
export function resolveDesktopLinkConfig(
  cfg: GatewayDesktopLinkConfig | undefined,
): ResolvedDesktopLinkConfig | null {
  if (!isDesktopLinkEnabled(cfg) || listDesktopLinkConfigIssues(cfg).length > 0) {
    return null;
  }
  const bind = cfg?.bind?.trim();
  return {
    bind: bind ? bind.replace(/^\[|\]$/g, "") : null,
    port: cfg?.port ?? null,
    certFile: cfg?.tls?.certFile?.trim() || null,
    keyFile: cfg?.tls?.keyFile?.trim() || null,
    deskHosts: (cfg?.deskHosts ?? []).map((h) => h.trim().replace(/^\[|\]$/g, "")),
    deskPorts: cfg?.deskPorts ? [cfg.deskPorts[0], cfg.deskPorts[1]] : [...DEFAULT_DESK_PORTS],
  };
}
