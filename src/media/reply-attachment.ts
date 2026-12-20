import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  resolveAgentConfig,
  resolveAgentWorkspaceDir,
  resolveDefaultAgentId,
} from "../agents/agent-scope.js";
import { isToolAllowedByPolicies, resolveEffectiveToolPolicy } from "../agents/pi-tools.policy.js";
import { resolveSandboxRuntimeStatus } from "../agents/sandbox/runtime-status.js";
import { mergeAlsoAllowPolicy, resolveToolProfilePolicy } from "../agents/tool-policy.js";
import type { OpenClawConfig } from "../config/config.js";
import { resolveStateDir } from "../config/paths.js";
import { openFileWithinRoot } from "../infra/fs-safe.js";
import { isPathInside } from "../infra/path-guards.js";
import { resolvePreferredOpenClawTmpDir } from "../infra/tmp-openclaw-dir.js";
import { loadWebMedia } from "../web/media.js";
import { getImageMetadata } from "./image-ops.js";
import { detectMime } from "./mime.js";
import { sanitizeOutboundFileName } from "./outbound-file-name.js";
import { getMediaDir, saveMediaBufferInOwnFolder } from "./store.js";

export type ReplyMediaScope = {
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  ownerDirect: boolean;
  generatedVoicePath?: string;
  callOutput?: CallOutput;
};

// Issued by the dispatcher, never derived from the model's suggested media URL.
type CallOutput = { dir: string; dev: number; ino: number; sessionKey: string };

export async function createCallOutput(sessionKey: string): Promise<CallOutput> {
  const dir = await fs.mkdtemp(path.join(resolvePreferredOpenClawTmpDir(), "notes-reply-"));
  const { dev, ino } = await fs.lstat(dir);
  return { dir, dev, ino, sessionKey };
}

export class ReplyAttachmentRejected extends Error {
  constructor() {
    super("Reply attachment rejected before send");
  }
}

function deny(): never {
  throw new ReplyAttachmentRejected();
}

function canReadWorkspace(scope: ReplyMediaScope) {
  const { cfg, agentId, sessionKey } = scope;
  const sandbox = resolveSandboxRuntimeStatus({ cfg, sessionKey });
  if (!scope.ownerDirect || !sessionKey || sandbox.agentId !== agentId || sandbox.sandboxed) {
    return false;
  }
  // The delivery adapter has no trustworthy model selection for provider-specific ACLs.
  if (cfg.tools?.byProvider || resolveAgentConfig(cfg, agentId)?.tools?.byProvider) {
    return false;
  }
  const p = resolveEffectiveToolPolicy({ config: cfg, agentId, sessionKey });
  return isToolAllowedByPolicies("read", [
    p.globalPolicy,
    p.agentPolicy,
    mergeAlsoAllowPolicy(resolveToolProfilePolicy(p.profile), p.profileAlsoAllow),
  ]);
}

const restricted =
  /^(?:\.|~)|secret|credential|password|private|token|trustgraph|auth-profiles|api[-_]?key|id_(rsa|dsa|ecdsa|ed25519)|^(?:users?|people|profiles?|memory|sessions?|agents?|sandboxes|openclaw|soul|identity|tools|heartbeat|bootstrap|auth|cookies|keys?)(?:\.|$)|\.(?:key|pem|p12|pfx|kdbx|env|sqlite|db)(?:\.|$)/i;

async function readScopedFile(scope: ReplyMediaScope, input: string, maxBytes: number) {
  const workspace = path.resolve(resolveAgentWorkspaceDir(scope.cfg, scope.agentId));
  const file = path.resolve(workspace, input);

  let root = workspace;
  let callNote = false;
  const mediaRoot = getMediaDir();
  const output = path.relative(mediaRoot, file);
  const image = /^(?:browser|generated)[/\\][^/\\]+\.(png|jpe?g|webp)$/i.exec(output);
  if (isPathInside(mediaRoot, file)) {
    // These flat producer directories are global, not per-agent workspaces. Only
    // the installation owner's default agent in a direct session can read their raster outputs.
    if (!image || !canReadWorkspace(scope) || scope.agentId !== resolveDefaultAgentId(scope.cfg)) {
      deny();
    }
    root = mediaRoot;
  } else if (isPathInside(workspace, file)) {
    if (
      !canReadWorkspace(scope) ||
      [os.homedir(), resolveStateDir(), path.parse(workspace).root].some((dir) =>
        isPathInside(workspace, dir),
      )
    ) {
      deny();
    }
  } else {
    // A transcript turn may produce a fresh text document in a private notes output
    // directory. Never grant the whole temp tree (or the default state roots).
    const tmp = resolvePreferredOpenClawTmpDir();
    const relative = path.relative(tmp, file);
    const voice =
      file === scope.generatedVoicePath &&
      /^tts-[\w-]+[/\\]voice-\d+\.(?:opus|mp3|wav|ogg)$/i.test(relative);
    callNote =
      scope.callOutput?.sessionKey === scope.sessionKey &&
      scope.callOutput.dir === path.dirname(file) &&
      /^notes-reply-[\w-]+[/\\][^/\\]+\.(?:txt|md)$/i.test(relative);
    if (!voice && !callNote) {
      deny();
    }
    if (callNote) {
      const dir = await fs.lstat(path.dirname(file));
      if (
        !dir.isDirectory() ||
        dir.dev !== scope.callOutput?.dev ||
        dir.ino !== scope.callOutput.ino ||
        (dir.mode & 0o077) !== 0 ||
        (process.getuid && dir.uid !== process.getuid())
      ) {
        deny();
      }
    }
    root = tmp;
  }
  if (root === mediaRoot || root === workspace) {
    for (const agent of scope.cfg.agents?.list ?? []) {
      if (
        agent.id !== scope.agentId &&
        isPathInside(resolveAgentWorkspaceDir(scope.cfg, agent.id), file)
      ) {
        deny();
      }
    }
  }
  const relativePath = path.relative(root, file);
  if (
    !relativePath ||
    relativePath.split(path.sep).some((part) => restricted.test(part)) ||
    (await fs.realpath(root)) !== root ||
    (await fs.realpath(file)) !== file ||
    !(await fs.lstat(file)).isFile()
  ) {
    deny();
  }
  const opened = await openFileWithinRoot({ rootDir: root, relativePath });
  try {
    const { stat, handle, realPath } = opened;
    if (
      realPath !== file ||
      stat.size > maxBytes ||
      (process.getuid && stat.uid !== process.getuid())
    ) {
      deny();
    }
    const data = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      if (!bytesRead) {
        deny();
      }
      offset += bytesRead;
    }
    if (
      (await handle.stat()).size !== offset ||
      /-----BEGIN [^-]*PRIVATE KEY-----|(?:api[_-]?key|password|(?:access[_-]?)?token|secret|authorization)\s*["']?\s*[:=]|(?:sk-[a-zA-Z0-9_-]{16,}|gh[pousr]_[a-zA-Z0-9]{20,})/i.test(
        data.toString("latin1"),
      )
    ) {
      deny();
    }
    if (image) {
      const format = image[1].toLowerCase().replace(/^jpg$/, "jpeg");
      if (
        (await detectMime({ buffer: data })) !== `image/${format}` ||
        !(await getImageMetadata(data))
      ) {
        deny();
      }
    }
    return { data, callNote };
  } finally {
    await opened.handle.close();
  }
}

/** Only preparation errors become retry-safe. Never wrap a transport or observer here. */
export async function prepareReplyAttachment(
  scope: ReplyMediaScope,
  url: string,
  maxBytes: number,
) {
  try {
    if (!url.trim() || !Number.isFinite(maxBytes) || maxBytes <= 0) {
      deny();
    }
    let callNote = false;
    const media = await loadWebMedia(url.trim(), {
      maxBytes,
      optimizeImages: /^https?:\/\//i.test(url.trim()),
      sandboxValidated: true,
      readFile: async (file) => {
        const result = await readScopedFile(scope, file, maxBytes);
        callNote = result.callNote;
        return result.data;
      },
    });
    const fileName = sanitizeOutboundFileName(media.fileName) ?? "attachment";
    // Preserve the CLI file transport for call notes, staging only the verified bytes.
    const staged = callNote
      ? await saveMediaBufferInOwnFolder(
          media.buffer,
          media.contentType,
          "outbound",
          maxBytes,
          fileName,
        )
      : undefined;
    return {
      stagedPath: staged?.path,
      data: media.buffer,
      contentType: media.contentType ?? "application/octet-stream",
      fileName,
    };
  } catch {
    throw new ReplyAttachmentRejected();
  }
}
