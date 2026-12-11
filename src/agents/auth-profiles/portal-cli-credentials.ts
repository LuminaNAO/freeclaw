import path from "node:path";
import { loadJsonFile } from "../../infra/json-file.js";
import { resolveUserPath } from "../../utils.js";

// OAuth credentials written by the Qwen Code and MiniMax portal CLIs, synced into auth profiles.

const QWEN_CLI_CREDENTIALS_RELATIVE_PATH = ".qwen/oauth_creds.json";
const MINIMAX_CLI_CREDENTIALS_RELATIVE_PATH = ".minimax/oauth_creds.json";

type PortalCliCredential<TProvider extends string> = {
  type: "oauth";
  provider: TProvider;
  access: string;
  refresh: string;
  expires: number;
};

export type QwenCliCredential = PortalCliCredential<"qwen-portal">;
export type MiniMaxCliCredential = PortalCliCredential<"minimax-portal">;

type CachedValue<T> = {
  value: T | null;
  readAt: number;
  cacheKey: string;
};

let qwenCliCache: CachedValue<QwenCliCredential> | null = null;
let minimaxCliCache: CachedValue<MiniMaxCliCredential> | null = null;

export function resetPortalCliCredentialCachesForTest(): void {
  qwenCliCache = null;
  minimaxCliCache = null;
}

function resolveHomeRelativePath(relativePath: string, homeDir?: string): string {
  const baseDir = homeDir ?? resolveUserPath("~");
  return path.join(baseDir, relativePath);
}

function readPortalCliOauthCredentials<TProvider extends string>(
  credPath: string,
  provider: TProvider,
): PortalCliCredential<TProvider> | null {
  const raw = loadJsonFile(credPath);
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const data = raw as Record<string, unknown>;
  const accessToken = data.access_token;
  const refreshToken = data.refresh_token;
  const expiresAt = data.expiry_date;

  if (typeof accessToken !== "string" || !accessToken) {
    return null;
  }
  if (typeof refreshToken !== "string" || !refreshToken) {
    return null;
  }
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) {
    return null;
  }

  return {
    type: "oauth",
    provider,
    access: accessToken,
    refresh: refreshToken,
    expires: expiresAt,
  };
}

function readCached<T>(params: {
  cache: CachedValue<T> | null;
  setCache: (next: CachedValue<T>) => void;
  ttlMs: number;
  cacheKey: string;
  read: () => T | null;
}): T | null {
  const now = Date.now();
  if (
    params.ttlMs > 0 &&
    params.cache &&
    params.cache.cacheKey === params.cacheKey &&
    now - params.cache.readAt < params.ttlMs
  ) {
    return params.cache.value;
  }
  const value = params.read();
  if (params.ttlMs > 0) {
    params.setCache({ value, readAt: now, cacheKey: params.cacheKey });
  }
  return value;
}

export function readQwenCliCredentialsCached(options?: {
  ttlMs?: number;
  homeDir?: string;
}): QwenCliCredential | null {
  const credPath = resolveHomeRelativePath(QWEN_CLI_CREDENTIALS_RELATIVE_PATH, options?.homeDir);
  return readCached({
    cache: qwenCliCache,
    setCache: (next) => {
      qwenCliCache = next;
    },
    ttlMs: options?.ttlMs ?? 0,
    cacheKey: credPath,
    read: () => readPortalCliOauthCredentials(credPath, "qwen-portal"),
  });
}

export function readMiniMaxCliCredentialsCached(options?: {
  ttlMs?: number;
  homeDir?: string;
}): MiniMaxCliCredential | null {
  const credPath = resolveHomeRelativePath(MINIMAX_CLI_CREDENTIALS_RELATIVE_PATH, options?.homeDir);
  return readCached({
    cache: minimaxCliCache,
    setCache: (next) => {
      minimaxCliCache = next;
    },
    ttlMs: options?.ttlMs ?? 0,
    cacheKey: credPath,
    read: () => readPortalCliOauthCredentials(credPath, "minimax-portal"),
  });
}
