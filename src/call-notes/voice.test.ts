import { setTimeout as delay } from "node:timers/promises";
import { it, expect, vi } from "vitest";
import { createVoiceSession, modeCommand, type VoiceOps, type VoiceQuestion } from "./voice.js";
function fixture(settleMs = 0, warmup?: Promise<Buffer>) {
  const frame = vi.fn(),
    stop = vi.fn(),
    log = vi.fn(),
    fail = vi.fn();
  const speaker = vi.fn((): string | undefined => "alice");
  const transcribe = vi.fn(async (pcm: Buffer) => pcm.toString());
  const addressed = vi.fn(async (q: VoiceQuestion) => q.text !== "side talk");
  const answer = vi.fn<VoiceOps["answer"]>(async (_, say) => say("Answer."));
  const synthesize = vi.fn<VoiceOps["synthesize"]>(async () => Buffer.alloc(1920, 1));
  if (warmup) {
    synthesize.mockReturnValueOnce(warmup);
  }
  const session = createVoiceSession(
    { speaker, frame, stop, settleMs },
    {
      name: "Sam",
      log,
      fail,
      allowed: async (id) => id === "alice",
      transcribe,
      addressed,
      answer,
      synthesize,
    },
  );
  const say = async (text: string) => {
    session.interrupt();
    session.turn(Buffer.from(text), 10, 20);
    await delay(35);
  };
  return {
    session,
    say,
    speaker,
    frame,
    stop,
    log,
    fail,
    transcribe,
    addressed,
    answer,
    synthesize,
  };
}
it("standalone commands only", () => {
  expect(modeCommand("Hey Test Claw, interactive mode!", "TestClaw")).toBe("on");
  expect(modeCommand("TestClaw interactive mode off", "Test Claw")).toBe("off");
  expect(modeCommand("say Test Claw interactive mode on", "TestClaw")).toBeUndefined();
  for (const line of [
    "interactive mode on",
    "Hey, Sam, interactive mode!",
    "Sam interactive mode on.",
  ]) {
    expect(modeCommand(line, "Sam")).toBe("on");
  }
  for (const line of ["interactive mode off", "hey Sam stop interactive"]) {
    expect(modeCommand(line, "Sam")).toBe("off");
  }
  for (const line of [
    "say interactive mode on",
    "hey Jane interactive mode",
    "interactive mode on then sing",
  ]) {
    expect(modeCommand(line, "Sam")).toBeUndefined();
  }
});
it("ambiguous, denied, echo, side talk and off stay silent; history stays local", async () => {
  const t = fixture();
  const other = fixture();
  t.speaker.mockReturnValueOnce(undefined).mockReturnValueOnce("mallory");
  await t.say("interactive mode on");
  await t.say("interactive mode on");
  expect(t.log).toHaveBeenCalledWith("voice why=attribution-ambiguous");
  expect(t.transcribe).not.toHaveBeenCalled();
  await t.say("question");
  expect(t.addressed).not.toHaveBeenCalled();
  expect(t.frame).not.toHaveBeenCalled();
  await t.say("interactive mode on");
  expect(t.frame).toHaveBeenCalledTimes(1);
  await t.say("I am listening");
  expect(t.addressed).not.toHaveBeenCalled();
  await t.say("side talk");
  expect(t.answer).not.toHaveBeenCalled();
  await t.say("question");
  await t.say("next question");
  expect(t.answer.mock.calls[1]?.[0]).toMatchObject({
    speaker: "alice",
    history: ["alice: question", "assistant: Answer."],
  });
  await other.say("question");
  expect(other.addressed).not.toHaveBeenCalled();
  await t.say("interactive mode off");
  await t.say("question");
  expect(t.answer).toHaveBeenCalledTimes(2);
  expect(t.fail).not.toHaveBeenCalled();
  t.session.close();
  other.session.close();
});
it("barge-in flushes playback immediately and invalidates late clauses", async () => {
  const t = fixture();
  await t.say("interactive mode on");
  t.synthesize.mockResolvedValue(Buffer.alloc(192000, 1));
  let finish: () => void = () => {};
  t.answer.mockImplementation(async (q, say) => {
    say("First.");
    await new Promise<void>((r) => {
      finish = r;
    });
    say("Late.");
  });
  await t.say("tell me a story");
  expect(t.frame.mock.calls.length).toBeGreaterThan(1);
  const count = t.frame.mock.calls.length;
  t.session.interrupt();
  expect(t.stop).toHaveBeenLastCalledWith(2);
  expect(t.answer.mock.calls[0]?.[0].signal.aborted).toBe(true);
  finish();
  await delay(70);
  expect(t.frame).toHaveBeenCalledTimes(count);
  expect(t.synthesize).toHaveBeenCalledTimes(2);
  t.session.close();
});
it("honors authorized OFF even when the agent just spoke the command", async () => {
  const t = fixture();
  t.answer.mockImplementation(async (_, say) => say("Say interactive mode off to stop."));
  await t.say("interactive mode on");
  await t.say("How do I stop?");
  await t.say("interactive mode off");
  await t.say("Sam are you there?");
  expect(t.addressed).toHaveBeenCalledTimes(1);
  expect(t.answer).toHaveBeenCalledTimes(1);
  t.session.close();
});
it("preserves covered OFF across a later speech start during group settle", async () => {
  const t = fixture(1100);
  await t.say("interactive mode on");
  await vi.waitFor(() => expect(t.frame).toHaveBeenCalled(), { timeout: 2000 });
  t.speaker.mockReturnValueOnce("alice").mockReturnValueOnce("denied");
  await t.say("interactive mode off");
  await t.say("other speech");
  await t.say("Sam are you there?");
  await vi.waitFor(() => expect(t.transcribe).toHaveBeenCalledTimes(3), { timeout: 2000 });
  expect(t.transcribe.mock.calls[1]?.[0].toString()).toBe("interactive mode off");
  expect(t.addressed).not.toHaveBeenCalled();
  expect(t.answer).not.toHaveBeenCalled();
  t.session.close();
});

it("discards a classifier YES that arrives after barge-in and off", async () => {
  const t = fixture();
  await t.say("interactive mode on");
  const verdict = Promise.withResolvers<boolean>();
  t.addressed.mockReturnValueOnce(verdict.promise);
  await t.say("Sam what is two plus three?");
  await t.say("interactive mode off");
  expect(t.addressed.mock.calls[0]?.[0].signal.aborted).toBe(true);
  verdict.resolve(true);
  await vi.waitFor(() => expect(t.log).toHaveBeenCalledWith("voice why=classification-cancelled"));
  expect(t.answer).not.toHaveBeenCalled();
  expect(t.frame).toHaveBeenCalledTimes(1);
  expect(t.fail).not.toHaveBeenCalled();
  t.session.close();
});

it("shares startup synthesis, cancels stale acknowledgement but keeps direct mode active", async () => {
  const warm = Promise.withResolvers<Buffer>();
  const t = fixture(0, warm.promise);
  await vi.waitFor(() => expect(t.synthesize).toHaveBeenCalledTimes(1));
  expect(t.frame).not.toHaveBeenCalled();
  await t.say("interactive mode on");
  expect(t.frame).not.toHaveBeenCalled();
  await t.say("What is two plus three?");
  expect(t.answer).toHaveBeenCalledTimes(1);
  warm.resolve(Buffer.alloc(1920, 2));
  await vi.waitFor(() => expect(t.log).toHaveBeenCalledWith("voice why=playback-cancelled"));
  expect(t.frame).toHaveBeenCalledTimes(1);
  await t.say("interactive mode off");
  await t.say("interactive mode on");
  expect(t.frame).toHaveBeenLastCalledWith(4, Buffer.alloc(1920, 2));
  expect(t.synthesize).toHaveBeenCalledTimes(2);
  t.session.close();
});

it("honors off during warmup and aborts outstanding preparation on hangup", async () => {
  const warm = Promise.withResolvers<Buffer>();
  const t = fixture(0, warm.promise);
  await t.say("interactive mode on");
  await t.say("interactive mode off");
  warm.resolve(Buffer.alloc(1920));
  await t.say("what is two plus three?");
  expect(t.frame).not.toHaveBeenCalled();
  expect(t.addressed).not.toHaveBeenCalled();
  t.session.close();
  const pending = Promise.withResolvers<Buffer>();
  const other = fixture(0, pending.promise);
  await other.say("interactive mode on");
  other.session.close();
  expect(other.synthesize.mock.calls[0][1].aborted).toBe(true);
  pending.reject(new Error("aborted"));
  await delay(0);
  expect(other.frame).not.toHaveBeenCalled();
  expect(other.fail).not.toHaveBeenCalled();
});

it("recovers on the next utterance after STT, classifier or agent failure without replay", async () => {
  const t = fixture();
  await t.say("interactive mode on");
  t.transcribe.mockRejectedValueOnce(new Error("stt"));
  await t.say("missed");
  t.addressed.mockRejectedValueOnce(new Error("timeout"));
  await t.say("ignored");
  t.answer.mockRejectedValueOnce(new Error("agent"));
  await t.say("failed");
  await t.say("second question");
  expect(t.answer).toHaveBeenCalledTimes(2);
  expect(t.frame).toHaveBeenCalledTimes(2);
  expect(t.fail).not.toHaveBeenCalled();
  await t.say("interactive mode off");
  await t.say("question");
  expect(t.answer).toHaveBeenCalledTimes(2);
  t.session.close();
});
