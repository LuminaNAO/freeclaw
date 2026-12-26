import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { startVoiceWorker } from "../call-notes/voice-worker.js";
import { transcribeAudioFile } from "../media-understanding/transcribe-audio.js";
import { runExec } from "../process/exec.js";
import { voiceOps } from "./voice-ops.js";

vi.mock("../call-notes/voice.js", async (original) => ({
  ...(await original<typeof import("../call-notes/voice.js")>()),
  // An agent that is always speaking, so that every early check is wanted.
  createVoiceSession: () => ({
    heard: () => {},
    peek: async () => {},
    replying: () => true,
    pause: () => 1500,
    endTurn: () => {},
    close: () => {},
    drain: async () => {},
  }),
}));

/** A real command that hangs and has a child of its own, like a recogniser behind a wrapper. */
const SLOW = `#!/usr/bin/env node
if (process.argv[2] !== "child") {
  require("node:fs").appendFileSync(__filename + ".log", "run\\n");
  require("node:child_process").spawn(process.execPath, [__filename, "child"], { stdio: "inherit" });
}
setInterval(() => {}, 1000);`;

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "slow-stt-"));
  const script = (name: string, body: string) => {
    const file = path.join(root, name);
    fs.writeFileSync(file, body, { mode: 0o700 });
    return file;
  };
  const slow = script("slow-stt", SLOW);
  const running = () =>
    execFileSync("ps", ["-eo", "args"], { encoding: "utf8" })
      .split("\n")
      .filter((line) => line.includes(slow)).length;
  const runs = () => fs.readFileSync(`${slow}.log`, "utf8").trim().split("\n").length;
  return { root, script, slow, running, runs };
}

it("ends a command and its children on abort, and starts none once aborted", async () => {
  const f = fixture();
  try {
    const abort = new AbortController();
    const run = runExec(f.slow, [], { signal: abort.signal });
    const failed = expect(run).rejects.toThrow("aborted");
    await vi.waitFor(() => expect(f.running()).toBe(2), { timeout: 5000 });
    abort.abort();
    await failed;
    await vi.waitFor(() => expect(f.running()).toBe(0));
    await expect(runExec(f.slow, [], { signal: abort.signal })).rejects.toThrow();
    expect(f.runs()).toBe(1);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

it("ends a command and its children on timeout and when this process exits", async () => {
  const f = fixture();
  try {
    const { signal } = new AbortController();
    await expect(runExec(f.slow, [], { signal, timeoutMs: 1000 })).rejects.toThrow("timed out");
    await vi.waitFor(() => expect(f.running()).toBe(0));
    const exec = path.resolve("src/process/exec.ts");
    const program = `import(${JSON.stringify(exec)}).then(({ runExec }) => {
      runExec(${JSON.stringify(f.slow)}, [], { signal: new AbortController().signal }).catch(() => {});
      setTimeout(() => process.exit(0), 1500);
    });`;
    execFileSync(process.execPath, ["--import", "tsx", "-e", program]);
    expect(f.runs()).toBe(2);
    await vi.waitFor(() => expect(f.running()).toBe(0));
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
}, 20000);

it("runs one early check at a time and none after the worker stops", async () => {
  const f = fixture();
  try {
    const captureCommand = f.script(
      "capture",
      "#!/usr/bin/env node\nsetInterval(() => process.stdout.write(Buffer.alloc(640)), 20);",
    );
    // Asks for an early check every 50 ms while the first one hangs.
    const python = f.script(
      "python",
      `#!/usr/bin/env node
let n = 0, on = false;
const say = (m) => console.log(JSON.stringify(m));
process.stdin.on("data", (b) => {
  n += b.length;
  if (on || n < 8192) return;
  on = true;
  say({ type: "ready" });
  setInterval(() => say({ type: "peek", stream: 0, start: 1, first: 2, last: 3, pcm: Buffer.alloc(32768).toString("base64") }), 50);
});`,
    );
    const ops = voiceOps({
      cfg: { messages: { tts: { kokoro: { enabled: true, scriptPath: "/unused" } } } },
      accountId: "test",
      settings: {},
      conversation: { kind: "direct", peer: { id: "peer" } },
      root: f.root,
      members: () => [],
      access: async () => ({ allowed: true }),
      label: () => "Caller",
      log: () => {},
      fail: () => {},
      transcribe: (filePath, signal) =>
        transcribeAudioFile({
          filePath,
          signal,
          mime: "audio/wav",
          localPathRoots: [f.root],
          // The second model must not start when the first one is aborted.
          cfg: {
            tools: {
              media: {
                audio: {
                  models: [1, 2].map(() => ({
                    type: "cli" as const,
                    command: f.slow,
                    args: ["{{MediaPath}}"],
                  })),
                },
              },
            },
          },
        }),
    });
    const listener = startVoiceWorker({
      python,
      worker: "unused",
      monitor: { outputDevice: "signal_output_1", speaker: "peer", command: captureCommand },
      port: { frame: () => {}, stop: () => {} },
      ops,
    });
    await vi.waitFor(() => expect(f.running()).toBe(2), { timeout: 5000 });
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect([f.running(), f.runs()]).toEqual([2, 1]);
    await listener.close();
    await vi.waitFor(() => expect(f.running()).toBe(0));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect([f.running(), f.runs()]).toEqual([0, 1]);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
}, 20000);
