import path from "node:path";
import { loadConfig } from "../src/config/config.js";
import { cleanupStaleSessionTemps } from "../src/config/sessions/cleanup-temps.js";
import { resolveAllAgentSessionStoreTargets } from "../src/config/sessions/targets.js";

const targets = await resolveAllAgentSessionStoreTargets(loadConfig());
let removed = 0;
for (const dir of new Set(targets.map((target) => path.dirname(target.storePath)))) {
  removed += await cleanupStaleSessionTemps(dir);
}
console.log(`Session store build cleanup: removed ${removed} stale temporary files`);
