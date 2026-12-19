import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it, expect, vi } from "vitest";
import { voiceNotes } from "./voice-notes.js";
import { createVoiceSession } from "./voice.js";
import { wavHeader } from "./wav.js";
it.each([true, false])(
  "reconciles only uncovered audio including the final turn (direct=%s)",
  async (direct) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "notes-"));
    try {
      const file = path.join(dir, "audio.wav");
      const data = Buffer.concat([1, 2, 3].map((n) => Buffer.alloc(32000, n)));
      fs.writeFileSync(
        file,
        Buffer.concat([
          wavHeader(
            {
              sampleRate: 16000,
              channels: 1,
              bitsPerSample: 16,
              dataBytes: data.length,
              dataOffset: 44,
            },
            data.length,
          ),
          data,
        ]),
      );
      const notes = voiceNotes(5000, () => "Peer");
      notes.human(6000, 7000, "peer", "middle");
      const prefix = vi.fn(async () => "partial");
      notes.played(6100, Buffer.alloc(1920), "Agent ready", prefix);
      notes.played(6600, Buffer.alloc(1920), undefined, prefix);
      const result = await notes.finish(file, [], direct, async (segment) => {
        const pcm = fs.readFileSync(segment).subarray(44);
        expect(pcm).toHaveLength(32000);
        return pcm[0] === 1 ? { text: undefined, outcome: "failed" } : { text: `turn ${pcm[0]}` };
      });
      expect(result.partial).toBe(true);
      expect(result.turns.map((t) => [t.startMs, t.text])).toEqual([
        [0, "[transcript gap]"],
        [1000, "middle"],
        [1100, "Agent ready"],
        [1600, "partial [interrupted]"],
        [2000, "turn 3"],
      ]);
      expect(prefix).toHaveBeenCalledTimes(1);
      expect(fs.readdirSync(dir)).toEqual(["audio.wav"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);
it("captures emitted frames only and drains pending human ASR after close", async () => {
  const played = vi.fn(),
    human = vi.fn(),
    frame = vi.fn(),
    answer = vi.fn();
  const session = createVoiceSession(
    { frame, stop: vi.fn(), settleMs: 0, speaker: () => "peer" },
    {
      name: "TestClaw",
      allowed: async () => true,
      log: vi.fn(),
      fail: vi.fn(),
      transcribe: async (pcm) => pcm.toString(),
      synthesize: async () => Buffer.alloc(96000, 1),
      human,
      played,
      answer,
    },
  );
  session.turn(Buffer.from("interactive mode on"), 1, 2);
  await vi.waitFor(() => expect(frame).toHaveBeenCalled());
  session.interrupt();
  session.turn(Buffer.from("last"), 3, 4);
  session.close();
  await session.drain();
  expect(played).toHaveBeenCalledTimes(1);
  expect(played.mock.calls[0][1].length).toBe(frame.mock.calls.length * 1920);
  expect(played.mock.calls[0][2]).toBeUndefined();
  expect(human).toHaveBeenLastCalledWith(3, 4, "peer", "last");
  expect(answer).not.toHaveBeenCalled();
});
