import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import * as vec from "sqlite-vec";
import { expect, it, vi } from "vitest";
import { createVoiceSession } from "../call-notes/voice.js";
import { createOpenAIEmbeddingProviderMock } from "./test-embeddings-mock.js";
import { createMemoryManagerOrThrow } from "./test-manager.js";

const embedding = Array.from({ length: 4096 }, (_, i) => Math.sin(i + 1));
vi.mock("./embeddings.js", () => ({
  createEmbeddingProvider: async () =>
    createOpenAIEmbeddingProviderMock({
      embedQuery: async () => embedding,
      embedBatch: async (input) => input.map(() => embedding),
    }),
}));

it.runIf(process.env.LARGE_MEMORY_TEST === "1")(
  "keeps sending speech frames throughout a large index search",
  async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "playback-"));
    const file = path.join(workspace, "index.sqlite");
    const open = () =>
      createMemoryManagerOrThrow({
        agents: {
          defaults: {
            workspace,
            memorySearch: {
              provider: "openai",
              store: { path: file },
              sync: { watch: false, onSessionStart: true, onSearch: true },
              query: { minScore: 0 },
            },
          },
        },
      });
    try {
      await fs.writeFile(path.join(workspace, "MEMORY.md"), "seed");
      const seed = await open();
      try {
        await seed.sync({ force: true });
      } finally {
        await seed.close();
      }
      const db = new DatabaseSync(file, { allowExtension: true });
      try {
        vec.load(db);
        db.exec("PRAGMA synchronous=OFF; BEGIN");
        const chunk = db.prepare(
          `INSERT INTO chunks VALUES (?, 'archive.md','memory',?,?,?,'text-embedding-3-small',?,?,0)`,
        );
        const fts = db.prepare(
          `INSERT INTO chunks_fts SELECT text,id,path,source,model,start_line,end_line FROM chunks WHERE id=?`,
        );
        const vector = db.prepare("INSERT INTO chunks_vec(id,embedding) VALUES(?,?)");
        const cache = db.prepare(
          `INSERT INTO embedding_cache VALUES('openai','text-embedding-3-small','synthetic',?,?,4096,0)`,
        );
        const json = JSON.stringify(embedding),
          blob = Buffer.from(new Float32Array(embedding).buffer);
        for (let i = 1; i < 38980; i++) {
          const id = String(i);
          chunk.run(id, i, i, id, `sample ${id} ` + "word ".repeat(200), json);
          fts.run(id);
          vector.run(id, blob);
          cache.run(id, json);
        }
        db.exec("COMMIT");
      } finally {
        db.close();
      }
      console.log("bytes", (await fs.stat(file)).size);
      const manager = await open();
      const times: number[] = [];
      const session = createVoiceSession(
        {
          frame: () => {
            times.push(performance.now());
          },
          stop: () => {},
        },
        {
          name: "test",
          allowed: async () => true,
          transcribe: async () => "",
          synthesize: async () => Buffer.alloc(96000 * 180, 1),
          seed: async () => ({ answer: async () => {}, close: async () => {} }),
          log: () => {},
          fail: () => {},
        },
      );
      try {
        void session.activate();
        await vi.waitFor(() => expect(times.length).toBeGreaterThan(8));
        const start = performance.now();
        const results = await manager.search("sample");
        const end = performance.now();
        await delay(100);
        const gap = Math.max(...times.slice(1).map((t, i) => t - times[i]));
        console.log({
          gap,
          search: end - start,
          results: results.map((r) => [r.startLine, r.score]),
        });
        expect(times.at(-1)).toBeGreaterThan(end);
        // Ordered hybrid hits captured on the synchronous implementation.
        expect(results.map((r) => [r.startLine, r.score])).toEqual(
          [1, 2, 3, 4, 5, 6].map((line) => [line, 0.700000299996567]),
        );
        expect(gap).toBeLessThan(60);
        for (const reason of ["search", "watch"]) {
          const from = times.length - 1;
          const edit = async () => {
            await fs.writeFile(path.join(workspace, "MEMORY.md"), `changed ${reason}`);
            manager["dirty"] = true;
          };
          if (reason === "search") {
            await edit();
          }
          const searching = manager.search("sample");
          if (reason === "watch") {
            // Start a watcher refresh while the vector reader holds its lock.
            await delay(800);
            await edit();
            await manager.sync({ reason });
          }
          await searching;
          await manager["syncing"];
          const done = performance.now();
          await delay(100);
          const frames = times.slice(from);
          const longest = Math.max(...frames.slice(1).map((t, i) => t - frames[i]));
          console.log({ reason, longest });
          expect(frames.at(-1)).toBeGreaterThan(done);
          expect(longest).toBeLessThan(60);
          expect(manager["dirty"]).toBe(false);
          expect(await manager["searchKeyword"]("changed", 2)).toMatchObject([
            { snippet: `changed ${reason}` },
          ]);
        }
      } finally {
        session.close();
        await session.drain();
        await manager.close();
      }
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  },
  240000,
);
