import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { createVoiceSession } from "../call-notes/voice.js";
import { groupVoice } from "./voice-group.js";

it.each([0, 1])("sole remote on/question/off: 32ms uncovered tail with byte %i", async (byte) => {
  const send = vi.fn((_msg: Record<string, unknown>) => true),
    log = vi.fn(),
    fail = vi.fn();
  const group = groupVoice({
    members: new Set(["remote"]),
    self: "self",
    rpc: async () => {},
    send,
    error: fail,
  });
  group.observe({ type: "participants", participants: [{ aci: "remote", demuxId: 1 }] }, 10);
  group.observe({ type: "voiceReady" }, 20);
  const answer = vi.fn(async (_q: unknown, say: (text: string) => void) => say("Five."));
  const transcribe = vi.fn(
    async (pcm: Buffer) =>
      ["", "interactive mode on", "Sam what is two plus three?", "interactive mode off"][pcm[0]],
  );
  const session = createVoiceSession(group.port, {
    name: "Sam",
    allowed: async (id) => id === "remote",
    log,
    fail,
    transcribe,
    answer,
    addressed: async () => true,
    synthesize: async () => Buffer.alloc(1920, 1),
  });
  try {
    for (const n of [1, 2, 3]) {
      const from = n * 4000,
        to = from + 960;
      const edge = { type: "speaking", aci: "remote", demuxId: 1 };
      group.observe({ ...edge, state: "start", agoMs: 100 }, from + 100);
      session.interrupt();
      const pcm = Buffer.alloc(960 * 32, n);
      if (n === 2) {
        pcm.fill(0, 928 * 32);
        pcm[pcm.length - 1] = byte;
      }
      session.turn(pcm, from, to);
      await delay(600);
      group.observe({ ...edge, state: "stop", agoMs: n === 2 ? 632 : 600 }, to + 600);
      expect(transcribe).toHaveBeenCalledTimes(n === 1 ? 0 : n === 2 ? 1 : 2 - byte);
      if (n === 2) {
        expect(group.port.speaker(from, to)).toBeUndefined();
      }
      await delay(600);
    }
    expect(log).toHaveBeenCalledWith("voice why=mode-on");
    expect(log).toHaveBeenCalledWith("voice why=mode-off");
    expect(log).toHaveBeenCalledWith(
      byte ? "voice why=coverage-uncovered-end-nonzero" : "voice why=coverage-zero-padding-trimmed",
    );
    if (byte) {
      expect(log).toHaveBeenCalledWith("voice why=attribution-ambiguous");
    } else {
      expect(transcribe.mock.calls[1][0]).toHaveLength(928 * 32);
    }
    expect(answer).toHaveBeenCalledTimes(1 - byte);
    expect(send.mock.calls.filter(([msg]) => msg.type === "voiceAudio")).toHaveLength(2 - byte);
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/remote|Sam|three/);
    expect(fail).not.toHaveBeenCalled();
  } finally {
    session.close();
    group.close();
  }
});
