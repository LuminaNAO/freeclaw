import type { SessionEntry } from "../config/sessions/types.js";

/** Synchronous notifications after the producer has committed the new state. */
function topic<T>() {
  const listeners = new Set<(value: T) => void>();
  return {
    listen(fn: (value: T) => void) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    emit(value: T) {
      for (const fn of listeners) {
        try {
          fn(value);
        } catch {
          /* observers never interrupt a writer */
        }
      }
    },
  };
}
export const queueDepthChanges = topic<string>();
export const signalRosterActivity = topic<boolean>();
export const sessionIndexWrites = topic<{
  storePath: string;
  store: Record<string, SessionEntry>;
}>();
