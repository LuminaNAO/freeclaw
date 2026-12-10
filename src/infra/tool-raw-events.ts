/**
 * docs/design/desktop-link.md §4: the desktop link streams COMPLETE raw tool results, but the
 * agent `tool` events carry `sanitizeToolResult` output (text cut at 8000 chars, image data
 * dropped). The tool handlers hand the raw value here right before emitting that event, only
 * while a listener exists (the desktop link is listening). Emit-only: nothing here changes a run.
 */
export type RawToolPayload = {
  runId: string;
  toolCallId: string;
  phase: "update" | "result";
  value: unknown;
};

const listeners = new Set<(payload: RawToolPayload) => void>();

export function hasRawToolListeners(): boolean {
  return listeners.size > 0;
}

export function onRawToolPayload(listener: (payload: RawToolPayload) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function emitRawToolPayload(payload: RawToolPayload): void {
  if (listeners.size === 0 || !payload.runId || !payload.toolCallId) {
    return;
  }
  for (const listener of listeners) {
    try {
      listener(payload);
    } catch {
      /* a listener never affects the run */
    }
  }
}
