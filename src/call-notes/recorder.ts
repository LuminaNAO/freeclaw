import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { wavHeader } from "./wav.js";

/**
 * signal-call-notes §3 "Recording": `ffmpeg` records the call tunnel's output-device monitor (the
 * remote person's voice) to a WAV file. Fixed argv, no shell, runs as the gateway's user. The
 * tunnel's input device is never touched.
 *
 * Positions in the file are the times of the call: live lines are matched to
 * them. An audio server that stalls delivers nothing for that time, so packets are dated by the
 * clock and the hole is written as silence. Plain `parec` closes the hole, and everything after
 * it moves earlier in the file for the rest of the call.
 */
export const CALL_RECORDER_COMMAND = "ffmpeg";
export const CALL_AUDIO_RATE = 48_000;

const DEVICE_NAME_RE = /^[A-Za-z0-9_.:-]{1,200}$/;
const STOP_GRACE_MS = 3_000;

export type CallRecorderExit = { code: number | null; signal: NodeJS.Signals | null };

/**
 * §6.7: the core's audio-in stage. The core only starts it on the source's output device and
 * stops it; it never sees how audio is captured. Today it is ffmpeg writing one WAV that is
 * transcribed after the call. A later stage may also deliver short chunks while the call runs
 * (streaming speech-to-text) behind this same start/stop contract, without touching any source.
 * It only ever reads the output device; nothing here writes to an input device.
 */
export type CallRecorder = {
  /** Resolves once the recorder process has exited (SIGTERM, then SIGKILL after a grace). */
  stop: () => Promise<CallRecorderExit>;
  /** Resolves when the recorder exits for any reason (including on its own). */
  exited: Promise<CallRecorderExit>;
  isRunning: () => boolean;
};

export type StartCallRecorder = (params: {
  /** The tunnel's output device (sink); the recorder reads its `.monitor` source. */
  outputDeviceName: string;
  filePath: string;
  log?: (message: string) => void;
}) => Promise<CallRecorder>;

export function isSafeAudioDeviceName(name: string): boolean {
  return DEVICE_NAME_RE.test(name) && !name.startsWith("-");
}

export function buildCallRecorderArgs(outputDeviceName: string): string[] {
  if (!isSafeAudioDeviceName(outputDeviceName)) {
    throw new Error("unexpected audio device name from the call tunnel");
  }
  return [
    "-nostdin",
    "-loglevel",
    "error",
    "-use_wallclock_as_timestamps",
    "1",
    "-f",
    "pulse",
    "-sample_rate",
    String(CALL_AUDIO_RATE),
    "-channels",
    "1",
    "-fragment_size",
    "1920", // 20 ms
    "-i",
    `${outputDeviceName}.monitor`,
    "-af",
    "aresample=async=1",
    "-c:a",
    "pcm_s16le",
    "-bitexact",
    "-f",
    "wav",
    "pipe:1",
  ];
}

/** Create `<dir>` as 0700 (fixing the mode if it already exists) and refuse symlinks. */
export function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`call notes directory ${dir} is not a real directory`);
  }
  if ((st.mode & 0o777) !== 0o700) {
    fs.chmodSync(dir, 0o700);
  }
}

/**
 * The real recorder: `ffmpeg` writing WAV to a 0600 file opened exclusively by the gateway.
 * `command` is a test seam (a fake recorder with the same argv); production uses `ffmpeg`.
 */
export function createCallRecorder(command: string = CALL_RECORDER_COMMAND): StartCallRecorder {
  return async (params) => await startRecorderProcess(command, params);
}

export const startCallRecorder: StartCallRecorder = createCallRecorder();

async function startRecorderProcess(
  command: string,
  { outputDeviceName, filePath, log }: Parameters<StartCallRecorder>[0],
): Promise<CallRecorder> {
  const args = buildCallRecorderArgs(outputDeviceName);
  ensurePrivateDir(path.dirname(filePath));
  // O_EXCL + O_NOFOLLOW: never write through a planted file or symlink.
  const fd = fs.openSync(
    filePath,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
    0o600,
  );
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(command, args, { stdio: ["ignore", fd, "pipe"] });
  } finally {
    fs.closeSync(fd);
  }
  let running = true;
  let stderrTail = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderrTail = `${stderrTail}${chunk.toString("utf8")}`.slice(-500);
  });
  const exited = new Promise<CallRecorderExit>((resolve) => {
    child.once("error", (err) => {
      running = false;
      log?.(`signal call notes: recorder failed to start: ${String(err)}`);
      resolve({ code: null, signal: null });
    });
    child.once("exit", (code, signal) => {
      running = false;
      if (code !== 0 && signal !== "SIGTERM" && stderrTail.trim()) {
        log?.(`signal call notes: recorder stderr: ${stderrTail.trim()}`);
      }
      resolve({ code, signal });
    });
  });
  // A recorder that dies at once (no such device, no audio server) is a start failure.
  const early = await Promise.race([
    exited.then((exit) => exit),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 150)),
  ]);
  if (early) {
    throw new Error(
      `recorder exited at start (code ${String(early.code)}${stderrTail.trim() ? `: ${stderrTail.trim()}` : ""})`,
    );
  }
  return {
    exited,
    isRunning: () => running,
    stop: async () => {
      if (running) {
        child.kill("SIGTERM");
        const timer = setTimeout(() => {
          if (running) {
            child.kill("SIGKILL");
          }
        }, STOP_GRACE_MS);
        const exit = await exited;
        clearTimeout(timer);
        return exit;
      }
      return await exited;
    },
  };
}

/** Records one speaker's 16 kHz stream. Positions in the file are times of the call. */
export function recordStream(filePath: string, startedAt: number) {
  ensurePrivateDir(path.dirname(filePath));
  const fd = fs.openSync(
    filePath,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
    0o600,
  );
  const format = {
    dataOffset: 44,
    dataBytes: 0,
    sampleRate: 16_000,
    channels: 1,
    bitsPerSample: 16,
  };
  fs.writeSync(fd, wavHeader(format, 0x7fff_0000)); // read to the end of the file
  return {
    write: (at: number, pcm: Buffer) => {
      const position = 44 + Math.max(0, Math.round((at - startedAt) * 16)) * 2;
      fs.writeSync(fd, pcm, 0, pcm.length, position);
    },
    close: () => fs.closeSync(fd),
  };
}
