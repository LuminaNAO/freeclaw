import { setTimeout as delay } from "node:timers/promises";
import { isSilentReplyText } from "../auto-reply/tokens.js";

export type VoicePort = {
  frame: (generation: number, pcm: Buffer) => void;
  stop: (generation: number) => void;
  drain?: () => void;
  attribute: (from: number, to: number) => { speaker?: string; candidates: string[] };
};
/** One recognised speech segment; `candidates` is everyone who could have said it. */
export type VoiceSegment = {
  text: string;
  speaker?: string;
  candidates: string[];
  from: number;
  to: number;
};
export type VoiceOutcome = "played" | "silent" | "failed" | "interrupted" | "suppressed";
export type VoiceTurn = { text: string; speaker?: string; candidates: string[] };
/** The disposable agent session of one activation. */
export type VoiceAgent = {
  answer: (
    turn: VoiceTurn,
    on: {
      signal: AbortSignal;
      /** The next piece of the answer; `done` ends a message, and with it its last sentence. */
      text: (delta: string, done: boolean) => void;
      tool: (id: string, name: string, ok?: boolean) => void;
    },
  ) => Promise<void>;
  close: () => Promise<void>;
};
export type VoiceOps = {
  name: string;
  /** May any of these people use the agent in a call? */
  allowed: (ids: string[]) => Promise<boolean>;
  label?: (speaker: string | undefined) => string;
  transcribe: (pcm: Buffer, signal: AbortSignal, rate?: number) => Promise<string>;
  synthesize: (text: string, signal: AbortSignal) => Promise<Buffer>;
  seed: (call: readonly string[]) => Promise<VoiceAgent>;
  disposeSpeech?: () => void;
  hangup?: () => void;
  request?: (seq: number, from: number) => void;
  outcome?: (seq: number, result: VoiceOutcome) => void;
  tool?: (seq: number, id: string, name: string, ok?: boolean) => void;
  human?: (from: number, to: number, speaker: string | undefined, text: string) => void;
  played?: (at: number, pcm: Buffer, completeText?: string) => void;
  log: (message: string) => void;
  fail: (reason: string) => void;
};

type ControlId = "off" | "on" | "hangup" | "quiet" | "talk" | "cut";
type Control = { id: ControlId; phrase: string; alone?: boolean; effect: string };

/** The only list of spoken commands: recognition and the agent's briefing both use it. */
export function voiceControls(name: string): Control[] {
  const on = "starts the interactive conversation";
  return [
    { id: "on", phrase: "interactive mode on", effect: on },
    { id: "on", phrase: "interactive mode", alone: true, effect: on },
    { id: "on", phrase: `hey ${name} interactive mode`, alone: true, effect: on },
    { id: "off", phrase: "interactive mode off", effect: "ends it; the call goes on" },
    { id: "quiet", phrase: "just listen", effect: "you hear everything but do not reply" },
    { id: "talk", phrase: "stop listening", effect: "you reply again" },
    { id: "cut", phrase: "stop speaking", effect: "cuts what you are saying now" },
    { id: "hangup", phrase: "hang up the call", effect: "ends the call" },
  ];
}
export function voiceBrief(name: string) {
  return voiceControls(name)
    .map((c) => `"${c.phrase}"${c.alone ? " on its own" : ""}: ${c.effect}.`)
    .join(" ");
}

function words(text: string) {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}
/** Where a phrase occurs in normalised text; recognisers also write "hangup". */
function find(text: string, phrase: string) {
  const pattern = new RegExp(`(?<= |^)${words(phrase).replaceAll(" ", " ?")}(?= |$)`, "gu");
  return [...text.matchAll(pattern)].map((m) => ({ start: m.index, end: m.index + m[0].length }));
}
const isOnly = (text: string, phrase: string) =>
  words(text).replaceAll(" ", "") === words(phrase).replaceAll(" ", "");

function plain(text: string) {
  return text
    .replace(/^\s*```.*$/gmu, "")
    .replace(/!?\[([^\]]+)\]\([^)]*\)/gu, "$1")
    .replace(/^\s*[-+]\s+/gmu, "")
    .replace(/[*`~]/gu, "")
    .replace(/-{2,}|[-=]+>|<[-=]+|[←-⇿#_>|]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}
const sentences = new Intl.Segmenter(undefined, { granularity: "sentence" });

const FRAME_BYTES = 1920; // 20 ms
const LEAD_MS = 60; // frames sent ahead so that timer jitter is not audible
const STEP_MS = 5000; // how long a running tool may still take after off or hangup

type Message = VoiceTurn & { seq: number; from: number };
/** `drop`: no further sentences. `cut`: the sentence being played stops too. */
type Reply = { drop: AbortController; cut: AbortController; failed?: boolean };
type Activation = {
  agent?: VoiceAgent;
  work: AbortController;
  tools: Set<string>;
  queue: Message[];
  missed: string[];
  busy: boolean;
  quiet: boolean;
};

export function createVoiceSession(port: VoicePort, ops: VoiceOps) {
  let closed = false;
  let active: Activation | undefined;
  let hearing = Promise.resolve();
  const running = new Set<Promise<void>>();
  function track(work: Promise<void>) {
    running.add(work);
    void work.finally(() => running.delete(work));
  }
  const transcript: string[] = [];
  const label = (speaker: string | undefined) => ops.label?.(speaker) ?? speaker ?? "Unknown";
  const line = (s: VoiceTurn) => `${label(s.speaker)}: ${s.text}`;

  // Speaking: sentences are synthesised ahead and played strictly one after the other.
  let generation = 0,
    clock = 0,
    waiting = 0,
    seq = 0;
  let current: Reply | undefined;
  let synthesis: Promise<unknown> = Promise.resolve();
  let playback = Promise.resolve();
  const replies = new Set<Reply>();
  const spoken: { words: string; from: number; to: number }[] = [];

  function open(): Reply {
    const reply = { drop: new AbortController(), cut: new AbortController() };
    replies.add(reply);
    return reply;
  }
  function say(reply: Reply, text: string) {
    waiting++;
    const audio = synthesis.then(() =>
      reply.drop.signal.aborted ? undefined : ops.synthesize(text, reply.drop.signal),
    );
    synthesis = audio.catch(() => {});
    playback = playback.then(async () => {
      try {
        const pcm = await audio;
        if (pcm && !reply.drop.signal.aborted) {
          current = reply;
          await play(reply, text, pcm);
        }
      } catch {
        if (!reply.drop.signal.aborted) {
          reply.failed = true;
          ops.log("voice why=speech-failed");
        }
      } finally {
        if (!--waiting) {
          port.drain?.();
        }
      }
    });
    return playback;
  }
  async function play(reply: Reply, text: string, pcm: Buffer) {
    const at = Date.now();
    const sentence = { words: words(text), from: at, to: Infinity };
    let sent = 0;
    spoken.push(sentence);
    ops.log("voice why=playback-start");
    try {
      while (sent < pcm.length && !reply.cut.signal.aborted) {
        const frame = Buffer.alloc(FRAME_BYTES);
        pcm.copy(frame, 0, sent);
        port.frame(generation, frame);
        sent += FRAME_BYTES;
        clock = Math.max(clock, Date.now()) + 20;
        await delay(Math.max(0, clock - LEAD_MS - Date.now()));
      }
    } finally {
      sentence.to = Date.now();
      const complete = sent >= pcm.length;
      if (sent) {
        ops.played?.(at, pcm.subarray(0, sent), complete ? text : undefined);
        transcript.push(`${ops.name}: ${text}${complete ? "" : " [interrupted]"}`);
      }
    }
  }
  /** Resolves when everything said so far for this reply has been played or dropped. */
  async function finished(reply: Reply) {
    await playback;
    replies.delete(reply);
    if (current === reply) {
      current = undefined;
    }
  }
  async function announce(text: string) {
    const reply = open();
    void say(reply, text);
    await finished(reply);
  }
  function cut(reply: Reply) {
    reply.drop.abort();
    reply.cut.abort();
    port.stop(generation++);
    clock = 0;
  }
  function dropReplies() {
    for (const reply of replies) {
      reply.drop.abort();
    }
  }

  async function activate() {
    const a: Activation = {
      work: new AbortController(),
      tools: new Set(),
      queue: [],
      missed: [],
      busy: false,
      quiet: false,
    };
    active = a;
    ops.log("voice why=mode-on");
    try {
      const [agent] = await Promise.all([
        ops.seed([...transcript]),
        announce("Interactive mode enabled, building context"),
      ]);
      a.agent = agent;
      if (a !== active) {
        await agent.close();
        return;
      }
      if (!a.quiet) {
        await announce("I'm listening");
      }
      ops.log("voice why=ready");
      pump(a);
    } catch {
      ops.log("voice why=context-failed");
      if (a === active) {
        active = undefined;
      }
    }
  }
  /** Nothing new starts; a tool that is already running may finish. */
  function deactivate() {
    const a = active;
    active = undefined;
    dropReplies();
    if (!a) {
      return;
    }
    if (a.tools.size) {
      setTimeout(() => a.work.abort(), STEP_MS).unref();
    } else {
      a.work.abort();
    }
    if (!a.busy && a.agent) {
      track(a.agent.close());
    }
  }
  function pump(a: Activation) {
    const { agent } = a;
    if (a.busy || !agent || a !== active || !a.queue.length) {
      return;
    }
    a.busy = true;
    track(
      respond(a, agent, a.queue.shift()!).finally(() => {
        a.busy = false;
        if (a === active) {
          pump(a);
        } else {
          track(agent.close());
        }
      }),
    );
  }
  async function respond(a: Activation, agent: VoiceAgent, message: Message) {
    const reply = open();
    let buffer = "",
      said = false;
    ops.log("voice why=agent-start");
    try {
      await agent.answer(message, {
        signal: a.work.signal,
        text: (delta, done) => {
          buffer += delta;
          const parts = [...sentences.segment(buffer)].map((s) => s.segment);
          buffer = done ? "" : (parts.pop() ?? "");
          for (const part of parts.filter((p) => !isSilentReplyText(p)).map(plain)) {
            if (/[\p{L}\p{N}]/u.test(part) && !reply.drop.signal.aborted) {
              said = true;
              void say(reply, part);
            }
          }
        },
        tool: (id, name, ok) => {
          ops.tool?.(message.seq, id, name, ok);
          if (ok === undefined) {
            a.tools.add(id);
          } else {
            a.tools.delete(id);
          }
          if (a !== active && !a.tools.size) {
            a.work.abort();
          }
        },
      });
    } catch {
      if (!a.work.signal.aborted) {
        reply.failed = true;
        ops.log("voice why=response-failed");
      }
    }
    // The next turn may start thinking while this one is still being spoken.
    track(
      finished(reply).then(() => {
        const result = reply.failed
          ? "failed"
          : reply.drop.signal.aborted
            ? "interrupted"
            : said
              ? "played"
              : "silent";
        ops.outcome?.(message.seq, result);
        ops.log(`voice why=reply-${result}`);
      }),
    );
  }

  // Listening: controls act per segment, the agent gets whole turns.
  let turn: VoiceSegment[] = [];
  let previous: { speaker?: string; words: string } | undefined;

  const echoed = (phrase: string, from: number, to: number) =>
    spoken.some((s) => s.from < to && s.to > from && find(s.words, phrase).length > 0);

  /** Commands that end in this segment, in spoken order; they may begin in the one before. */
  function commands(segment: VoiceSegment) {
    const before =
      previous && previous.speaker === segment.speaker && previous.words
        ? `${previous.words} `
        : "";
    const text = words(segment.text);
    previous = { speaker: segment.speaker, words: text };
    const found = voiceControls(ops.name)
      .filter((c) => !c.alone)
      .flatMap((c) =>
        find(before + text, c.phrase)
          .filter(({ end }) => end > before.length)
          .map(({ start, end }) => ({
            id: c.id,
            echo: echoed(c.phrase, segment.from, segment.to),
            start: start - before.length,
            end: end - before.length,
          })),
      )
      .toSorted((a, b) => a.end - b.end);
    let rest = text;
    for (const { start, end } of found.toReversed()) {
      rest = rest.slice(0, Math.max(0, start)) + rest.slice(end);
    }
    const ids = found.filter((c) => !c.echo).map((c) => c.id);
    return {
      ids: ids.includes("off") ? ids.filter((id) => id !== "on") : ids,
      bare: found.length > 0 && !rest.trim(),
    };
  }

  async function hear(segment: VoiceSegment) {
    transcript.push(line(segment));
    if (closed || !(await ops.allowed(segment.candidates))) {
      return;
    }
    const { ids, bare } = commands(segment);
    for (const id of ids) {
      ops.log(`voice why=command-${id}`);
      if (id === "hangup") {
        close();
        ops.hangup?.();
        return;
      }
      if (id === "off" && active) {
        turn = [];
        deactivate();
        void announce("Goodbye");
        return;
      }
      if (id === "on" && !active) {
        turn = [];
        void activate();
        return;
      }
      if (id === "cut" && current) {
        cut(current);
      }
      if (id === "quiet" && active) {
        active.quiet = true;
        dropReplies();
        for (const message of active.queue.splice(0)) {
          active.missed.push(message.text);
          ops.outcome?.(message.seq, "suppressed");
        }
      }
      if (id === "talk" && active) {
        active.quiet = false;
      }
    }
    // A bare command is not something to answer.
    if (!bare) {
      turn.push(segment);
    }
  }
  function finishTurn() {
    const segments = turn;
    turn = [];
    if (closed || !segments.length) {
      return;
    }
    const { from } = segments[0];
    if (!active) {
      const text = segments.map((s) => s.text).join(" ");
      const start = voiceControls(ops.name).find((c) => c.alone && isOnly(text, c.phrase));
      if (start && !echoed(start.phrase, from, segments.at(-1)!.to)) {
        void activate();
      }
      return;
    }
    if (active.quiet) {
      active.missed.push(...segments.map(line));
      return;
    }
    const single = segments.every((s) => s.speaker === segments[0].speaker);
    const text = segments.map(single ? (s) => s.text : line).join(single ? " " : "\n");
    const missed = active.missed.splice(0);
    const message: Message = {
      seq: seq++,
      from,
      text: missed.length
        ? `Said while you were just listening:\n${missed.join("\n")}\n\nSaid now:\n${text}`
        : text,
      speaker: single ? segments[0].speaker : undefined,
      candidates: [...new Set(segments.flatMap((s) => s.candidates))],
    };
    ops.request?.(message.seq, from);
    active.queue.push(message);
    pump(active);
  }
  function next(step: () => Promise<void> | void) {
    hearing = hearing.then(step).catch(() => ops.log("voice why=turn-failed"));
  }

  function close() {
    if (closed) {
      return;
    }
    closed = true;
    deactivate();
    for (const reply of replies) {
      cut(reply);
    }
    ops.disposeSpeech?.();
  }
  return {
    heard: (segment: VoiceSegment) => {
      ops.human?.(segment.from, segment.to, segment.speaker, segment.text);
      next(() => hear(segment));
    },
    endTurn: () => next(finishTurn),
    close,
    /** After close: wait for the step that was still running, so the notes can report it. */
    drain: async () => {
      const limit = new AbortController();
      await Promise.race([
        (async () => {
          await hearing;
          while (running.size) {
            await Promise.all(running);
          }
        })(),
        delay(STEP_MS + 1000, undefined, { signal: limit.signal }).catch(() => {}),
      ]);
      limit.abort();
    },
  };
}
