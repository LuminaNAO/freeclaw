import { setTimeout as delay } from "node:timers/promises";
import { SILENT_CONTROL_TOKENS } from "../auto-reply/tokens.js";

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
/** What someone asks of the call itself in their own words. */
export type VoiceIntent = {
  id: "none" | "resume" | "quiet" | "stop" | "off" | "faster" | "slower" | "normal" | "wait";
  /** For "wait". */
  seconds?: number;
  /** The same words also ask the agent something else. */
  also?: boolean;
};
/** Everything the agent has to answer now, and whose words these are. */
export type VoiceTurn = { text: string; speakers: (string | undefined)[] };
/** The disposable agent session of one activation. */
export type VoiceAgent = {
  answer: (
    turn: VoiceTurn,
    on: {
      signal: AbortSignal;
      /** The next piece of the answer; `done` flushes the last sentence of a text block. */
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
  /** Judges words that matched no exact command. */
  intent?: (
    heard: { before: string[]; said: string; silenced: boolean },
    signal: AbortSignal,
  ) => Promise<VoiceIntent>;
  /** Quiet in ms that ends a turn, for the speakers who changed it in an earlier call. */
  pauses?: Record<string, number>;
  /** Keeps a speaker's pause for later calls; without one it is forgotten. */
  keepPause?: (speaker: string, ms?: number) => void;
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

const PAUSE_MS = 1500; // the quiet that ends a turn
const PAUSE_STEP_MS = 500;
const PAUSE_MIN_MS = 500;
const PAUSE_MAX_MS = 5000;
const pauseOf = (ms: number) => Math.min(PAUSE_MAX_MS, Math.max(PAUSE_MIN_MS, ms));
const INTENT_MS = 8000; // a later judgement is about a conversation that has moved on

type ControlId = "off" | "on" | "hangup" | "quiet" | "talk" | "cut";
type Control = { id: ControlId; phrase: string; alone?: boolean; effect: string };

/** The only list of spoken commands: recognition and the agent's briefing both use it. */
export function voiceControls(name: string): Control[] {
  const talk = "you reply again after just listen";
  const on = "starts the interactive conversation";
  return [
    { id: "on", phrase: "interactive mode on", effect: on },
    { id: "on", phrase: "start interactive mode", effect: on },
    { id: "on", phrase: "enable interactive mode", effect: on },
    { id: "on", phrase: "interactive mode", alone: true, effect: on },
    { id: "on", phrase: `hey ${name} interactive mode`, alone: true, effect: on },
    { id: "off", phrase: "interactive mode off", effect: "ends it; the call goes on" },
    { id: "quiet", phrase: "just listen", effect: "you hear everything but do not reply" },
    { id: "talk", phrase: "start talking", effect: talk },
    { id: "talk", phrase: "continue talking", effect: talk },
    // Everyday words, also said to other people: within a longer sentence the meaning decides.
    { id: "talk", phrase: "resume talking", alone: true, effect: talk },
    { id: "talk", phrase: "stop listening", alone: true, effect: talk },
    { id: "talk", phrase: "keep talking", alone: true, effect: talk },
    { id: "talk", phrase: "keep going", alone: true, effect: talk },
    { id: "cut", phrase: "stop speaking", effect: "cuts what you are saying or about to say" },
    { id: "cut", phrase: "stop talking", effect: "cuts what you are saying or about to say" },
    { id: "hangup", phrase: "hang up the call", effect: "ends the call" },
  ];
}
export function voiceBrief(name: string) {
  return [
    ...voiceControls(name).map((c) => `"${c.phrase}"${c.alone ? " on its own" : ""}: ${c.effect}.`),
    `The call says "I'm back." when just listen ends. Do not repeat it; answer what you heard.`,
    "People can also ask in their own words that you reply again, be quiet, stop speaking or turn interactive mode off,",
    `and that you wait longer or answer quicker, for example "wait two seconds": you wait for ${PAUSE_MS / 1000} seconds of quiet before you answer, each person can set ${PAUSE_MIN_MS / 1000} to ${PAUSE_MAX_MS / 1000} seconds for themselves, it is remembered for later calls, and "go back to normal" undoes it.`,
  ].join(" ");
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
const FILLERS = new Set("ok okay yes yeah so well and now just please".split(" "));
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
const silentTokens = new RegExp(`\\b(?:${SILENT_CONTROL_TOKENS.join("|")})\\b`, "gu");
const abbreviation =
  /\b(?:\p{L}|mr|mrs|ms|dr|prof|sr|jr|st|vs|etc|fig|no|approx|inc|ltd|corp|co|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)\.\s*$/iu;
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
  missed: Turn[];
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
  missed: Turn[];
  /** Answers that ended early and that the agent has not been told about. */
  stopped: Answer[];
  quiet: boolean;
  /** Ignore a repeated resume only until the first answer is heard. */
  resumed?: string;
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
  const ending = new AbortController();
  /** By speaker, or by stream while the speaker is unknown. */
  const pauses = new Map<string | number, number>(
    Object.entries(ops.pauses ?? {}).map(([speaker, ms]) => [speaker, pauseOf(ms)]),
  );
  const pause = (stream: number, speaker: string | undefined) =>
    pauses.get(stream) ?? pauses.get(speaker ?? stream) ?? PAUSE_MS;
  const transcript: { at: number; text: string }[] = [];
  const label = (speaker: string | undefined) => ops.label?.(speaker) ?? speaker ?? "Unknown";
  const line = (s: { speaker?: string; text: string }) => `${label(s.speaker)}: ${s.text}`;

  // Speaking: sentences are synthesised ahead and played strictly one after the other.
  let generation = 0,
    clock = 0,
    waiting = 0,
    seq = 0;
  /** Turns that only asked something of the call itself; the agent owes them no answer. */
  const handled = new Set<number>();
  const settle = (seq: number, result: VoiceOutcome) =>
    ops.outcome?.(seq, handled.has(seq) ? "silent" : result);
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
  function resume(a: Activation, text: string) {
    a.quiet = false;
    a.resumed = words(text);
    void announce("I'm back.");
  }
  /** Stops the sentence being played, everything behind it and the answers still to come. */
  function cutReplies() {
    if (active) {
      active.resumed = undefined;
    }
    if (!replying()) {
      return;
    }
    for (const turn of active?.turns.splice(0) ?? []) {
      active?.missed.push(turn);
      settle(turn.seq, turn.replaced ? "interrupted" : "suppressed");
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
      a.turns.unshift(
        ...answer.turns
          .filter((turn) => !handled.has(turn.seq))
          .map((turn) => ({ ...turn, replaced: true })),
      );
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
      before.push(`Said while you were to be quiet:\n${missed.map(line).join("\n")}`);
    }
    return before.length || turns.length > 1
      ? [...before, `Give one answer to all of this:\n${turns.map(line).join("\n")}`].join("\n\n")
      : turns[0].text;
  }
  async function respond(agent: VoiceAgent, answer: Answer) {
    const { reply, turns, tools } = answer;
    const { seq } = turns.at(-1)!;
    let buffer = "";
    let pause: NodeJS.Timeout | undefined;
    function text(delta: string, done: boolean) {
      clearTimeout(pause);
      buffer += delta;
      let start = 0;
      for (const { segment, index } of sentences.segment(buffer)) {
        const end = index + segment.length;
        const boundary =
          /(?:[.!?][”’"')]*\s+|[。！？]\s*|\n)$/u.test(segment) && !abbreviation.test(segment);
        if (!(done && end === buffer.length) && !boundary) {
          continue;
        }
        const part = plain(buffer.slice(start, end).replace(silentTokens, ""));
        start = end;
        if (/[\p{L}\p{N}]/u.test(part) && !reply.rest.signal.aborted) {
          void say(reply, part);
        }
      }
      buffer = buffer.slice(start);
      // The runner trims trailing spaces and some providers withhold text_end until
      // the entire tool call is ready. Allow a continuation across normal token gaps.
      if (/[.!?:…][”’"')*`~]*\s*$/u.test(buffer)) {
        // Numbers and abbreviations can also end a sentence. Give them longer
        // to continue, but never wait indefinitely for tool arguments.
        const ambiguous = abbreviation.test(buffer) || /\d\.$/u.test(buffer);
        pause = setTimeout(() => text("", true), ambiguous ? 700 : 350);
      }
    }
    ops.log("voice why=agent-start");
    try {
      await agent.answer(
        { text: prompt(answer), speakers: [...new Set(turns.map((turn) => turn.speaker))] },
        {
          signal: answer.work.signal,
          text,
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
    } finally {
      clearTimeout(pause);
    }
    // The next answer may be prepared while this one is still being spoken.
    track(
      finished(reply).then(() => {
        if (active?.answer === answer && !reply.drop.signal.aborted) {
          active.resumed = undefined;
        }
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
          settle(turn.seq, turn.replaced && settled ? later : result);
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
    /** An exact command acted in this turn. */
    command: boolean;
  };
  const listeners = new Map<number, Listener>();
  let acted = 0; // counts the exact commands obeyed
  let judged = Promise.resolve();
  function listener(stream: number) {
    let l = listeners.get(stream);
    if (!l) {
      l = { turn: [], before: "", from: -1, speaking: false, ended: -1, command: false };
      listeners.set(stream, l);
    }
    return l;
  }
  const forgetTurns = () => listeners.forEach((l) => (l.turn = []));

  /** Was the agent saying this command? Its "interactive mode enabled" may come back as any "on" phrase. */
  const echoed = ({ id, phrase }: Control, from: number, to: number) =>
    spoken.some(
      (s) =>
        s.from < to &&
        s.to > from &&
        find(s.words, id === "on" ? "interactive mode" : phrase).length > 0,
    );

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
  function commands(segment: VoiceSegment, partial = false) {
    const { before } = listener(segment.stream);
    const text = words(segment.text);
    /** Without the agent's name and, next to an everyday phrase, words that add nothing. */
    const strip = (said: string, fillers: boolean) =>
      ` ${said} `
        .replaceAll(` ${words(ops.name)} `, " ")
        .split(" ")
        .filter((word) => !(fillers && FILLERS.has(word)))
        .join("");
    // A sentence of its own; people also say it twice.
    const alone = (phrase: string) =>
      segment.text
        .split(/[.!?]+/u)
        .map(words)
        .some((said) => said.includes(phrase) && !strip(said.replaceAll(phrase, ""), true));
    const found = voiceControls(ops.name)
      .filter((c) => !c.alone || (c.id === "talk" && alone(c.phrase)))
      .flatMap((c) =>
        find(before + text, c.phrase)
          .filter(({ end }) => end > before.length)
          .map(({ start, end }) => ({
            id: c.id,
            alone: c.alone,
            // While replies are on, "continue talking" is a request to the agent.
            ask: c.id === "talk" && !active?.quiet,
            echo: echoed(c, segment.from, segment.to),
            start: start - before.length,
            end: end - before.length,
          })),
      )
      .toSorted((a, b) => a.end - b.end);
    let rest = text;
    let cut = text.length; // phrases may overlap: "start interactive mode on"
    for (const { start, end } of found.toReversed()) {
      const from = Math.min(cut, Math.max(0, start));
      rest = rest.slice(0, from) + rest.slice(Math.min(cut, end));
      cut = from;
    }
    const ids = found.filter((c) => !c.echo).map((c) => c.id);
    // While the first answer is pending, a retry can include a name, fillers or a
    // doubled command. A partial recognition must not interrupt that answer either.
    const resumed = active?.resumed;
    const prefix = partial ? strip(rest.trim().replace(/\S+$/u, ""), true) : "";
    const repeat =
      resumed &&
      ids.every((id) => id === "talk") &&
      (text === resumed ||
        (ids.length > 0 && !strip(rest, true)) ||
        (partial &&
          (resumed.startsWith(text) ||
            voiceControls(ops.name).some(
              (c) => c.id === "talk" && strip(c.phrase, false).startsWith(prefix),
            ))));
    return {
      repeat,
      ids: ids.includes("off") ? ids.filter((id) => id !== "on") : ids,
      bare:
        found.length > 0 &&
        !strip(
          rest,
          found.some((c) => c.alone),
        ) &&
        !found.some((c) => c.ask),
    };
  }

  /** Unfinished speech: only silence and a replaced answer act early, the finished segment does the rest. */
  async function peek(segment: VoiceSegment) {
    const { ids, bare, repeat } = commands(segment, true);
    const l = listener(segment.stream);
    const cut = ids.some((id) => id === "cut" || id === "quiet" || id === "off");
    // The last word may be incomplete: it is neither new speech nor an echo yet.
    const text = segment.text.trim().replace(/\s*\S+$/u, "");
    if (!cut && (segment.to <= l.ended || repeat || !isSpeech({ ...segment, text }, bare))) {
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
    const { ids, bare, repeat } = commands(segment);
    const text = words(segment.text);
    if (repeat) {
      return;
    }
    listener(stream).before = text && `${text} `;
    if (ids.some((id) => id !== "talk" || active?.quiet)) {
      listener(stream).command = true;
      acted++;
    }
    let resumed = false;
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
      if (id === "talk" && active?.quiet) {
        resume(active, text);
        resumed = true;
      }
    }
    // A bare resume also asks for an answer if there was speech while silenced.
    if (!isSpeech(segment, bare) && !(resumed && active?.missed.length)) {
      return;
    }
    const l = listener(stream);
    l.turn.push(segment);
    const said = l.turn.map((s) => s.text).join(" ");
    const start = voiceControls(ops.name).find(
      (c) => c.id === "on" && c.alone && isOnly(said, c.phrase),
    );
    if (!active && start && !echoed(start, l.turn[0].from, segment.to)) {
      forgetTurns();
      void activate();
      return;
    }
    speaking(l);
  }
  function ask(a: Activation, turn: Turn) {
    turn.seq = seq++;
    a.turns.push(turn);
    ops.request?.(turn.seq, turn.from);
  }
  /** The call itself did what this turn asked: the agent need not answer it. */
  function drop(a: Activation, { seq }: Turn) {
    if (seq < 0) {
      return; // nobody was asked
    }
    handled.add(seq);
    a.turns = a.turns.filter((turn) => turn.seq !== seq);
    if (a.answer?.turns.every((turn) => handled.has(turn.seq))) {
      replace(a);
    }
    settle(seq, "silent");
  }
  /** Judges a turn without an exact command beside the call; the judgements act in spoken order. */
  function understand(a: Activation, turn: Turn, stream: number) {
    if (!ops.intent) {
      return;
    }
    const since = acted;
    const start = Date.now();
    const signal = AbortSignal.any([ending.signal, AbortSignal.timeout(INTENT_MS)]);
    const before = transcript
      .filter(({ at }) => at < turn.from)
      .toSorted((x, y) => x.at - y.at)
      .slice(-8)
      .map(({ text }) => text);
    const late = new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(new Error("late")));
    });
    const heard = { before, said: line(turn), silenced: a.quiet };
    const judgement = Promise.race([ops.intent(heard, signal), late])
      .then((intent) => {
        ops.log(`voice why=intent-${intent.id} ms=${Date.now() - start}`);
        return intent;
      })
      .catch(() => ops.log("voice why=intent-failed"));
    judged = judged.then(async () => {
      const intent = await judgement;
      if (intent && a === active) {
        obey(a, turn, stream, intent, acted === since);
      }
    });
    track(judged);
  }
  /** `latest`: no exact command came after the turn; it would count instead. */
  function obey(a: Activation, turn: Turn, stream: number, intent: VoiceIntent, latest: boolean) {
    const { id, also } = intent;
    if (id === "faster" || id === "slower" || id === "normal" || id === "wait") {
      if (!also) {
        drop(a, turn);
      }
      tune(stream, turn.speaker, intent);
    } else if (!latest) {
      return;
    } else if (id === "resume" && a.quiet) {
      resume(a, turn.text);
      const at = a.missed.indexOf(turn);
      // What came after the request is for the agent too.
      a.missed.splice(at < 0 ? Infinity : at).forEach((missed) => ask(a, missed));
      // Let the queued confirmation start synthesis before calling the agent.
      queueMicrotask(() => pump(a));
    } else if (id === "off") {
      drop(a, turn);
      off();
    } else if (id === "quiet" && !a.quiet) {
      drop(a, turn);
      a.quiet = true;
      a.missed.push(turn);
      cutReplies();
    } else if (
      id === "stop" &&
      !also &&
      // Later words have already replaced what was to stop.
      (a.turns.at(-1) ?? a.answer?.turns.at(-1))?.seq === turn.seq
    ) {
      drop(a, turn);
      cutReplies();
    }
  }
  function tune(stream: number, speaker: string | undefined, { id, seconds }: VoiceIntent) {
    const now = pause(stream, speaker);
    const step = id === "faster" ? -PAUSE_STEP_MS : PAUSE_STEP_MS;
    const wanted = seconds === undefined ? now + step : Math.round(seconds * 10) * 100;
    const normal = id === "normal";
    const ms = normal ? PAUSE_MS : pauseOf(wanted);
    pauses.delete(stream);
    pauses.set(speaker ?? stream, ms);
    if (speaker) {
      ops.keepPause?.(speaker, normal ? undefined : ms);
    }
    const value = `${ms / 1000} ${ms === 1000 ? "second" : "seconds"}`;
    void announce(`${normal ? "Back to normal" : "Okay"}, I'll wait ${value} for you.`);
  }
  function finishTurn(stream: number) {
    const l = listener(stream);
    const { turn: segments, command } = l;
    l.turn = [];
    l.speaking = false;
    l.command = false;
    l.ended = Date.now();
    if (closed || !active) {
      return;
    }
    if (segments.length) {
      const turn = {
        seq: -1,
        from: segments[0].from,
        // The member may have become known during the turn.
        speaker: segments.find((s) => s.speaker)?.speaker,
        text: segments.map((s) => s.text).join(" "),
      };
      if (active.quiet) {
        active.missed.push(turn);
      } else {
        ask(active, turn);
      }
      if (!command) {
        understand(active, turn, stream);
      }
    }
    // A bare exit with nothing to answer must not change later ordinary speech.
    if (
      !segments.length &&
      command &&
      !active.turns.length &&
      !(active.answer?.running && !active.answer.reply.drop.signal.aborted) &&
      !active.missed.length
    ) {
      active.resumed = undefined;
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
    ending.abort();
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
    /** The quiet in ms that ends this speaker's turn. */
    pause,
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
