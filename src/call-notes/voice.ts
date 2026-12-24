import { setTimeout as delay } from "node:timers/promises";
import { isSilentReplyText } from "../auto-reply/tokens.js";

export type VoicePort = {
  frame: (generation: number, pcm: Buffer) => void;
  stop: (generation: number) => void;
  drain?: () => void;
};
/** One recognised speech segment; `speaker` is the member whose stream it came from, once known. */
export type VoiceSegment = {
  stream: number;
  text: string;
  speaker?: string;
  from: number;
  to: number;
};
export type VoiceOutcome = "played" | "silent" | "failed" | "interrupted" | "suppressed";
export type VoiceTurn = { text: string; speaker?: string };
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
  /** May this person use the agent in a call? An unknown one may when anyone in the call may. */
  allowed: (speaker: string | undefined) => Promise<boolean>;
  label?: (speaker: string | undefined) => string;
  transcribe: (pcm: Buffer, signal: AbortSignal, rate?: number) => Promise<string>;
  synthesize: (text: string, signal: AbortSignal) => Promise<Buffer>;
  seed: (call: readonly string[]) => Promise<VoiceAgent>;
  disposeSpeech?: () => void;
  /** Nothing is being said or about to be said any more. */
  silent?: () => void;
  onError?: (reason: string) => void;
  onOff?: () => void;
  hangup?: () => void;
  request?: (seq: number, from: number) => void;
  outcome?: (seq: number, result: VoiceOutcome) => void;
  tool?: (seq: number, id: string, name: string, ok?: boolean) => void;
  human?: (
    from: number,
    to: number,
    speaker: string | undefined,
    text: string,
    stream: number,
  ) => void;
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
    { id: "talk", phrase: "start talking", effect: "you reply again after just listen" },
    { id: "talk", phrase: "continue talking", effect: "you reply again after just listen" },
    { id: "cut", phrase: "stop speaking", effect: "cuts what you are saying or about to say" },
    { id: "cut", phrase: "stop talking", effect: "cuts what you are saying or about to say" },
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

type Message = VoiceTurn & { seq: number; from: number; reply: Reply };
/** Opened when the turn is queued; `drop` stops the sentence being played and everything after it. */
type Reply = { drop: AbortController; failed?: boolean };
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
  const transcript: { at: number; text: string }[] = [];
  const label = (speaker: string | undefined) => ops.label?.(speaker) ?? speaker ?? "Unknown";
  const line = (s: { speaker?: string; text: string }) => `${label(s.speaker)}: ${s.text}`;

  // Speaking: sentences are synthesised ahead and played strictly one after the other.
  let generation = 0,
    clock = 0,
    waiting = 0,
    seq = 0;
  let synthesis: Promise<unknown> = Promise.resolve();
  let playback = Promise.resolve();
  const replies = new Set<Reply>();
  const spoken: { words: string; from: number; to: number }[] = [];

  function open(): Reply {
    const reply = { drop: new AbortController() };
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
          await play(reply, text, pcm);
        }
      } catch {
        if (!reply.drop.signal.aborted) {
          reply.failed = true;
          ops.log("voice why=speech-failed");
          ops.onError?.("Speech unavailable");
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
      while (sent < pcm.length && !reply.drop.signal.aborted) {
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
        transcript.push({
          at,
          text: `${ops.name}: ${text}${complete ? "" : " [interrupted]"}`,
        });
      }
    }
  }
  /** Resolves when everything said so far for this reply has been played or dropped. */
  async function finished(reply: Reply) {
    await playback;
    if (replies.delete(reply) && !replies.size) {
      ops.silent?.();
    }
  }
  async function announce(text: string) {
    const reply = open();
    void say(reply, text);
    await finished(reply);
  }
  /** Stops the sentence being played, everything behind it and the answers still to come. */
  function cutReplies() {
    if (!replies.size) {
      return;
    }
    for (const reply of replies) {
      reply.drop.abort();
    }
    replies.clear();
    ops.silent?.();
    port.stop(generation++);
    clock = 0;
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
        ops.seed(transcript.toSorted((a, b) => a.at - b.at).map(({ text }) => text)),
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
      ops.onError?.("Context unavailable");
      if (a === active) {
        active = undefined;
        a.queue.forEach(({ reply }) => replies.delete(reply));
      }
    }
  }
  /** Nothing new starts; a tool that is already running may finish. */
  function deactivate() {
    const a = active;
    active = undefined;
    cutReplies();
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
    const { reply } = message;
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
        ops.onError?.("Agent unavailable");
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

  // Listening: controls act per segment, the agent gets whole turns. Each stream has its own.
  /** `cut`: start of the sentence that has already cut; it must not cut a later answer too. */
  type Listener = { turn: VoiceSegment[]; before: string; from: number; cut?: number };
  const listeners = new Map<number, Listener>();
  function listener(stream: number) {
    let l = listeners.get(stream);
    if (!l) {
      l = { turn: [], before: "", from: -1 };
      listeners.set(stream, l);
    }
    return l;
  }
  const forgetTurns = () => listeners.forEach((l) => (l.turn = []));

  const echoed = (phrase: string, from: number, to: number) =>
    spoken.some((s) => s.from < to && s.to > from && find(s.words, phrase).length > 0);

  /** Commands that end in this segment, in spoken order; they may begin in the one before. */
  function commands(segment: VoiceSegment) {
    const { before } = listener(segment.stream);
    const text = words(segment.text);
    const found = voiceControls(ops.name)
      .filter((c) => !c.alone)
      .flatMap((c) =>
        find(before + text, c.phrase)
          .filter(({ end }) => end > before.length)
          .map(({ start, end }) => ({
            id: c.id,
            // While replies are on, "continue talking" is a request to the agent.
            ask: c.id === "talk" && !active?.quiet,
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
      bare: found.length > 0 && !rest.trim() && !found.some((c) => c.ask),
    };
  }

  /** Unfinished speech: only silence acts early, the finished segment does the rest. */
  async function peek(segment: VoiceSegment) {
    const { ids } = commands(segment);
    if (
      ids.some((id) => id === "cut" || id === "quiet" || id === "off") &&
      (await ops.allowed(segment.speaker)) &&
      // The finished segment has acted by itself; what is said now may be its answer.
      segment.from > listener(segment.stream).from &&
      segment.from !== listener(segment.stream).cut
    ) {
      listener(segment.stream).cut = segment.from;
      cutReplies();
    }
  }

  async function hear(segment: VoiceSegment) {
    const { stream, speaker } = segment;
    transcript.push({ at: segment.from, text: line(segment) });
    if (closed || !(await ops.allowed(speaker))) {
      return;
    }
    const { ids, bare } = commands(segment);
    const text = words(segment.text);
    listener(stream).before = text && `${text} `;
    for (const id of ids) {
      ops.log(`voice why=command-${id}`);
      if (id === "hangup") {
        close();
        ops.hangup?.();
        return;
      }
      if (id === "off" && active) {
        off();
        return;
      }
      if (id === "on" && !active) {
        forgetTurns();
        void activate();
        return;
      }
      if (id === "cut" && segment.from !== listener(stream).cut) {
        cutReplies();
      }
      if (id === "quiet" && active) {
        active.quiet = true;
        cutReplies();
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
      listener(stream).turn.push(segment);
    }
  }
  function finishTurn(stream: number) {
    const l = listener(stream);
    const segments = l.turn;
    l.turn = [];
    if (closed || !segments.length) {
      return;
    }
    const { from } = segments[0];
    const text = segments.map((s) => s.text).join(" ");
    if (!active) {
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
    const missed = active.missed.splice(0);
    const message: Message = {
      seq: seq++,
      from,
      reply: open(),
      text: missed.length
        ? `Said while you were just listening:\n${missed.join("\n")}\n\nSaid now:\n${text}`
        : text,
      // The member may have become known during the turn.
      speaker: segments.find((s) => s.speaker)?.speaker,
    };
    ops.request?.(message.seq, from);
    active.queue.push(message);
    pump(active);
  }
  function next(step: () => Promise<void> | void) {
    hearing = hearing.then(step).catch(() => ops.log("voice why=turn-failed"));
  }

  function off() {
    forgetTurns();
    deactivate();
    void announce("Goodbye").then(() => ops.onOff?.());
  }
  function close() {
    if (closed) {
      return;
    }
    closed = true;
    deactivate();
    ops.disposeSpeech?.();
  }
  return {
    activate,
    off,
    heard: (segment: VoiceSegment) => {
      ops.human?.(segment.from, segment.to, segment.speaker, segment.text, segment.stream);
      listener(segment.stream).from = segment.from;
      next(() => hear(segment));
    },
    /** Is there anything that "stop speaking" could cut? */
    replying: () => replies.size > 0,
    peek,
    endTurn: (stream: number) => next(() => finishTurn(stream)),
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
