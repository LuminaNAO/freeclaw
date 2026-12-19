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
export type VoiceQuestion = {
  afterActivation?: boolean;
  speaker: string;
  text: string;
  history: readonly string[];
  signal: AbortSignal;
};
export type VoiceOps = {
  name: string;
  allowed: (id: string) => Promise<boolean>;
  transcribe: (pcm: Buffer, signal: AbortSignal) => Promise<string>;
  addressed: (question: VoiceQuestion) => Promise<boolean>;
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
export function modeCommand(text: string, name: string) {
  const agent = words(name);
  let line = words(text);
  if (agent) {
    const prefix = line.startsWith("hey ") ? "hey " : "";
    const parts = line.slice(prefix.length).split(" ");
    const index = parts.findIndex((part) => part === "interactive" || part === "stop");
    if (index > 0 && parts.slice(0, index).join("") === agent.replaceAll(" ", "")) {
      line = prefix + agent + " " + parts.slice(index).join(" ");
    }
  }
  if (agent && line === `hey ${agent} interactive mode`) {
    return "on";
  }
  if (agent && line === `hey ${agent} stop interactive`) {
    return "off";
  }
  for (const prefix of agent ? ["", "hey ", `${agent} `, `hey ${agent} `] : ["", "hey "]) {
    for (const mode of ["on", "off"] as const) {
      if (line === `${prefix}interactive mode ${mode}`) {
        return mode;
      }
    }
  }
  return undefined;
}

/** Ordered commands survive barge-in; only replies are generation-scoped. Never hold up the independent note recorder. */
export function createVoiceSession(port: VoicePort, ops: VoiceOps) {
  let generation = 0,
    active = false,
    closed = false,
    pending = 0;
  const lifetime = new AbortController();
  let commands = Promise.resolve();
  let controller = new AbortController();
  let activation: { id: string; at: number } | undefined;
  const history: string[] = [];
  const recent: { text: string; until: number }[] = [];
  const interrupt = () => {
    if (closed) {
      return;
    }
    controller.abort();
    port.stop(generation++);
    controller = new AbortController();
  };
  const close = () => {
    if (!closed) {
      interrupt();
      closed = true;
      lifetime.abort();
      ops.disposeSpeech?.();
      history.length = 0;
      recent.length = 0;
    }
  };
  // Call-scoped, not generation-scoped: speech cancels a waiting playback,
  // never starts a second Kokoro job. Defer even synchronous startup errors.
  const acknowledgement = "I am listening.";
  const prepared = Promise.resolve()
    .then(async () => {
      lifetime.signal.throwIfAborted();
      ops.log("voice why=ack-preparing");
      const audio = await ops.synthesize(acknowledgement, lifetime.signal);
      lifetime.signal.throwIfAborted();
      if (!audio.length || audio.length > 5760000 || audio.length % 2) {
        throw new Error("invalid acknowledgement");
      }
      ops.log("voice why=ack-ready");
      return audio;
    })
    .catch(() => {
      if (!closed) {
        close();
        ops.fail("ack preparation");
      }
      return undefined;
    });
  async function handle(
    pcm: Buffer,
    from: number,
    to: number,
    id: number,
    replySignal: AbortSignal,
    settleUntil: number,
  ) {
    const signal = lifetime.signal;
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
      const mode = modeCommand(text, ops.name);
      if (mode === "off") {
        ops.log("voice why=mode-off");
        activation = undefined;
        active = false;
        history.length = 0;
        return;
      }
      const normalized = words(text);
      if (
        !normalized ||
        text.length > 2000 ||
        recent.some(
          (r) =>
            r.until > Date.now() &&
            (` ${r.text} `.includes(` ${normalized} `) || normalized.includes(r.text)),
        )
      ) {
        ops.log("voice why=transcription-filtered");
        return;
      }
      if (!mode && !active) {
        ops.log("voice why=inactive");
        return;
      }
      if (mode === "on") {
        ops.log("voice why=mode-on");
        activation = { id: speaker, at: Date.now() };
        active = true;
      }
      if (replySignal.aborted) {
        ops.log("voice why=turn-cancelled");
      } else {
        void respond(text, speaker, mode === "on", id, replySignal);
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
  async function respond(
    text: string,
    speaker: string,
    activate: boolean,
    id: number,
    signal: AbortSignal,
  ) {
    let stage = "classification";
    try {
      const afterActivation =
        !activate && activation?.id === speaker && Date.now() - activation.at < 30000;
      if (!activate) {
        activation = undefined;
      }
      const question = { text, speaker, signal, history: history.slice(), afterActivation };
      let ack: Buffer | undefined;
      if (activate) {
        stage = "playback";
        ack = await prepared;
        signal.throwIfAborted();
        if (!ack) {
          return;
        }
      } else {
        const addressed = await ops.addressed(question);
        signal.throwIfAborted();
        if (!addressed) {
          return;
        }
      }
      signal.throwIfAborted();
      stage = "policy";
      if (!(await ops.allowed(speaker))) {
        ops.log("voice why=policy-denied");
        return;
      }
      signal.throwIfAborted();
      let output = Promise.resolve(),
        spoken = "";
      const clause = (value: string) => {
        const part = value.trim();
        if (signal.aborted || !part || spoken.length + part.length > 1600 || part === "NO_REPLY") {
          return;
        }
        spoken += ` ${part}`;
        output = output
          .then(async () => {
            signal.throwIfAborted();
            if (!ack) {
              ops.log("voice why=synthesis-start");
            }
            const audio = ack ?? (await ops.synthesize(part, signal));
            signal.throwIfAborted();
            if (!audio.length || audio.length > 5760000) {
              throw new Error("invalid speech");
            }
            const echo = { text: words(part), until: Date.now() + audio.length / 96 + 5000 };
            recent.push(echo);
            if (recent.length > 16) {
              recent.shift();
            }
            for (let offset = 0; offset < audio.length; offset += 1920) {
              signal.throwIfAborted();
              const frame = Buffer.alloc(1920);
              audio.copy(frame, 0, offset, offset + 1920);
              port.frame(id, frame);
              if (!offset) {
                ops.log("voice why=playback-start");
              }
              await delay(20, undefined, { signal });
            }
          })
          .catch(() => {
            if (!signal.aborted) {
              close();
              ops.fail("speech playback");
            }
          });
      };
      stage = "response";
      if (activate) {
        clause(acknowledgement);
      } else {
        ops.log("voice why=agent-start");
        await ops.answer(question, clause);
        signal.throwIfAborted();
        ops.log(spoken ? "voice why=agent-output" : "voice why=agent-empty");
      }
      stage = "playback";
      await output;
      signal.throwIfAborted();
      port.drain?.();
      if (spoken) {
        ops.log("voice why=playback-complete");
      }
      if (!activate && spoken) {
        history.push(`${speaker}: ${text}`, `assistant:${spoken}`);
        history.splice(0, Math.max(0, history.length - 10));
      }
    } catch {
      if (signal.aborted) {
        ops.log(`voice why=${stage}-cancelled`);
      } else if (stage === "classification" || stage === "response") {
        ops.log(`voice why=${stage}-failed`);
        if (id === generation) {
          interrupt();
        }
      } else {
        close();
        ops.fail(stage);
      }
    }
  }
  return {
    interrupt,
    close,
    turn: (pcm: Buffer, from: number, to: number) => {
      if (closed) {
        return;
      }
      if (pending >= 3) {
        close();
        ops.fail("command queue overflow");
        return;
      }
      pending++;
      const id = generation,
        signal = controller.signal,
        settleUntil = Date.now() + port.settleMs;
      commands = commands
        .then(() => handle(pcm, from, to, id, signal, settleUntil))
        .finally(() => pending--);
    },
  };
}
