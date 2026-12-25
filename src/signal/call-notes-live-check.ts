import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { resolveAgentDir, resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import {
  resolveDefaultModelForAgent,
  resolveModelRefFromString,
} from "../agents/model-selection.js";
import { runEmbeddedPiAgent } from "../agents/pi-embedded.js";
import { resolveCommandSecretRefsViaGateway } from "../cli/command-secret-gateway.js";
import { getAgentRuntimeCommandSecretTargetIds } from "../cli/command-secret-targets.js";
import {
  clearRuntimeConfigSnapshot,
  getRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
  type OpenClawConfig,
} from "../config/config.js";
import { transcribeAudioFile } from "../media-understanding/transcribe-audio.js";
import { speechPortal } from "../media/speech-portal.js";
import { resolveAgentRoute } from "../routing/resolve-route.js";
import type { ResolvedSignalAccount } from "./accounts.js";
import { CALL_NOTES_SETUP_COMMAND } from "./call-kit.js";
import type { CallNotesCheckId, CallNotesFinding } from "./call-notes-doctor.js";
import { resolveCallNotesAudioRoot, withCallRecordingLimits } from "./call-notes-runtime.js";
import { failureCause } from "./call-setup.js";
import { callVoiceDefaults } from "./call-voice-defaults.js";
import { voiceOps } from "./voice-ops.js";

const SENTENCE = "Interactive mode is ready for your call.";

/** Start the worker, speak and recognize one sentence, and ask the call model for one answer. */
export async function checkCallSpeechAndModel(
  source: OpenClawConfig,
  account: ResolvedSignalAccount,
): Promise<CallNotesFinding[]> {
  const { resolvedConfig: cfg } = await resolveCommandSecretRefsViaGateway({
    config: source,
    commandName: "signal call-notes",
    targetIds: getAgentRuntimeCommandSecretTargetIds(),
    mode: "summary",
  });
  const notes = account.config.callNotes ?? {};
  const { settings, transcription, synthesis } = callVoiceDefaults(cfg, notes);
  const findings: CallNotesFinding[] = [];
  const check = async (id: CallNotesCheckId, fix: string, work: () => Promise<string>) => {
    try {
      findings.push({ id, status: "ok", detail: await work() });
      return true;
    } catch (err) {
      findings.push({ id, status: "fail", detail: `${id} failed: ${failureCause(err)}`, fix });
      return false;
    }
  };

  await check("worker", CALL_NOTES_SETUP_COMMAND, async () => {
    if (!account.config.accountUuid) {
      throw new Error("the account's own uuid (channels.signal.accountUuid) is not in the config");
    }
    const child = promisify(execFile)(settings.python, ["-I", settings.worker], {
      timeout: 60_000,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, HF_HUB_OFFLINE: "1" },
    });
    child.child.stdin?.end();
    const { stdout } = await child;
    if (!stdout.includes('"ready"')) {
      throw new Error("the worker ended without reporting ready");
    }
    return "the interactive worker starts";
  });

  const speechFix = notes.speechPortal
    ? `check models.providers.${notes.speechPortal} (baseUrl, apiKey) and that the speech service runs, then ${CALL_NOTES_SETUP_COMMAND}`
    : CALL_NOTES_SETUP_COMMAND;
  const root = resolveCallNotesAudioRoot();
  let reason: string | undefined;
  let ops: ReturnType<typeof voiceOps> | undefined;
  let spoken: Buffer = Buffer.alloc(0);
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  try {
    const said = await check("synthesis", speechFix, async () => {
      const portal = notes.speechPortal ? speechPortal(cfg, notes.speechPortal) : undefined;
      // The same speech path a call uses.
      ops = voiceOps({
        cfg,
        settings,
        root,
        synthesis,
        portal: portal && {
          ...portal,
          transcribe: async (...args) => {
            const result = await portal.transcribe(...args);
            reason = result.reason;
            return result;
          },
        },
        conversation: { kind: "local", scopes: [] },
        label: () => "Caller",
        log: () => {},
        fail: () => {},
        transcribe: async (filePath, signal) => {
          const { size } = await fs.stat(filePath);
          const result = await transcribeAudioFile({
            filePath,
            signal,
            cfg: withCallRecordingLimits(transcription, size, notes.language),
            mime: "audio/wav",
            localPathRoots: [root],
          });
          reason = result.reason;
          return result;
        },
      });
      spoken = await ops.synthesize(SENTENCE, AbortSignal.timeout(120_000));
      return `speech synthesis speaks (${notes.speechPortal ?? "local"})`;
    });
    if (said) {
      await check("recognition", speechFix, async () => {
        const heard = await ops!
          .transcribe(spoken, AbortSignal.timeout(120_000), 48_000)
          .catch((err) => {
            throw reason ? new Error(reason) : err;
          });
        if (!/interactive|ready|call/i.test(heard)) {
          throw new Error(`"${SENTENCE}" was heard as "${heard.slice(0, 200)}"`);
        }
        return `speech recognition hears it (${notes.speechPortal ?? "local"})`;
      });
    }
  } finally {
    ops?.disposeSpeech?.();
  }

  const { agentId } = resolveAgentRoute({ cfg, channel: "signal", accountId: account.accountId });
  const fallback = resolveDefaultModelForAgent({ cfg, agentId });
  const model = settings.model
    ? resolveModelRefFromString({ raw: settings.model, defaultProvider: fallback.provider })?.ref
    : fallback;
  const name = model ? `${model.provider}/${model.model}` : settings.model;
  await check(
    "model",
    `make ${name} answer (openclaw models status), then ${CALL_NOTES_SETUP_COMMAND}`,
    async () => {
      if (!model) {
        throw new Error(`callNotes.interactive.model is not a model: ${settings.model}`);
      }
      const dir = await fs.mkdtemp(path.join(root, ".check-"));
      const fresh = getRuntimeConfigSnapshot() === null;
      if (fresh) {
        setRuntimeConfigSnapshot(cfg, source);
      }
      try {
        const result = await runEmbeddedPiAgent({
          agentId,
          agentDir: resolveAgentDir(cfg, agentId),
          workspaceDir: resolveAgentWorkspaceDir(cfg, agentId),
          config: cfg,
          provider: model.provider,
          model: model.model,
          sessionId: randomUUID(),
          sessionKey: "temp:call-check",
          sessionFile: path.join(dir, "check.jsonl"),
          runId: randomUUID(),
          disableTools: true,
          prompt: "This is a check of the call setup. Answer with the one word: ready",
          timeoutMs: 120_000,
        });
        const failed = result.payloads?.find((p) => p.isError)?.text ?? result.meta.error?.message;
        if (failed || !result.payloads?.some((p) => p.text?.trim())) {
          throw new Error(failed ?? "the model gave no answer");
        }
        return `the call model answers (${name})`;
      } finally {
        if (fresh) {
          clearRuntimeConfigSnapshot();
        }
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );
  return findings;
}
