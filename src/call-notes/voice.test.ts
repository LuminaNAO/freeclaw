import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import {
  createVoiceSession,
  voiceBrief,
  voiceControls,
  type VoiceAgent,
  type VoiceIntent,
  type VoiceOps,
} from "./voice.js";

const STREAMS: Record<string, number> = { ann: 1, bob: 2, stranger: 3 };
type On = Parameters<VoiceAgent["answer"]>[1];
/** 60 ms of speech per sentence unless it contains "long" (2 s). */
function call(
  answer: (text: string, on: On) => Promise<void> | void = (_, on) => on.text("Fine.", true),
  more: Partial<VoiceOps> = {},
) {
  const spoken: string[] = [];
  const cut: string[] = [];
  const turns: { text: string; speakers: (string | undefined)[] }[] = [];
  const outcomes: string[] = [];
  const close = vi.fn(async () => {});
  const seed = vi.fn<VoiceOps["seed"]>(async () => ({
    answer: async (turn, on) => {
      turns.push(turn);
      await answer(turn.text, on);
    },
    close,
  }));
  const hangup = vi.fn(),
    human = vi.fn(),
    tool = vi.fn();
  let at = Date.now();
  const session = createVoiceSession(
    { frame: () => {}, stop: () => {} },
    {
      name: "River",
      allowed: async (id) => id !== "stranger",
      transcribe: async () => "",
      synthesize: async (text) => Buffer.alloc(text.includes("long") ? 192000 : 5760),
      played: (_at, _pcm, text) => void (text ? spoken : cut).push(text ?? "cut"),
      outcome: (_seq, result) => void outcomes.push(result),
      seed,
      hangup,
      human,
      tool,
      log: () => {},
      fail: () => {},
      ...more,
    },
  );
  const segment = (text: string, speaker = "ann") => {
    at = Math.max(at + 1, Date.now());
    session.heard({ stream: STREAMS[speaker], text, speaker, from: at, to: at + 1 });
  };
  const end = (speaker = "ann") => session.endTurn(STREAMS[speaker]);
  const say = (text: string, speaker?: string) => {
    segment(text, speaker);
    end(speaker);
  };
  const until = (check: () => void) => vi.waitFor(check, { timeout: 4000, interval: 5 });
  const ready = (n = 1) =>
    until(() => expect(spoken.filter((s) => s === "I'm listening")).toHaveLength(n));
  return {
    session,
    segment,
    end,
    say,
    until,
    ready,
    spoken,
    cut,
    turns,
    outcomes,
    seed,
    close,
    hangup,
    human,
    tool,
  };
}

it.each([
  "So if you don't mind, what I said was interactive mode on, and how did it not work?",
  "Could you start interactive mode for us, please?",
  "Enable interactive mode.",
  "don't start interactive mode yet",
  "Interactive mode",
  "hey River, interactive mode!",
])("turns on with: %s", async (text) => {
  const c = call();
  c.say(text);
  await c.ready();
  expect(c.spoken).toEqual(["Interactive mode enabled, building context", "I'm listening"]);
});

it("turns on across segments and turns of one speaker only", async () => {
  const c = call();
  c.segment("okay interactive", "ann");
  c.segment("mode on", "bob");
  c.say("we talked about interactive mode yesterday");
  await delay(30);
  expect(c.seed).not.toHaveBeenCalled();
  c.say("please interactive mode");
  c.say("on");
  await c.ready();
  expect(c.seed).toHaveBeenCalledTimes(1);
});

it.each(["start", "enable"])(
  "turns on with %s interactive mode split over segments",
  async (verb) => {
    const c = call();
    c.segment(`okay ${verb}`);
    c.segment("interactive mode");
    await c.ready();
    c.say("start interactive mode on, what is the time");
    await c.until(() => expect(c.turns).toHaveLength(1));
    expect(c.seed).toHaveBeenCalledTimes(1);
  },
);

it.each([
  "Interactive mode on",
  "Enable interactive mode",
  "Start interactive mode, building context",
])("does not turn on again when its own announcement comes back as: %s", async (misheard) => {
  const c = call(undefined, { synthesize: async () => Buffer.alloc(19200) });
  // The context cannot be loaded, so the mode is off again while the announcement still plays.
  c.seed.mockRejectedValue(new Error("no context"));
  c.say("start interactive mode");
  await c.until(() => expect(c.session.replying()).toBe(true));
  await delay(60);
  c.say(misheard);
  await c.until(() => expect(c.session.replying()).toBe(false));
  expect(c.seed).toHaveBeenCalledTimes(1);
  c.say("enable interactive mode");
  await c.until(() => expect(c.seed).toHaveBeenCalledTimes(2));
});

it("lets off win, says Goodbye, and works repeatedly in one call", async () => {
  const c = call();
  for (const n of [1, 2, 3]) {
    c.say("interactive mode on");
    await c.ready(n);
    c.say("not interactive mode on, I said interactive mode off");
    await c.until(() => expect(c.spoken.filter((s) => s === "Goodbye")).toHaveLength(n));
  }
  expect(c.close).toHaveBeenCalledTimes(3);
  expect(c.turns).toEqual([]);
});

it("seeds once with the call so far, keeps speech from loading, then sends only new speech", async () => {
  const c = call();
  c.say("the code is violet");
  c.say("interactive mode on");
  c.say("what is the code");
  await c.until(() => expect(c.turns).toHaveLength(1));
  c.say("and now");
  await c.until(() => expect(c.turns).toHaveLength(2));
  expect(c.seed.mock.calls).toEqual([[["ann: the code is violet", "ann: interactive mode on"]]]);
  expect(c.turns.map((t) => t.text)).toEqual(["what is the code", "and now"]);
});

it("waits for everyone who is talking, then answers all of them once, with their names", async () => {
  const c = call();
  c.say("interactive mode on");
  await c.ready();
  c.segment("I was thinking and");
  c.segment("no", "bob");
  c.end("bob");
  await delay(50);
  expect(c.turns).toEqual([]);
  c.segment("um maybe Tuesday");
  c.end();
  await c.until(() => expect(c.turns).toHaveLength(1));
  expect(c.turns[0].speakers).toEqual(["ann", "bob"]);
  expect(c.turns[0].text).toContain("ann: I was thinking and um maybe Tuesday\nbob: no");
});

it("hears a command across one speaker's segments while another person talks", async () => {
  const c = call((_, on) => on.text("A long tale.", true));
  c.say("interactive mode on");
  await c.ready();
  c.say("story");
  await delay(100);
  c.segment("please stop");
  c.segment("yes", "bob");
  await delay(50);
  expect(c.cut).toEqual([]);
  c.segment("talking");
  await c.until(() => expect(c.cut).toHaveLength(1));
});

it("cuts on unfinished speech although someone who began later has already finished", async () => {
  const c = call((_, on) => on.text("A long tale.", true));
  c.say("interactive mode on");
  await c.ready();
  c.say("story");
  await delay(100);
  const from = Date.now();
  await delay(20);
  c.segment("yes", "bob");
  await c.session.peek({
    stream: STREAMS.ann,
    speaker: "ann",
    text: "stop talking",
    from,
    to: from + 1,
  });
  await c.until(() => expect(c.cut).toHaveLength(1));
});

it.each(["stop speaking", "stop talking"])("%s cuts everything being said", async (command) => {
  const c = call((text, on) => on.text(text === "story" ? "A long tale. The end." : "Next.", true));
  c.say("interactive mode on");
  await c.ready();
  c.say("story");
  await delay(150);
  c.say("wait, stop, be quiet");
  await delay(100);
  expect(c.cut).toEqual([]);
  c.say(command);
  await c.until(() => expect(c.outcomes).toEqual(["interrupted", "interrupted"]));
  expect(c.cut).toHaveLength(1);
  expect(c.spoken).not.toContain("The end.");
  expect(c.spoken).not.toContain("Next.");
  c.say("go on");
  await c.until(() => expect(c.spoken.at(-1)).toBe("Next."));
  expect(c.turns.at(-1)!.text).toContain("go on");
});

it.each(["stop speaking", "stop talking", "just listen", "interactive mode off"])(
  "%s cuts while the sentence is still being spoken",
  async (command) => {
    const c = call((_, on) => on.text("A long tale. The end.", true));
    const part = (text: string, id = "ann") =>
      c.session.peek({ stream: STREAMS[id], text, speaker: id, from, to: from + 1 });
    c.say("interactive mode on");
    await c.ready();
    await c.until(() => expect(c.session.replying()).toBe(false));
    c.say("story");
    const from = Date.now() + 1000;
    await delay(100);
    expect(c.session.replying()).toBe(true);
    await part(command, "stranger");
    await part("okay stop");
    await delay(50);
    expect(c.cut).toEqual([]);
    await part(`okay ${command}`);
    await c.until(() => expect(c.cut).toHaveLength(1));
    expect(c.outcomes).toEqual(["interrupted"]);
    expect(c.spoken).not.toContain("Goodbye");
  },
);

it("cuts an answer that is still being prepared, but not the answer to the same sentence", async () => {
  let answer = () => {};
  const c = call(async (text, on) => {
    if (text === "story") {
      await new Promise<void>((resolve) => (answer = resolve));
    }
    on.text(text === "story" ? "A long tale." : "Next.", true);
  });
  c.say("interactive mode on");
  await c.ready();
  c.say("story");
  c.say("another");
  await c.until(() => expect(c.turns).toHaveLength(1));
  const from = Date.now() + 1000;
  const segment = { stream: STREAMS.ann, speaker: "ann", from, to: from + 2 };
  await c.session.peek({ ...segment, text: "stop talking" });
  answer();
  await c.until(() => expect(c.outcomes).toEqual(["interrupted", "suppressed"]));
  c.session.heard({ ...segment, text: "stop talking and what is next" });
  c.end();
  await c.session.peek({ ...segment, text: "stop talking" });
  await c.until(() => expect(c.outcomes.at(-1)).toBe("played"));
  expect(c.spoken.filter((s) => !s.includes("nteractive") && s !== "I'm listening")).toEqual([
    "Next.",
  ]);
});

it.each(["just listen", "interactive mode off"])("%s stops mid-sentence", async (command) => {
  const c = call((_, on) => on.text("A long tale.", true));
  c.say("interactive mode on");
  await c.ready();
  c.say("story");
  await delay(100);
  c.say(command);
  await c.until(() => expect(c.outcomes).toEqual(["interrupted"]));
  expect(c.cut).toHaveLength(1);
});

it.each(["start talking", "continue talking"])("%s ends just listen", async (resume) => {
  const c = call();
  c.say("interactive mode on");
  await c.ready();
  c.say("just listen");
  c.say("the budget is nine");
  await delay(50);
  c.say("do not stop listening yet");
  await delay(50);
  expect(c.turns).toEqual([]);
  c.say(`${resume}. What is the budget?`);
  await c.until(() => expect(c.turns).toHaveLength(1));
  expect(c.turns[0].text).toContain("ann: the budget is nine");
  await c.until(() => expect(c.session.replying()).toBe(false));
  // With replies on it is a request like any other.
  c.say(resume);
  await c.until(() => expect(c.turns).toHaveLength(2));
});

it("ignores a command only while the agent is saying it", async () => {
  const c = call((_, on) => on.text("Say interactive mode off for a long pause.", true));
  c.say("interactive mode on");
  await c.ready();
  c.say("how do I end this");
  await delay(100);
  c.say("interactive mode off");
  await delay(50);
  expect(c.close).not.toHaveBeenCalled();
  c.say("stop speaking");
  await delay(50);
  c.say("interactive mode off");
  await c.until(() => expect(c.close).toHaveBeenCalled());
});

it("speaks a finished sentence while the agent is still preparing a lookup", async () => {
  const lookup = Promise.withResolvers<void>();
  const c = call(async (_, on) => {
    for (const char of "Let me check the notes. ") {
      on.text(char, false);
    }
    await lookup.promise;
    on.tool("t", "read");
    on.tool("t", "read", true);
    for (const char of "Dr. A. found v1.2.3 in notes.md at example.org for approx. 3.5 points on Jan. 14 at Acme Inc. HQ. NO_REPLY") {
      on.text(char, false);
    }
    on.text("", true);
  });
  c.say("interactive mode on");
  await c.ready();
  c.say("check the notes");
  try {
    await c.until(() => expect(c.spoken.slice(2)).toEqual(["Let me check the notes."]));
  } finally {
    lookup.resolve();
  }
  await c.until(() => expect(c.outcomes).toEqual(["played"]));
  expect(c.spoken.slice(2)).toEqual([
    "Let me check the notes.",
    "Dr. A. found v1.2.3 in notes.md at example.org for approx. 3.5 points on Jan. 14 at Acme Inc. HQ.",
  ]);
});

it("speaks whole sentences without markdown and skips the silent token", async () => {
  const c = call((text, on) => {
    if (text === "quiet") {
      return on.text("NO_REPLY", true);
    }
    for (const part of [
      "## **Dr",
      ".** Lee [is",
      " here](http://x). It costs 3",
      ".5 `euro`, \n- so",
      " far",
    ]) {
      on.text(part, false);
    }
    on.text("", true);
  });
  c.say("interactive mode on");
  await c.ready();
  c.say("quiet");
  c.say("tell me");
  await c.until(() => expect(c.outcomes).toEqual(["silent", "played"]));
  const text = c.spoken.slice(2).join(" ");
  expect(text).toBe("Dr. Lee is here. It costs 3.5 euro, so far");
});

it.each(["interactive mode off", "hang up the call", "hangup the call"])(
  "%s lets the running tool finish and starts nothing new",
  async (command) => {
    let aborted = false;
    const c = call(async (_, on) => {
      on.tool("1", "message");
      await delay(120);
      aborted = on.signal.aborted;
      on.tool("1", "message", true);
      expect(on.signal.aborted).toBe(true);
    });
    c.say("interactive mode on");
    await c.ready();
    c.say("send it");
    await c.until(() => expect(c.tool).toHaveBeenCalled());
    c.say("never answered");
    c.say(command);
    await c.until(() => expect(c.close).toHaveBeenCalledTimes(1));
    await c.session.drain();
    expect(aborted).toBe(false);
    expect(c.tool).toHaveBeenLastCalledWith(0, "1", "message", true);
    expect(c.turns).toHaveLength(1);
    expect(c.hangup).toHaveBeenCalledTimes(command.startsWith("hang") ? 1 : 0);
  },
);

it("notes everyone but acts only for a speaker who may use the agent", async () => {
  const c = call();
  c.say("interactive mode on", "stranger");
  await delay(50);
  expect(c.seed).not.toHaveBeenCalled();
  expect(c.human).toHaveBeenCalledTimes(1);
});

it("briefs the agent from the list that drives recognition", () => {
  for (const { phrase, effect } of voiceControls("River")) {
    expect(voiceBrief("River")).toContain(phrase);
    expect(voiceBrief("River")).toContain(effect);
  }
});

it("answers and obeys a device whose member is not known yet", async () => {
  const c = call((text, on) => on.text(text === "story" ? "A long tale." : "Fine.", true));
  const unknown = (text: string, speaker?: string) => {
    const at = Date.now();
    c.session.heard({ stream: 9, text, speaker, from: at, to: at + 1 });
  };
  unknown("interactive mode on");
  await c.ready();
  unknown("story");
  c.session.endTurn(9);
  await delay(100);
  unknown("stop talking");
  await c.until(() => expect(c.cut).toHaveLength(1));
  unknown("what is");
  unknown("the time", "bob");
  c.session.endTurn(9);
  await c.until(() => expect(c.turns).toHaveLength(2));
  expect(c.turns.map((t) => t.speakers)).toEqual([[undefined], ["bob"]]);
  expect(c.turns[1].text).toContain("what is the time");
});

for (const [name, after] of [
  ["a later check of the same sentence", "peek"],
  ["the finished segment of the same sentence", "heard"],
] as const) {
  it(`${name} must not cut the answer bob asked for after the cut`, async () => {
    const c = call((_, on) => on.text("A long tale.", true));
    c.say("interactive mode on");
    await c.ready();
    c.say("story");
    await delay(100);
    const from = Date.now();
    const ann = { stream: STREAMS.ann, speaker: "ann", from, to: from + 900 };
    await c.session.peek({ ...ann, text: "stop talking" });
    await c.until(() => expect(c.outcomes).toEqual(["interrupted"]));
    c.say("what is the time", "bob");
    await delay(150);
    expect(c.session.replying()).toBe(true);
    if (after === "peek") {
      await c.session.peek({ ...ann, text: "stop talking I want to", to: from + 1500 });
    } else {
      c.session.heard({ ...ann, text: "stop talking I want to ask bob", to: from + 3000 });
    }
    await delay(100);
    expect(c.outcomes).toEqual(["interrupted"]);
    expect(c.session.replying()).toBe(true);
  });
}

const story = "One long sentence. Two long sentences. Three long sentences.";
const between = (c: ReturnType<typeof call>) =>
  c.spoken.filter((text) => !text.includes("nteractive") && text !== "I'm listening");

it.each([
  ["yep", "ann"],
  ["what about Tuesday", "bob"],
])("%s from %s lets the sentence finish, drops the rest and gets one answer", async (text, who) => {
  const c = call((asked, on) => on.text(asked === "story" ? story : "Fine.", true));
  c.say("interactive mode on");
  await c.ready();
  c.say("story");
  await delay(100);
  c.say(text, who);
  await c.until(() => expect(c.outcomes).toEqual(["replaced", "played"]));
  expect(between(c)).toEqual(["One long sentence.", "Fine."]);
  expect(c.cut).toEqual([]);
  expect(c.turns).toHaveLength(2);
  expect(c.turns[1].text).toContain("You said aloud: One long sentence.");
  expect(c.turns[1].text).toContain("nobody heard it: Two long sentences. Three long sentences.");
  expect(c.turns[1].text).toContain(`ann: story\n${who}: ${text}`);
});

it("drops the rest while someone is still talking, and thinks only when they are done", async () => {
  const c = call((asked, on) => on.text(asked === "story" ? story : "Fine.", true));
  c.say("interactive mode on");
  await c.ready();
  c.say("story");
  await delay(100);
  const from = Date.now();
  const ann = { stream: STREAMS.ann, speaker: "ann", from };
  await c.session.peek({ ...ann, text: "and also", to: from + 500 });
  await c.until(() => expect(between(c)).toEqual(["One long sentence."]));
  await delay(100);
  expect(c.turns).toHaveLength(1);
  c.session.heard({ ...ann, text: "and also tell me the time", to: from + 1000 });
  c.end();
  await c.until(() => expect(between(c)).toEqual(["One long sentence.", "Fine."]));
  expect(c.turns).toHaveLength(2);
});

it("never plays an answer that has not started, and answers quick remarks together", async () => {
  const c = call(async (asked, on) => {
    await delay(50);
    if (!on.signal.aborted) {
      on.text(asked.includes("third") ? "All three." : "Too early.", true);
    }
  });
  c.say("interactive mode on");
  await c.ready();
  c.say("first");
  await c.until(() => expect(c.turns).toHaveLength(1));
  c.say("second");
  c.say("third");
  // One outcome per remark: the first was asked again, the one answer covers all three.
  await c.until(() => expect(c.outcomes).toEqual(["replaced", "played", "played"]));
  expect(between(c)).toEqual(["All three."]);
  expect(c.turns.at(-1)!.text).toContain("ann: first\nann: second\nann: third");
});

it("lets a running tool finish once and tells the new answer about it", async () => {
  const c = call(async (asked, on) => {
    if (asked !== "send it") {
      return on.text("Sent.", true);
    }
    on.tool("1", "message");
    await delay(100);
    expect(on.signal.aborted).toBe(false);
    on.tool("1", "message", true);
    expect(on.signal.aborted).toBe(true);
  });
  c.say("interactive mode on");
  await c.ready();
  c.say("send it");
  await c.until(() => expect(c.tool).toHaveBeenCalledTimes(1));
  c.say("is it done");
  await delay(30);
  expect(c.turns).toHaveLength(1);
  await c.until(() => expect(c.outcomes).toEqual(["replaced", "played"]));
  expect(c.tool).toHaveBeenCalledTimes(2);
  expect(c.turns[1].text).toContain("not to be run again for it: message");
});

it("keeps talking through its own echo, noise and people who may not use it", async () => {
  const c = call((_, on) => on.text(story, true));
  c.say("interactive mode on");
  await c.ready();
  c.say("story");
  const from = Date.now();
  await delay(1000);
  const echo = { stream: STREAMS.ann, speaker: "ann", from, to: from + 1000 };
  await c.session.peek({ ...echo, text: "One lo" });
  c.session.heard({ ...echo, text: "One long" });
  c.end();
  c.say("...");
  c.say("what a day", "stranger");
  c.end();
  await vi.waitFor(() => expect(c.outcomes).toEqual(["played"]), { timeout: 9000 });
  expect(between(c)).toEqual(story.split(/(?<=\.) /u));
  expect(c.turns).toHaveLength(1);
}, 10000);

it("reports a replaced request as unfinished when nothing answered it later", async () => {
  const c = call((_, on) => on.text(story, true));
  c.say("interactive mode on");
  await c.ready();
  c.say("story");
  await delay(100);
  c.segment("wait");
  await delay(20);
  c.segment("hang up the call");
  await c.until(() => expect(c.hangup).toHaveBeenCalled());
  await c.session.drain();
  expect(c.outcomes).toEqual(["interrupted"]);
});

/** `judge` stands in for the intent model. */
const interactive = async (
  judge: NonNullable<VoiceOps["intent"]>,
  more: Partial<VoiceOps> = {},
) => {
  const intent = vi.fn(judge);
  const c = call(undefined, { intent, ...more });
  c.say("interactive mode on");
  await c.ready();
  return { ...c, intent };
};
const none = async () => ({ id: "none" }) as const;

it.each([
  "resume talking",
  "stop listening",
  "keep talking",
  "Keep going!",
  "River, keep talking. Keep talking.",
  "Okay, keep talking please.",
  "Keep talking, keep talking",
])("%s ends just listen at once, but only as a sentence of its own", async (resume) => {
  const c = await interactive(none);
  c.say("just listen");
  c.say("Keep talking, Bob, that was funny.");
  c.say("Bob should keep going until noon.");
  c.say("We should resume talking tomorrow and stop listening to rumours.");
  await delay(50);
  expect(c.turns).toEqual([]);
  expect(c.intent).toHaveBeenCalledTimes(3);
  c.say(resume);
  await c.until(() => expect(c.turns).toHaveLength(1));
  expect(c.turns[0].text).toContain("Bob should keep going until noon.");
  c.say("what is the time");
  await c.until(() => expect(c.turns).toHaveLength(2));
  // The exact phrase needed no model; the question that followed is judged like any speech.
  expect(c.intent.mock.calls.map(([heard]) => heard.said)).not.toContain(`ann: ${resume}`);
  await c.until(() => expect(c.session.replying()).toBe(false));
  // With replies on it is a request like any other.
  c.say(resume);
  await c.until(() => expect(c.turns.at(-1)!.text).toContain(resume));
});

it.each(["start talking", "resume talking", "stop listening", "end listening mode"])(
  "%s confirms once and a repeat leaves the pending answer intact",
  async (resume) => {
    const gate = Promise.withResolvers<void>();
    const intent = vi.fn<NonNullable<VoiceOps["intent"]>>(async ({ said }) => ({
      id: said.endsWith("end listening mode") ? "resume" : "none",
    }));
    const c = call(
      async (_, on) => {
        await gate.promise;
        if (!on.signal.aborted) {
          on.text("Nine.", true);
        }
      },
      { intent },
    );
    c.say("interactive mode on");
    await c.ready();
    c.say("just listen");
    c.say("what is five plus four?");
    c.say(resume);
    await c.until(() => expect(c.spoken.slice(2)).toEqual(["I'm back."]));
    expect(c.turns[0].text).toContain("what is five plus four?");
    expect(intent).toHaveBeenCalledTimes(resume === "end listening mode" ? 2 : 1);
    const from = Date.now() + 10;
    await c.session.peek({
      stream: 1,
      speaker: "ann",
      from,
      to: from + 1,
      text: resume.slice(0, -1),
    });
    c.say(resume);
    await delay(20);
    gate.resolve();
    await c.until(() => expect(c.outcomes).toEqual(["played"]));
    expect(c.turns).toHaveLength(1);
    expect(c.spoken.slice(2)).toEqual(["I'm back.", "Nine."]);
    c.say(resume);
    await c.until(() => expect(c.outcomes).toHaveLength(2));
    expect(c.spoken.slice(2)).toEqual(["I'm back.", "Nine.", "Nine."]);
  },
);

it.each([
  ["start talking. What is the budget?", "Okay, start talking."],
  ["resume talking. What is the budget?", "Resume talking, please."],
  ["stop listening. What is the budget?", "River, stop listening."],
  ["keep going. What is the budget?", "Keep going. Keep going."],
  ["start talking", "Start talking. Start talking."],
])("keeps the answer to %s through %s", async (exit, repeat) => {
  const gate = Promise.withResolvers<void>();
  const c = call(async (_, on) => {
    await gate.promise;
    on.text("Nine.", true);
  });
  c.say("interactive mode on");
  await c.ready();
  c.say("just listen");
  if (exit === "start talking") {
    c.say("the budget is nine");
    c.segment(exit);
    c.say("What is the budget?");
  } else {
    c.say(exit);
  }
  await c.until(() => expect(c.spoken.at(-1)).toBe("I'm back."));
  expect(c.turns[0].text).toContain("What is the budget?");
  const from = Date.now() + 10;
  await c.session.peek({
    stream: 1,
    speaker: "ann",
    from,
    to: from + 1,
    text: repeat.slice(0, -2),
  });
  c.say(repeat);
  await delay(20);
  gate.resolve();
  await c.until(() => expect(c.spoken.at(-1)).toBe("Nine."));
  expect(c.turns).toHaveLength(1);
});

it("answers later talk requests after a bare exit while a cut answer is winding down", async () => {
  const gate = Promise.withResolvers<void>();
  const c = call(async (_, on) => {
    await gate.promise;
    on.text("Fine.", true);
  });
  c.say("interactive mode on");
  await c.ready();
  c.say("tell me a story");
  await c.until(() => expect(c.turns).toHaveLength(1));
  c.say("just listen");
  c.say("start talking");
  await c.until(() => expect(c.spoken.at(-1)).toBe("I'm back."));
  gate.resolve();
  await c.until(() => expect(c.outcomes).toEqual(["interrupted"]));
  for (const phrase of ["keep going", "start talking", "Okay, keep going."]) {
    c.say(phrase);
    await c.until(() => expect(c.turns.at(-1)?.text).toBe(phrase));
    await c.until(() => expect(c.session.replying()).toBe(false));
  }
  expect(c.spoken.slice(2)).toEqual(["I'm back.", "Fine.", "Fine.", "Fine."]);
});

it("resumes by meaning and answers what was asked with it", async () => {
  const c = await interactive(async ({ said }) => ({
    id: /again/u.test(said) ? "resume" : "none",
  }));
  c.say("just listen");
  c.say("the budget is nine", "bob");
  c.say("you can talk again now, what is the budget");
  await c.until(() => expect(c.turns).toHaveLength(1));
  expect(c.turns[0].text).toContain("quiet:\nbob: the budget is nine");
  expect(c.turns[0].text).toContain("answer to all of this:\nann: you can talk again now");
  expect(c.intent.mock.calls.at(-1)![0]).toEqual({
    before: expect.arrayContaining(["bob: the budget is nine"]),
    said: "ann: you can talk again now, what is the budget",
    silenced: true,
  });
});

it("goes quiet and turns off by meaning, without an answer to the request", async () => {
  const c = await interactive(async ({ said }) => ({
    id: said.includes("hush") ? "quiet" : said.includes("done with you") ? "off" : "none",
  }));
  c.say("hush for a while");
  await c.until(() => expect(c.outcomes).toContain("silent"));
  c.say("the budget is nine");
  await delay(50);
  expect(c.turns.map((t) => t.text)).not.toContain("the budget is nine");
  c.say("we are done with you");
  await c.until(() => expect(c.spoken.at(-1)).toBe("Goodbye"));
  expect(c.close).toHaveBeenCalledTimes(1);
});

it("lets an exact command win over a judgement that is still running", async () => {
  let judged = (_: VoiceIntent) => {};
  const c = await interactive(() => new Promise((resolve) => (judged = resolve)));
  c.say("just listen");
  c.say("you may speak");
  await c.until(() => expect(c.intent).toHaveBeenCalled());
  c.say("just listen");
  await delay(20);
  judged({ id: "resume" });
  c.say("the budget is nine");
  await delay(50);
  expect(c.turns).toEqual([]);
});

it("acts on judgements in spoken order, also when the later one is ready first", async () => {
  const c = await interactive(async ({ said }) => {
    await delay(said.includes("hush") ? 80 : 0);
    return { id: said.includes("hush") ? "quiet" : said.includes("speak") ? "resume" : "none" };
  });
  c.say("hush");
  c.say("no, do speak");
  await delay(150);
  c.say("what is the time");
  await c.until(() => expect(c.turns.at(-1)!.text).toContain("what is the time"));
});

it("stops what it is saying by meaning, but not an answer asked for later", async () => {
  const c = await interactive(async ({ said }) => {
    await delay(30);
    return { id: said.includes("enough") ? "stop" : "none" };
  });
  c.say("tell me a story");
  await c.until(() => expect(c.turns).toHaveLength(1));
  c.say("that is enough");
  await c.until(() => expect(c.outcomes).toContain("silent"));
  await delay(100);
  expect(c.session.replying()).toBe(false);
  c.say("enough of that");
  c.say("what is the time");
  await c.until(() => expect(c.outcomes.at(-1)).toBe("played"));
  expect(c.turns.at(-1)!.text).toContain("what is the time");
});

it("answers as ever while the intent model is slow or down", async () => {
  let calls = 0;
  const c = await interactive(() =>
    ++calls % 2
      ? new Promise(() => {}) // not even stopped by its signal
      : Promise.reject(new Error("down")),
  );
  for (const text of ["first", "second", "third"]) {
    c.say(text);
    await c.until(() => expect(c.turns.at(-1)?.text).toBe(text));
    await c.until(() => expect(c.outcomes.at(-1)).toBe("played"));
    await c.until(() => expect(c.session.replying()).toBe(false));
  }
  c.say("just listen");
  c.say("hang up the call");
  await c.until(() => expect(c.hangup).toHaveBeenCalled());
  await c.session.drain();
});

it("tunes each speaker's own pause, says the value and keeps it for known people only", async () => {
  const keepPause = vi.fn();
  const intents: Record<string, VoiceIntent> = {
    slow: { id: "slower" },
    quick: { id: "faster" },
    two: { id: "wait", seconds: 2 },
    twenty: { id: "wait", seconds: 20 },
    normal: { id: "normal" },
  };
  const c = await interactive(
    async ({ said }) => intents[said.split(" ").at(-1)!] ?? { id: "none" },
    { keepPause, pauses: { bob: 3000 } },
  );
  const { ann, bob } = STREAMS;
  const { pause } = c.session;
  expect([pause(ann, "ann"), pause(bob, "bob"), pause(9, undefined)]).toEqual([1500, 3000, 1500]);
  const tuned = async (word: string, who: string, ms: number, spoken: string) => {
    c.say(word, who);
    await c.until(() => expect(c.spoken.at(-1)).toBe(spoken));
    expect(pause(STREAMS[who], who)).toBe(ms);
  };
  await tuned("slow", "ann", 2000, "Okay, I'll wait 2 seconds for you.");
  await tuned("quick", "bob", 2500, "Okay, I'll wait 2.5 seconds for you.");
  await tuned("twenty", "ann", 5000, "Okay, I'll wait 5 seconds for you.");
  await tuned("normal", "ann", 1500, "Back to normal, I'll wait 1.5 seconds for you.");
  await tuned("two", "ann", 2000, "Okay, I'll wait 2 seconds for you.");
  expect(pause(bob, "bob")).toBe(2500);
  expect(keepPause.mock.calls).toEqual([
    ["ann", 2000],
    ["bob", 2500],
    ["ann", 5000],
    ["ann", undefined],
    ["ann", 2000],
  ]);
  const at = Date.now();
  c.session.heard({ stream: 9, text: "quick", from: at, to: at + 1 });
  c.session.endTurn(9);
  await c.until(() => expect(pause(9, undefined)).toBe(1000));
  expect(pause(10, undefined)).toBe(1500);
  expect(keepPause).toHaveBeenCalledTimes(5);
});

it("answers the question that came with a tuning request", async () => {
  const c = await interactive(async () => ({ id: "slower", also: true }));
  c.say("wait longer, and what is the time");
  await c.until(() => expect(c.spoken).toContain("Okay, I'll wait 2 seconds for you."));
  await c.until(() => expect(c.outcomes).toEqual(["played"]));
  expect(c.spoken).toContain("Fine.");
});
