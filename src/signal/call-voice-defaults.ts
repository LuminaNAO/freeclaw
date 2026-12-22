import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { OpenClawConfig } from "../config/config.js";
import type { SignalCallNotesConfig } from "../config/types.signal.js";
import { resolveOpenClawPackageRootSync } from "../infra/openclaw-root.js";
import { callKitUserRoot } from "./call-kit-root.js";

function paths(env: NodeJS.ProcessEnv) {
  const root = resolveOpenClawPackageRootSync({ moduleUrl: import.meta.url });
  const dir = path.join(callKitUserRoot(env), "voice-v1");
  return {
    dir,
    python: path.join(dir, "bin", "python"),
    scripts: root && path.join(root, "scripts"),
  };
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
    python: notes.interactive?.python ?? python,
    worker: notes.interactive?.worker ?? (scripts ? path.join(scripts, "call-voice.py") : ""),
  };
  const local = !notes.speechPortal && !cfg.messages?.tts?.kokoro?.enabled;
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

// Only explicit setup provisions software. Neither gateway startup nor a call installs anything.
export async function setupCallVoice(cfg: OpenClawConfig, env = process.env) {
  const { dir, python, scripts } = paths(env);
  const signal = cfg.channels?.signal;
  const calls = [
    signal?.callNotes,
    ...Object.values(signal?.accounts ?? {}).map((a) => a?.callNotes),
  ].filter((n) => n?.enabled);
  if (!calls.length) {
    return undefined;
  }
  const local = calls.some((n) => !n?.speechPortal);
  let stage = "Python 3.12 and uv";
  const run = async (bin: string, args: string[]) => {
    const child = promisify(execFile)(bin, args, {
      timeout: 600000,
      env: {
        ...process.env,
        ...env,
        HF_HUB_CACHE: env.HF_HUB_CACHE ?? path.join(dir, "..", "hf/hub"),
        UV_TORCH_BACKEND: "cpu",
      },
    });
    child.child.stdin?.end();
    await child;
  };
  try {
    if (!scripts) {
      throw new Error();
    }
    if (!fs.existsSync(python)) {
      await run("uv", ["venv", "--python", "3.12", dir]);
    }
    const install = (...args: string[]) =>
      run("uv", ["pip", "install", "--python", python, ...args]);
    stage = "Pipecat worker";
    await install("-r", path.join(scripts, "requirements-call-voice.txt"));
    await run(python, ["-I", path.join(scripts, "call-voice.py")]);
    if (local && !cfg.tools?.media?.audio?.models?.length && !cfg.tools?.media?.models?.length) {
      stage = "Whisper and base model";
      await install("openai-whisper==20250625");
      await run(python, ["-I", "-c", "import whisper; whisper.load_model('base', device='cpu')"]);
    }
    const kokoro = cfg.messages?.tts?.kokoro;
    if (local && !kokoro?.enabled) {
      stage = "Kokoro packages and voice model";
      await install(
        "kokoro==0.9.4",
        "transformers<5",
        "soundfile",
        "https://github.com/explosion/spacy-models/releases/download/en_core_web_sm-3.8.0/en_core_web_sm-3.8.0-py3-none-any.whl",
      );
      await run(python, [
        "-I",
        "-c",
        "import sys; from kokoro import KPipeline; next(KPipeline(lang_code=sys.argv[1])('Ready', voice=sys.argv[2]))",
        kokoro?.lang ?? "a",
        kokoro?.voice ?? "af_heart",
      ]);
      await fs.promises.writeFile(path.join(dir, "kokoro-ready"), "");
    }
    return undefined;
  } catch {
    return `Call voice setup incomplete; check ${stage}. Retry openclaw signal call-notes setup. Passive notes remain enabled.`;
  }
}
