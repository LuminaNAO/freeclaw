import { setTimeout as delay } from "node:timers/promises";

export type VoicePort = {
  frame: (generation: number, pcm: Buffer) => void;
  stop: (generation: number) => void;
  drain?: () => void;
  speaker: (from: number, to: number) => string | undefined;
  settleMs: number;
};
export type VoiceQuestion = {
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
  const line = words(text),
    agent = words(name);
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

/** One call, one cancellation domain. Never hold up the independent note recorder. */
export function createVoiceSession(port: VoicePort, ops: VoiceOps) {
  let generation = 0,
    active = false,
    closed = false,
    pending = 0;
  let controller = new AbortController();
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
      history.length = 0;
      recent.length = 0;
    }
  };
  async function handle(pcm: Buffer, from: number, to: number, id: number, signal: AbortSignal) {
    let stage = "attribution";
    try {
      if (port.settleMs) {
        await delay(port.settleMs, undefined, { signal });
      }
      signal.throwIfAborted();
      const speaker = port.speaker(from, to);
      ops.log(`voice why=attribution-${speaker ? "single-speaker" : "ambiguous"}`);
      if (!speaker || !(await ops.allowed(speaker))) {
        return;
      }
      signal.throwIfAborted();
      stage = "transcription";
      const text = (await ops.transcribe(pcm, signal)).trim();
      signal.throwIfAborted();
      if (!(await ops.allowed(speaker))) {
        return;
      }
      signal.throwIfAborted();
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
        return;
      }
      const mode = modeCommand(text, ops.name);
      if (mode === "off") {
        active = false;
        history.length = 0;
        return;
      }
      if (!mode && !active) {
        return;
      }
      const question = { text, speaker, signal, history: history.slice() };
      if (!mode) {
        stage = "classification";
        if (!(await ops.addressed(question))) {
          return;
        }
      }
      signal.throwIfAborted();
      stage = "policy";
      if (!(await ops.allowed(speaker))) {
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
            const audio = await ops.synthesize(part, signal);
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
      if (mode === "on") {
        active = true;
        clause("I am listening.");
      } else {
        await ops.answer(question, clause);
      }
      await output;
      signal.throwIfAborted();
      port.drain?.();
      if (!mode && spoken) {
        history.push(`${speaker}: ${text}`, `assistant:${spoken}`);
        history.splice(0, Math.max(0, history.length - 10));
      }
    } catch {
      if (!signal.aborted) {
        close();
        ops.fail(stage);
      }
    }
  }
  return {
    interrupt,
    close,
    turn: (pcm: Buffer, from: number, to: number) => {
      if (closed || pending >= 3) {
        return;
      }
      pending++;
      void handle(pcm, from, to, generation, controller.signal).finally(() => pending--);
    },
  };
}
