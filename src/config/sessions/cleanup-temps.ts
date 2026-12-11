import fs from "node:fs/promises";
import path from "node:path";

const staleName = /^sessions\.json\.[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\.tmp$/i;
/** Interrupted atomic writes only. Never follow a symlink or touch a recent writer's temp. */
export async function cleanupStaleSessionTemps(dir: string, now = Date.now()) {
  let removed = 0;
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch((err) => {
    if (err.code === "ENOENT") {
      return [];
    }
    throw err;
  });
  for (const entry of entries) {
    if (!entry.isFile() || !staleName.test(entry.name)) {
      continue;
    }
    const file = path.join(dir, entry.name);
    try {
      const stat = await fs.lstat(file);
      if (stat.isFile() && now - stat.mtimeMs > 86_400_000) {
        await fs.unlink(file);
        removed++;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }
  }
  return removed;
}
