import fs from "node:fs";
import path from "node:path";
import { resolveStateDir } from "../config/paths.js";

/**
 * Where the resolved jiti cache option is published for the CommonJS plugin-sdk
 * root alias (src/plugin-sdk/root-alias.cjs), which cannot import this module.
 */
export const JITI_FS_CACHE_GLOBAL_KEY = Symbol.for("openclaw.plugins.jitiFsCache");

const warnedCacheDirs = new Set<string>();

/**
 * Per-user transpile cache for jiti: `<state dir>/cache/jiti`, mode 0700.
 *
 * jiti's default (`os.tmpdir()/jiti`) is shared between unix users: whoever creates it
 * first owns it, every other user loses the cache, and the owner can plant transpiled
 * code that other users then execute. Every `createJiti` call must pass this value as
 * `fsCache`. Returns `false` (no fs cache: correct, just slower) when the directory
 * cannot be created or is not private to the current user; that is logged once.
 */
export function resolveJitiFsCache(params: {
  env?: NodeJS.ProcessEnv;
  logger?: { warn: (message: string) => void };
  uid?: number | null;
}): string | false {
  const uid = params.uid !== undefined ? params.uid : (process.getuid?.() ?? null);
  let cacheDir: string | undefined;
  let resolved: string | false;
  try {
    cacheDir = path.join(resolveStateDir(params.env ?? process.env), "cache", "jiti");
    ensurePrivateDir(path.dirname(cacheDir), uid, 0o022);
    ensurePrivateDir(cacheDir, uid, 0o077);
    fs.accessSync(cacheDir, fs.constants.W_OK);
    resolved = cacheDir;
  } catch (err) {
    resolved = false;
    const key = cacheDir ?? "";
    if (!warnedCacheDirs.has(key)) {
      warnedCacheDirs.add(key);
      params.logger?.warn(
        `[plugins] jiti cache disabled (${cacheDir ?? "state dir unresolved"}): ${String(err)}; plugins load without a transpile cache`,
      );
    }
  }
  (globalThis as Record<symbol, unknown>)[JITI_FS_CACHE_GLOBAL_KEY] = resolved;
  return resolved;
}

function ensurePrivateDir(dir: string, uid: number | null, forbiddenModeBits: number): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory()) {
    throw new Error(`${dir} is not a directory`);
  }
  if (uid === null) {
    return;
  }
  if (stat.uid !== uid) {
    throw new Error(`${dir} is owned by uid ${stat.uid}, expected ${uid}`);
  }
  if ((stat.mode & forbiddenModeBits) !== 0) {
    fs.chmodSync(dir, stat.mode & 0o777 & ~forbiddenModeBits);
    if ((fs.lstatSync(dir).mode & forbiddenModeBits) !== 0) {
      throw new Error(`${dir} is accessible to other users`);
    }
  }
}
