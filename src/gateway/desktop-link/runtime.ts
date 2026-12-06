import type { DesktopLinkServer } from "./server.js";

/** The running desktop link listener of this gateway process, if any (for revoke). */
let active: DesktopLinkServer | null = null;

export function setActiveDesktopLinkServer(server: DesktopLinkServer | null) {
  active = server;
}

export function getActiveDesktopLinkServer(): DesktopLinkServer | null {
  return active;
}
