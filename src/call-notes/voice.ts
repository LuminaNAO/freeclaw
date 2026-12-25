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
export type VoiceOutcome =
  | "played"
  | "silent"
  | "failed"
  | "interrupted"
  | "suppressed"
  | "replaced";
/** Everything the agent has to answer now, and whose words these are. */
export type VoiceTurn = { text: string; speakers: (string | undefined)[] };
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
const ECHO_MS = 500; // an echo comes later, and when a word was spoken is only estimated

/** What one speaker said until they were finished. */
type Turn = { seq: number; from: number; speaker?: string; text: string; replaced?: boolean };
type Reply = {
  /** Stops the sentence being played. */
  drop: AbortController;
  /** No further sentence starts. */
  rest: AbortController;
  said: string[];
  unsaid: string[];
  failed?: boolean;
};
/** The one answer to all of `turns`. */
type Answer = {
  turns: Turn[];
  missed: string[];
  stopped: Answer[];
  reply: Reply;
  /** The agent's run; it ends when `stopping` and no tool is running. */
  work: AbortController;
  running: boolean;
  stopping?: boolean;
  replaced?: boolean;
  tools: Set<string>;
  ran: string[];
};
type Activation = {
  agent?: VoiceAgent;
  /** The latest one, also when it is over. */
  answer?: Answer;
  /** Not answered yet. */
  turns: Turn[];
  /** Said while the agent was to be quiet. */
  missed: string[];
  /** Answers that ended early and that the agent has not been told about. */
  stopped: Answer[];
  quiet: boolean;
};

/** What the agent must know about an answer that ended early. */
function report({ reply, ran }: Answer) {
  const facts = [
    reply.said.length && `You said aloud: ${reply.said.join(" ")}`,
    reply.unsaid.length && `Not spoken, so nobody heard it: ${reply.unsaid.join(" ")}`,
    ran.length && `Tools that already ran for it, not to be run again for it: ${ran.join(", ")}`,
  ].filter(Boolean);
  return facts.length ? `Your answer ended early because someone spoke.\n${facts.join("\n")}` : "";
}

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
  const spoken: { words: string; from: number; to: number; ms: number }[] = [];

  function open(): Reply {
    const reply = {
      drop: new AbortController(),
      rest: new AbortController(),
      said: [],
      unsaid: [],
    };
    replies.add(reply);
    return reply;
  }
  /** Is there anything that "stop speaking" could cut? */
  const replying = () => replies.size > 0 || Boolean(active?.turns.length);
  function say(reply: Reply, text: string) {
    const { signal } = reply.rest;
    waiting++;
    reply.unsaid.push(text);
    const audio = synthesis.then(() => (signal.aborted ? undefined : ops.synthesize(text, signal)));
    synthesis = audio.catch(() => {});
    playback = playback.then(async () => {
      try {
        const pcm = await audio.finally(() => signal.aborted || reply.unsaid.shift());
        if (pcm && !signal.aborted) {
          await play(reply, text, pcm);
        }
      } catch {
        if (!signal.aborted) {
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
    const sentence = { words: words(text), from: at, to: Infinity, ms: pcm.length / 96 };
    let sent = 0;
    spoken.push(sentence);
    const said = reply.said.push(text) - 1;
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
        reply.said[said] += complete ? "" : " [interrupted]";
        transcript.push({ at, text: `${ops.name}: ${reply.said[said]}` });
      }
    }
  }
  /** Resolves when everything said so far for this reply has been played or dropped. */
  async function finished(reply: Reply) {
    await playback;
    if (replies.delete(reply) && !replying()) {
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
    if (!replying()) {
      return;
    }
    for (const turn of active?.turns.splice(0) ?? []) {
      active?.missed.push(line(turn));
      ops.outcome?.(turn.seq, turn.replaced ? "interrupted" : "suppressed");
    }
    ops.silent?.();
    if (!replies.size) {
      return;
    }
    for (const reply of replies) {
      reply.rest.abort();
      reply.drop.abort();
    }
    replies.clear();
    port.stop(generation++);
    clock = 0;
  }
  /** Nothing new starts; a tool that is already running may finish. */
  function stop(answer: Answer) {
    answer.stopping = true;
    if (!answer.tools.size) {
      answer.work.abort();
    }
  }
  /** Someone speaks: the sentence being played is the last one, the next answer covers the rest. */
  function replace(a: Activation) {
    const { answer } = a;
    if (!answer || answer.stopping || !(answer.running || answer.reply.unsaid.length)) {
      return;
    }
    const { reply, running: unfinished } = answer;
    reply.rest.abort();
    stop(answer);
    if (unfinished) {
      a.missed.unshift(...answer.missed);
      a.stopped.unshift(...answer.stopped);
    }
    a.stopped.push(answer);
    // After "stop speaking" nobody wants that answer any more.
    if (!reply.drop.signal.aborted) {
      answer.replaced = true;
      a.turns.unshift(...answer.turns.map((turn) => ({ ...turn, replaced: true })));
    }
  }

  async function activate() {
    const a: Activation = {
      turns: [],
      missed: [],
      stopped: [],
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
      }
    }
  }
  function deactivate() {
    cutReplies();
    const a = active;
    active = undefined;
    const answer = a?.answer;
    if (answer?.running) {
      stop(answer);
      setTimeout(() => answer.work.abort(), STEP_MS).unref();
    } else if (a?.agent) {
      track(a.agent.close());
    }
  }
  /** Answers everything still open, once the agent is free and nobody is in the middle of a turn. */
  function pump(a: Activation) {
    const { agent } = a;
    if (
      !agent ||
      a !== active ||
      a.answer?.running ||
      !a.turns.length ||
      [...listeners.values()].some((l) => l.speaking)
    ) {
      return;
    }
    const answer: Answer = {
      turns: a.turns.splice(0).toSorted((x, y) => x.from - y.from),
      missed: a.missed.splice(0),
      stopped: a.stopped.splice(0),
      reply: open(),
      work: new AbortController(),
      running: true,
      tools: new Set(),
      ran: [],
    };
    a.answer = answer;
    track(
      respond(agent, answer).finally(() => {
        answer.running = false;
        if (a === active) {
          pump(a);
        } else {
          track(agent.close());
        }
      }),
    );
  }
  function prompt({ turns, missed, stopped }: Answer) {
    const before = stopped.map(report).filter(Boolean);
    if (missed.length) {
      before.push(`Said while you were to be quiet:\n${missed.join("\n")}`);
    }
    return before.length || turns.length > 1
      ? [...before, `Give one answer to all of this:\n${turns.map(line).join("\n")}`].join("\n\n")
      : turns[0].text;
  }
  async function respond(agent: VoiceAgent, answer: Answer) {
    const { reply, turns, tools } = answer;
    const { seq } = turns.at(-1)!;
    let buffer = "";
    ops.log("voice why=agent-start");
    try {
      await agent.answer(
        { text: prompt(answer), speakers: [...new Set(turns.map((turn) => turn.speaker))] },
        {
          signal: answer.work.signal,
          text: (delta, done) => {
            buffer += delta;
            const parts = [...sentences.segment(buffer)].map((s) => s.segment);
            buffer = done ? "" : (parts.pop() ?? "");
            for (const part of parts.filter((p) => !isSilentReplyText(p)).map(plain)) {
              if (/[\p{L}\p{N}]/u.test(part) && !reply.rest.signal.aborted) {
                void say(reply, part);
              }
            }
          },
          tool: (id, name, ok) => {
            ops.tool?.(seq, id, name, ok);
            if (ok === undefined) {
              tools.add(id);
            } else {
              tools.delete(id);
              answer.ran.push(ok ? name : `${name} (failed)`);
            }
            if (answer.stopping && !tools.size) {
              answer.work.abort();
            }
          },
        },
      );
    } catch {
      if (!answer.work.signal.aborted) {
        reply.failed = true;
        ops.log("voice why=response-failed");
        ops.onError?.("Agent unavailable");
      }
    }
    // The next answer may be prepared while this one is still being spoken.
    track(
      finished(reply).then(() => {
        const result = reply.drop.signal.aborted
          ? "interrupted"
          : answer.replaced
            ? "replaced"
            : reply.failed
              ? "failed"
              : reply.said.length
                ? "played"
                : "silent";
        ops.log(`voice why=reply-${result}`);
        if (answer.replaced) {
          return; // the next answer decides what became of these turns
        }
        for (const turn of turns) {
          const later = result === "played" ? "replaced" : "interrupted";
          const settled = result === "played" || result === "silent";
          ops.outcome?.(turn.seq, turn.replaced && settled ? later : result);
        }
      }),
    );
  }

  // Listening: controls act per segment, the agent gets whole turns. Each stream has its own.
  /** `cut`: start of the sentence that has already cut; it must not cut a later answer too. */
  type Listener = {
    turn: VoiceSegment[];
    before: string;
    from: number;
    cut?: number;
    /** Words of a turn that has not ended yet were recognised. */
    speaking: boolean;
    ended: number;
  };
  const listeners = new Map<number, Listener>();
  function listener(stream: number) {
    let l = listeners.get(stream);
    if (!l) {
      l = { turn: [], before: "", from: -1, speaking: false, ended: -1 };
      listeners.set(stream, l);
    }
    return l;
  }
  const forgetTurns = () => listeners.forEach((l) => (l.turn = []));

  const echoed = (phrase: string, from: number, to: number) =>
    spoken.some((s) => s.from < to && s.to > from && find(s.words, phrase).length > 0);

  /** Is this the agent's own voice coming back? Judged by the words it was saying at that time. */
  function isEcho({ text, from, to }: VoiceSegment) {
    const said = new Set(
      spoken.flatMap((s) =>
        s.words.split(" ").filter((_, i, all) => {
          const at = s.from + (i / all.length) * s.ms;
          return at > from - ECHO_MS && at < Math.min(to + ECHO_MS, s.to);
        }),
      ),
    );
    const heard = words(text).split(" ");
    return heard.filter((word) => said.has(word)).length >= 0.8 * heard.length;
  }
  /** Words for the agent, not only a command, noise or an echo. */
  const isSpeech = (segment: VoiceSegment, bare: boolean) =>
    !bare && words(segment.text) !== "" && !isEcho(segment);
  function speaking(l: Listener) {
    l.speaking = true;
    if (active && !active.quiet) {
      replace(active);
    }
  }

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

  /** Unfinished speech: only silence and a replaced answer act early, the finished segment does the rest. */
  async function peek(segment: VoiceSegment) {
    const { ids, bare } = commands(segment);
    const l = listener(segment.stream);
    const cut = ids.some((id) => id === "cut" || id === "quiet" || id === "off");
    // The last word may be incomplete: it is neither new speech nor an echo yet.
    const text = segment.text.trim().replace(/\s*\S+$/u, "");
    if (!cut && (segment.to <= l.ended || !isSpeech({ ...segment, text }, bare))) {
      return;
    }
    // The finished segment has acted by itself; what is said now may be its answer.
    if (!(await ops.allowed(segment.speaker)) || segment.from <= l.from) {
      return;
    }
    if (!cut) {
      speaking(l);
    } else if (segment.from !== l.cut) {
      l.cut = segment.from;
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
      }
      if (id === "talk" && active) {
        active.quiet = false;
      }
    }
    if (!isSpeech(segment, bare)) {
      return;
    }
    const l = listener(stream);
    l.turn.push(segment);
    const said = l.turn.map((s) => s.text).join(" ");
    const start = voiceControls(ops.name).find((c) => c.alone && isOnly(said, c.phrase));
    if (!active && start && !echoed(start.phrase, l.turn[0].from, segment.to)) {
      forgetTurns();
      void activate();
      return;
    }
    speaking(l);
  }
  function finishTurn(stream: number) {
    const l = listener(stream);
    const segments = l.turn;
    l.turn = [];
    l.speaking = false;
    l.ended = Date.now();
    if (closed || !active) {
      return;
    }
    if (active.quiet) {
      active.missed.push(...segments.map(line));
    } else if (segments.length) {
      const { from } = segments[0];
      // The member may have become known during the turn.
      const speaker = segments.find((s) => s.speaker)?.speaker;
      const text = segments.map((s) => s.text).join(" ");
      active.turns.push({ seq, from, speaker, text });
      ops.request?.(seq++, from);
    }
    // Also without new words: others may have waited for this turn to end.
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
    replying,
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
