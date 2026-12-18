import fs from "node:fs";

/**
 * Minimal PCM WAV reader/cutter for speaker turns (§6.3): the recorder writes a streaming WAV
 * whose size fields may be placeholders, so the data chunk is taken to run to the end of the
 * file. Segments are written as complete WAV files (mode 0600, never through an existing file).
 */
export type WavInfo = {
  dataOffset: number;
  dataBytes: number;
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
};

const HEADER_PROBE_BYTES = 4096;

export function readWavInfo(filePath: string): WavInfo {
  const fd = fs.openSync(filePath, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const head = Buffer.alloc(Math.min(HEADER_PROBE_BYTES, size));
    fs.readSync(fd, head, 0, head.length, 0);
    if (head.length < 12 || head.toString("ascii", 0, 4) !== "RIFF") {
      throw new Error("not a WAV file");
    }
    if (head.toString("ascii", 8, 12) !== "WAVE") {
      throw new Error("not a WAV file");
    }
    let pos = 12;
    let fmt: Omit<WavInfo, "dataOffset" | "dataBytes"> | undefined;
    while (pos + 8 <= head.length) {
      const id = head.toString("ascii", pos, pos + 4);
      const chunkSize = head.readUInt32LE(pos + 4);
      if (id === "fmt " && pos + 24 <= head.length) {
        fmt = {
          channels: head.readUInt16LE(pos + 10),
          sampleRate: head.readUInt32LE(pos + 12),
          bitsPerSample: head.readUInt16LE(pos + 22),
        };
      } else if (id === "data") {
        if (!fmt) {
          throw new Error("WAV data before format");
        }
        const dataOffset = pos + 8;
        const available = Math.max(0, size - dataOffset);
        const declared = chunkSize === 0 || chunkSize >= 0x7fff_0000 ? available : chunkSize;
        return { ...fmt, dataOffset, dataBytes: Math.min(declared, available) };
      }
      pos += 8 + chunkSize + (chunkSize % 2);
    }
    throw new Error("WAV has no data chunk");
  } finally {
    fs.closeSync(fd);
  }
}

export function wavDurationMs(info: WavInfo): number {
  const bytesPerSecond = info.sampleRate * info.channels * (info.bitsPerSample / 8);
  return bytesPerSecond > 0 ? (info.dataBytes / bytesPerSecond) * 1000 : 0;
}

export function wavHeader(info: WavInfo, dataBytes: number): Buffer {
  const header = Buffer.alloc(44);
  const blockAlign = info.channels * (info.bitsPerSample / 8);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write("WAVEfmt ", 8, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(info.channels, 22);
  header.writeUInt32LE(info.sampleRate, 24);
  header.writeUInt32LE(info.sampleRate * blockAlign, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(info.bitsPerSample, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(dataBytes, 40);
  return header;
}

/** Copy [startMs, endMs) of `src` to a new WAV at `dest` (0600, exclusive create). */
export function writeWavSegment(
  src: string,
  info: WavInfo,
  dest: string,
  startMs: number,
  endMs: number,
): void {
  const blockAlign = info.channels * (info.bitsPerSample / 8);
  const toByte = (ms: number) => {
    const frames = Math.floor((Math.max(0, ms) / 1000) * info.sampleRate);
    return Math.min(info.dataBytes, frames * blockAlign);
  };
  const from = toByte(startMs);
  const to = Math.max(from, toByte(endMs));
  const length = to - from;
  const out = fs.openSync(
    dest,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
    0o600,
  );
  const input = fs.openSync(src, "r");
  try {
    fs.writeSync(out, wavHeader(info, length));
    const chunk = Buffer.alloc(Math.min(length, 1 << 20) || 1);
    let done = 0;
    while (done < length) {
      const want = Math.min(chunk.length, length - done);
      const got = fs.readSync(input, chunk, 0, want, info.dataOffset + from + done);
      if (got <= 0) {
        break;
      }
      fs.writeSync(out, chunk, 0, got);
      done += got;
    }
  } finally {
    fs.closeSync(input);
    fs.closeSync(out);
  }
}

/**
 * Loudness of the recording in `windowMs` windows over [fromMs, toMs): the RMS of each window,
 * 16-bit PCM only (other formats give []). Used to find a pause near a turn boundary.
 */
export function readWavRms(
  src: string,
  info: WavInfo,
  fromMs: number,
  toMs: number,
  windowMs: number,
): Array<{ atMs: number; rms: number }> {
  if (info.bitsPerSample !== 16 || info.channels < 1 || windowMs <= 0) {
    return [];
  }
  const blockAlign = info.channels * 2;
  const frameOf = (ms: number) => Math.floor((Math.max(0, ms) / 1000) * info.sampleRate);
  const totalFrames = Math.floor(info.dataBytes / blockAlign);
  const first = Math.min(totalFrames, frameOf(fromMs));
  const last = Math.min(totalFrames, frameOf(toMs));
  if (last <= first) {
    return [];
  }
  const buf = Buffer.alloc((last - first) * blockAlign);
  const fd = fs.openSync(src, "r");
  try {
    fs.readSync(fd, buf, 0, buf.length, info.dataOffset + first * blockAlign);
  } finally {
    fs.closeSync(fd);
  }
  const perWindow = Math.max(1, frameOf(windowMs));
  const out: Array<{ atMs: number; rms: number }> = [];
  for (let start = 0; start + perWindow <= last - first; start += perWindow) {
    let sum = 0;
    for (let f = start; f < start + perWindow; f += 1) {
      const v = buf.readInt16LE(f * blockAlign);
      sum += v * v;
    }
    out.push({
      atMs: ((first + start + perWindow / 2) / info.sampleRate) * 1000,
      rms: Math.sqrt(sum / perWindow),
    });
  }
  return out;
}
