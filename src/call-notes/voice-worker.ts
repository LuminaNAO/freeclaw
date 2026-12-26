import { spawn, type ChildProcess } from "node:child_process";
import { isSafeAudioDeviceName } from "./recorder.js";
import { createVoiceSession, type VoiceOps, type VoicePort } from "./voice.js";

const FRAME = 1024; // 32 ms, what the worker reads
const GONE_FRAMES = 172; // 5.5 s of silence end a segment and its turn, whatever the speaker's pause

type Peek = { start: number; first: number; last: number; pcm: string };
/** One speaker's audio. Frames are dated when captured, not when a result arrives. */
type Stream = {
  speaker?: string;
  rest: Buffer;
  at: number;
  frames: number;
  /** When each frame ended. */
  stamps: Map<number, number>;
  hearing: Promise<void>;
  gone?: boolean;
};

/** Listens to every speaker of a call in one worker process, each on their own stream. */
export function startVoiceWorker(params: {
  python: string;
  worker: string;
  /** A direct call has one stream: the tunnel's output device. */
  monitor?: { outputDevice: string; speaker: string; command?: string };
  ready?: (listening: () => void) => void;
  ops: VoiceOps;
  port: VoicePort;
}) {
  const { monitor } = params;
  if (monitor && !isSafeAudioDeviceName(monitor.outputDevice)) {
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
  // An early check only serves to cut a reply: it ends with the last one.
  let check: { id: number; abort: AbortController } | undefined;
  const waiting = new Map<number, Peek>();
  const session = createVoiceSession(params.port, {
    ...params.ops,
    fail,
    silent: () => {
      waiting.clear();
      check?.abort.abort();
    },
  });
  const startup = setTimeout(() => fail("Pipecat startup timeout"), 30000);
  function close() {
    if (stopped) {
      return session.drain();
    }
    stopped = true;
    clearTimeout(startup);
    listening.abort();
    check?.abort.abort();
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
  const streams = new Map<number, Stream>();
  /** `at` is when the first sample was heard. Speech while the models load waits in the worker's input. */
  function hear(id: number, speaker: string | undefined, at: number, pcm: Buffer) {
    if (stopped) {
      return;
    }
    let stream = streams.get(id);
    if (!stream) {
      stream = {
        rest: Buffer.alloc(0),
        at,
        frames: 0,
        stamps: new Map(),
        hearing: Promise.resolve(),
      };
      streams.set(id, stream);
    }
    stream.speaker = speaker ?? stream.speaker;
    if (pcm.length + worker.stdin.writableLength > 1000000 * streams.size) {
      fail("audio overflow");
      return;
    }
    const start = at - stream.rest.length / 32;
    const audio = Buffer.concat([stream.rest, pcm]);
    const whole = audio.length - (audio.length % FRAME);
    const pause = session.pause(id, stream.speaker);
    for (let end = FRAME; end <= whole; end += FRAME) {
      stream.stamps.set(++stream.frames, start + end / 32);
      stream.stamps.delete(stream.frames - 1800);
      const record = Buffer.alloc(6 + FRAME);
      record.writeUInt32LE(id);
      record.writeUInt16LE(Math.ceil(pause / 32), 4);
      audio.copy(record, 6, end - FRAME, end);
      worker.stdin.write(record);
    }
    stream.rest = audio.subarray(whole);
    stream.at = at + pcm.length / 32;
  }
  /** The speaker left: finish what they were saying. */
  function gone(id: number) {
    const stream = streams.get(id);
    if (stream) {
      stream.gone = true;
      waiting.delete(id);
      if (check?.id === id) {
        check.abort.abort();
      }
      hear(id, undefined, stream.at, Buffer.alloc(GONE_FRAMES * FRAME));
    }
  }
  /** A second monitor subscription is a tee: no pipe, disk or child shared with notes. */
  function listen({ outputDevice, speaker, command }: NonNullable<typeof monitor>) {
    const child = spawn(
      command ?? "parec",
      [
        `--device=${outputDevice}.monitor`,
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
    child.stdout.on("data", (chunk: Buffer) =>
      hear(0, speaker, Date.now() - chunk.length / 32, chunk),
    );
  }
  function span({ stamps }: Stream, first: number, last: number) {
    const from = stamps.get(first + 1),
      to = stamps.get(last);
    return from === undefined || to === undefined ? undefined : { from: from - 32, to };
  }
  // While the agent talks, unfinished speech is recognised too, so that it can be cut at once.
  // One at a time for the whole call: the newest of each speaker, the speakers in turn.
  async function peek() {
    if (check) {
      return;
    }
    while (waiting.size && !stopped) {
      const [[id, { start, first, last, pcm }]] = waiting;
      waiting.delete(id);
      const stream = streams.get(id)!;
      const begin = span(stream, start, last);
      if (!begin || !span(stream, first, last) || !session.replying()) {
        continue;
      }
      const abort = new AbortController();
      check = { id, abort };
      try {
        const audio = Buffer.from(pcm, "base64");
        const text = (await params.ops.transcribe(audio, abort.signal)).trim();
        if (text && !stopped) {
          await session.peek({ stream: id, speaker: stream.speaker, text, ...begin });
        }
      } catch {
        // The finished segment is still recognised in full.
      }
    }
    check = undefined;
  }
  let buffer = "";
  worker.stdout.setEncoding("utf8");
  worker.stdout.on("data", (text: string) => {
    buffer += text;
    if (buffer.length > 1000000 * Math.max(1, streams.size)) {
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
          if (params.ready) {
            params.ready(() => clearTimeout(startup));
          } else {
            clearTimeout(startup);
          }
          continue;
        }
        const id: number = msg.stream;
        const stream = streams.get(id);
        if (!ready || !stream) {
          throw new Error("not ready");
        }
        if (msg.type === "end") {
          stream.hearing = stream.hearing.then(() => session.endTurn(id));
          continue;
        }
        if (msg.type === "peek" && typeof msg.pcm === "string") {
          if (!stream.gone) {
            waiting.set(id, msg);
            void peek();
          }
          continue;
        }
        const said = span(stream, msg.first, msg.last);
        if (msg.type !== "segment" || !said || typeof msg.pcm !== "string") {
          throw new Error("invalid segment");
        }
        const audio = Buffer.from(msg.pcm, "base64");
        // Recognise in parallel, deliver each speaker's segments in spoken order.
        const recognised = params.ops.transcribe(audio, listening.signal).catch(() => {
          params.ops.log("voice why=transcription-failed");
          if (!stopped) {
            params.ops.onError?.("Recognition unavailable");
          }
        });
        stream.hearing = stream.hearing.then(async () => {
          const text = (await recognised)?.trim();
          if (text && !stopped) {
            session.heard({ stream: id, speaker: stream.speaker, text, ...said });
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
  if (monitor) {
    listen(monitor);
  }
  return { close, hear, gone, activate: session.activate, off: session.off };
}

// One offline Silero instance for the reconciliation pass, not one Python
// startup per gap. Requests are sequential and never share recurrent state.
export function recoveryDetector(python: string, worker: string, sampleRate: number) {
  const child = spawn(python, ["-I", worker, "--recover", String(sampleRate)], {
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
