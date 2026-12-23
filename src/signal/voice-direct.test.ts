import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { directVoice } from "./voice-direct.js";

it("plays only to the private direct input and rejects stopped frames", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "voice-"));
  try {
    const file = path.join(root, "output");
    const command = path.join(root, "pacat");
    fs.writeFileSync(
      command,
      `#!/usr/bin/env node\nconst fs=require('node:fs');fs.writeFileSync(${JSON.stringify(file + ".args")},process.argv.join(' '));process.stdin.pipe(fs.createWriteStream(${JSON.stringify(file)}));`,
      { mode: 0o700 },
    );
    const fail = vi.fn();
    expect(() => directVoice("default", "peer", fail)).toThrow();
    const port = directVoice("signal_input_1", "peer", fail, command);
    expect(port.attribute(0, 1)).toEqual({ speaker: "peer", candidates: ["peer"] });
    const frame = Buffer.alloc(1920, 7);
    port.frame(1, frame);
    port.drain?.();
    await vi.waitFor(() => expect(fs.readFileSync(file)).toEqual(frame));
    expect(fs.readFileSync(file + ".args", "utf8")).toContain("--device=signal_input_1");
    port.stop(1);
    expect(() => port.frame(1, frame)).toThrow();
    expect(fail).not.toHaveBeenCalled();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
