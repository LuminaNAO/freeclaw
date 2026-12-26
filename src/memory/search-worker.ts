import { DatabaseSync } from "node:sqlite";
import { parentPort } from "node:worker_threads";
import { bm25RankToScore, buildFtsQuery } from "./hybrid.js";
import { hashText } from "./internal.js";
import { searchKeyword, searchVector } from "./manager-search.js";
import type { SearchJob } from "./search-client.js";

function write(db: DatabaseSync, job: Extract<SearchJob, { kind: "cache" | "replace" }>) {
  if (job.kind === "cache") {
    const now = Date.now();
    const stmt = db.prepare(
      `INSERT INTO embedding_cache (provider, model, provider_key, hash, embedding, dims, updated_at)\n` +
        ` VALUES (?, ?, ?, ?, ?, ?, ?)\n` +
        ` ON CONFLICT(provider, model, provider_key, hash) DO UPDATE SET\n` +
        `   embedding=excluded.embedding,\n` +
        `   dims=excluded.dims,\n` +
        `   updated_at=excluded.updated_at`,
    );
    for (const entry of job.entries) {
      const embedding = entry.embedding ?? [];
      stmt.run(
        job.provider,
        job.model,
        job.providerKey,
        entry.hash,
        JSON.stringify(embedding),
        embedding.length,
        now,
      );
    }
    return;
  }
  const { filename, source, model, fts, record, chunks, embeddings } = job;
  const now = Date.now();
  if (
    job.extensionPath &&
    db.prepare("SELECT 1 FROM sqlite_master WHERE name='chunks_vec'").get()
  ) {
    db.prepare(
      "DELETE FROM chunks_vec WHERE id IN (SELECT id FROM chunks WHERE path=? AND source=?)",
    ).run(filename, source);
  }
  if (fts) {
    db.prepare("DELETE FROM chunks_fts WHERE path=? AND source=? AND model=?").run(
      filename,
      source,
      model,
    );
  }
  db.prepare("DELETE FROM chunks WHERE path=? AND source=?").run(filename, source);
  if (!record) {
    db.prepare("DELETE FROM files WHERE path=? AND source=?").run(filename, source);
    return;
  }
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    const embedding = embeddings[i] ?? [];
    const id = hashText(
      `${source}:${filename}:${chunk.startLine}:${chunk.endLine}:${chunk.hash}:${model}`,
    );
    db.prepare(
      `INSERT INTO chunks (id, path, source, start_line, end_line, hash, model, text, embedding, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             hash=excluded.hash,
             model=excluded.model,
             text=excluded.text,
             embedding=excluded.embedding,
             updated_at=excluded.updated_at`,
    ).run(
      id,
      filename,
      source,
      chunk.startLine,
      chunk.endLine,
      chunk.hash,
      model,
      chunk.text,
      JSON.stringify(embedding),
      now,
    );
    if (job.vector && embedding.length > 0) {
      db.prepare(`DELETE FROM chunks_vec WHERE id = ?`).run(id);
      db.prepare(`INSERT INTO chunks_vec (id, embedding) VALUES (?, ?)`).run(
        id,
        Buffer.from(new Float32Array(embedding).buffer),
      );
    }
    if (fts) {
      db.prepare(
        `INSERT INTO chunks_fts (text, id, path, source, model, start_line, end_line)\n` +
          ` VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(chunk.text, id, filename, source, model, chunk.startLine, chunk.endLine);
    }
  }

  db.prepare(`INSERT INTO files (path,source,hash,mtime,size) VALUES (?,?,?,?,?)
 ON CONFLICT(path) DO UPDATE SET source=excluded.source,hash=excluded.hash,mtime=excluded.mtime,size=excluded.size`).run(
    filename,
    source,
    record.hash,
    record.mtimeMs,
    record.size,
  );
}

async function execute(job: SearchJob) {
  const extension = (job.kind === "vector" || job.kind === "replace") && job.extensionPath;
  const db = new DatabaseSync(job.kind === "seed" ? job.target : job.path, {
    readOnly: job.kind === "keyword" || job.kind === "vector",
    allowExtension: Boolean(extension),
  });
  try {
    db.exec("PRAGMA busy_timeout=5000");
    if (job.kind === "seed") {
      // Only the private, not-yet-published replacement is writable.
      db.prepare("ATTACH DATABASE ? AS original").run(job.path);
      db.exec(
        "INSERT INTO main.embedding_cache SELECT provider, model, provider_key, hash, embedding, dims, updated_at FROM original.embedding_cache",
      );
      return [];
    }
    if (job.kind === "keyword") {
      return await searchKeyword({ ...job.params, db, buildFtsQuery, bm25RankToScore });
    }
    if (extension) {
      db.loadExtension(extension);
    }
    if (job.kind === "cache" || job.kind === "replace") {
      // Serialize writes with readers, and publish file metadata only if all
      // three indexes changed together. Closing rolls back a failed transaction.
      db.exec("BEGIN IMMEDIATE");
      write(db, job);
      db.exec("COMMIT");
      return [];
    }
    return await searchVector({
      ...job.params,
      db,
      ensureVectorReady: async () => Boolean(extension),
    });
  } finally {
    db.close();
  }
}
parentPort?.on("message", async (job: SearchJob) => {
  try {
    parentPort?.postMessage({ rows: await execute(job) });
  } catch (error) {
    parentPort?.postMessage({ error });
  }
});
