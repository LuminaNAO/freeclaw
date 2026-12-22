import fs from "node:fs";
import path from "node:path";
import type { OpenClawConfig } from "../config/config.js";
import { resolveStateDir } from "../config/paths.js";
import { resolveStorePath } from "../config/sessions/paths.js";
import { attestExistingMessages } from "./upgrade-wire.js";

// Inspect only exact siblings of known stores. Don't follow even a parent link.
function entries(dir: string) {
  try {
    let current = path.parse(dir).root;
    for (const piece of path.relative(current, dir).split(path.sep)) {
      current = path.join(current, piece);
      if (!fs.lstatSync(current).isDirectory()) {
        return [];
      }
    }
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }
}
export function retireVisibleSidecars(cfg: OpenClawConfig, env: NodeJS.ProcessEnv = process.env) {
  const agents = path.join(resolveStateDir(env), "agents");
  const ids = new Set(["main", ...(cfg.agents?.list ?? []).map((agent) => agent.id)]);
  const stores = new Set<string>();
  for (const dir of entries(agents)) {
    if (!dir.isDirectory()) {
      continue;
    }
    ids.add(dir.name);
    stores.add(path.join(agents, dir.name, "sessions", "sessions.json"));
  }
  for (const agentId of ids) {
    stores.add(resolveStorePath(cfg.session?.store, { agentId, env }));
  }
  for (const store of stores) {
    const base = path.basename(store) + ".signal-visible-";
    const dir = path.dirname(store);
    for (const file of entries(dir)) {
      if (
        !file.isFile() ||
        !file.name.startsWith(base) ||
        !/^[a-f0-9]{64}(?:\.[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})?$/u.test(
          file.name.slice(base.length),
        )
      ) {
        continue;
      }
      const target = path.join(dir, file.name);
      const stat = fs.lstatSync(target);
      if (stat.isFile() && stat.nlink === 1 && !stores.has(target)) {
        const digest = file.name.slice(base.length);
        if (digest.length === 64) {
          try {
            attestExistingMessages(store, target, digest);
          } catch {
            /* Malformed or unavailable evidence cannot authorize an import. */
          }
        }
        fs.unlinkSync(target);
      }
    }
  }
}
