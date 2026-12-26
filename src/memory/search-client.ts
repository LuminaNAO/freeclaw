import { Worker } from "node:worker_threads";
import type { MemoryChunk } from "./internal.js";
import type { searchKeyword, searchVector, SearchRowResult } from "./manager-search.js";

export type SearchJob = { path: string } & (
  | {
      kind: "vector";
      extensionPath?: string;
      params: Omit<Parameters<typeof searchVector>[0], "db" | "ensureVectorReady">;
    }
  | {
      kind: "keyword";
      params: Omit<Parameters<typeof searchKeyword>[0], "db" | "buildFtsQuery" | "bm25RankToScore">;
    }
  | {
      kind: "cache";
      provider: string;
      model: string;
      providerKey: string | null;
      entries: { hash: string; embedding: number[] }[];
    }
  | {
      kind: "replace";
      filename: string;
      source: string;
      model: string;
      fts: boolean;
      extensionPath?: string;
      vector: boolean;
      record?: { hash: string; mtimeMs: number; size: number };
      chunks: MemoryChunk[];
      embeddings: number[][];
    }
  | { kind: "seed"; target: string }
);

export function builtWorkerUrl(moduleUrl: string) {
  const base = new URL(".", moduleUrl);
  return new URL(
    base.pathname.endsWith("/plugin-sdk/") ? "../search-worker.js" : "./search-worker.js",
    base,
  );
}

function startWorker() {
  if (import.meta.url.endsWith(".ts")) {
    // Source checkout: worker threads don't inherit the parent's TS transform.
    const entry = new URL("./search-worker.ts", import.meta.url);
    const api = import.meta.resolve("tsx/esm/api");
    const code = `import { tsImport } from ${JSON.stringify(api)}; await tsImport(${JSON.stringify(entry.href)}, ${JSON.stringify(import.meta.url)});`;
    return new Worker(new URL("data:text/javascript," + encodeURIComponent(code)), {
      execArgv: [],
    });
  }
  return new Worker(builtWorkerUrl(import.meta.url), { execArgv: [] });
}

// One request at a time per manager. Keep the thread warm, not its file handles.
export class SearchClient {
  private worker?: Worker;
  private closed = false;
  private tail = Promise.resolve();
  run(job: SearchJob) {
    const result = this.tail.then(() => this.request(job));
    this.tail = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  private start() {
    const worker = startWorker();
    const stopped = (error?: Error) => {
      if (this.worker !== worker) {
        return;
      }
      this.worker = undefined;
      this.pending?.reject(error ?? new Error("Memory worker stopped"));
    };
    worker.once("exit", () => stopped());
    worker.once("error", stopped);
    worker.on("message", ({ rows, error }: { rows: SearchRowResult[]; error?: Error }) => {
      if (this.worker !== worker) {
        return;
      }
      if (error) {
        this.pending?.reject(error);
      } else {
        this.pending?.resolve(rows);
      }
    });
    return worker;
  }
  private pending?: { resolve: (rows: SearchRowResult[]) => void; reject: (error: Error) => void };
  private async request(job: SearchJob) {
    if (this.closed) {
      throw new Error("Memory search closed");
    }
    const worker = (this.worker ??= this.start());
    worker.ref();
    try {
      return await new Promise<SearchRowResult[]>((resolve, reject) => {
        this.pending = { resolve, reject };
        worker.postMessage(job);
      });
    } finally {
      this.pending = undefined;
      worker.unref();
    }
  }
  async close() {
    this.closed = true;
    await this.worker?.terminate();
    await this.tail;
  }
}
