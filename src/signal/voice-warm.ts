import { spawn } from "node:child_process";
import path from "node:path";

export function warmSpeech(python: string, script: string, args: string[], timeoutMs: number) {
  const child = spawn(python, ["-I", "-u", script, ...args], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      HF_HUB_CACHE:
        process.env.HF_HUB_CACHE ??
        path.join(path.dirname(path.dirname(path.dirname(python))), "hf/hub"),
      HF_HUB_OFFLINE: "1",
    },
  });
  let dead = false;
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-2000);
  });
  let pending: { resolve: (b: Buffer) => void; reject: (e: Error) => void } | undefined;
  let data: Buffer = Buffer.alloc(0);
  const close = () => {
    if (dead) {
      return;
    }
    dead = true;
    child.kill("SIGKILL");
    pending?.reject(
      Object.assign(new Error("speech worker stopped"), { stderr: stderr.slice(-2000) }),
    );
    pending = undefined;
    data = Buffer.alloc(0);
  };
  child.on("error", close);
  child.on("close", close);
  child.stdin.on("error", close);
  child.stdout.on("error", close);
  child.stdout.on("data", (chunk: Buffer) => {
    if (!pending || data.length + chunk.length > 2880004) {
      return close();
    }
    data = Buffer.concat([data, chunk]);
    if (data.length < 4) {
      return;
    }
    const length = data.readUInt32LE();
    if (!length || length % 2 || length > 2880000 || data.length > length + 4) {
      return close();
    }
    if (data.length === length + 4) {
      const request = pending;
      pending = undefined;
      request.resolve(data.subarray(4));
      data = Buffer.alloc(0);
    }
  });
  let tail = Promise.resolve();
  const synthesize = (text: string, signal: AbortSignal) => {
    const result = tail.then(async () => {
      signal.throwIfAborted();
      if (dead) {
        throw new Error("speech worker unavailable");
      }
      const timer = setTimeout(close, timeoutMs);
      try {
        const pcm = await new Promise<Buffer>((resolve, reject) => {
          pending = { resolve, reject };
          child.stdin.write(JSON.stringify(text) + "\n");
        });
        signal.throwIfAborted();
        return pcm;
      } finally {
        clearTimeout(timer);
      }
    });
    tail = result.then(
      () => {},
      () => {},
    );
    return result;
  };
  return { close, synthesize };
}
