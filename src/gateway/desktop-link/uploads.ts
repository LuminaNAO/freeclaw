import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { acquireSessionWriteLock } from "../../agents/session-write-lock.js";
import { resolveAndPersistSessionFile } from "../../config/sessions/session-file.js";
import { loadSessionStore } from "../../config/sessions/store.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { queueDesktopUpload, type DesktopUpload } from "../../infra/desktop-uploads.js";
import { normalizeMimeType } from "../../media/mime.js";
import { sanitizeOutboundFileName } from "../../media/outbound-file-name.js";
import { saveMediaBufferInOwnFolder } from "../../media/store.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { loadSessionEntry } from "../session-utils.js";
import { DESKTOP_CANVAS_MAX_FILE_BYTES } from "./canvas.js";

/**
 * docs/design/desktop-link.md §6 "Back from the human": a device sends
 * `{ type: "upload", sessionKey, name, mime, size, data: <base64> }` for a session in its scope.
 * The file is saved in the media inbox, queued for that session's next turn and recorded in the
 * session transcript.
 */

export const DESKTOP_UPLOAD_MAX_BYTES = DESKTOP_CANVAS_MAX_FILE_BYTES;
export const DESKTOP_UPLOAD_TRANSCRIPT_TYPE = "freeclaw-desktop-upload";
/** The subfolder of the media directory uploads are saved in (inside `inbound`). */
export const DESKTOP_UPLOAD_MEDIA_SUBDIR = "inbound/desktop";

/** Largest WebSocket frame an authenticated device may send: a max upload plus JSON overhead. */
export function desktopUploadFrameLimit(maxBytes: number): number {
  return Math.ceil(maxBytes / 3) * 4 + 64 * 1024;
}

const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

export type DesktopUploadRefusal = { ok: false; code: string; message: string };

export type ParsedDesktopUpload = {
  ok: true;
  name: string;
  mime: string;
  buffer: Buffer;
};

/** Validate the wire message (not the scope). Size is checked before and after decoding. */
export function parseDesktopUploadMessage(
  msg: Record<string, unknown>,
  maxBytes: number,
): ParsedDesktopUpload | DesktopUploadRefusal {
  const name = sanitizeOutboundFileName(typeof msg.name === "string" ? msg.name : "");
  if (!name) {
    return { ok: false, code: "invalid-upload", message: "upload needs a file name" };
  }
  const mime = normalizeMimeType(typeof msg.mime === "string" ? msg.mime : "");
  if (!mime || !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(mime)) {
    return { ok: false, code: "invalid-upload", message: "upload needs a mime type" };
  }
  const size = msg.size;
  if (typeof size !== "number" || !Number.isInteger(size) || size < 0) {
    return { ok: false, code: "invalid-upload", message: "upload needs its size in bytes" };
  }
  if (size > maxBytes) {
    return { ok: false, code: "too-large", message: `uploads are at most ${maxBytes} bytes` };
  }
  const data = msg.data;
  if (typeof data !== "string" || data.length % 4 !== 0 || !BASE64_RE.test(data)) {
    return { ok: false, code: "invalid-upload", message: "data must be base64" };
  }
  if ((data.length / 4) * 3 - (data.match(/=+$/)?.[0].length ?? 0) > maxBytes) {
    return { ok: false, code: "too-large", message: `uploads are at most ${maxBytes} bytes` };
  }
  const buffer = Buffer.from(data, "base64");
  if (buffer.byteLength !== size) {
    return { ok: false, code: "invalid-upload", message: "size does not match the data" };
  }
  return { ok: true, name, mime, buffer };
}

/**
 * Append one `custom` entry to the session transcript (never part of the model context; the
 * upload reaches the model as the next turn's attachment). Returns false when the session has
 * no transcript entry yet.
 */
export async function recordDesktopUploadInTranscript(params: {
  sessionKey: string;
  upload: DesktopUpload;
  storePath?: string;
}): Promise<boolean> {
  const agentId = resolveAgentIdFromSessionKey(params.sessionKey);
  let storePath: string;
  let store: Record<string, SessionEntry>;
  let storeKey = params.sessionKey;
  if (params.storePath) {
    storePath = params.storePath;
    store = loadSessionStore(storePath, { skipCache: true });
  } else {
    const loaded = loadSessionEntry(params.sessionKey);
    storePath = loaded.storePath;
    store = loaded.store;
    storeKey = loaded.legacyKey ?? loaded.canonicalKey;
  }
  const entry = store[storeKey];
  if (!entry?.sessionId) {
    return false;
  }
  const { sessionFile } = await resolveAndPersistSessionFile({
    sessionId: entry.sessionId,
    sessionKey: storeKey,
    sessionStore: store,
    storePath,
    sessionEntry: entry,
    agentId,
    sessionsDir: path.dirname(storePath),
  });
  const lock = await acquireSessionWriteLock({ sessionFile });
  try {
    const raw = await fs.readFile(sessionFile, "utf8").catch(() => "");
    const lines = raw.split("\n").filter((l) => l.trim());
    if (lines.length === 0) {
      return false;
    }
    let parentId: string | null = null;
    const ids = new Set<string>();
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line) as { type?: string; id?: unknown };
        if (parsed.type !== "session" && typeof parsed.id === "string") {
          parentId = parsed.id;
          ids.add(parsed.id);
        }
      } catch {
        /* skip malformed lines, as the transcript reader does */
      }
    }
    let id = crypto.randomUUID().slice(0, 8);
    while (ids.has(id)) {
      id = crypto.randomUUID().slice(0, 8);
    }
    const record = {
      type: "custom",
      customType: DESKTOP_UPLOAD_TRANSCRIPT_TYPE,
      data: {
        name: params.upload.name,
        mime: params.upload.mime,
        size: params.upload.size,
        sha256: params.upload.sha256,
        path: params.upload.path,
        deviceId: params.upload.deviceId,
      },
      id,
      parentId,
      timestamp: new Date(params.upload.receivedAtMs).toISOString(),
    };
    await fs.appendFile(sessionFile, `${JSON.stringify(record)}\n`, "utf8");
    return true;
  } finally {
    await lock.release();
  }
}

/** Save, record and queue an upload that already passed the scope check. */
export async function acceptDesktopUpload(params: {
  sessionKey: string;
  deviceId: string;
  upload: ParsedDesktopUpload;
  maxBytes: number;
  now: () => number;
  storePath?: string;
}): Promise<DesktopUpload> {
  const saved = await saveMediaBufferInOwnFolder(
    params.upload.buffer,
    params.upload.mime,
    DESKTOP_UPLOAD_MEDIA_SUBDIR,
    params.maxBytes,
    params.upload.name,
  );
  const upload: DesktopUpload = {
    path: saved.path,
    mime: params.upload.mime,
    name: params.upload.name,
    size: saved.size,
    sha256: crypto.createHash("sha256").update(params.upload.buffer).digest("hex"),
    deviceId: params.deviceId,
    receivedAtMs: params.now(),
  };
  const recorded = await recordDesktopUploadInTranscript({
    sessionKey: params.sessionKey,
    upload,
    storePath: params.storePath,
  });
  if (!recorded) {
    await fs.rm(saved.path, { force: true }).catch(() => {});
    throw new DesktopUploadError("no-session", "this chat has no session yet");
  }
  queueDesktopUpload(params.sessionKey, upload);
  return upload;
}

export class DesktopUploadError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
