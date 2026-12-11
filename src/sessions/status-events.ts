import type { SessionEntry } from "../config/sessions/types.js";

type Topic<T> = {
  listen(fn: (value: T) => void): () => void;
  emit(value: T): void;
};

/**
 * Synchronous notifications after the producer has committed the new state. Process-scoped by
 * name: a writer and a listener loaded from two bundle copies of this module still meet.
 */
function topic<T>(name: string): Topic<T> {
  const key = Symbol.for(`openclaw.statusEvents.${name}`);
  const holder = globalThis as unknown as Record<symbol, Set<(value: T) => void> | undefined>;
  const listeners = (holder[key] ??= new Set<(value: T) => void>());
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
export const queueDepthChanges = topic<string>("queueDepthChanges");
export const signalRosterActivity = topic<boolean>("signalRosterActivity");
export const sessionIndexWrites = topic<{
  storePath: string;
  store: Record<string, SessionEntry>;
}>("sessionIndexWrites");
