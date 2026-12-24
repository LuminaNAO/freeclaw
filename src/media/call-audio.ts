const TAPS = 64; // input samples on each side
const GAIN = 2; // speech engines sit about 6 dB below a person on a call
const CEILING = 0.84 * 32768; // room for the codec's overshoot
const BLOCK = 480; // 10 ms at 48 kHz
const SLEW = 1.06; // the limiter moves at most 0.5 dB per block

// Kaiser-windowed sinc, for the points halfway between two input samples.
const bessel = (x: number) => {
  let sum = 1;
  for (let k = 1, term = 1; k < 30; k++) {
    term *= (x / 2 / k) ** 2;
    sum += term;
  }
  return sum;
};
const kernel = Float64Array.from({ length: TAPS }, (_, i) => {
  const t = i + 0.5;
  const window = bessel(7 * Math.sqrt(1 - (t / TAPS) ** 2)) / bessel(7);
  return ((i % 2 ? -1 : 1) / (Math.PI * t)) * window;
});

/** Engine speech (24 kHz mono s16le) as a call plays it: 48 kHz, band-limited, at a person's level. */
export function callAudio(pcm: Buffer): Buffer {
  const count = pcm.length / 2;
  const input = new Float64Array(count + 2 * TAPS);
  for (let i = 0; i < count; i++) {
    input[i + TAPS] = pcm.readInt16LE(i * 2) * GAIN;
  }
  const samples = new Float64Array(count * 2);
  for (let i = 0; i < count; i++) {
    const at = i + TAPS;
    let between = 0;
    for (let k = 0; k < TAPS; k++) {
      between += kernel[k] * (input[at - k] + input[at + 1 + k]);
    }
    samples[i * 2] = input[at];
    samples[i * 2 + 1] = between;
  }

  // Limiter: one gain per block edge, low enough for the blocks on both sides, joined by straight lines.
  const gains = new Float64Array(Math.ceil(samples.length / BLOCK) + 1).fill(1);
  for (let i = 0; i < samples.length; i++) {
    const block = Math.floor(i / BLOCK);
    const gain = CEILING / Math.abs(samples[i]);
    gains[block] = Math.min(gains[block], gain);
    gains[block + 1] = Math.min(gains[block + 1], gain);
  }
  for (let i = 1; i < gains.length; i++) {
    gains[i] = Math.min(gains[i], gains[i - 1] * SLEW);
  }
  for (let i = gains.length - 2; i >= 0; i--) {
    gains[i] = Math.min(gains[i], gains[i + 1] * SLEW);
  }
  const output = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    const block = Math.floor(i / BLOCK);
    const gain = gains[block] + ((gains[block + 1] - gains[block]) * (i % BLOCK)) / BLOCK;
    output.writeInt16LE(Math.round(samples[i] * gain), i * 2);
  }
  return output;
}
