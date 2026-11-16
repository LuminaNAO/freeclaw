import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { resolveStateDir } from "../config/paths.js";
import { JITI_FS_CACHE_GLOBAL_KEY, resolveJitiFsCache } from "./jiti-cache.js";

const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-jiti-cache-"));
let caseIndex = 0;

function makeStateDir(): string {
  const dir = path.join(fixtureRoot, `state-${caseIndex++}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function makeLogger() {
  return { warn: vi.fn() };
}

afterAll(() => {
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
});

describe("resolveJitiFsCache", () => {
  it("returns <state dir>/cache/jiti and creates it private (0700)", () => {
    const stateDir = makeStateDir();
    const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };

    const cache = resolveJitiFsCache({ env, logger: makeLogger() });

    expect(cache).toBe(path.join(resolveStateDir(env), "cache", "jiti"));
    expect(cache).toBe(path.join(stateDir, "cache", "jiti"));
    const stat = fs.lstatSync(cache as string);
    expect(stat.isDirectory()).toBe(true);
    if (process.platform !== "win32") {
      expect(stat.mode & 0o777).toBe(0o700);
    }
  });

  it("gives two different state dirs two different caches", () => {
    const stateA = makeStateDir();
    const stateB = makeStateDir();

    const cacheA = resolveJitiFsCache({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateA },
      logger: makeLogger(),
    });
    const cacheB = resolveJitiFsCache({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateB },
      logger: makeLogger(),
    });

    expect(cacheA).toBe(path.join(stateA, "cache", "jiti"));
    expect(cacheB).toBe(path.join(stateB, "cache", "jiti"));
    expect(cacheA).not.toBe(cacheB);
  });

  it("falls back to fsCache false and logs once when the cache dir cannot be created", () => {
    const blocker = path.join(makeStateDir(), "not-a-dir");
    fs.writeFileSync(blocker, "x", "utf-8");
    const env = { ...process.env, OPENCLAW_STATE_DIR: blocker };
    const logger = makeLogger();

    expect(resolveJitiFsCache({ env, logger })).toBe(false);
    expect(resolveJitiFsCache({ env, logger })).toBe(false);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it.runIf(process.platform !== "win32")(
    "tightens an existing group/world-writable cache dir to 0700",
    () => {
      const stateDir = makeStateDir();
      const cacheDir = path.join(stateDir, "cache", "jiti");
      fs.mkdirSync(cacheDir, { recursive: true });
      fs.chmodSync(cacheDir, 0o777);

      const cache = resolveJitiFsCache({
        env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
        logger: makeLogger(),
      });

      expect(cache).toBe(cacheDir);
      expect(fs.statSync(cacheDir).mode & 0o777).toBe(0o700);
    },
  );

  it.runIf(process.platform !== "win32")("refuses a cache dir owned by another user", () => {
    const stateDir = makeStateDir();
    fs.mkdirSync(path.join(stateDir, "cache", "jiti"), { recursive: true });
    const ownUid = fs.statSync(stateDir).uid;
    const logger = makeLogger();

    const cache = resolveJitiFsCache({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      logger,
      uid: ownUid + 1,
    });

    expect(cache).toBe(false);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it.runIf(process.platform !== "win32")("refuses a cache dir that is a symlink", () => {
    const stateDir = makeStateDir();
    const elsewhere = makeStateDir();
    fs.mkdirSync(path.join(stateDir, "cache"), { recursive: true });
    fs.symlinkSync(elsewhere, path.join(stateDir, "cache", "jiti"));

    const cache = resolveJitiFsCache({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      logger: makeLogger(),
    });

    expect(cache).toBe(false);
  });

  it("never resolves to jiti's shared os.tmpdir() default", () => {
    const stateDir = makeStateDir();
    const cache = resolveJitiFsCache({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      logger: makeLogger(),
    });
    expect(cache).not.toBe(true);
    expect(cache).not.toBe(path.join(os.tmpdir(), "jiti"));
  });

  it("publishes the resolved value for the plugin-sdk root alias", () => {
    const stateDir = makeStateDir();
    const cache = resolveJitiFsCache({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      logger: makeLogger(),
    });
    expect((globalThis as Record<symbol, unknown>)[JITI_FS_CACHE_GLOBAL_KEY]).toBe(cache);
  });
});

describe("jiti cache guardrail", () => {
  it("every createJiti call in src/ and extensions/ passes the per-user fsCache option", () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
    const tracked = execFileSync("git", ["-C", repoRoot, "ls-files", "--", "src", "extensions"], {
      encoding: "utf8",
    })
      .split("\n")
      .filter((file) => /\.(?:[cm]?[jt]s|tsx)$/.test(file))
      .filter((file) => !/(?:\.test\.|\.e2e\.|test-utils|test-helpers|\.d\.ts$)/.test(file));
    const offenders: string[] = [];
    let calls = 0;
    for (const relativePath of tracked) {
      const source = fs.readFileSync(path.join(repoRoot, relativePath), "utf-8");
      const callSites = [...source.matchAll(/\bcreateJiti\s*\(/g)];
      for (const match of callSites) {
        calls += 1;
        const window = source.slice(match.index, match.index + 600);
        if (!/fsCache:\s*(?:resolveJitiFsCache|readResolvedJitiFsCache)\(/.test(window)) {
          offenders.push(relativePath);
        }
      }
      if (/fsCache:\s*true\b/.test(source)) {
        offenders.push(`${relativePath} (fsCache: true selects the shared tmpdir cache)`);
      }
      const jitiCacheEnvRefs = [...source.matchAll(/^.*\bJITI_[A-Z_]*CACHE\b.*$/gm)].map((ref) =>
        ref[0].trim(),
      );
      if (jitiCacheEnvRefs.length === 0) {
        continue;
      }
      // createJiti call sites never touch jiti's cache env: they pass fsCache explicitly.
      if (callSites.length > 0) {
        offenders.push(`${relativePath} (jiti cache env at a createJiti call site)`);
        continue;
      }
      // The one allowed exception: startup (src/infra/env.ts) sets JITI_FS_CACHE to "false"
      // so jiti copies bundled in dependencies (pi-coding-agent's extension loader), which call
      // createJiti without fsCache, cannot fall back to the shared <TMPDIR>/jiti. "false" only
      // disables caching; our own call sites pass an explicit per-user fsCache, which wins.
      const isStartupDisable =
        relativePath === "src/infra/env.ts" &&
        jitiCacheEnvRefs.every((line) => line === 'process.env.JITI_FS_CACHE = "false";');
      if (!isStartupDisable) {
        offenders.push(`${relativePath} (jiti cache env outside the startup exception)`);
      }
    }
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(offenders).toEqual([]);
  });
});
