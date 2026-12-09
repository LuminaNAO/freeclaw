/**
 * docs/design/desktop-link.md §4 `delivered`: a tiny bus carrying the Signal outbound result of
 * a run's final reply. The Signal reply path emits; the desktop link (when enabled) listens.
 * Emitting never throws and never changes delivery.
 */
export type DesktopDeliveryEvent = {
  runId: string;
  sessionKey: string;
  channel: "signal";
  /** signal-cli `send` result timestamp of the delivered message. */
  messageTimestamp: number;
};

const listeners = new Set<(evt: DesktopDeliveryEvent) => void>();

export function onDesktopDelivery(listener: (evt: DesktopDeliveryEvent) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function emitDesktopDelivery(evt: DesktopDeliveryEvent): void {
  if (!evt.runId || !evt.sessionKey || !Number.isFinite(evt.messageTimestamp)) {
    return;
  }
  for (const listener of listeners) {
    try {
      listener(evt);
    } catch {
      /* a listener never affects delivery */
    }
  }
}
