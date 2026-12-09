import crypto from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { createAsyncLock, readJsonFile, writeJsonAtomic } from "../../infra/json-files.js";
import { resolveDesktopLinkDir } from "./store.js";

/**
 * docs/design/desktop-link.md §6 "Blobs": the files behind canvas items.
 *
 * - Stored as `<state>/desktop/blobs/<sha256>` (0600, dir 0700), indexed in `index.json`.
 * - Each blob records which devices it was announced to. `GET /desktop/blob/<sha256>` serves a
 *   blob only to one of those devices.
 * - Blobs are kept 24 h after their last announcement, then removed (file and grants).
 */

export const DESKTOP_BLOB_TTL_MS = 24 * 60 * 60 * 1000;
const SHA256_RE = /^[0-9a-f]{64}$/;

export type DesktopBlobEntry = {
  sha256: string;
  mime: string;
  name: string;
  size: number;
  createdAtMs: number;
  expiresAtMs: number;
  /** Device ids the blob was announced to. */
  devices: string[];
};

type IndexFile = { version: 1; blobs: DesktopBlobEntry[] };

export function isDesktopBlobId(value: unknown): value is string {
  return typeof value === "string" && SHA256_RE.test(value);
}

export type DesktopBlobStore = ReturnType<typeof createDesktopBlobStore>;

export function createDesktopBlobStore(params?: { dir?: string; now?: () => number }) {
  const dir = params?.dir ?? path.join(resolveDesktopLinkDir(), "blobs");
  const now = params?.now ?? (() => Date.now());
  const indexPath = path.join(dir, "index.json");
  const withLock = createAsyncLock();
  const blobPath = (sha256: string) => path.join(dir, sha256);

  const readIndex = async (): Promise<DesktopBlobEntry[]> => {
    const file = await readJsonFile<IndexFile>(indexPath);
    return Array.isArray(file?.blobs)
      ? file.blobs.filter((b) => b && isDesktopBlobId(b.sha256))
      : [];
  };
  const writeIndex = async (blobs: DesktopBlobEntry[]) => {
    await writeJsonAtomic(indexPath, { version: 1, blobs } satisfies IndexFile, {
      mode: 0o600,
      ensureDirMode: 0o700,
      trailingNewline: true,
    });
  };

  /** Drop expired entries and their files; returns the live entries. Caller holds the lock. */
  const pruneLocked = async (blobs: DesktopBlobEntry[]) => {
    const at = now();
    const live: DesktopBlobEntry[] = [];
    for (const blob of blobs) {
      if (blob.expiresAtMs > at) {
        live.push(blob);
      } else {
        await fs.rm(blobPath(blob.sha256), { force: true }).catch(() => {});
      }
    }
    return live;
  };

  return {
    dir,

    /**
     * Store `buffer` (content addressed) and announce it to `deviceIds`. A blob announced again
     * keeps its earlier devices and gets a fresh 24 h.
     */
    async announce(params: {
      buffer: Buffer;
      mime: string;
      name: string;
      deviceIds: readonly string[];
    }): Promise<DesktopBlobEntry> {
      const sha256 = crypto.createHash("sha256").update(params.buffer).digest("hex");
      return await withLock(async () => {
        await fs.mkdir(dir, { recursive: true, mode: 0o700 });
        const blobs = await pruneLocked(await readIndex());
        const at = now();
        let entry = blobs.find((b) => b.sha256 === sha256);
        const file = blobPath(sha256);
        const exists = await fs
          .stat(file)
          .then((st) => st.isFile() && st.size === params.buffer.byteLength)
          .catch(() => false);
        if (!exists) {
          const tmp = `${file}.${crypto.randomUUID()}.tmp`;
          await fs.writeFile(tmp, params.buffer, { mode: 0o600 });
          await fs.rename(tmp, file);
        }
        if (!entry) {
          entry = {
            sha256,
            mime: params.mime,
            name: params.name,
            size: params.buffer.byteLength,
            createdAtMs: at,
            expiresAtMs: at + DESKTOP_BLOB_TTL_MS,
            devices: [],
          };
          blobs.push(entry);
        }
        entry.mime = params.mime;
        entry.name = params.name;
        entry.expiresAtMs = at + DESKTOP_BLOB_TTL_MS;
        entry.devices = Array.from(new Set([...entry.devices, ...params.deviceIds]));
        await writeIndex(blobs);
        return { ...entry, devices: [...entry.devices] };
      });
    },

    /**
     * The blob `sha256` if it was announced to `deviceId` and has not expired; else null
     * (unknown, expired and "not yours" look the same).
     */
    async lookup(
      sha256: string,
      deviceId: string,
    ): Promise<{ entry: DesktopBlobEntry; filePath: string } | null> {
      if (!isDesktopBlobId(sha256) || !deviceId) {
        return null;
      }
      const entry = (await readIndex()).find((b) => b.sha256 === sha256);
      if (!entry || entry.expiresAtMs <= now() || !entry.devices.includes(deviceId)) {
        return null;
      }
      return { entry, filePath: blobPath(sha256) };
    },

    /** Open a read stream for a looked-up blob (no symlinks: the store writes plain files). */
    async open(filePath: string) {
      const st = await fs.lstat(filePath);
      if (!st.isFile()) {
        throw new Error("blob is not a regular file");
      }
      return { size: st.size, stream: createReadStream(filePath) };
    },

    /** Revoke: a removed device keeps no grants. */
    async forgetDevice(deviceId: string): Promise<void> {
      await withLock(async () => {
        const blobs = await readIndex();
        let changed = false;
        for (const blob of blobs) {
          if (blob.devices.includes(deviceId)) {
            blob.devices = blob.devices.filter((d) => d !== deviceId);
            changed = true;
          }
        }
        if (changed) {
          await writeIndex(blobs);
        }
      });
    },

    /** Remove expired blobs, and files the index does not know (crash leftovers). */
    async sweep(): Promise<number> {
      return await withLock(async () => {
        const before = await readIndex();
        const live = await pruneLocked(before);
        if (live.length !== before.length) {
          await writeIndex(live);
        }
        const known = new Set(live.map((b) => b.sha256));
        const names = await fs.readdir(dir).catch(() => [] as string[]);
        for (const name of names) {
          if (name === "index.json" || known.has(name)) {
            continue;
          }
          await fs.rm(path.join(dir, name), { force: true }).catch(() => {});
        }
        return before.length - live.length;
      });
    },

    /** Test/inspection. */
    async list(): Promise<DesktopBlobEntry[]> {
      return await readIndex();
    },
  };
}
