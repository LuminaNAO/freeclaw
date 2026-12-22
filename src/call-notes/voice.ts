import { setTimeout as delay } from "node:timers/promises";

export type VoicePort = {
  frame: (generation: number, pcm: Buffer) => void;
  stop: (generation: number) => void;
  drain?: () => void;
  speaker: (from: number, to: number) => string | undefined;
  attribute?: (
    from: number,
    to: number,
    pcm: Buffer,
  ) => { reason: string; speaker?: string; pcm?: Buffer };
  settleMs: number;
};
export type VoiceOutcome =
  | "started"
  | "silent"
  | "played"
  | "failed"
  | "interrupted"
  | "suppressed"
  | "tool-uncertain"
  | "send-confirmed"
  | "send-refused";
export type VoiceQuestion = {
  action?: (outcome: "tool-uncertain" | "send-confirmed" | "send-refused") => void;
  activation: AbortSignal;
  speaker: string;
  text: string;
  signal: AbortSignal;
};
export type VoiceOps = {
  conversationKind?: "direct" | "group";
  name: string;
  allowed: (id: string) => Promise<boolean>;
  transcribe: (pcm: Buffer, signal: AbortSignal, rate?: number) => Promise<string>;
  prepare?: (signal: AbortSignal) => Promise<boolean | void | "partial">;
  catchUp?: (signal: AbortSignal, history: readonly string[]) => Promise<void> | void;
  emittedClause?: (seq: number, text: string) => void;
  observeAnswer?: (seq: number, from: number) => void;
  request?: (seq: number, speaker: string, text: string, from: number) => void;
  hangup?: () => void;
  outcome?: (seq: number, result: VoiceOutcome) => void;
  human?: (from: number, to: number, speaker: string, text: string) => void;
  played?: (at: number, pcm: Buffer, completeText?: string) => void;
  answer: (question: VoiceQuestion, clause: (text: string) => void) => Promise<void>;
  disposeSpeech?: () => void;
  synthesize: (text: string, signal: AbortSignal) => Promise<Buffer>;
  log: (message: string) => void;
  fail: (reason: string) => void;
};

function words(text: string) {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}
export function voiceControls(name: string) {
  return [
    {
      id: "off",
      phrases: ["interactive mode off", `hey ${name} stop interactive`],
      effect: "say Goodbye and return to passive notes",
    },
    {
      id: "on",
      phrases: ["interactive mode on", `hey ${name} interactive mode`],
      effect: "from passive notes build fresh context and enter interactive conversation",
    },
    {
      id: "hangup",
      phrases: ["hang up the call", "hangup the call"],
      effect: "disconnect in any mode and finalize notes",
    },
    {
      id: "quiet",
      phrases: ["just listen", "stay quiet", "stop talking"],
      effect: "silence interactive speech while continuing notes",
    },
    { id: "talk", phrases: ["stop listening"], effect: "leave quiet mode and answer new speech" },
    {
      id: "cut",
      phrases: ["stop speaking"],
      effect: "cut current speech only, not work or future replies",
    },
  ] as const;
}
export function voiceBrief(name: string) {
  return (
    voiceControls(name)
      .map(({ phrases, effect }) => `Say ${phrases.join(" or ")}: ${effect}.`)
      .join(" ") +
    " Only explicit live commands count. Use only tools offered for this speaker subject to permissions and approvals; e.g. message to this chat on explicit request."
  );
}
function control(text: string, name: string) {
  const line = words(text);
  if (
    /['"“”‘’`«»「」?？]/u.test(text.replace(/(?<=\p{L})['’](?=\p{L})/gu, "")) ||
    /\b(?:say|says|said|means?|meant|example|quoted?|command|would|could|how|what|why|when|if|never|not|don t|did|asked|told|yesterday|earlier|mentioned|wording|explain|help)\b/u.test(
      line,
    )
  ) {
    return undefined;
  }
  const final = words(
    text
      .trim()
      .split(/(?<=[.!?。！？])\s+/u)
      .at(-1) ?? "",
  )
    .replace(/^(?:(?:ok|okay|all right|alright|um|uh|please|now|thanks|thank you) )*/u, "")
    .replace(/ please$/u, "");
  for (const { id, phrases } of voiceControls(name)) {
    for (const phrase of phrases) {
      if (phrase.startsWith("hey ")) {
        if (name && final.replaceAll(" ", "") === words(phrase).replaceAll(" ", "")) {
          return id;
        }
      } else if (id === "on" || id === "off") {
        if (` ${line} `.includes(` ${phrase} `)) {
          return id;
        }
      } else if (final === phrase) {
        return id;
      }
    }
  }
  return undefined;
}
export function modeCommand(text: string, name: string) {
  const id = control(text, name);
  return id === "on" || id === "off" ? id : undefined;
}

/** Ordered commands survive barge-in; only replies are generation-scoped. Never hold up the independent note recorder. */
export function createVoiceSession(port: VoicePort, ops: VoiceOps) {
  let generation = 0,
    closed = false,
    pending = 0;
  const notes = new AbortController();
  const lifetime = new AbortController();
  let commands = Promise.resolve();
  let controller = new AbortController();
  type Live = { speaker: string; text: string; seq: number; from: number };
  type Activation = {
    life: AbortController;
    work: AbortController;
    boundary: number;
    queue: Live[];
    ready: boolean;
    busy: boolean;
    quiet: boolean;
    fragment?: Live;
  };
  let active: Activation | undefined;
  const transcript: string[] = [];
  const addressed = new Set<string>();
  const recent: { text: string; until: number }[] = [];
  function interrupt() {
    if (closed) {
      return;
    }
    controller.abort();
    port.stop(generation++);
    controller = new AbortController();
  }
  const settling = new Set<Promise<void>>();
  function off() {
    const ending = active;
    // Immediately revoke intake and the guard on every subsequent tool. Only
    // the running step may report a receipt during the short drain window.
    ending?.life.abort();
    if (ending) {
      const timer = setTimeout(() => ending.work.abort(), 1000);
      timer.unref();
    }
    active = undefined;
  }
  function close() {
    if (closed) {
      return;
    }
    interrupt();
    off();
    closed = true;
    lifetime.abort();
    ops.disposeSpeech?.();
    void commands.finally(() => notes.abort());
  }
  const ack = "Interactive mode enabled, building context";
  const prepared = Promise.resolve()
    .then(async () => {
      lifetime.signal.throwIfAborted();
      ops.log("voice why=ack-preparing");
      const audio = await ops.synthesize(ack, lifetime.signal);
      if (!audio.length || audio.length > 5760000 || audio.length % 2) {
        throw new Error("invalid speech");
      }
      lifetime.signal.throwIfAborted();
      ops.log("voice why=ack-ready");
      return audio;
    })
    .catch(() => {
      if (!closed) {
        ops.log("voice why=ack-preparation-failed");
      }
      return undefined;
    });
  async function speak(
    part: string,
    speaker: string,
    signal: AbortSignal,
    id: number,
    audioReady?: Buffer,
    started?: (at: number) => void,
  ) {
    signal.throwIfAborted();
    const audio =
      audioReady ?? (part === ack ? await prepared : await ops.synthesize(part, signal));
    if (part === ack && !audio) {
      return;
    }
    signal.throwIfAborted();
    if (!audio?.length || audio.length > 5760000 || audio.length % 2) {
      throw new Error("invalid speech");
    }
    if (!(await ops.allowed(speaker))) {
      throw new Error("revoked");
    }
    signal.throwIfAborted();
    recent.push({ text: words(part), until: Date.now() + audio.length / 96 + 5000 });
    if (recent.length > 16) {
      recent.shift();
    }
    let sent = 0;
    const at = Date.now();
    try {
      while (sent < audio.length) {
        signal.throwIfAborted();
        if (sent && sent % 48000 === 0) {
          if (!(await ops.allowed(speaker))) {
            throw new Error("revoked");
          }
          signal.throwIfAborted();
        }
        const frame = Buffer.alloc(1920);
        audio.copy(frame, 0, sent, sent + 1920);
        port.frame(id, frame);
        sent += 1920;
        if (sent === 1920) {
          started?.(at);
          ops.log("voice why=playback-start");
        }
        await delay(20, undefined, { signal });
      }
    } finally {
      if (sent) {
        const complete = sent >= audio.length && !signal.aborted;
        ops.played?.(at, audio.subarray(0, sent), complete ? part : undefined);
        transcript.push(JSON.stringify({ at, agent: complete ? part : "[interrupted]" }));
      }
    }
  }
  async function pump(a: Activation) {
    if (a !== active || a.busy || !a.ready || pending) {
      return;
    }
    a.busy = true;
    try {
      while (a === active && !pending && a.queue.length) {
        const { speaker, text, seq, from } = a.queue.shift()!;
        const signal = controller.signal,
          id = generation;

        let output = Promise.resolve(),
          length = 0,
          accepting = true;
        try {
          if (!(await ops.allowed(speaker))) {
            continue;
          }
          signal.throwIfAborted();
          ops.log("voice why=agent-start");
          // Start synthesis only when the previous clause emits its first frame.
          // The playback chain still waits for its last frame, even for instant TTS.
          let slot = Promise.resolve(),
            previousEnd = 0,
            buffer = "";
          function enqueue(part: string) {
            const prior = output;
            const available = slot;
            let release!: () => void;
            slot = new Promise<void>((resolve) => {
              release = resolve;
            });
            output = available.then(async () => {
              try {
                signal.throwIfAborted();
                if (!(await ops.allowed(speaker))) {
                  throw new Error("revoked");
                }
                signal.throwIfAborted();
                const audio = await ops.synthesize(part, signal);
                await prior;
                await speak(part, speaker, signal, id, audio, (at) => {
                  if (previousEnd) {
                    ops.log(`voice why=playback-gap ms=${Math.max(0, at - previousEnd)}`);
                  }

                  release();
                });
                signal.throwIfAborted();
                ops.emittedClause?.(seq, part);
                previousEnd = Date.now();
              } catch {
                if (!signal.aborted) {
                  interrupt();
                }
              } finally {
                release();
              }
            });
          }
          function flush(final: boolean) {
            while (buffer) {
              const boundary = /[.!?;。！？]+(?=\s|$)/u.exec(buffer);
              if (!boundary && !final) {
                return;
              }
              const end = boundary ? boundary.index + boundary[0].length : buffer.length;
              const part = buffer.slice(0, end).trim();
              buffer = buffer.slice(end).trim();
              if (part) {
                enqueue(part);
              }
            }
          }
          ops.observeAnswer?.(seq, from);
          ops.outcome?.(seq, "started");
          const work = ops.answer(
            {
              speaker,
              text,
              signal: a.work.signal,
              activation: a.life.signal,
              action: (result) => ops.outcome?.(seq, result),
            },
            (value) => {
              if (value.trim() === "NO_REPLY") {
                return;
              }
              const part = value
                .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
                .replace(/(?:[-=]+>|<[-=]+|[←-⇿*#_`~>|])/gu, " ")
                .replace(/^\s*[-+]\s+/gmu, "")
                .replace(/\s+/gu, " ")
                .trim();
              if (
                !accepting ||
                signal.aborted ||
                !part ||
                part === "NO_REPLY" ||
                length + part.length > 1600
              ) {
                return;
              }
              length += part.length;
              buffer += (buffer && !/^[,.:;!?]/u.test(part) ? " " : "") + part;
              flush(false);
            },
          );
          const settled = work.then(
            () => {},
            () => {},
          );
          settling.add(settled);
          void settled.then(() => settling.delete(settled));
          await work;
          flush(true);
          accepting = false;
          await output;
          signal.throwIfAborted();
          port.drain?.();
          ops.outcome?.(seq, length ? "played" : "silent");
          ops.log("voice why=playback-complete");
        } catch {
          ops.outcome?.(seq, signal.aborted ? "interrupted" : "failed");
          if (!signal.aborted) {
            ops.log("voice why=response-failed");
            interrupt();
          }
        } finally {
          accepting = false;
        }
      }
    } finally {
      a.busy = false;
    }
  }
  type Stage = "announce" | "prepare" | "catch-up" | "ready-speech";
  class StageFault extends Error {
    constructor(
      readonly stage: Stage,
      readonly fault: "speech" | "timeout" | "error",
    ) {
      super(`${stage} ${fault}`);
    }
  }
  function fault(stage: Stage, err: unknown) {
    if (err instanceof StageFault) {
      return err;
    }
    const name = err instanceof Error ? err.name : "";
    return new StageFault(stage, name === "TimeoutError" ? "timeout" : "error");
  }
  // Never contains the on command: playback echo must not re-trigger activation,
  // and the echo guard must not swallow a real immediate retry.
  const failureLine =
    "I couldn’t prepare the context, so interactive mode is off. You can try again now.";
  /** Stages, timings and fault categories only; never content. */
  async function activate(a: Activation, speaker: string, initial: AbortSignal, id: number) {
    const signal = a.life.signal;
    const started = Date.now();
    let stage: Stage = "announce";
    const elapsed = () => Math.max(0, Date.now() - started);
    const passed = (done: Stage) =>
      ops.log(`voice why=context-stage stage=${done} ms=${elapsed()}`);
    try {
      const announcement = speak(ack, speaker, initial, id).then(
        () => passed("announce"),
        () => {
          if (!initial.aborted) {
            throw new StageFault("announce", "speech");
          }
        },
      );
      ops.log("voice why=context-start");
      stage = "prepare";
      const preparing = Promise.resolve()
        .then(() => ops.prepare?.(signal))
        .then(
          (value) => {
            passed("prepare");
            return value;
          },
          (err: unknown) => {
            throw fault("prepare", err);
          },
        );
      const [, loaded] = await Promise.all([announcement, preparing]);
      signal.throwIfAborted();
      await commands;
      signal.throwIfAborted();
      // The first live sequence is fixed before ASR fragments can be joined.
      stage = "catch-up";
      if (ops.catchUp) {
        try {
          await ops.catchUp(signal, transcript.slice(0, a.boundary));
        } catch (err) {
          throw fault("catch-up", err);
        }
        passed("catch-up");
      }
      ops.log(loaded === false ? "voice why=context-unavailable" : "voice why=context-loaded");
      signal.throwIfAborted();
      await commands;
      signal.throwIfAborted();
      stage = "ready-speech";
      if (!a.quiet) {
        const ready = controller.signal;
        try {
          await speak(
            loaded === false
              ? "Chat history is unavailable. I’m listening"
              : loaded === "partial"
                ? "Some chat history is unavailable. I’m listening"
                : "I’m listening",
            speaker,
            ready,
            generation,
          );
          port.drain?.();
        } catch {
          if (!ready.aborted) {
            throw new StageFault("ready-speech", "speech");
          }
        }
        signal.throwIfAborted();
      }
      if (a !== active) {
        return;
      }
      ops.log("voice why=ready");
      a.ready = true;
      void pump(a);
    } catch (err) {
      // Off, hangup or a newer activation already owns the outcome: stay silent.
      if (a !== active || closed) {
        return;
      }
      const failure = fault(stage, err);
      off();
      interrupt();
      ops.log(
        `voice why=context-failed stage=${failure.stage} ms=${elapsed()} fault=${failure.fault}`,
      );
      // Speech itself failed for announce/ready-speech, so do not try to speak again.
      if (failure.fault === "speech" || a.quiet) {
        return;
      }
      const tell = controller.signal;
      try {
        await speak(failureLine, speaker, tell, generation);
        port.drain?.();
        ops.log("voice why=context-failed-told");
      } catch {
        if (!tell.aborted) {
          ops.log("voice why=context-failed-untold");
        }
      }
    }
  }
  async function handle(pcm: Buffer, from: number, to: number, settleUntil: number) {
    const signal = notes.signal;
    let stage = "attribution";
    try {
      if (port.settleMs) {
        await delay(Math.max(0, settleUntil - Date.now()), undefined, { signal });
      }
      signal.throwIfAborted();
      const attribution = port.attribute?.(from, to, pcm);
      const speaker = attribution ? attribution.speaker : port.speaker(from, to);
      if (attribution) {
        ops.log(`voice why=coverage-${attribution.reason}`);
        if ("gapMs" in attribution && typeof attribution.gapMs === "number") {
          ops.log(`voice coverage gapMs=${attribution.gapMs}`);
        }
      }
      ops.log(`voice why=attribution-${speaker ? "single-speaker" : "ambiguous"}`);
      if (!speaker) {
        return;
      }
      if (!(await ops.allowed(speaker))) {
        ops.log("voice why=policy-denied");
        return;
      }
      signal.throwIfAborted();
      stage = "transcription";
      const text = (await ops.transcribe(attribution?.pcm ?? pcm, signal)).trim();
      signal.throwIfAborted();
      if (!(await ops.allowed(speaker))) {
        ops.log("voice why=policy-denied");
        return;
      }
      signal.throwIfAborted();

      const normalized = words(text);
      const command = control(text, ops.name);
      if (ops.hangup && command === "hangup") {
        if (
          closed ||
          recent.some(
            (r) =>
              r.until > Date.now() &&
              r.text.replace(/hang up/g, "hangup").includes("hangup the call"),
          )
        ) {
          return;
        }
        ops.human?.(from, to, speaker, text);
        ops.log("voice why=hangup-command");
        close();
        ops.hangup();
        return;
      }
      const mode = modeCommand(text, ops.name);
      const echo = recent.some(
        (r) =>
          r.until > Date.now() &&
          (!mode || r.text.includes(`interactive mode ${mode}`)) &&
          (` ${r.text} `.includes(` ${normalized} `) || normalized.includes(r.text)),
      );
      if (!normalized || text.length > 2000 || echo) {
        if (normalized && text.length <= 2000) {
          ops.human?.(from, to, speaker, "");
        }
        ops.log("voice why=transcription-filtered");
        return;
      }
      // Keep same-speaker corrections even when a group member drops the
      // wake name. A mode change may share the correction’s ASR segment.
      const candidate = (seq: number, speech: string) => {
        const normalizedSpeech = words(speech).replace(/^hey /u, "");
        const correction =
          addressed.has(speaker) &&
          /^(?:please )?(?:no|not|never mind|nevermind|actually|cancel|stop|instead|wait|scratch|forget|don t|do not|i meant|correction)\b/u.test(
            normalizedSpeech,
          );
        if (
          /["“”‘’`'«»「」]/u.test(speech.replace(/(?<=\p{L})['’](?=\p{L})/gu, "")) ||
          /\b(?:said|quoted?|told me|asked me to say)\b/u.test(normalizedSpeech)
        ) {
          return;
        }
        const name = words(ops.name);
        if (
          ops.conversationKind !== "direct" &&
          !correction &&
          (!name || !normalizedSpeech.startsWith(`${name} `))
        ) {
          return;
        }
        addressed.add(speaker);
        ops.request?.(seq, speaker, speech, from);
      };
      if (mode === "off") {
        const goodbye = active && !closed;
        if (goodbye) {
          interrupt();
        }
        ops.human?.(from, to, speaker, text);
        const seq = transcript.push(JSON.stringify({ from, to, speaker, text })) - 1;
        if (
          addressed.has(speaker) &&
          /\b(?:cancel|don t|do not|never mind|scratch|forget|actually)\b/u.test(normalized)
        ) {
          candidate(seq, text);
        }
        ops.log("voice why=mode-off");
        off();
        if (goodbye) {
          // Do not hold up ASR or notes while the passive session speaks.
          const farewell = controller.signal;
          void speak("Goodbye", speaker, farewell, generation)
            .then(() => {
              if (!farewell.aborted) {
                port.drain?.();
                ops.log("voice why=goodbye-complete");
              }
            })
            .catch(() => {
              if (!farewell.aborted) {
                ops.log("voice why=goodbye-failed");
              }
            });
        }
        return;
      }
      ops.human?.(from, to, speaker, text);
      const seq = transcript.push(JSON.stringify({ from, to, speaker, text })) - 1;
      if (command === "cut" && !closed) {
        interrupt();
        ops.log("voice why=interrupt");
        return;
      }
      if (!command && !active) {
        candidate(seq, text);
      }
      if (closed) {
        return;
      }
      if (mode === "on") {
        if (active) {
          return;
        }
        ops.log("voice why=mode-on");
        active = {
          life: new AbortController(),
          work: new AbortController(),
          boundary: seq + 1,
          queue: [],
          busy: false,
          ready: false,
          quiet: false,
        };
        if (generation > 0) {
          interrupt();
        }
        void activate(active, speaker, controller.signal, generation);
      } else if (active) {
        if (command === "quiet") {
          active.fragment = undefined;
          active.quiet = true;
          for (const queued of active.queue) {
            ops.outcome?.(queued.seq, "suppressed");
          }
          active.queue.length = 0;
          interrupt();
          return;
        }
        if (command === "talk") {
          active.quiet = false;
          return;
        }
        if (active.quiet) {
          candidate(seq, text);
          return;
        }
        if (active.queue.length >= 16) {
          candidate(seq, text);
          interrupt();
          off();
          ops.log("voice why=queue-full");
          return;
        }
        if (
          /\b(?:and|but|because|so that|i was thinking|i mean|um|uh|let me think)$/u.test(
            normalized,
          )
        ) {
          active.fragment = { speaker, text, seq, from };
          return;
        }
        const fragment = active.fragment;
        active.fragment = undefined;
        const speech = fragment?.speaker === speaker ? `${fragment.text} ${text}` : text;
        candidate(seq, speech);
        active.queue.push({ speaker, text: speech, seq, from });
      }
    } catch {
      if (!signal.aborted && stage === "transcription") {
        ops.log("voice why=transcription-failed");
      } else if (!signal.aborted) {
        close();
        ops.fail(stage);
      }
    }
  }
  return {
    interrupt,
    close,
    drain: async () => {
      await commands;
      if (closed && settling.size) {
        const timeout = new AbortController();
        try {
          await Promise.race([
            Promise.all(settling),
            delay(1050, undefined, { signal: timeout.signal }),
          ]);
        } finally {
          timeout.abort();
        }
      }
    },
    turn: (pcm: Buffer, from: number, to: number) => {
      if (closed) {
        return;
      }
      if (pending >= 32) {
        close();
        ops.fail("command queue overflow");
        return;
      }
      pending++;
      const settleUntil = Date.now() + port.settleMs;
      commands = commands
        .then(() => handle(pcm, from, to, settleUntil))
        .finally(() => {
          pending--;
          if (active) {
            void pump(active);
          }
        });
    },
  };
}
