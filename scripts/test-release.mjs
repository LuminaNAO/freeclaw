import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const shards = ["unit", "extensions", "gateway", "channels", "core"];
const vitest = "node_modules/vitest/vitest.mjs";
const covered = new Set();
for (const shard of shards) {
  const files = execFileSync(
    process.execPath,
    [vitest, "list", "--filesOnly", "-c", `vitest.${shard}.config.ts`],
    { encoding: "utf8" },
  )
    .trim()
    .split(/\r?\n/);
  for (const file of files) {
    if (covered.has(file)) {
      throw new Error(`Duplicate release test: ${file}`);
    }
    covered.add(file);
  }
  console.log(`${shard}: ${files.length} files`);
}
const ui = new Set(
  readFileSync(new URL("./test-release-ui.txt", import.meta.url), "utf8")
    .trim()
    .split(/\r?\n/),
);
const files = execFileSync(
  "git",
  ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
  { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
).split("\0");
for (const file of files) {
  if (!/\.(test|spec)\.[cm]?[jt]sx?$/.test(file) || covered.has(file)) {
    continue;
  }
  // Live credentials, end-to-end infrastructure, upstream vendor suite, or separate UI runner.
  if (/\.(live|e2e)\.test\.ts$/.test(file) || file.startsWith("vendor/") || ui.has(file)) {
    continue;
  }
  throw new Error(`No release shard for ${file}`);
}
console.log(`Release: ${covered.size} files`);
if (!process.argv.includes("--list")) {
  // Tests run without type checks; the release must also build.
  const build = spawnSync("pnpm", ["build"], { stdio: "inherit" });
  if (build.error) {
    throw build.error;
  }
  if (build.status !== 0) {
    process.exitCode = 1;
  }
  for (const shard of shards) {
    const result = spawnSync(
      process.execPath,
      [vitest, "run", "-c", `vitest.${shard}.config.ts`, "--maxWorkers=6"],
      { stdio: "inherit" },
    );
    if (result.error) {
      throw result.error;
    }
    if (result.status !== 0) {
      process.exitCode = 1;
    }
  }
}
