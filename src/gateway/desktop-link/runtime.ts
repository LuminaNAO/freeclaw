import type { DesktopLinkServer } from "./server.js";

/**
 * The running desktop link listener of this gateway process, if any (revoke, agent tools).
 * Process-scoped: an agent tool loaded from another bundle copy sees the same listener.
 */
const ACTIVE_KEY = Symbol.for("openclaw.desktopLink.activeServer");
const holder = globalThis as unknown as Record<symbol, DesktopLinkServer | null | undefined>;

export function setActiveDesktopLinkServer(server: DesktopLinkServer | null) {
  holder[ACTIVE_KEY] = server;
}

export function getActiveDesktopLinkServer(): DesktopLinkServer | null {
  return holder[ACTIVE_KEY] ?? null;
}
