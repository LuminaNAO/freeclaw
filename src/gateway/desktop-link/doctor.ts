import type { OpenClawConfig } from "../../config/config.js";
import { resolveDesktopLinkConfig } from "../../config/desktop-link.js";
import { note } from "../../terminal/note.js";
import {
  DESKTOP_LINK_NO_PRIVATE_ADDRESS,
  DESKTOP_LINK_OPEN_RANGE,
  DESKTOP_LINK_PORT_RANGE,
  describeDesktopLinkPortRange,
  formatDesktopLinkFirewallRule,
  formatDesktopLinkUrl,
  isDesktopLinkPortOpenRange,
  type NetworkInterfaces,
  networkOfAddress,
  pickPrivateAddress,
  readKeptDesktopLinkPort,
} from "./listen-defaults.js";
import { resolveDesktopLinkDir } from "./store.js";

export type DesktopLinkDoctorLine = { level: "info" | "warn"; text: string };

/**
 * docs/design/desktop-link.md §1 and §1.1: the doctor line for a link that is on. It says the
 * address and port the listener uses (or would use) and whether the port is inside 40700-40900;
 * an explicit port outside that range is a WARN naming the firewall rule to add. With no bind set
 * and no private address it says so instead. Null when the link is off.
 */
export async function desktopLinkDoctorLine(
  cfg: OpenClawConfig,
  opts?: { interfaces?: NetworkInterfaces; stateDir?: string },
): Promise<DesktopLinkDoctorLine | null> {
  const resolved = resolveDesktopLinkConfig(cfg.gateway?.desktopLink);
  if (!resolved) {
    return null;
  }
  const bind = resolved.bind ?? pickPrivateAddress(opts?.interfaces);
  if (!bind) {
    return { level: "warn", text: DESKTOP_LINK_NO_PRIVATE_ADDRESS };
  }
  const [lo, hi] = DESKTOP_LINK_OPEN_RANGE;
  if (resolved.port !== null) {
    const port = resolved.port;
    const head = `desktop link: ${formatDesktopLinkUrl(bind, port)} (gateway.desktopLink.port); `;
    if (isDesktopLinkPortOpenRange(port)) {
      return { level: "info", text: head + describeDesktopLinkPortRange(port) };
    }
    const rule = formatDesktopLinkFirewallRule(port, networkOfAddress(bind, opts?.interfaces));
    return {
      level: "warn",
      text:
        `WARN ${head}port ${port} is outside ${lo}-${hi}, so a firewall may block it. ` +
        `Add a rule that lets TCP ${port} in from the WireGuard and LAN networks: ${rule} ` +
        `(or set a port in ${lo}-${hi})`,
    };
  }
  const [pickLo, pickHi] = DESKTOP_LINK_PORT_RANGE;
  const kept = await readKeptDesktopLinkPort(opts?.stateDir ?? resolveDesktopLinkDir());
  if (kept === null) {
    return {
      level: "info",
      text: `desktop link: ${bind}, port picked at the next start from ${pickLo}-${pickHi} (inside ${lo}-${hi}, open on every node)`,
    };
  }
  if (kept >= pickLo && kept <= pickHi) {
    return {
      level: "info",
      text: `desktop link: ${formatDesktopLinkUrl(bind, kept)}; ${describeDesktopLinkPortRange(kept)}`,
    };
  }
  return {
    level: "info",
    text:
      `desktop link: ${formatDesktopLinkUrl(bind, kept)}; ${describeDesktopLinkPortRange(kept)}; ` +
      `it was kept from an earlier start, and the next gateway start moves it into ${pickLo}-${pickHi}`,
  };
}

export async function noteDesktopLinkHealth(cfg: OpenClawConfig) {
  const line = await desktopLinkDoctorLine(cfg);
  if (line) {
    note(line.text, "Desktop link");
  }
}
