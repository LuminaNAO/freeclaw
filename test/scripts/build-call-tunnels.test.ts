import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

// signal-call-notes §6.8: the build scripts for the call tunnels and the signal-cli fork. A dry
// run prints the plan as key=value lines (paths, pins, the BUILD-INFO fields) and builds nothing.

const TUNNELS = path.join(process.cwd(), "scripts", "build-call-tunnels.sh");
const FORK = path.join(process.cwd(), "scripts", "build-signal-cli-fork.sh");
const roots: string[] = [];
afterAll(() => {
  for (const r of roots) {
    fs.rmSync(r, { recursive: true, force: true });
  }
});

function tempHome(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "build-scripts-"));
  roots.push(root);
  return root;
}

function run(script: string, args: string[], env: Record<string, string> = {}) {
  const home = tempHome();
  const res = spawnSync("bash", ["--noprofile", "--norc", script, ...args], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      XDG_DATA_HOME: path.join(home, "data"),
      XDG_CACHE_HOME: path.join(home, "cache"),
      ...env,
    },
  });
  const plan = Object.fromEntries(
    res.stdout
      .split("\n")
      .filter((l) => /^[A-Za-z][\w.]*=/.test(l))
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
  );
  return { ...res, plan, home };
}

describe("scripts/build-call-tunnels.sh", () => {
  it("dry run: pins RingRTC v2.76.0 and a full tunnel commit, installs per user, lists the BUILD-INFO fields", () => {
    const r = run(TUNNELS, ["--dry-run", "--src", "/nonexistent/tunnel-src"]);
    expect(r.status).toBe(0);
    expect(r.plan.dryRun).toBe("true");
    expect(r.plan.ringrtcTag).toBe("v2.76.0");
    expect(r.plan.ringrtcCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(r.plan.tunnelCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(r.plan.pinned).toBe("true");
    const prefix = path.join(
      r.home,
      "data",
      "freeclaw",
      "call-tunnels",
      r.plan.tunnelCommit.slice(0, 12),
    );
    expect(r.plan.prefix).toBe(prefix);
    expect(r.plan.tunnelBin).toBe(path.join(prefix, "bin", "signal-call-tunnel"));
    expect(r.plan.groupTunnelBin).toBe(path.join(prefix, "bin", "signal-group-call-tunnel"));
    expect(r.plan.buildInfo).toBe(path.join(prefix, "BUILD-INFO"));
    expect(r.plan.cache).toBe(path.join(r.home, "cache", "freeclaw", "call-tunnels-build"));
    expect(r.plan.buildInfoFields.split(" ")).toEqual([
      "name",
      "tunnelCommit",
      "pinned",
      "ringrtcTag",
      "ringrtcCommit",
      "webrtcVersion",
      "webrtcArtifact",
      "webrtcArtifactSha256",
      "rustc",
      "builtAt",
      "sha256.signal-call-tunnel",
      "sha256.signal-group-call-tunnel",
    ]);
    // Nothing was built or installed.
    expect(fs.existsSync(path.join(r.home, "data"))).toBe(false);
    expect(fs.existsSync(path.join(r.home, "cache"))).toBe(false);
  });

  it("dry run with --prefix and another --commit: the plan says so (pinned=false)", () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    const prefix = path.join(tempHome(), "tunnels");
    const r = run(TUNNELS, ["--dry-run", "--prefix", prefix, "--commit", sha]);
    expect(r.status).toBe(0);
    expect(r.plan.prefix).toBe(prefix);
    expect(r.plan.tunnelCommit).toBe(sha);
    expect(r.plan.pinned).toBe("false");
  });

  it("refuses a short commit and an unknown argument; a real build needs --src", () => {
    expect(run(TUNNELS, ["--dry-run", "--commit", "8005e57"]).status).toBe(2);
    expect(run(TUNNELS, ["--frobnicate"]).status).toBe(2);
    const r = run(TUNNELS, []);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("--src");
  });

  it("refuses a source checkout without the pinned commit, before building anything", () => {
    const src = tempHome();
    execFileSync("git", ["init", "-q", src]);
    const r = run(TUNNELS, ["--src", src], { GIT_DISCOVERY_ACROSS_FILESYSTEM: "1" });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/does not have commit [0-9a-f]{40}/);
    expect(fs.existsSync(path.join(r.home, "data"))).toBe(false);
  });
});

describe("scripts/build-signal-cli-fork.sh", () => {
  it("dry run: pins the fork on v0.14.10, installs per user, cliPath and the BUILD-INFO fields", () => {
    const r = run(FORK, ["--dry-run"]);
    expect(r.status).toBe(0);
    expect(r.plan.dryRun).toBe("true");
    expect(r.plan.upstreamTag).toBe("v0.14.10");
    expect(r.plan.forkCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(r.plan.pinned).toBe("true");
    const prefix = path.join(
      r.home,
      "data",
      "freeclaw",
      "signal-cli",
      `0.14.10-${r.plan.forkCommit.slice(0, 10)}`,
    );
    expect(r.plan.prefix).toBe(prefix);
    expect(r.plan.cliPath).toBe(path.join(prefix, "bin", "signal-cli"));
    expect(r.plan.buildInfo).toBe(path.join(prefix, "BUILD-INFO"));
    expect(r.plan.buildInfoFields.split(" ")).toEqual([
      "name",
      "version",
      "upstreamTag",
      "forkCommit",
      "forkDirty",
      "pinned",
      "sourceDateEpoch",
      "java",
      "builtAt",
      "jar.<file>",
    ]);
    expect(fs.existsSync(path.join(r.home, "data"))).toBe(false);
  });

  it("refuses a short commit; a real build needs --src and the pinned commit", () => {
    expect(run(FORK, ["--dry-run", "--commit", "fe95cd9e"]).status).toBe(2);
    const r = run(FORK, []);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("--src");
    const src = tempHome();
    execFileSync("git", ["init", "-q", src]);
    const r2 = run(FORK, ["--src", src], { GIT_DISCOVERY_ACROSS_FILESYSTEM: "1" });
    expect(r2.status).toBe(1);
    expect(r2.stderr).toMatch(/does not have commit/);
  });
});
