import type { DesktopLinkServer } from "./server.js";

/**
 * The running desktop link listener of this gateway process, if any (revoke, agent tools).
 * Process-scoped: an agent tool loaded from another bundle copy sees the same listener.
 */
const ACTIVE_KEY = Symbol.for("openclaw.desktopLink.activeServer");
/** §1/§2: why no listener runs (no private address, start failure), for the pairing refusal. */
const OFF_REASON_KEY = Symbol.for("openclaw.desktopLink.offReason");
const holder = globalThis as unknown as Record<
  symbol,
  DesktopLinkServer | string | null | undefined
>;

export function setActiveDesktopLinkServer(server: DesktopLinkServer | null) {
  holder[ACTIVE_KEY] = server;
}

export function getActiveDesktopLinkServer(): DesktopLinkServer | null {
  return (holder[ACTIVE_KEY] as DesktopLinkServer | null | undefined) ?? null;
}

export function setDesktopLinkOffReason(reason: string | null) {
  holder[OFF_REASON_KEY] = reason;
}

export function getDesktopLinkOffReason(): string | null {
  return (holder[OFF_REASON_KEY] as string | null | undefined) ?? null;
}
