import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { resolveStateDir } from "../../config/paths.js";
import { createAsyncLock, readJsonFile, writeJsonAtomic } from "../../infra/json-files.js";

/**
 * docs/design/desktop-link.md §2: pairing tokens and paired devices.
 *
 * - A token is 32 random bytes (base64url), valid 10 minutes, single use, bound to the DM
 *   sender's Signal id. Only its SHA-256 is stored.
 * - A claim binds an ed25519 device key to the token's Signal id in
 *   `<state>/desktop/devices.json` (0600) and marks the token used.
 */

export const DESKTOP_PAIR_TOKEN_BYTES = 32;
export const DESKTOP_PAIR_TOKEN_TTL_MS = 10 * 60 * 1000;
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export type DesktopDevice = {
  deviceId: string;
  /** Raw ed25519 public key, base64url. */
  deviceKey: string;
  deviceName: string;
  /** Canonical Signal id of the owner: `uuid:<uuid>` (or E.164 for a phone-only sender). */
  signalId: string;
  pairedAtMs: number;
  signalDeviceId?: number;
};

type StoredToken = {
  /** sha256(token) hex. The token itself is never stored. */
  hash: string;
  signalId: string;
  createdAtMs: number;
  expiresAtMs: number;
  usedAtMs?: number;
};

type DevicesFile = { version: 1; devices: DesktopDevice[] };
type TokensFile = { version: 1; tokens: StoredToken[] };

export type DesktopClaimResult =
  | { ok: true; device: DesktopDevice }
  | { ok: false; reason: "invalid-token" | "used-token" | "expired-token" | "invalid-device-key" };

function base64UrlEncode(buf: Buffer): string {
  return buf.toString("base64").replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/g, "");
}

function base64UrlDecode(input: string): Buffer {
  const normalized = input.replaceAll("-", "+").replaceAll("_", "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  return Buffer.from(padded, "base64");
}

export function hashDesktopPairToken(token: string): string {
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * Normalize an ed25519 public key (raw 32 bytes as base64/base64url, or SPKI PEM) to raw
 * base64url. Returns null for anything that is not a valid ed25519 public key.
 */
export function normalizeDesktopDeviceKey(input: unknown): string | null {
  if (typeof input !== "string" || !input.trim() || input.length > 4096) {
    return null;
  }
  try {
    const trimmed = input.trim();
    const key = trimmed.includes("BEGIN")
      ? crypto.createPublicKey(trimmed)
      : (() => {
          const raw = base64UrlDecode(trimmed);
          if (raw.length !== 32) {
            throw new Error("bad length");
          }
          return crypto.createPublicKey({
            key: Buffer.concat([ED25519_SPKI_PREFIX, raw]),
            type: "spki",
            format: "der",
          });
        })();
    if (key.asymmetricKeyType !== "ed25519") {
      return null;
    }
    const spki = key.export({ type: "spki", format: "der" });
    return base64UrlEncode(spki.subarray(ED25519_SPKI_PREFIX.length));
  } catch {
    return null;
  }
}

export function desktopDeviceIdFromKey(deviceKey: string): string {
  return crypto.createHash("sha256").update(base64UrlDecode(deviceKey)).digest("hex");
}

/** Verify an ed25519 signature (base64url) over a UTF-8 payload with a raw base64url key. */
export function verifyDesktopSignature(
  deviceKey: string,
  payload: string,
  signature: unknown,
): boolean {
  if (typeof signature !== "string" || !signature || signature.length > 512) {
    return false;
  }
  try {
    const key = crypto.createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, base64UrlDecode(deviceKey)]),
      type: "spki",
      format: "der",
    });
    return crypto.verify(null, Buffer.from(payload, "utf8"), key, base64UrlDecode(signature));
  } catch {
    return false;
  }
}

export function resolveDesktopLinkDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveStateDir(env), "desktop");
}

export type DesktopLinkStore = ReturnType<typeof createDesktopLinkStore>;

export function createDesktopLinkStore(params?: {
  dir?: string;
  now?: () => number;
  randomBytes?: (size: number) => Buffer;
}) {
  const dir = params?.dir ?? resolveDesktopLinkDir();
  const now = params?.now ?? (() => Date.now());
  const randomBytes = params?.randomBytes ?? ((size: number) => crypto.randomBytes(size));
  const devicesPath = path.join(dir, "devices.json");
  const tokensPath = path.join(dir, "pair-tokens.json");
  const withLock = createAsyncLock();

  const readDevices = async (): Promise<DesktopDevice[]> => {
    const file = await readJsonFile<DevicesFile>(devicesPath);
    return Array.isArray(file?.devices) ? file.devices : [];
  };
  const writeDevices = async (devices: DesktopDevice[]) => {
    await writeJsonAtomic(devicesPath, { version: 1, devices } satisfies DevicesFile, {
      mode: 0o600,
      ensureDirMode: 0o700,
      trailingNewline: true,
    });
  };
  const readTokens = async (): Promise<StoredToken[]> => {
    const file = await readJsonFile<TokensFile>(tokensPath);
    return Array.isArray(file?.tokens) ? file.tokens : [];
  };
  const writeTokens = async (tokens: StoredToken[]) => {
    await writeJsonAtomic(tokensPath, { version: 1, tokens } satisfies TokensFile, {
      mode: 0o600,
      ensureDirMode: 0o700,
      trailingNewline: true,
    });
  };
  /** Expired tokens are dropped; a used token stays until it would have expired. */
  const pruneTokens = (tokens: StoredToken[], at: number) =>
    tokens.filter((token) => token.expiresAtMs > at);

  return {
    dir,
    devicesPath,
    tokensPath,

    /** §2: a fresh one-time token for `signalId`. Returns the token once; only its hash is kept. */
    async createPairToken(signalId: string): Promise<{ token: string; expiresAtMs: number }> {
      return await withLock(async () => {
        const at = now();
        const token = base64UrlEncode(randomBytes(DESKTOP_PAIR_TOKEN_BYTES));
        const expiresAtMs = at + DESKTOP_PAIR_TOKEN_TTL_MS;
        const tokens = pruneTokens(await readTokens(), at);
        tokens.push({ hash: hashDesktopPairToken(token), signalId, createdAtMs: at, expiresAtMs });
        await writeTokens(tokens);
        return { token, expiresAtMs };
      });
    },

    /**
     * §2.1: burn an unclaimed token (the pairing message could not be sent). Marked used, so a
     * token that may have left the box can never be claimed. False when it is unknown.
     */
    async burnPairToken(token: string): Promise<boolean> {
      return await withLock(async () => {
        const at = now();
        const hash = hashDesktopPairToken(token);
        const tokens = await readTokens();
        const entry = tokens.find((record) => record.hash === hash);
        if (!entry) {
          return false;
        }
        entry.usedAtMs ??= at;
        await writeTokens(pruneTokens(tokens, at));
        return true;
      });
    },

    /** §2 claim: check the token (hash, unused, not expired), bind the device key, mark used. */
    async claimPairToken(params: {
      token: unknown;
      deviceKey: unknown;
      deviceName?: unknown;
      signalDeviceId?: unknown;
    }): Promise<DesktopClaimResult> {
      return await withLock(async () => {
        const at = now();
        if (typeof params.token !== "string" || !params.token || params.token.length > 256) {
          return { ok: false, reason: "invalid-token" };
        }
        const deviceKey = normalizeDesktopDeviceKey(params.deviceKey);
        const hash = hashDesktopPairToken(params.token);
        const tokens = await readTokens();
        const entry = tokens.find((token) =>
          crypto.timingSafeEqual(Buffer.from(token.hash, "hex"), Buffer.from(hash, "hex")),
        );
        if (!entry) {
          return { ok: false, reason: "invalid-token" };
        }
        if (entry.usedAtMs !== undefined) {
          return { ok: false, reason: "used-token" };
        }
        if (entry.expiresAtMs <= at) {
          return { ok: false, reason: "expired-token" };
        }
        if (!deviceKey) {
          return { ok: false, reason: "invalid-device-key" };
        }
        const rawName = typeof params.deviceName === "string" ? params.deviceName.trim() : "";
        const deviceName = rawName.replace(/[\r\n\t]/g, " ").slice(0, 100) || "FreeClaw Desktop";
        const device: DesktopDevice = {
          deviceId: desktopDeviceIdFromKey(deviceKey),
          deviceKey,
          deviceName,
          signalId: entry.signalId,
          pairedAtMs: at,
          ...(typeof params.signalDeviceId === "number" &&
          Number.isSafeInteger(params.signalDeviceId) &&
          params.signalDeviceId > 0
            ? { signalDeviceId: params.signalDeviceId }
            : {}),
        };
        // Mark used first: a crash between the two writes leaves a burnt token, never a reusable one.
        entry.usedAtMs = at;
        await writeTokens(pruneTokens(tokens, at));
        const devices = (await readDevices()).filter((d) => d.deviceId !== device.deviceId);
        devices.push(device);
        await writeDevices(devices);
        return { ok: true, device };
      });
    },

    async listDevices(): Promise<DesktopDevice[]> {
      return await readDevices();
    },

    async getDevice(deviceId: string): Promise<DesktopDevice | undefined> {
      return (await readDevices()).find((d) => d.deviceId === deviceId);
    },

    async revokeDevice(deviceId: string): Promise<DesktopDevice | undefined> {
      return await withLock(async () => {
        const devices = await readDevices();
        const removed = devices.find((d) => d.deviceId === deviceId);
        if (!removed) {
          return undefined;
        }
        await writeDevices(devices.filter((d) => d.deviceId !== deviceId));
        return removed;
      });
    },

    /** Test/inspection helper: the stored token records (hashes only). */
    async readTokenRecords(): Promise<StoredToken[]> {
      return await readTokens();
    },

    async ensureDir(): Promise<void> {
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    },
  };
}
