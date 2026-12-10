import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { cleanupStaleSessionTemps } from "./cleanup-temps.js";

it("cleans only the 37 stale atomic-write remnants, never a current write or archive", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "session-temps-"));
  try {
    for (let i = 0; i < 37; i++) {
      const file = path.join(dir, `sessions.json.${randomUUID()}.tmp`);
      await fs.writeFile(file, "");
      await fs.utimes(file, 0, 0);
    }
    const keep = ["sessions.json", "sessions.json.bak.1", `sessions.json.${randomUUID()}.tmp`];
    for (const name of keep) {
      await fs.writeFile(path.join(dir, name), "");
    }
    expect(await cleanupStaleSessionTemps(dir)).toBe(37);
    expect((await fs.readdir(dir)).toSorted()).toEqual(keep.toSorted());
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
