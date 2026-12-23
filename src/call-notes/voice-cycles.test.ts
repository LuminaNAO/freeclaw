import { setTimeout as delay } from "node:timers/promises";
import { it, expect, vi } from "vitest";
import { agentNotes, callReview } from "./review.js";
import { voiceNotes } from "./voice-notes.js";
import {
  createVoiceSession,
  voiceBrief,
  voiceControls,
  modeCommand,
  type VoiceOps,
} from "./voice.js";

it("keeps renamed control examples and the agent briefing in sync", () => {
  const name = "River";
  for (const { id, phrases, effect } of voiceControls(name)) {
    expect(voiceBrief(name)).toContain(effect);
    for (const phrase of phrases) {
      expect(voiceBrief(name)).toContain(phrase);
      if (id === "on" || id === "off") {
        expect(modeCommand(phrase, name)).toBe(id);
      }
    }
  }
  expect(modeCommand("hey Sam interactive mode", name)).toBeUndefined();
  expect(voiceBrief(name)).not.toContain("resume");
});
for (const kind of ["direct", "group"] as const) {
  it.each([true, false])(
    `${kind} reconciles three activations, end active=%s`,
    async (endActive) => {
      const notes = voiceNotes(0, (id) => id);
      const log = vi.fn(),
        stop = vi.fn(),
        frame = vi.fn(),
        played = vi.fn(),
        human = vi.fn();
      let release!: () => void, finish!: () => void;
      const preparation = new Promise<void>((r) => {
        release = r;
      });
      const tool = new Promise<void>((r) => {
        finish = r;
      });
      const prepare = vi
        .fn()
        .mockResolvedValueOnce(true)
        .mockReturnValueOnce(preparation)
        .mockResolvedValueOnce(true);
      const catchUp = vi.fn();
      const answer = vi.fn<VoiceOps["answer"]>(async (q, say) => {
        if (q.text.includes("send")) {
          q.action?.("tool-uncertain");
          await tool;
          q.action?.("send-confirmed");
          say("Stale.");
          return;
        }
        say("Fresh.");
      });
      let speaker = "alice";
      const session = createVoiceSession(
        { speaker: () => speaker, settleMs: 0, frame, stop },
        {
          name: "River",
          conversationKind: kind,
          log,
          fail: vi.fn(),
          allowed: async (id) => id === "alice",
          transcribe: async (b) => b.toString(),
          synthesize: async (line) => Buffer.alloc(line === "Fresh." ? 96000 : 1920),
          answer,
          prepare,
          catchUp,
          played,
          human,
          request: notes.request,
          observeAnswer: notes.observeAnswer,
          emittedClause: notes.emittedClause,
          outcome: notes.outcome,
        },
      );
      const say = async (text: string) => {
        session.turn(Buffer.from(text), 1, 2);
        await session.drain();
      };
      await say("before violet");
      await say("interactive mode on");
      await say("River send fixture");
      await vi.waitFor(() => expect(answer).toHaveBeenCalledTimes(1));
      await say("interactive mode off");
      await say("between orange");
      await say("interactive mode on");
      await say("River pending draft");
      await say("interactive mode off");
      await say("interactive mode on");
      await say("River last question");
      release();
      finish();
      await vi.waitFor(() =>
        expect(played.mock.calls.filter((c) => c[2] === "I’m listening")).toHaveLength(2),
      );
      expect(prepare).toHaveBeenCalledTimes(3);
      expect(catchUp.mock.calls.at(-1)?.[1].join()).toMatch(
        /before violet.*between orange.*pending draft/u,
      );
      expect(answer).toHaveBeenCalledTimes(2);
      const work = answer.mock.calls[1][0];
      expect(work.activation.aborted).toBe(false);
      stop.mockClear();
      speaker = "denied";
      await say("stop speaking");
      speaker = "alice";
      await say("How do I stop speaking?");
      await say("“stop speaking”");
      await say("ordinary speech");
      await delay(40);
      expect(stop).not.toHaveBeenCalled();
      const start = performance.now();
      await say("stop speaking");
      expect(performance.now() - start).toBeLessThan(100);
      expect(stop).toHaveBeenCalledOnce();
      expect(work.signal.aborted).toBe(false);
      await say("just listen");
      await say("resume");
      await say("stop listening");
      if (!endActive) {
        await say("interactive mode off");
      }
      await say("after green");
      session.close();
      await session.drain();
      expect(human.mock.calls.at(-1)?.[3]).toBe("after green");
      expect(played.mock.calls.map((c) => c[2])).not.toContain("Stale.");
      const ledger = notes.takeRequests();
      expect(ledger.filter((r) => r.action === "send-confirmed")).toHaveLength(1);
      expect(agentNotes(ledger)).toMatch(/\[\d+:\d{2}\] message delivered/u);
      expect(agentNotes(ledger)).not.toContain("fixture");
      const review = await callReview(
        kind === "direct"
          ? { kind, peer: { id: "alice" } }
          : { kind, groupId: "fixture", startedBy: { id: "alice" } },
        ledger,
        "document",
        async () => undefined,
      );
      expect(review.readOnly).toBe(true);
      expect(review.text.match(/River send fixture/gu)).toHaveLength(1);
      expect(review.text).toContain("River pending draft");
      expect(notes.takeRequests()).toEqual([]);
    },
  );
}

it("links work and outstanding requests to public speech without copying private data", () => {
  const notes = voiceNotes(1000, () => "fixture");
  notes.request(1, "private", "secret", 66000);
  notes.outcome(1, "played");
  notes.outcome(1, "tool-uncertain");
  notes.request(2, "private", "secret", 72000);
  notes.outcome(2, "interrupted");
  notes.request(3, "private", "secret", 75000);
  notes.outcome(3, "send-refused");
  notes.outcome(3, "played");
  const footer = agentNotes(notes.takeRequests());
  expect(footer).toContain("[1:05] reply spoken");
  expect(footer).toContain("[1:05] action unverified; confirm externally, do not retry");
  expect(footer).toContain("[1:11] review request (interrupted)");
  expect(footer).toContain("[1:14] send refused; not delivered, do not retry");
  expect(footer).not.toMatch(/private|secret/u);
});

it("reports unnamed group playback without authorizing a follow-up", async () => {
  const notes = voiceNotes(1000, () => "fixture");
  notes.observeAnswer(2, 7000);
  notes.outcome(2, "played");
  const ledger = notes.takeRequests();
  expect(agentNotes(ledger)).toContain("[0:06] reply spoken");
  const allowed = vi.fn();
  const review = await callReview({ kind: "group", groupId: "fixture" }, ledger, "", allowed);
  expect(allowed).not.toHaveBeenCalled();
  expect(review.readOnly).toBe(true);
});

it("grounds review in completed playback, not inferred answers", async () => {
  const notes = voiceNotes(0, () => "Caller");
  notes.request(1, "alice", "What day?", 1000);
  notes.emittedClause(1, "I do not know.");
  notes.outcome(1, "played");
  const review = await callReview(
    { kind: "direct", peer: { id: "alice" } },
    notes.takeRequests(),
    "Tuesday",
    async () => undefined,
  );
  expect(review.readOnly).toBe(true);
  expect(review.text).toContain('"emitted":["I do not know."]');
  expect(review.text).not.toContain("Tuesday");
});

it("keeps passive facts out of unfinished work without dropping outstanding requests", () => {
  const notes = voiceNotes(1000, () => "fixture");
  notes.request(1, "alice", "The locker color is purple.", 2000);
  notes.request(2, "alice", "The locker number is 7.", 3000);
  notes.request(3, "alice", "Please check the schedule.", 4000);
  const footer = agentNotes(notes.takeRequests());
  expect(footer).toContain("[0:03] review request (pending)");
  expect(footer).not.toMatch(/0:0[12]/u);
});

it("does not treat omitted group remarks as missing confirmation or follow-up authority", async () => {
  const notes = voiceNotes(0, () => "Caller");
  notes.human(1000, 2000, "alice", "The locker is purple.");
  notes.request(2, "alice", "Sam, what color is the locker?", 3000);
  notes.emittedClause(2, "Purple.");
  notes.outcome(2, "played");
  const review = await callReview(
    { kind: "group", groupId: "fixture" },
    notes.takeRequests(),
    "The locker is purple.",
    async () => undefined,
  );
  expect(review.readOnly).toBe(true);
  expect(review.text).toContain("Absence from the ledger is not evidence of absence from the call");
  expect(review.text).toContain("Do not fact-check or reopen played answers");
  expect(review.text).not.toContain("The locker is purple.");
  expect(review.text).toContain('"emitted":["Purple."]');
});
