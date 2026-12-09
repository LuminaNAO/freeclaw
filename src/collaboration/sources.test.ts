import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COLLABORATION_SETTLE_MS, createCollaborationManager } from "./manager.js";
import {
  CollaborationSourceError,
  normalizeDeskName,
  resolveFileSource,
  snapshotDesk,
  snapshotFile,
} from "./sources.js";
import { compactTextDiff } from "./text-diff.js";

/**
 * collaboration-mode §1 sources. The desk source runs `agentdesk snapshot --json` (agentdesk ARCH 11.1);
 * here a fake `agentdesk` on PATH prints the snapshot from a state file and logs its argv.
 */

let dir: string;
let binDir: string;
let stateFile: string;
let argvLog: string;
let prevPath: string | undefined;

function writeDeskState(state: Record<string, unknown>) {
  fs.writeFileSync(stateFile, JSON.stringify(state));
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "collab-src-"));
  binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir);
  stateFile = path.join(dir, "desk.json");
  argvLog = path.join(dir, "argv.log");
  const script = `#!/bin/sh
printf '%s\\n' "$*" >> "${argvLog}"
if [ "$1" != "snapshot" ]; then echo "unknown command" >&2; exit 2; fi
shot=""
prev=""
for a in "$@"; do
  if [ "$prev" = "--screenshot" ]; then shot="$a"; fi
  if [ "$prev" = "--name" ] && [ "$a" = "missing" ]; then echo "no desk named missing" >&2; exit 1; fi
  prev="$a"
done
if [ -n "$shot" ]; then printf 'PNG' > "$shot"; fi
cat "${stateFile}"
`;
  fs.writeFileSync(path.join(binDir, "agentdesk"), script, { mode: 0o755 });
  prevPath = process.env.PATH;
  process.env.PATH = `${binDir}${path.delimiter}${prevPath ?? ""}`;
  writeDeskState({
    name: "main",
    url: "https://sheet.test/1",
    title: "Budget",
    text: "A1: rent\nB1: 900",
    textHash: "t1",
    screenHash: "s1",
    at: "2026-12-07T12:00:00Z",
  });
});

afterEach(() => {
  process.env.PATH = prevPath;
  vi.useRealTimers();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("desk source (fake agentdesk snapshot)", () => {
  it("runs `agentdesk snapshot --name <desk> --json` and reads the ARCH 11.1 fields", async () => {
    const snap = await snapshotDesk({ desk: "main" });
    expect(snap).toMatchObject({
      url: "https://sheet.test/1",
      title: "Budget",
      text: "A1: rent\nB1: 900",
      textHash: "t1",
      screenHash: "s1",
    });
    expect(fs.readFileSync(argvLog, "utf8").trim()).toBe("snapshot --name main --json");
    await snapshotDesk({});
    expect(fs.readFileSync(argvLog, "utf8").trim().split("\n")[1]).toBe("snapshot --json");
  });

  it("the fingerprint changes with text or screen, not with the time stamp", async () => {
    const a = await snapshotDesk({});
    writeDeskState({ ...JSON.parse(fs.readFileSync(stateFile, "utf8")), at: "later" });
    expect((await snapshotDesk({})).fingerprint).toBe(a.fingerprint);
    writeDeskState({ ...JSON.parse(fs.readFileSync(stateFile, "utf8")), screenHash: "s2" });
    expect((await snapshotDesk({})).fingerprint).not.toBe(a.fingerprint);
  });

  it("a desk with no browser (text null) works on the screen hash", async () => {
    writeDeskState({
      name: "main",
      url: null,
      title: null,
      text: null,
      textHash: null,
      screenHash: "s9",
    });
    const snap = await snapshotDesk({});
    expect(snap.text).toBeNull();
    expect(snap.screenHash).toBe("s9");
  });

  it("errors are reported, not thrown raw", async () => {
    await expect(snapshotDesk({ desk: "missing" })).rejects.toThrow(
      /agentdesk snapshot failed: no desk named missing/,
    );
    fs.writeFileSync(stateFile, "not json");
    await expect(snapshotDesk({})).rejects.toThrow(/did not print JSON/);
    process.env.PATH = path.join(dir, "empty");
    await expect(snapshotDesk({})).rejects.toThrow(/agentdesk is not installed/);
  });

  it("desk names are checked before they reach argv", () => {
    expect(normalizeDeskName("main")).toBe("main");
    expect(normalizeDeskName(" ")).toBeUndefined();
    for (const bad of ["--json", "a b", "../x", "x;y"]) {
      expect(() => normalizeDeskName(bad)).toThrow(CollaborationSourceError);
    }
  });

  it("end to end: the manager wakes on a desk change seen through the fake agentdesk", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval", "Date"],
    });
    const wakes: string[] = [];
    const manager = createCollaborationManager({
      runAgent: async (w) => {
        wakes.push(w.text);
      },
      subscribeAgentEvents: () => () => {},
    });
    try {
      await manager.on({
        sessionKey: "agent:main:signal:group:g1",
        source: { kind: "desk", desk: "main" },
        intervalSec: 2,
      });
      writeDeskState({
        name: "main",
        url: "https://sheet.test/1",
        title: "Budget",
        text: "A1: rent\nB1: 900\nA2: food\nB2: 300",
        textHash: "t2",
        screenHash: "s2",
      });
      await vi.advanceTimersByTimeAsync(2000);
      await manager.idle("agent:main:signal:group:g1");
      await vi.advanceTimersByTimeAsync(COLLABORATION_SETTLE_MS);
      await manager.idle("agent:main:signal:group:g1");
      expect(wakes).toHaveLength(1);
      expect(wakes[0]).toContain('[collaboration] desk "main" changed:');
      expect(wakes[0]).toContain("(page: Budget — https://sheet.test/1)");
      expect(wakes[0]).toContain("+ A2: food");
    } finally {
      manager.stopAll();
    }
  });
});

describe("file source", () => {
  it("resolves relative and absolute paths inside the workspace only", async () => {
    const ws = path.join(dir, "ws");
    fs.mkdirSync(path.join(ws, "docs"), { recursive: true });
    expect((await resolveFileSource("docs/a.md", ws)).relativePath).toBe("docs/a.md");
    expect((await resolveFileSource(path.join(ws, "docs/a.md"), ws)).relativePath).toBe(
      "docs/a.md",
    );
    await expect(resolveFileSource("../x.md", ws)).rejects.toThrow(/inside your workspace/);
    await expect(resolveFileSource("/etc/hostname", ws)).rejects.toThrow(/inside your workspace/);
    await expect(resolveFileSource(".", ws)).rejects.toThrow(/inside your workspace/);
    await expect(resolveFileSource("a.md", undefined)).rejects.toThrow(/no workspace/);
  });

  it("stat + sha256: unchanged stat is not re-read; content changes change the fingerprint", async () => {
    const ws = path.join(dir, "ws");
    fs.mkdirSync(ws);
    fs.writeFileSync(path.join(ws, "a.md"), "one");
    const src = await resolveFileSource("a.md", ws);
    const first = await snapshotFile(src);
    expect(first.snapshot.text).toBe("one");
    expect(await snapshotFile(src, first)).toBe(first);
    fs.writeFileSync(path.join(ws, "a.md"), "two!");
    const second = await snapshotFile(src, first);
    expect(second.snapshot.fingerprint).not.toBe(first.snapshot.fingerprint);
    fs.writeFileSync(path.join(ws, "bin.dat"), Buffer.from([1, 0, 2]));
    const bin = await snapshotFile(await resolveFileSource("bin.dat", ws));
    expect(bin.snapshot).toMatchObject({ binary: true, text: null });
  });
});

describe("compact text diff", () => {
  it("shows changed lines with their line number, nothing for equal text", () => {
    expect(compactTextDiff("a\nb\nc", "a\nb\nc")).toBe("");
    expect(compactTextDiff("a\nb\nc", "a\nB\nc")).toBe("@@ line 2\n- b\n+ B");
    expect(compactTextDiff("a\nc", "a\nb\nc")).toBe("@@ line 2\n+ b");
    expect(compactTextDiff(null, "x")).toBe("@@ line 1\n+ x");
  });
});
