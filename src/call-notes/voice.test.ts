import { setTimeout as delay } from "node:timers/promises";
import { it, expect, vi } from "vitest";
import { createVoiceSession, modeCommand, type VoiceOps, type VoiceQuestion } from "./voice.js";
function fixture() {
  const frame = vi.fn(),
    stop = vi.fn(),
    log = vi.fn(),
    fail = vi.fn();
  const speaker = vi.fn((): string | undefined => "alice");
  const transcribe = vi.fn(async (pcm: Buffer) => pcm.toString());
  const addressed = vi.fn(async (q: VoiceQuestion) => q.text !== "side talk");
  const answer = vi.fn<VoiceOps["answer"]>(async (_, say) => say("Answer."));
  const synthesize = vi.fn(async () => Buffer.alloc(1920, 1));
  const session = createVoiceSession(
    { speaker, frame, stop, settleMs: 0 },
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
