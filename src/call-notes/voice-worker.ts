import { spawn, type ChildProcess } from "node:child_process";
import { isSafeAudioDeviceName } from "./recorder.js";
import { createVoiceSession, type VoiceOps, type VoicePort } from "./voice.js";

/** A second monitor subscription is a tee: no pipe, disk or child shared with notes.
 * Timestamp the PCM at capture, not when the VAD or STT result arrives. */
export function startVoiceWorker(params: {
  python: string;
  worker: string;
  outputDevice: string;
  ops: VoiceOps;
  port: VoicePort;
  captureCommand?: string;
}) {
  if (!isSafeAudioDeviceName(params.outputDevice)) {
    throw new Error("invalid monitor");
  }
  let stopped = false,
    ready = false;
  let capture: ChildProcess | undefined;
  const worker = spawn(params.python, ["-I", params.worker], {
    stdio: ["pipe", "pipe", "ignore"],
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      HF_HUB_OFFLINE: "1",
    },
  });
  const session = createVoiceSession(params.port, { ...params.ops, fail });
  const startup = setTimeout(() => fail("Pipecat startup timeout"), 30000);
  function close() {
    if (stopped) {
      return session.drain();
    }
    stopped = true;
    clearTimeout(startup);
    listening.abort();
    session.close();
    capture?.kill("SIGKILL");
    worker.kill("SIGKILL");
    return session.drain();
  }
  function fail(reason: string) {
    if (!stopped) {
      void close();
      params.ops.fail(reason);
    }
  }
  const listening = new AbortController();
  let hearing = Promise.resolve();
  const stamps = new Map<number, number>();
  let bytes = 0;
  // Capture at once: speech while the models load waits in the worker's input.
  function listen() {
    const child = spawn(
      params.captureCommand ?? "parec",
      [
        `--device=${params.outputDevice}.monitor`,
        "--raw",
        "--rate=16000",
        "--channels=1",
        "--format=s16le",
        "--latency-msec=20",
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    capture = child;
    child.once("error", () => fail("monitor unavailable"));
    child.once("exit", () => fail("monitor stopped"));
    child.stdout.on("data", (chunk: Buffer) => {
      if (stopped) {
        return;
      }
      if (chunk.length + worker.stdin.writableLength > 1000000) {
        fail("monitor overflow");
        return;
      }
      const at = Date.now();
      const end = bytes + chunk.length;
      for (let i = Math.floor(bytes / 1024) + 1; i <= Math.floor(end / 1024); i++) {
        stamps.set(i, at - (end - i * 1024) / 32);
        stamps.delete(i - 1800);
      }
      bytes = end;
      worker.stdin.write(chunk);
    });
  }
  // While the agent talks, unfinished speech is recognised too, so that it can be cut at once.
  // One at a time, always the newest.
  type Peek = { start: number; first: number; last: number; pcm: string };
  let peeking = false,
    newest: Peek | undefined;
  async function peek() {
    if (peeking) {
      return;
    }
    peeking = true;
    while (newest && !stopped) {
      const { start, first, last, pcm } = newest;
      newest = undefined;
      const begin = stamps.get(start + 1),
        from = stamps.get(first + 1),
        to = stamps.get(last);
      if (begin === undefined || from === undefined || to === undefined || !session.replying()) {
        continue;
      }
      try {
        const audio = Buffer.from(pcm, "base64");
        const text = (await params.ops.transcribe(audio, listening.signal)).trim();
        if (text && !stopped) {
          const who = params.port.attribute(from - 32, to);
          await session.peek({ text, from: begin - 32, to, ...who });
        }
      } catch {
        // The finished segment is still recognised in full.
      }
    }
    peeking = false;
  }
  let buffer = "";
  worker.stdout.setEncoding("utf8");
  worker.stdout.on("data", (text: string) => {
    buffer += text;
    if (buffer.length > 1000000) {
      fail("Pipecat overflow");
      return;
    }
    while (!stopped && buffer.includes("\n")) {
      const n = buffer.indexOf("\n");
      try {
        const msg = JSON.parse(buffer.slice(0, n));
        buffer = buffer.slice(n + 1);
        if (!ready && msg.type === "ready") {
          ready = true;
          clearTimeout(startup);
          continue;
        }
        if (!ready) {
          throw new Error("not ready");
        }
        if (msg.type === "end") {
          hearing = hearing.then(() => session.endTurn());
          continue;
        }
        if (msg.type === "peek" && typeof msg.pcm === "string") {
          newest = msg;
          void peek();
          continue;
        }
        const from = stamps.get(msg.first + 1),
          to = stamps.get(msg.last);
        if (
          msg.type !== "segment" ||
          from === undefined ||
          to === undefined ||
          typeof msg.pcm !== "string"
        ) {
          throw new Error("invalid segment");
        }
        const audio = Buffer.from(msg.pcm, "base64");
        // Recognise in parallel, deliver in spoken order.
        const recognised = params.ops
          .transcribe(audio, listening.signal)
          .catch(() => params.ops.log("voice why=transcription-failed"));
        hearing = hearing.then(async () => {
          const text = (await recognised)?.trim();
          if (text && !stopped) {
            const who = params.port.attribute(from - 32, to);
            params.port.named?.(from - 32, to, who.speaker);
            session.heard({ text, from: from - 32, to, ...who });
          }
        });
      } catch {
        fail("Pipecat protocol");
      }
    }
  });
  worker.stdin.on("error", () => fail("Pipecat input"));
  worker.once("error", () => fail("Pipecat executable"));
  worker.once("exit", () => fail("Pipecat exited; check pinned dependency"));
  listen();
  return close;
}

// One offline Silero instance for the reconciliation pass, not one Python
// startup per gap. Requests are sequential and never share recurrent state.
export function recoveryDetector(python: string, worker: string) {
  const child = spawn(python, ["-I", worker, "--recover"], {
    stdio: ["pipe", "pipe", "ignore"],
    env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, HF_HUB_OFFLINE: "1" },
  });
  let pending: ((speech: boolean | undefined) => void) | undefined;
  let closed = false;
  const close = () => {
    if (closed) {
      return;
    }
    closed = true;
    child.kill("SIGKILL");
    pending?.(undefined);
  };
  child.once("error", close);
  child.once("exit", close);
  child.stdin.on("error", close);
  child.stdout.on("error", close);
  let line = "";
  child.stdout.on("data", (data: Buffer) => {
    line += data.toString();
    if (line === "1\n" || line === "0\n") {
      pending?.(line === "1\n");
      line = "";
    } else if (line.length > 1) {
      close();
    }
  });
  function detect(pcm: Buffer) {
    if (closed || pending || !pcm.length || pcm.length > 5760000) {
      throw new Error("speech detection unavailable");
    }
    return new Promise<boolean>((resolve, reject) => {
      const timer = setTimeout(close, 30000);
      pending = (speech) => {
        clearTimeout(timer);
        pending = undefined;
        if (speech === undefined) {
          reject(new Error("speech detection failed"));
        } else {
          resolve(speech);
        }
      };
      const size = Buffer.alloc(4);
      size.writeUInt32LE(pcm.length);
      child.stdin.write(size);
      child.stdin.write(pcm);
    });
  }
  return { detect, close };
}
