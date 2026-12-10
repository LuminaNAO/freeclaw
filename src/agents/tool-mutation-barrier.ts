import type { AnyAgentTool } from "./pi-tools.types.js";

/**
 * collaboration-mode §3 (desktop_canvas "file not found"): the agent loop runs the tool calls of one
 * assistant message in parallel. A tool that reads a workspace file the model has just written in
 * the same message (write -> desktop_canvas) could read before the write landed. The barrier makes
 * such readers wait for the file mutations that started before them in the same tool set.
 */

/** Tools that create or change workspace files. */
export const FILE_MUTATING_TOOL_NAMES: ReadonlySet<string> = new Set([
  "write",
  "edit",
  "apply_patch",
  "exec",
]);

/** Tools that read a workspace file given by path and must see earlier mutations. */
export const FILE_READ_AFTER_MUTATION_TOOL_NAMES: ReadonlySet<string> = new Set(["desktop_canvas"]);

/** A reader never waits longer than this for earlier mutations (a long exec keeps running). */
export const TOOL_MUTATION_BARRIER_MAX_WAIT_MS = 30_000;

export type ToolMutationBarrier = {
  /** Track one mutation; resolves (never rejects) when it settles. */
  track: (work: Promise<unknown>) => void;
  /** Wait for every mutation tracked so far (not ones started later), at most `maxWaitMs`. */
  settled: (maxWaitMs?: number) => Promise<void>;
  pending: () => number;
};

export function createToolMutationBarrier(): ToolMutationBarrier {
  const inFlight = new Set<Promise<void>>();
  return {
    track(work) {
      const done: Promise<void> = work.then(
        () => undefined,
        () => undefined,
      );
      inFlight.add(done);
      void done.then(() => inFlight.delete(done));
    },
    async settled(maxWaitMs = TOOL_MUTATION_BARRIER_MAX_WAIT_MS) {
      if (inFlight.size === 0) {
        return;
      }
      let timer: NodeJS.Timeout | undefined;
      const cap = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, maxWaitMs);
        timer.unref?.();
      });
      try {
        await Promise.race([Promise.all(inFlight).then(() => undefined), cap]);
      } finally {
        clearTimeout(timer);
      }
    },
    pending: () => inFlight.size,
  };
}

/**
 * Wrap a tool list: mutating tools register their execution synchronously (at call time, before
 * any await), path readers await the mutations that are in flight when they are called.
 */
export function applyToolMutationBarrier(
  tools: AnyAgentTool[],
  barrier: ToolMutationBarrier = createToolMutationBarrier(),
): AnyAgentTool[] {
  return tools.map((tool) => {
    const execute = tool.execute;
    if (!execute) {
      return tool;
    }
    if (FILE_MUTATING_TOOL_NAMES.has(tool.name)) {
      const wrapped: AnyAgentTool = {
        ...tool,
        execute: (toolCallId, params, signal, onUpdate) => {
          const run = execute(toolCallId, params, signal, onUpdate);
          barrier.track(run);
          return run;
        },
      };
      return wrapped;
    }
    if (FILE_READ_AFTER_MUTATION_TOOL_NAMES.has(tool.name)) {
      const wrapped: AnyAgentTool = {
        ...tool,
        execute: async (toolCallId, params, signal, onUpdate) => {
          await barrier.settled();
          return await execute(toolCallId, params, signal, onUpdate);
        },
      };
      return wrapped;
    }
    return tool;
  });
}
