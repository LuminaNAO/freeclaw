import { setTimeout as delay } from "node:timers/promises";
import { it, expect, vi } from "vitest";
import { createVoiceSession, modeCommand, type VoiceOps } from "./voice.js";
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (err: Error) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}
function fixture(settleMs = 0, warmup?: Promise<Buffer>) {
  const frame = vi.fn(),
    stop = vi.fn(),
    log = vi.fn(),
    fail = vi.fn();
  const speaker = vi.fn((): string | undefined => "alice");
  const transcribe = vi.fn(async (pcm: Buffer) => pcm.toString());
  const prepare = vi.fn<NonNullable<VoiceOps["prepare"]>>(async () => {});
  const request = vi.fn(),
    played = vi.fn(),
    human = vi.fn();
  const catchUp = vi.fn();
  const answer = vi.fn<VoiceOps["answer"]>(async (_, say) => say("Answer."));
  const synthesize = vi.fn<VoiceOps["synthesize"]>(async () => Buffer.alloc(1920, 1));
  if (warmup) {
    synthesize.mockReturnValueOnce(warmup);
  }
  const hangup = vi.fn();
  const session = createVoiceSession(
    { speaker, frame, stop, settleMs },
    {
      hangup,
      name: "Sam",
      conversationKind: "group",
      request,
      played,
      human,
      log,
      fail,
      allowed: async (id) => id === "alice",
      transcribe,
      prepare,
      catchUp,
      answer,
      synthesize,
    },
  );
  const say = async (text: string) => {
    session.turn(Buffer.from(text), 10, 20);
    await delay(65);
  };
  return {
    session,
    hangup,
    played,
    human,
    request,
    say,
    speaker,
    frame,
    stop,
    log,
    fail,
    transcribe,
    prepare,
    catchUp,
    answer,
    synthesize,
  };
}
it("matches whole control phrases anywhere, excluding discussion", () => {
  expect(modeCommand("Hey Test Claw, interactive mode!", "TestClaw")).toBe("on");
  expect(modeCommand("TestClaw interactive mode off", "Test Claw")).toBe("off");
  expect(modeCommand("say Test Claw interactive mode on", "TestClaw")).toBeUndefined();
  for (const line of [
    "interactive mode on",
    "Hey, Sam, interactive mode!",
    "Sam interactive mode on.",
    "It’s violet. Okay, interactive mode on.",
  ]) {
    expect(modeCommand(line, "Sam")).toBe("on");
  }
  for (const line of ["interactive mode off", "hey Sam stop interactive"]) {
    expect(modeCommand(line, "Sam")).toBe("off");
  }
  for (const line of [
    "The word is violet, okay interactive mode on.",
    "interactive mode on then sing",
  ]) {
    expect(modeCommand(line, "Sam")).toBe("on");
  }
  expect(modeCommand("interactive mode on interactive mode off", "Sam")).toBe("off");
  for (const line of [
    "say interactive mode on",
    "Never say. Interactive mode on.",
    "She said. “Interactive mode on.”",
    "Interactive mode on?",
    "Don’t. Interactive mode off.",
    "The command is. Okay, interactive mode off.",
    "hey Jane interactive mode",
    "noninteractive mode on",
    "interactive mode only",
    "interactive mode offline",
    "interactive modes off",
  ]) {
    expect(modeCommand(line, "Sam")).toBeUndefined();
  }
});
it("queues live turns exactly once while loading and keeps activation local", async () => {
  const t = fixture(),
    load = deferred<void>();
  t.prepare.mockReturnValueOnce(load.promise);
  t.speaker.mockReturnValueOnce(undefined).mockReturnValueOnce("denied");
  await t.say("interactive mode on");
  await t.say("interactive mode on");
  expect(t.transcribe).not.toHaveBeenCalled();
  await t.say("past request");
  await t.say("interactive mode on");
  await t.say("interactive mode on");
  await t.say("first");
  await t.say("second");
  expect(t.answer).not.toHaveBeenCalled();
  expect(t.prepare).toHaveBeenCalledTimes(1);
  load.resolve();
  await vi.waitFor(() => expect(t.answer).toHaveBeenCalledTimes(2));
  const [first, second] = t.answer.mock.calls;
  expect(first[0].text).toBe("first");
  expect(second[0].text).toBe("second");
  expect(t.catchUp.mock.calls[0][1].join()).toContain("past request");
  expect(first[0]).not.toHaveProperty("history");
  expect(second[0]).not.toHaveProperty("history");
  expect(first[0].activation).toBe(second[0].activation);
  await t.say("interactive mode off");
  expect(first[0].activation.aborted).toBe(true);
  await t.say("interactive mode on");
  expect(t.prepare).toHaveBeenCalledTimes(2);
  t.session.close();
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
  await t.say("stop speaking");
  expect(t.stop).toHaveBeenLastCalledWith(0);
  expect(t.answer.mock.calls[0]?.[0].signal.aborted).toBe(false);
  finish();
  await delay(70);
  expect(t.frame).toHaveBeenCalledTimes(count);
  expect(t.synthesize).toHaveBeenCalledTimes(3);
  t.session.close();
});
it("rejects OFF echo when the agent just spoke the command", async () => {
  const t = fixture();
  t.answer.mockImplementation(async (_, say) => say("Say interactive mode off to stop."));
  await t.say("interactive mode on");
  await t.say("How do I stop?");
  await t.say("interactive mode off");
  await t.say("Sam are you there?");
  expect(t.answer).toHaveBeenCalledTimes(2);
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
  expect(t.answer).not.toHaveBeenCalled();
  t.session.close();
});

it("drops late context after off", async () => {
  const t = fixture(),
    load = deferred<void>();
  t.prepare.mockReturnValueOnce(load.promise);
  await t.say("interactive mode on");
  await t.say("live");
  await t.say("interactive mode off");
  load.resolve();
  await delay(50);
  expect(t.frame).toHaveBeenCalledTimes(2);
  expect(t.answer).not.toHaveBeenCalled();
  t.session.close();
});
it("honors off during warmup and aborts outstanding preparation on hangup", async () => {
  const warm = deferred<Buffer>();
  const t = fixture(0, warm.promise);
  await t.say("interactive mode on");
  await t.say("interactive mode off");
  warm.resolve(Buffer.alloc(1920));
  await t.say("what is two plus three?");
  expect(t.frame).toHaveBeenCalledTimes(1);
  t.session.close();
  const pending = deferred<Buffer>();
  const other = fixture(0, pending.promise);
  await other.say("interactive mode on");
  other.session.close();
  expect(other.synthesize.mock.calls[0][1].aborted).toBe(true);
  pending.reject(new Error("aborted"));
  await delay(0);
  expect(other.frame).not.toHaveBeenCalled();
  expect(other.fail).not.toHaveBeenCalled();
});

it("recovers on the next utterance after STT or agent failure without replay", async () => {
  const t = fixture();
  await t.say("interactive mode on");
  t.transcribe.mockRejectedValueOnce(new Error("stt"));
  await t.say("missed");
  t.answer.mockRejectedValueOnce(new Error("agent"));
  await t.say("failed");
  await t.say("second question");
  expect(t.answer).toHaveBeenCalledTimes(2);
  expect(t.frame).toHaveBeenCalledTimes(3);
  expect(t.fail).not.toHaveBeenCalled();
  await t.say("interactive mode off");
  await t.say("question");
  expect(t.answer).toHaveBeenCalledTimes(2);
  t.session.close();
});
it("joins fragments and prepares just one clause ahead during playback", async () => {
  const t = fixture();
  await t.say("interactive mode on");
  t.synthesize.mockResolvedValue(Buffer.alloc(19200, 2));
  t.answer.mockImplementation(async (_, say) => {
    for (const part of [
      "The answer",
      "to that",
      "is five.",
      "That is correct.",
      "Another complete sentence.",
    ]) {
      say(part);
    }
  });
  await t.say("tell me");
  expect(t.synthesize.mock.calls.map(([text]) => text).slice(1)).toEqual([
    "I’m listening",
    "The answer to that is five.",
    "That is correct.",
  ]);
  await vi.waitFor(() => expect(t.log).toHaveBeenCalledWith("voice why=playback-complete"));
  expect(t.log.mock.calls.filter(([m]) => m.includes("playback-gap"))).toHaveLength(2);
  t.session.close();
});
it("announces missing chat without claiming it loaded", async () => {
  const t = fixture();
  t.prepare.mockResolvedValue(false);
  await t.say("interactive mode on");
  expect(t.synthesize.mock.calls[1][0]).toBe("Chat history is unavailable. I’m listening");
  expect(t.log).not.toHaveBeenCalledWith("voice why=context-loaded");
  t.session.close();
});
it("discards late lookahead audio and never starts a third synthesis after barge-in", async () => {
  const t = fixture();
  await t.say("interactive mode on");
  const late = deferred<Buffer>();
  t.synthesize.mockResolvedValueOnce(Buffer.alloc(96000, 1)).mockReturnValueOnce(late.promise);
  t.answer.mockImplementation(async (_, say) =>
    say("Here is a longer answer. This is queued. This must not start."),
  );
  await t.say("tell me more");
  expect(t.synthesize).toHaveBeenCalledTimes(4);
  await t.say("stop speaking");
  const count = t.frame.mock.calls.length;
  late.resolve(Buffer.alloc(1920, 2));
  await delay(60);
  expect(t.frame).toHaveBeenCalledTimes(count);
  expect(t.synthesize).toHaveBeenCalledTimes(4);
  t.session.close();
});

it.each(["Chat history is unavailable.", "I’m here."])(
  "speaks a complete answer verbatim: %s",
  async (answer) => {
    const t = fixture();
    await t.say("interactive mode on");
    t.answer.mockImplementation(async (_, say) => say(answer));
    await t.say("can you confirm?");
    expect(t.synthesize.mock.calls.map(([text]) => text).slice(1)).toEqual([
      "I’m listening",
      answer,
    ]);
    t.session.close();
  },
);
it("waits through fragments and quiet, ignores quoted off, and handles Okay before dispatch", async () => {
  const t = fixture();
  await t.say("interactive mode on");
  await t.say("I was thinking");
  expect(t.answer).not.toHaveBeenCalled();
  await t.say("about lunch");
  expect(t.answer.mock.calls[0][0].text).toBe("I was thinking about lunch");
  await t.say("please stay quiet");
  await t.say("what now?");
  await t.say("resume");
  await t.say('"interactive mode off"');
  expect(t.log).not.toHaveBeenCalledWith("voice why=goodbye-complete");
  await t.say("Okay, interactive mode off");
  await t.say("still there?");
  expect(t.answer).toHaveBeenCalledTimes(1);
  t.session.close();
});
it("quiet during catch-up suppresses readiness until resumed", async () => {
  const t = fixture(),
    load = deferred<void>();
  t.catchUp.mockReturnValueOnce(load.promise);
  await t.say("interactive mode on");
  await t.say("please stay quiet");
  load.resolve();
  await t.say("still quiet");
  expect(t.synthesize).toHaveBeenCalledTimes(1);
  expect(t.answer).not.toHaveBeenCalled();
  await t.say("stop listening");
  await t.say("what now?");
  expect(t.answer).toHaveBeenCalledTimes(1);
  t.session.close();
});
it("keeps loading fragments out of catch-up even when joined before preparation finishes", async () => {
  const t = fixture(),
    load = deferred<void>();
  t.prepare.mockReturnValueOnce(load.promise);
  await t.say("interactive mode on");
  await t.say("blueberries and");
  await t.say("pears");
  load.resolve();
  await vi.waitFor(() => expect(t.answer).toHaveBeenCalledTimes(1));
  expect(t.catchUp.mock.calls[0][1].join()).not.toContain("blueberries");
  expect(t.answer.mock.calls[0][0].text).toBe("blueberries and pears");
  t.session.close();
});
it("never promotes ambient inactive group requests and accepts named speech without a verb list", async () => {
  const t = fixture();
  await t.say("please send the invoices");
  await t.say("Alex, could you write this down?");
  await t.say("Sam, reconcile those invoices tomorrow");
  expect(t.request.mock.calls).toEqual([
    [2, "alice", "Sam, reconcile those invoices tomorrow", expect.any(Number)],
  ]);
  t.session.close();
});
it("keeps named corrections during quiet for review without answering", async () => {
  const t = fixture();
  await t.say("interactive mode on");
  await t.say("please stay quiet");
  await t.say("Sam, cancel the invoice");
  expect(t.request).toHaveBeenCalledWith(
    expect.any(Number),
    "alice",
    "Sam, cancel the invoice",
    expect.any(Number),
  );
  expect(t.answer).not.toHaveBeenCalled();
  t.session.close();
});
const failureLine =
  "I couldn’t prepare the context, so interactive mode is off. You can try again now.";
const logs = (t: { log: { mock: { calls: unknown[][] } } }) =>
  t.log.mock.calls.map(([m]) => String(m));
it("first activation acknowledges, seeds context once, says listening once, then sends speech only", async () => {
  const t = fixture();
  await t.say("earlier remark");
  await t.say("interactive mode on");
  await vi.waitFor(() => expect(t.log).toHaveBeenCalledWith("voice why=ready"));
  expect(t.synthesize.mock.calls.map(([text]) => text)).toEqual([
    "Interactive mode enabled, building context",
    "I’m listening",
  ]);
  expect(t.prepare).toHaveBeenCalledTimes(1);
  expect(t.catchUp).toHaveBeenCalledTimes(1);
  expect(t.catchUp.mock.calls[0][1].join()).toContain("earlier remark");
  const order = logs(t).filter((m) => /why=(mode-on|context-start|context-loaded|ready)$/u.test(m));
  expect(order).toEqual([
    "voice why=mode-on",
    "voice why=context-start",
    "voice why=context-loaded",
    "voice why=ready",
  ]);
  expect(logs(t)).toEqual(
    expect.arrayContaining([
      expect.stringMatching(/^voice why=context-stage stage=prepare ms=\d+$/u),
      expect.stringMatching(/^voice why=context-stage stage=catch-up ms=\d+$/u),
    ]),
  );
  await t.say("first question");
  await t.say("second question");
  await vi.waitFor(() => expect(t.answer).toHaveBeenCalledTimes(2));
  expect(t.answer.mock.calls.map(([q]) => q.text)).toEqual(["first question", "second question"]);
  for (const [q] of t.answer.mock.calls) {
    expect(Object.keys(q).toSorted()).toEqual([
      "action",
      "activation",
      "signal",
      "speaker",
      "text",
    ]);
  }
  expect(t.prepare).toHaveBeenCalledTimes(1);
  expect(t.catchUp).toHaveBeenCalledTimes(1);
  expect(t.synthesize.mock.calls.filter(([text]) => text.includes("listening"))).toHaveLength(1);
  expect(logs(t).filter((m) => m === "voice why=ready")).toHaveLength(1);
  t.session.close();
});
it("prepare failure logs the stage, says so truthfully, stays off and keeps notes running", async () => {
  const t = fixture();
  t.prepare.mockRejectedValueOnce(new Error("summary provider exploded with secret text"));
  await t.say("interactive mode on");
  await vi.waitFor(() => expect(t.log).toHaveBeenCalledWith("voice why=context-failed-told"));
  const failed = logs(t).filter((m) => m.includes("context-failed stage="));
  expect(failed).toHaveLength(1);
  expect(failed[0]).toMatch(/^voice why=context-failed stage=prepare ms=\d+ fault=error$/u);
  expect(logs(t).join("\n")).not.toContain("secret");
  expect(t.synthesize.mock.calls.map(([text]) => text)).toEqual([
    "Interactive mode enabled, building context",
    failureLine,
  ]);
  expect(t.log).not.toHaveBeenCalledWith("voice why=ready");
  expect(t.catchUp).not.toHaveBeenCalled();
  await t.say("Sam, is anyone there?");
  expect(t.answer).not.toHaveBeenCalled();
  expect(t.request).toHaveBeenCalledWith(
    expect.any(Number),
    "alice",
    "Sam, is anyone there?",
    expect.any(Number),
  );
  expect(t.transcribe).toHaveBeenCalledTimes(2);
  expect(t.fail).not.toHaveBeenCalled();
  t.session.close();
});
it("catch-up failure is reported with its stage and never reaches ready", async () => {
  const t = fixture();
  t.catchUp.mockRejectedValueOnce(Object.assign(new Error("slow"), { name: "TimeoutError" }));
  await t.say("interactive mode on");
  await vi.waitFor(() =>
    expect(logs(t)).toContainEqual(
      expect.stringMatching(/^voice why=context-failed stage=catch-up ms=\d+ fault=timeout$/u),
    ),
  );
  await vi.waitFor(() => expect(t.synthesize.mock.calls.at(-1)?.[0]).toBe(failureLine));
  expect(t.log).not.toHaveBeenCalledWith("voice why=ready");
  t.session.close();
});
it("allows an immediate retry after a failed activation", async () => {
  const t = fixture();
  t.prepare.mockRejectedValueOnce(new Error("provider"));
  await t.say("interactive mode on");
  await vi.waitFor(() => expect(t.log).toHaveBeenCalledWith("voice why=context-failed-told"));
  await t.say("interactive mode on");
  await vi.waitFor(() => expect(t.log).toHaveBeenCalledWith("voice why=ready"));
  expect(t.prepare).toHaveBeenCalledTimes(2);
  expect(t.prepare.mock.calls[0][0]).not.toBe(t.prepare.mock.calls[1][0]);
  expect(t.prepare.mock.calls[0][0].aborted).toBe(true);
  expect(t.prepare.mock.calls[1][0].aborted).toBe(false);
  expect(logs(t).filter((m) => m === "voice why=mode-on")).toHaveLength(2);
  await t.say("what now?");
  await vi.waitFor(() => expect(t.answer).toHaveBeenCalledTimes(1));
  expect(t.answer.mock.calls[0][0].text).toBe("what now?");
  t.session.close();
});
it("a failure line that cannot be spoken is logged once and does not block retry", async () => {
  const t = fixture();
  t.prepare.mockRejectedValueOnce(new Error("provider"));
  t.synthesize.mockImplementation(async (text) => {
    if (text === failureLine) {
      throw new Error("tts down");
    }
    return Buffer.alloc(1920, 1);
  });
  await t.say("interactive mode on");
  await vi.waitFor(() => expect(t.log).toHaveBeenCalledWith("voice why=context-failed-untold"));
  expect(t.synthesize.mock.calls.filter(([text]) => text === failureLine)).toHaveLength(1);
  expect(t.fail).not.toHaveBeenCalled();
  await t.say("interactive mode on");
  await vi.waitFor(() => expect(t.log).toHaveBeenCalledWith("voice why=ready"));
  t.session.close();
});
it("missing chat history is not a failure and still reaches ready", async () => {
  const t = fixture();
  t.prepare.mockResolvedValueOnce(false);
  await t.say("interactive mode on");
  await vi.waitFor(() => expect(t.log).toHaveBeenCalledWith("voice why=ready"));
  expect(t.synthesize.mock.calls[1][0]).toBe("Chat history is unavailable. I’m listening");
  expect(t.log).toHaveBeenCalledWith("voice why=context-unavailable");
  expect(logs(t).some((m) => m.includes("context-failed"))).toBe(false);
  expect(t.catchUp).toHaveBeenCalledTimes(1);
  await t.say("hello");
  await vi.waitFor(() => expect(t.answer).toHaveBeenCalledTimes(1));
  t.session.close();
});
it("off during activation cancels cleanly with no late listening line or failure line", async () => {
  const t = fixture(),
    load = deferred<void>();
  t.catchUp.mockReturnValueOnce(load.promise);
  await t.say("interactive mode on");
  expect(t.catchUp).toHaveBeenCalledTimes(1);
  await t.say("interactive mode off");
  expect(t.catchUp.mock.calls[0][0].aborted).toBe(true);
  load.reject(new Error("aborted"));
  await delay(80);
  expect(t.synthesize.mock.calls.map(([text]) => text)).toEqual([
    "Interactive mode enabled, building context",
    "Goodbye",
  ]);
  expect(logs(t).some((m) => /context-failed|why=ready/u.test(m))).toBe(false);
  await t.say("Sam, anything?");
  expect(t.answer).not.toHaveBeenCalled();
  expect(t.request).toHaveBeenCalledWith(
    expect.any(Number),
    "alice",
    "Sam, anything?",
    expect.any(Number),
  );
  t.session.close();
});
it("the spoken failure line cannot re-trigger activation through echo", async () => {
  const t = fixture();
  t.prepare.mockRejectedValueOnce(new Error("provider"));
  await t.say("interactive mode on");
  await vi.waitFor(() => expect(t.log).toHaveBeenCalledWith("voice why=context-failed-told"));
  expect(modeCommand(failureLine, "Sam")).toBeUndefined();
  await t.say(failureLine);
  expect(t.prepare).toHaveBeenCalledTimes(1);
  expect(t.log).toHaveBeenCalledWith("voice why=transcription-filtered");
  t.session.close();
});

it("keeps the combined marker and speaks once after disposal, then continues notes", async () => {
  const t = fixture();
  await t.say("The test word is violet. Okay, interactive mode on.");
  expect(t.catchUp.mock.calls[0][1][0]).toContain("violet");
  const life = t.catchUp.mock.calls[0][0];
  t.synthesize.mockImplementationOnce(async () => Buffer.alloc(1920, life.aborted ? 2 : 1));
  await t.say("All done. Okay, interactive mode off.");
  await t.say("interactive mode off");
  await t.say("Notes continue.");
  t.session.close();
  expect(t.played.mock.calls.slice(2)).toEqual([
    [expect.any(Number), Buffer.alloc(1920, 2), "Goodbye"],
  ]);
  expect(t.human.mock.calls.at(-1)?.[3]).toBe("Notes continue.");
  expect(t.answer).not.toHaveBeenCalled();
});
it("barge-in records only emitted goodbye audio without a complete text", async () => {
  const t = fixture();
  await t.say("interactive mode on");
  t.frame.mockClear();
  t.synthesize.mockResolvedValueOnce(Buffer.alloc(96000, 2));
  await t.say("interactive mode off");
  await t.say("stop speaking");
  await t.say("Next note");
  const partial = t.played.mock.calls.at(-1)!;
  expect(partial[2]).toBeUndefined();
  expect(partial[1].length).toBeGreaterThan(0);
  expect(partial[1].length).toBeLessThan(96000);
  expect(partial[1].length).toBe(t.frame.mock.calls.length * 1920);
  expect(t.human.mock.calls.at(-1)?.[3]).toBe("Next note");
  t.session.close();
});

it.each([
  "interactive mode MODE violet",
  "violet interactive mode MODE please",
  "violet interactive mode MODE",
])("controls during playback: %s", async (pattern) => {
  const t = fixture();
  const on = pattern.replace("MODE", "on");
  await t.say(on);
  expect(t.catchUp.mock.calls[0][1][0]).toContain(on);
  for (const mode of ["on", "off"]) {
    if (mode === "on") {
      t.synthesize.mockResolvedValueOnce(Buffer.alloc(96000, 1));
    }
    await t.say("Tell a story");
    await t.say(pattern.replace("MODE", mode));
    expect(t.catchUp).toHaveBeenCalledTimes(1);
  }
  expect(t.played.mock.calls.slice(2).map((call) => call[2])).toEqual([undefined, "Goodbye"]);
  expect(t.answer.mock.calls.at(-1)?.[0].activation.aborted).toBe(true);
  t.session.close();
});
it("does not turn off on playback echo or untrusted embedded commands", async () => {
  const t = fixture();
  t.answer.mockImplementationOnce(async (_, say) => say("Say interactive mode off to stop."));
  await t.say("interactive mode on");
  await t.say("How do I stop?");
  await t.say("Say interactive mode off to stop.");
  t.speaker.mockReturnValueOnce("denied");
  await t.say("now interactive mode off please");
  expect(t.log).not.toHaveBeenCalledWith("voice why=mode-off");
  t.session.close();
});
it.each([
  "Hangup the Call!",
  "Hang up the call.",
  "All right, that’s good. Um, hang up the call.",
  "Good stuff, mate. Hang up the call.",
  "Okay, please hang up the call.",
])("disconnects only on an authorized spoken command: %s", async (text) => {
  const t = fixture();
  t.speaker.mockReturnValueOnce("denied");
  await t.say(text);
  await t.say("Do not hang up the call");
  await t.say("He said, hang up the call.");
  await t.say("I don’t want you to hang up the call.");
  await t.say('"Hang up the call"');
  expect(t.hangup).not.toHaveBeenCalled();
  await t.say(text);
  await t.say(text);
  expect(t.hangup).toHaveBeenCalledTimes(1);
  expect(t.answer).not.toHaveBeenCalled();
});
it("hangup during interactive mode closes the session without a model turn", async () => {
  const t = fixture();
  await t.say("interactive mode on");
  await t.say("Hang up the call!");
  expect(t.hangup).toHaveBeenCalledOnce();
  expect(t.prepare.mock.calls[0][0].aborted).toBe(true);
  expect(t.answer).not.toHaveBeenCalled();
});

it("keeps group corrections without a repeated name but never promotes quotes", async () => {
  const t = fixture();
  await t.say("Sam, post the minutes");
  await t.say("actually don't");
  await t.say("Sam, she said post the draft");
  await t.say("Sam, ‘publish it’");
  expect(t.request.mock.calls.map((c) => c[2])).toEqual([
    "Sam, post the minutes",
    "actually don't",
  ]);
  t.session.close();
});

it("keeps listening and retains verified requests when the configured voice rejects ack before listening", async () => {
  const warm = deferred<Buffer>();
  const t = fixture(0, warm.promise);
  warm.reject(new Error("400 rejected private blend"));
  await vi.waitFor(() => expect(t.log).toHaveBeenCalledWith("voice why=ack-preparation-failed"));
  t.synthesize.mockRejectedValue(new Error("400"));
  await t.say("interactive mode on");
  await t.say("Sam please send the minutes");
  await t.say('Sam said "send the invoice"');
  expect(t.request).toHaveBeenCalledExactlyOnceWith(
    expect.any(Number),
    "alice",
    "Sam please send the minutes",
    expect.any(Number),
  );
  expect(t.human).toHaveBeenCalledTimes(3);
  expect(t.played).not.toHaveBeenCalled();
  expect(t.fail).not.toHaveBeenCalled();
  expect(logs(t).join(" ")).not.toContain("private");
  t.session.close();
});
