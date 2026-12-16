import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { taskmasterBrief, workerBrief } from "./briefs.js";
import { parseContract } from "./contract.js";

// Architecture-driven development (ARCH preamble): ARCH.md is the only design document.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const full = path.join(dir, d.name);
    if (d.isDirectory()) {
      return d.name === "node_modules" ? [] : sourceFiles(full);
    }
    return /\.(ts|md|json)$/.test(d.name) ? [full] : [];
  });
}

describe("ARCH is the single source of truth", () => {
  it("ships no separate spec", () => {
    expect(fs.existsSync(path.join(root, "SPEC.md"))).toBe(false);
  });

  it("states architecture-driven development in the ARCH preamble", () => {
    const arch = fs.readFileSync(path.join(root, "ARCH.md"), "utf8");
    // v1: "Development is architecture-driven: there is no separate spec."; v2: "Architecture-
    // driven: no separate spec". Both state the rule; accept either so v1 and v2 ARCH pass.
    expect(arch).toMatch(/architecture-driven/i);
    expect(arch).toMatch(/no\s+separate\s+spec/i);
    expect(arch).not.toContain("SPEC");
  });

  it("cites ARCH sections, never SPEC, in code, tests and README", () => {
    const offenders = sourceFiles(root)
      .filter((f) => f !== fileURLToPath(import.meta.url))
      .filter((f) => /\bSPEC\b/.test(fs.readFileSync(f, "utf8")))
      .map((f) => path.relative(root, f));
    expect(offenders).toEqual([]);
  });
});

// ARCH §10d.3: both briefs contain the scope duty; an audit brief without it fails this test.
describe("ARCH §10d: leads and auditors hold the scope", () => {
  const contract = parseContract(
    [
      "id: scope-duty",
      "kind: build",
      "input: add a greeting",
      "done_when: the unit test passes",
      "workers:",
      "  build: {}",
      "  audit: {}",
      "  test: {}",
    ].join("\n"),
  );

  it("the audit worker brief carries the scope duty before any code check", () => {
    const brief = workerBrief(contract, "audit");
    expect(brief).toMatch(/before any code check, compare the diff to the contract/);
    expect(brief).toMatch(/Each finding names the ARCH line it exceeds/);
    expect(brief).toMatch(/Passing tests never outweigh a scope finding/);
  });

  it("the lead brief carries the same scope duty and the DONE scope line", () => {
    const brief = taskmasterBrief(contract);
    expect(brief).toMatch(/send overshoot back with RETRY before audit spends time on it/);
    expect(brief).toMatch(/DONE carries one line: what was built beyond the contract/);
  });
});
