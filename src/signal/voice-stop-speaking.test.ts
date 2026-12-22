import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { createVoiceSession, voiceBrief, type VoiceOps } from "../call-notes/voice.js";
import { directVoice } from "./voice-direct.js";
import { groupVoice } from "./voice-group.js";

type Kind = "direct" | "group";
function harness(kind: Kind) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "voice-stop-"));
  const command = path.join(root, "pacat");
  fs.writeFileSync(command, "#!/bin/sh\nexec cat >/dev/null\n", { mode: 0o700 });
  const log = vi.fn(),
    fail = vi.fn(),
    send = vi.fn((_msg: Record<string, unknown>) => true);
  const group =
    kind === "group"
      ? groupVoice({
          members: new Set(["remote"]),
          self: "self",
          rpc: async () => {},
          send,
          error: fail,
        })
      : undefined;
  group?.observe({ type: "participants", participants: [{ aci: "remote", demuxId: 1 }] }, 10);
  group?.observe({ type: "voiceReady" }, 20);
  const port = group?.port ?? directVoice("signal_input_1", "remote", fail, command);
  const frame = vi.spyOn(port, "frame"),
    stop = vi.spyOn(port, "stop");
  const answer = vi.fn<VoiceOps["answer"]>(async (_q, say) => say("Short."));
  const synthesize = vi.fn<VoiceOps["synthesize"]>(async (text) =>
    Buffer.alloc(text.startsWith("Long") ? 1920 * 300 : 1920, 1),
  );
  const session = createVoiceSession(port, {
    name: "Sam",
    conversationKind: kind,
    allowed: async (id) => id === "remote",
    transcribe: async (pcm) => pcm.toString().replace(/~+$/, ""),
    answer,
    synthesize,
    log,
    fail,
  });
  let at = 4000;
  const say = async (text: string) => {
    const from = at,
      to = from + 960;
    at += 4000;
    const edge = { type: "speaking", aci: "remote", demuxId: 1 };
    group?.observe({ ...edge, state: "start", agoMs: 0 }, from);
    group?.observe({ ...edge, state: "stop", agoMs: 0 }, to);
    session.turn(Buffer.from(text.padEnd(960 * 32, "~")), from, to);
    await session.drain();
    await delay(150);
  };
  const logged = (line: string) => log.mock.calls.filter(([m]) => m === `voice why=${line}`).length;
  return {
    say,
    answer,
    synthesize,
    frame,
    stop,
    fail,
    logged,
    async begin() {
      await say("interactive mode on");
      await vi.waitFor(() => expect(logged("ready")).toBe(1), { timeout: 3000 });
    },
    end() {
      session.close();
      group?.close();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

const kinds: Kind[] = ["direct", "group"];

it.each(kinds)(
  "%s: stop speaking cuts current speech, not work or later replies",
  async (kind) => {
    const t = harness(kind);
    try {
      await t.begin();
      let finish!: () => void;
      const work = new Promise<void>((r) => (finish = r));
      let completed = false;
      t.answer.mockImplementationOnce(async (_q, say) => {
        say("Long story.");
        await work;
        say("Long stale tail.");
        completed = true;
      });
      await t.say("Sam tell me a story");
      expect(t.frame.mock.calls.length).toBeGreaterThan(3);
      const stops = t.stop.mock.calls.length;
      await t.say("Stop speaking.");
      expect(t.stop.mock.calls.length).toBe(stops + 1);
      const cut = t.frame.mock.calls.length;
      await delay(200);
      expect(t.frame.mock.calls.length).toBe(cut);
      expect(t.answer.mock.calls[0][0].signal.aborted).toBe(false);
      expect(t.answer.mock.calls[0][0].activation.aborted).toBe(false);
      finish();
      await vi.waitFor(() => expect(completed).toBe(true));
      await delay(100);
      expect(t.frame.mock.calls.length).toBe(cut);
      expect(t.synthesize.mock.calls.map(([s]) => s)).not.toContain("Long stale tail.");
      await t.say("Sam what is two plus three");
      await vi.waitFor(() => expect(t.frame.mock.calls.length).toBeGreaterThan(cut));
      expect(t.answer).toHaveBeenCalledTimes(2);
      expect(t.fail).not.toHaveBeenCalled();
    } finally {
      t.end();
    }
  },
  20000,
);

it.each(
  kinds.flatMap((kind) =>
    ["interrupt", "Interrupt.", "please interrupt"].map((line) => [kind, line] as const),
  ),
)(
  "%s: old keyword %j does not cut playback",
  async (kind, line) => {
    const t = harness(kind);
    try {
      await t.begin();
      t.answer.mockImplementationOnce(async (_q, say) => say("Long story."));
      await t.say("Sam tell me a story");
      const stops = t.stop.mock.calls.length;
      await t.say(line);
      const count = t.frame.mock.calls.length;
      await delay(200);
      expect(t.stop.mock.calls.length).toBe(stops);
      expect(t.frame.mock.calls.length).toBeGreaterThan(count);
      expect(t.logged("interrupt")).toBe(0);
    } finally {
      t.end();
    }
  },
  20000,
);

it.each(
  kinds.flatMap((kind) =>
    [
      '"Stop speaking"',
      "stop speaking?",
      "how do I say stop speaking",
      "nonstop speaking",
      "he should stop speaking to her",
    ].map((line) => [kind, line] as const),
  ),
)(
  "%s: %j is discussion and does not cut playback",
  async (kind, line) => {
    const t = harness(kind);
    try {
      await t.begin();
      t.answer.mockImplementationOnce(async (_q, say) => say("Long story."));
      await t.say("Sam tell me a story");
      const stops = t.stop.mock.calls.length;
      await t.say(line);
      expect(t.stop.mock.calls.length).toBe(stops);
    } finally {
      t.end();
    }
  },
  20000,
);

it.each(kinds)(
  "%s: just listen and stop listening stay distinct from the cut",
  async (kind) => {
    const t = harness(kind);
    try {
      await t.begin();
      await t.say("stop speaking");
      await t.say("Sam first");
      expect(t.answer).toHaveBeenCalledTimes(1);
      await t.say("just listen");
      await t.say("Sam second");
      expect(t.answer).toHaveBeenCalledTimes(1);
      await t.say("stop speaking");
      await t.say("Sam third");
      expect(t.answer).toHaveBeenCalledTimes(1);
      await t.say("stop listening");
      await t.say("Sam fourth");
      expect(t.answer).toHaveBeenCalledTimes(2);
      expect(t.answer.mock.calls[1][0].text).toBe("Sam fourth");
    } finally {
      t.end();
    }
  },
  30000,
);

it("briefs the new phrase and not the old one", () => {
  expect(voiceBrief("Sam")).toMatch(/say stop speaking:/i);
  expect(voiceBrief("Sam")).not.toMatch(/\binterrupt\b/i);
});
