import type { OpenClawConfig } from "../../config/config.js";
import { resolveDesktopLinkConfig } from "../../config/desktop-link.js";
import { note } from "../../terminal/note.js";
import {
  DESKTOP_LINK_NO_PRIVATE_ADDRESS,
  type NetworkInterfaces,
  pickPrivateAddress,
} from "./listen-defaults.js";

/**
 * docs/design/desktop-link.md §1: the doctor line for a link that is on, has no `bind` set and
 * finds no private address to pick. Null when there is nothing to say.
 */
export function desktopLinkDoctorLine(
  cfg: OpenClawConfig,
  interfaces?: NetworkInterfaces,
): string | null {
  const resolved = resolveDesktopLinkConfig(cfg.gateway?.desktopLink);
  if (!resolved || resolved.bind) {
    return null;
  }
  return pickPrivateAddress(interfaces) ? null : DESKTOP_LINK_NO_PRIVATE_ADDRESS;
}

export function noteDesktopLinkHealth(cfg: OpenClawConfig) {
  const line = desktopLinkDoctorLine(cfg);
  if (line) {
    note(line, "Desktop link");
  }
}
