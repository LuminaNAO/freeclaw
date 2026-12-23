import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildCallRecorderArgs,
  createCallRecorder,
  ensurePrivateDir,
  isSafeAudioDeviceName,
} from "./recorder.js";

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "callrec-"));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function writeScript(name: string, body: string): string {
  const p = path.join(root, name);
  fs.writeFileSync(p, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
  return p;
}

describe("call recorder argv", () => {
  it("records only the output device monitor, dated by the clock, 48 kHz mono s16le WAV", () => {
    const args = buildCallRecorderArgs("signal_output_7").join(" ");
    expect(args).toContain("-f pulse -sample_rate 48000 -channels 1");
    expect(args).toContain("-i signal_output_7.monitor");
    expect(args).toContain("-c:a pcm_s16le -bitexact -f wav pipe:1");
    // A stall of the audio server stays in the file as silence.
    expect(args.indexOf("-use_wallclock_as_timestamps 1")).toBeLessThan(args.indexOf("-i "));
    expect(args).toContain("-af aresample=async=1");
  });

  it("refuses device names that could smuggle options or paths", () => {
    for (const bad of ["", "-x", "a b", "a;b", "a/b", "$(x)", "x".repeat(201)]) {
      expect(isSafeAudioDeviceName(bad)).toBe(false);
      expect(() => buildCallRecorderArgs(bad)).toThrow(/unexpected audio device name/);
    }
  });
});

describe("ensurePrivateDir", () => {
  it("creates 0700 and tightens an existing looser dir", () => {
    const dir = path.join(root, "a", "b");
    ensurePrivateDir(dir);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    fs.chmodSync(dir, 0o755);
    ensurePrivateDir(dir);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
  });

  it("refuses a symlink", () => {
    const target = path.join(root, "real");
    fs.mkdirSync(target);
    const link = path.join(root, "link");
    fs.symlinkSync(target, link);
    expect(() => ensurePrivateDir(link)).toThrow(/not a real directory/);
  });
});

describe("recorder process", () => {
  it("writes stdout to a new 0600 file and stops on SIGTERM", async () => {
    const log = path.join(root, "argv.json");
    const bin = writeScript(
      "fake-recorder",
      `require("fs").writeFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)));
process.stdout.write("RIFFdata");
setInterval(() => process.stdout.write("x"), 20);
process.on("SIGTERM", () => process.exit(0));`,
    );
    const filePath = path.join(root, "calls", "1", "call.wav");
    const recorder = await createCallRecorder(bin)({ outputDeviceName: "out_1", filePath });
    expect(recorder.isRunning()).toBe(true);
    expect(fs.statSync(filePath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(filePath)).mode & 0o777).toBe(0o700);
    const exit = await recorder.stop();
    expect(exit.code).toBe(0);
    expect(recorder.isRunning()).toBe(false);
    expect(fs.readFileSync(filePath, "utf8").startsWith("RIFFdata")).toBe(true);
    expect(JSON.parse(fs.readFileSync(log, "utf8"))).toContain("out_1.monitor");
    // Stopping twice is harmless.
    await expect(recorder.stop()).resolves.toEqual(exit);
  });

  it("kills a recorder that ignores SIGTERM", async () => {
    const bin = writeScript(
      "stubborn",
      `process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);`,
    );
    const filePath = path.join(root, "c", "call.wav");
    const recorder = await createCallRecorder(bin)({ outputDeviceName: "out", filePath });
    const exit = await recorder.stop();
    expect(exit.signal).toBe("SIGKILL");
  }, 10_000);

  it("never writes through an existing file or symlink", async () => {
    const bin = writeScript("fake", `setInterval(() => {}, 1000);`);
    const dir = path.join(root, "d");
    ensurePrivateDir(dir);
    const victim = path.join(root, "victim");
    fs.writeFileSync(victim, "keep");
    fs.symlinkSync(victim, path.join(dir, "call.wav"));
    await expect(
      createCallRecorder(bin)({ outputDeviceName: "out", filePath: path.join(dir, "call.wav") }),
    ).rejects.toThrow(/EEXIST/);
    expect(fs.readFileSync(victim, "utf8")).toBe("keep");
  });

  it("a recorder that exits at once is a start failure", async () => {
    const bin = writeScript("dies", `process.stderr.write("No such entity\\n"); process.exit(1);`);
    await expect(
      createCallRecorder(bin)({
        outputDeviceName: "out",
        filePath: path.join(root, "e", "call.wav"),
      }),
    ).rejects.toThrow(/recorder exited at start \(code 1: No such entity\)/);
  });

  it("a missing recorder command is a start failure", async () => {
    await expect(
      createCallRecorder(path.join(root, "nope"))({
        outputDeviceName: "out",
        filePath: path.join(root, "f", "call.wav"),
      }),
    ).rejects.toThrow(/recorder exited at start/);
  });
});
