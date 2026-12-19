import { it, expect } from "vitest";
import { warmSpeech } from "./voice-warm.js";
it("isolates cancelled frames, reuses the child and stops on close", async () => {
  const w = warmSpeech(
    "python3",
    "-c",
    [
      `import sys,json,struct,time
for line in sys.stdin:
 time.sleep(.04)
 sys.stdout.buffer.write(struct.pack('<IH',2,int(json.loads(line))))
 sys.stdout.buffer.flush()`,
    ],
    3000,
  );
  const first = new AbortController();
  const next = new AbortController();
  try {
    const a = w.synthesize("1", first.signal);
    await new Promise((r) => setTimeout(r, 10));
    first.abort();
    const b = w.synthesize("2", next.signal);
    await expect(a).rejects.toThrow();
    expect((await b).readUInt16LE()).toBe(2);
    expect((await w.synthesize("3", next.signal)).readUInt16LE()).toBe(3);
  } finally {
    w.close();
  }
  await expect(w.synthesize("4", next.signal)).rejects.toThrow();
});
