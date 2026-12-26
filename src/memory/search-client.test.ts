import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, expect, it } from "vitest";
import { buildFtsQuery, bm25RankToScore } from "./hybrid.js";
import { searchKeyword, searchVector } from "./manager-search.js";
import { builtWorkerUrl, SearchClient } from "./search-client.js";

let client: SearchClient;
let file: string;
function create(target: string, id: string) {
  const db = new DatabaseSync(target);
  try {
    db.exec(`CREATE VIRTUAL TABLE f USING fts5(text,id,path,source,model,start_line,end_line);
 CREATE TABLE chunks AS SELECT *, '[1,0]' AS embedding FROM f;`);
    db.prepare(`INSERT INTO f VALUES('sample',?,'file','memory','model',1,2)`).run(id);
    db.exec(`INSERT INTO f VALUES('sample other','second','file','sessions','model',3,4);
 INSERT INTO chunks SELECT *,CASE WHEN id='second' THEN '[1,1]' ELSE '[1,0]' END FROM f`);
  } finally {
    db.close();
  }
}
beforeEach(async () => {
  client = new SearchClient();
  file = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "reader-")), "index");
  create(file, "first");
});
afterEach(async () => {
  await client.close();
  await fs.rm(path.dirname(file), { recursive: true, force: true });
});
const filter = { sql: "", params: [] };
const params = {
  ftsTable: "f",
  providerModel: undefined,
  query: "sample",
  limit: 3,
  snippetMaxChars: 8,
  sourceFilter: filter,
};
const read = () => client.run({ kind: "keyword", path: file, params });
it("matches the synchronous keyword-only and JS cosine paths", async () => {
  const db = new DatabaseSync(file);
  try {
    expect(await read()).toEqual(
      await searchKeyword({ ...params, db, buildFtsQuery, bm25RankToScore }),
    );
    for (const queryVec of [
      [1, 0],
      [0, 1],
    ]) {
      const vector = {
        vectorTable: "v",
        providerModel: "model",
        queryVec,
        limit: 3,
        snippetMaxChars: 8,
        sourceFilterVec: filter,
        sourceFilterChunks: filter,
      };
      expect(await client.run({ kind: "vector", path: file, params: vector })).toEqual(
        await searchVector({ ...vector, db, ensureVectorReady: async () => false }),
      );
    }
  } finally {
    db.close();
  }
});
it("reopens after replacement without creating a missing index", async () => {
  expect((await read())[0].id).toBe("first");
  await fs.rename(file, file + ".old");
  await expect(read()).rejects.toThrow();
  await expect(fs.stat(file)).rejects.toMatchObject({ code: "ENOENT" });
  create(file, "replacement");
  expect((await read())[0].id).toBe("replacement");
});
it("keeps timers running while waiting on an exclusive lock", async () => {
  await read();
  const db = new DatabaseSync(file);
  try {
    db.exec("BEGIN EXCLUSIVE");
    const start = performance.now();
    const result = read();
    await delay(100);
    db.exec("ROLLBACK");
    expect(performance.now() - start).toBeLessThan(1000);
    expect(await result).toHaveLength(2);
  } finally {
    db.close();
  }
});
it("rejects interrupted work, restarts after unexpected exit and shuts down with queued work", async () => {
  const interrupted = expect(read()).rejects.toThrow();
  await Promise.resolve();
  await client["worker"]?.terminate();
  await interrupted;
  expect(await read()).toHaveLength(2);
  const db = new DatabaseSync(file);
  try {
    db.exec("BEGIN EXCLUSIVE");
    const pending = Promise.allSettled([read(), read()]);
    await Promise.resolve();
    const closing = client.close();
    await delay(30);
    db.exec("ROLLBACK");
    await closing;
    expect((await pending).map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(client["worker"]).toBeUndefined();
    await expect(read()).rejects.toThrow("closed");
  } finally {
    db.close();
  }
});

it.each(["dist/manager.js", "dist/plugin-sdk/thread-bindings.js"])(
  "locates the shared worker from %s",
  (modulePath) => {
    expect(builtWorkerUrl(`file:///package/${modulePath}`).href).toBe(
      "file:///package/dist/search-worker.js",
    );
  },
);
