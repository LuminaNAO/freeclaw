import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { OpenClawConfig } from "../config/config.js";
import type { SignalCallNotesConfig } from "../config/types.signal.js";
import { resolveOpenClawPackageRootSync } from "../infra/openclaw-root.js";
import { resolveTtsConfig } from "../tts/tts.js";
import { callKitUserRoot } from "./call-kit-root.js";
import { CallSetupError, failureCause, whichOnPath } from "./call-setup.js";

function paths(env: NodeJS.ProcessEnv) {
  const root = resolveOpenClawPackageRootSync({ moduleUrl: import.meta.url });
  const dir = path.join(callKitUserRoot(env), "voice-v1");
  return {
    dir,
    python: path.join(dir, "bin", "python"),
    scripts: root && path.join(root, "scripts"),
  };
}

// curated-transformers, which Kokoro loads, needs torch.jit.script; torch 2.16 removed it.
const TORCH = "torch==2.15.0";

/** A Kokoro script of the operator's own speaks on calls too; one that only names a portal does not. */
export function hasOwnKokoro(cfg: OpenClawConfig): boolean {
  const { enabled, scriptPath } = resolveTtsConfig(cfg).kokoro;
  return enabled && Boolean(scriptPath);
}

export function callVoiceDefaults(
  cfg: OpenClawConfig,
  notes: SignalCallNotesConfig,
  env = process.env,
) {
  const { dir, python, scripts } = paths(env);
  const settings = {
    name: notes.interactive?.name,
    model: notes.interactive?.model,
    intentModel: notes.interactive?.intentModel,
    python: notes.interactive?.python ?? python,
    worker: notes.interactive?.worker ?? (scripts ? path.join(scripts, "call-voice.py") : ""),
  };
  const local = !notes.speechPortal && !hasOwnKokoro(cfg);
  const whisper = path.join(dir, "bin", "whisper");
  const audio = cfg.tools?.media?.audio;
  // Keep explicit media models, scope, disabled state and portal selection intact.
  const useWhisper =
    !notes.speechPortal &&
    !audio?.models?.length &&
    !cfg.tools?.media?.models?.length &&
    fs.existsSync(whisper);
  const transcription = useWhisper
    ? {
        ...cfg,
        tools: {
          ...cfg.tools,
          media: {
            ...cfg.tools?.media,
            audio: {
              ...audio,
              models: [
                {
                  type: "cli" as const,
                  command: whisper,
                  args: [
                    "--model",
                    "base",
                    "--output_format",
                    "txt",
                    "--output_dir",
                    "{{OutputDir}}",
                    "--verbose",
                    "False",
                    "{{MediaPath}}",
                  ],
                },
              ],
            },
          },
        },
      }
    : cfg;
  const synthesis =
    local &&
    scripts &&
    fs.existsSync(python) &&
    fs.existsSync(path.join(scripts, "call-voice-tts.py")) &&
    fs.existsSync(path.join(dir, "kokoro-ready"))
      ? { python, companion: path.join(scripts, "call-voice-tts.py") }
      : undefined;
  return { settings, transcription, synthesis };
}

/** Do calls with these settings recognize or speak with software on this machine? */
function localSpeech(cfg: OpenClawConfig, calls: SignalCallNotesConfig[]) {
  const local = calls.some((n) => !n.speechPortal);
  const media = cfg.tools?.media;
  return {
    whisper: local && !media?.audio?.models?.length && !media?.models?.length,
    kokoro: local && !hasOwnKokoro(cfg),
  };
}

function activeCalls(cfg: OpenClawConfig): SignalCallNotesConfig[] {
  const signal = cfg.channels?.signal;
  return [
    signal?.callNotes,
    ...Object.values(signal?.accounts ?? {}).map((account) => account?.callNotes),
  ].filter((notes) => notes !== undefined && notes.enabled === true) as SignalCallNotesConfig[];
}

export function needsLocalSynthesis(cfg: OpenClawConfig): boolean {
  return localSpeech(cfg, activeCalls(cfg)).kokoro;
}

/**
 * Install the speech parts of the calls that are on. Only explicit setup provisions software:
 * neither gateway startup nor a call installs anything. What is in place is left as it is.
 */
export async function setupCallVoice(
  cfg: OpenClawConfig,
  env = process.env,
  log: (line: string) => void = () => {},
): Promise<void> {
  const { dir, python, scripts } = paths(env);
  const calls = activeCalls(cfg);
  if (!calls.length) {
    return;
  }
  const uv = whichOnPath("uv", env) ?? "uv";
  const run = async (bin: string, args: string[], extra: NodeJS.ProcessEnv = {}) => {
    const child = promisify(execFile)(bin, args, {
      timeout: 1_800_000,
      maxBuffer: 64 * 1024 * 1024,
      env: {
        ...process.env,
        ...env,
        HF_HUB_CACHE: env.HF_HUB_CACHE ?? path.join(dir, "..", "hf/hub"),
        UV_TORCH_BACKEND: "cpu",
        ...extra,
      },
    });
    child.child.stdin?.end();
    await child;
  };
  const install = (...args: string[]) => run(uv, ["pip", "install", "--python", python, ...args]);
  const step = async (name: string, work: () => Promise<void>) => {
    log(name);
    try {
      await work();
    } catch (err) {
      throw new CallSetupError(
        name,
        failureCause(err),
        "fix the cause above, then run openclaw signal call-notes setup again (it continues where it stopped)",
      );
    }
  };
  await step("speech: Python 3.12", async () => {
    if (!fs.existsSync(python)) {
      // A half-made environment is replaced.
      await run(uv, ["venv", "--python", "3.12", dir], { UV_VENV_CLEAR: "1" });
    }
  });
  await step("speech: listening worker", async () => {
    if (!scripts) {
      throw new Error("the OpenClaw install has no scripts directory; reinstall OpenClaw");
    }
    await install("-r", path.join(scripts, "requirements-call-voice.txt"));
    await run(python, ["-I", path.join(scripts, "call-voice.py")]);
  });
  const local = localSpeech(cfg, calls);
  if (local.whisper) {
    await step("speech: local recognition (Whisper)", async () => {
      await install("openai-whisper==20250625", TORCH);
      await run(python, ["-I", "-c", "import whisper; whisper.load_model('base', device='cpu')"]);
    });
  }
  if (local.kokoro) {
    await step("speech: local voice (Kokoro)", async () => {
      await install(
        "kokoro==0.9.4",
        TORCH,
        "transformers<5",
        "soundfile",
        "https://github.com/explosion/spacy-models/releases/download/en_core_web_sm-3.8.0/en_core_web_sm-3.8.0-py3-none-any.whl",
      );
      const kokoro = cfg.messages?.tts?.kokoro;
      const speak = [
        "-I",
        "-c",
        // Every voice, half a megabyte each: a call is offline, so a voice chosen later must be there.
        `import sys
from pathlib import Path
from huggingface_hub import snapshot_download
from kokoro import KPipeline
voices = Path(snapshot_download('hexgrad/Kokoro-82M', allow_patterns=['voices/*.pt'])) / 'voices'
assert len(list(voices.glob('*.pt'))) > 50, 'Kokoro voices are missing'
next(KPipeline(lang_code=sys.argv[1])('Ready', voice=sys.argv[2]))`,
        kokoro?.lang ?? "a",
        kokoro?.voice ?? "af_heart",
      ];
      // Calls run offline, so that is the test; download only what it lacks.
      await run(python, speak, { HF_HUB_OFFLINE: "1" }).catch(() => run(python, speak));
      await fs.promises.writeFile(path.join(dir, "kokoro-ready"), "");
    });
  }
}
