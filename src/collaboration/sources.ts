import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { readFileWithinRoot, SafeOpenError } from "../infra/fs-safe.js";
import { isPathInside } from "../infra/path-guards.js";

/**
 * collaboration-mode §1: the watched sources. Read without any model call:
 * - desk: `agentdesk snapshot [--name <desk>] --json` (agentdesk ARCH 11.1)
 * - file: stat + sha256, inside the workspace only (same confinement as the other file tools).
 */

export type CollaborationSource = { kind: "desk"; desk?: string } | { kind: "file"; path: string };

export type CollaborationSnapshot = {
  /** Compared between polls: equal fingerprints mean "unchanged". */
  fingerprint: string;
  /** Visible text (desk page text or file text); null when there is none or the file is binary. */
  text: string | null;
  textHash: string | null;
  screenHash: string | null;
  url?: string | null;
  title?: string | null;
  /** File only: the file is not there (removed after the watch started). */
  missing?: boolean;
  /** File only: the content is not text. */
  binary?: boolean;
};

export class CollaborationSourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CollaborationSourceError";
  }
}

export const AGENTDESK_BIN = "agentdesk";
export const AGENTDESK_SNAPSHOT_TIMEOUT_MS = 5_000;
/** Files above this are hashed but not diffed as text. */
export const COLLABORATION_FILE_MAX_TEXT_BYTES = 2 * 1024 * 1024;
export const COLLABORATION_FILE_MAX_BYTES = 20 * 1024 * 1024;

const sha256 = (data: string | Buffer) => crypto.createHash("sha256").update(data).digest("hex");

export function describeCollaborationSource(source: CollaborationSource): string {
  if (source.kind === "file") {
    return `file ${source.path}`;
  }
  return source.desk ? `desk "${source.desk}"` : "desk";
}

// ---------- desk ----------

type ExecFileFn = (
  file: string,
  args: string[],
  opts: { timeout: number; maxBuffer: number; env?: NodeJS.ProcessEnv },
) => Promise<{ stdout: string }>;

const defaultExecFile: ExecFileFn = (file, args, opts) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { ...opts, encoding: "utf8" }, (err, stdout, stderr) => {
      if (err) {
        reject(Object.assign(err, { stderr: stderr ?? "" }));
        return;
      }
      resolve({ stdout });
    });
  });

const DESK_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function normalizeDeskName(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (typeof raw !== "string") {
    throw new CollaborationSourceError("desk must be a desk name");
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }
  if (!DESK_NAME_RE.test(trimmed)) {
    throw new CollaborationSourceError("desk must be a desk name (letters, digits, . _ -)");
  }
  return trimmed;
}

export async function snapshotDesk(params: {
  desk?: string;
  /** Also write a PNG of the desk screen here (`--screenshot <file>`). */
  screenshotPath?: string;
  execFile?: ExecFileFn;
}): Promise<CollaborationSnapshot> {
  const args = ["snapshot"];
  if (params.desk) {
    args.push("--name", params.desk);
  }
  args.push("--json");
  if (params.screenshotPath) {
    args.push("--screenshot", params.screenshotPath);
  }
  let stdout: string;
  try {
    ({ stdout } = await (params.execFile ?? defaultExecFile)(AGENTDESK_BIN, args, {
      timeout: AGENTDESK_SNAPSHOT_TIMEOUT_MS,
      // 200 kB of text plus JSON escaping.
      maxBuffer: 4 * 1024 * 1024,
    }));
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (code === "ENOENT") {
      throw new CollaborationSourceError(
        "agentdesk is not installed (agentdesk not found on PATH)",
      );
    }
    const rawStderr = (err as { stderr?: unknown }).stderr;
    const stderr = typeof rawStderr === "string" ? rawStderr.trim() : "";
    const detail = (stderr || (err instanceof Error ? err.message : String(err))).slice(0, 200);
    throw new CollaborationSourceError(`agentdesk snapshot failed: ${detail}`);
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(stdout.trim()) as Record<string, unknown>;
  } catch {
    throw new CollaborationSourceError("agentdesk snapshot did not print JSON");
  }
  if (!parsed || typeof parsed !== "object") {
    throw new CollaborationSourceError("agentdesk snapshot did not print a JSON object");
  }
  const str = (v: unknown) => (typeof v === "string" ? v : null);
  const text = str(parsed.text);
  const textHash = str(parsed.textHash) ?? (text !== null ? sha256(text) : null);
  const screenHash = str(parsed.screenHash);
  const url = str(parsed.url);
  const title = str(parsed.title);
  return {
    fingerprint: sha256(JSON.stringify([url, title, textHash, screenHash])),
    text,
    textHash,
    screenHash,
    url,
    title,
  };
}

// ---------- file ----------

export type ResolvedFileSource = {
  /** Real path of the workspace root. */
  root: string;
  /** Path relative to the root, as given back to the model. */
  relativePath: string;
};

/** Resolve a file source inside the workspace; anything outside is refused. */
export async function resolveFileSource(
  rawPath: unknown,
  workspaceRoot: string | undefined,
): Promise<ResolvedFileSource> {
  if (typeof rawPath !== "string" || !rawPath.trim() || rawPath.includes("\0")) {
    throw new CollaborationSourceError("file source needs a path");
  }
  if (!workspaceRoot) {
    throw new CollaborationSourceError("no workspace for a file source");
  }
  const raw = rawPath.trim();
  if (raw.startsWith("~")) {
    throw new CollaborationSourceError("path must be inside your workspace");
  }
  let root: string;
  try {
    root = await fs.realpath(path.resolve(workspaceRoot));
  } catch {
    throw new CollaborationSourceError("workspace not found");
  }
  const lexicalRoot = path.resolve(workspaceRoot);
  const candidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(lexicalRoot, raw);
  let rel: string;
  if (isPathInside(lexicalRoot, candidate) && candidate !== lexicalRoot) {
    rel = path.relative(lexicalRoot, candidate);
  } else if (isPathInside(root, candidate) && candidate !== root) {
    rel = path.relative(root, candidate);
  } else {
    throw new CollaborationSourceError("path must be inside your workspace");
  }
  return { root, relativePath: rel.split(path.sep).join("/") };
}

/** Reused between polls: the file is re-read only when stat says it may have changed. */
export type FileStatKey = string;

export async function snapshotFile(
  source: ResolvedFileSource,
  previous?: { statKey: FileStatKey; snapshot: CollaborationSnapshot },
): Promise<{ statKey: FileStatKey; snapshot: CollaborationSnapshot }> {
  const abs = path.join(source.root, source.relativePath);
  let statKey: string;
  try {
    const st = await fs.stat(abs);
    statKey = `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  } catch {
    const missing: CollaborationSnapshot = {
      fingerprint: "missing",
      text: null,
      textHash: null,
      screenHash: null,
      missing: true,
    };
    return { statKey: "missing", snapshot: missing };
  }
  if (previous && previous.statKey === statKey) {
    return previous;
  }
  let buffer: Buffer;
  try {
    ({ buffer } = await readFileWithinRoot({
      rootDir: source.root,
      relativePath: source.relativePath,
      maxBytes: COLLABORATION_FILE_MAX_BYTES,
    }));
  } catch (err) {
    if (err instanceof SafeOpenError) {
      if (err.code === "not-found") {
        return {
          statKey: "missing",
          snapshot: {
            fingerprint: "missing",
            text: null,
            textHash: null,
            screenHash: null,
            missing: true,
          },
        };
      }
      if (err.code === "too-large") {
        throw new CollaborationSourceError(
          `file is larger than ${COLLABORATION_FILE_MAX_BYTES} bytes`,
        );
      }
      throw new CollaborationSourceError("path must be a regular file inside your workspace");
    }
    throw err;
  }
  const hash = sha256(buffer);
  const binary =
    buffer.subarray(0, 8192).includes(0) || buffer.byteLength > COLLABORATION_FILE_MAX_TEXT_BYTES;
  return {
    statKey,
    snapshot: {
      fingerprint: hash,
      text: binary ? null : buffer.toString("utf8"),
      textHash: hash,
      screenHash: null,
      binary,
    },
  };
}
