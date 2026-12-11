import { escapeRegExp } from "../utils.js";

export const HEARTBEAT_TOKEN = "HEARTBEAT_OK";
export const SILENT_REPLY_TOKEN = "NO_REPLY";
/** Agent-to-agent: "stay silent" for the announce step (sessions_send). */
export const ANNOUNCE_SKIP_TOKEN = "ANNOUNCE_SKIP";
/** Agent-to-agent: "stop the ping-pong" (sessions_send). */
export const REPLY_SKIP_TOKEN = "REPLY_SKIP";
/** Every control token a reply may consist of instead of text; none is ever shown to a person. */
export const SILENT_CONTROL_TOKENS = [
  SILENT_REPLY_TOKEN,
  ANNOUNCE_SKIP_TOKEN,
  REPLY_SKIP_TOKEN,
  HEARTBEAT_TOKEN,
] as const;

const silentExactRegexByToken = new Map<string, RegExp>();
const silentTrailingRegexByToken = new Map<string, RegExp>();

function getSilentExactRegex(token: string): RegExp {
  const cached = silentExactRegexByToken.get(token);
  if (cached) {
    return cached;
  }
  const escaped = escapeRegExp(token);
  const regex = new RegExp(`^\\s*${escaped}\\s*$`);
  silentExactRegexByToken.set(token, regex);
  return regex;
}

function getSilentTrailingRegex(token: string): RegExp {
  const cached = silentTrailingRegexByToken.get(token);
  if (cached) {
    return cached;
  }
  const escaped = escapeRegExp(token);
  const regex = new RegExp(`(?:^|\\s+|\\*+)${escaped}\\s*$`);
  silentTrailingRegexByToken.set(token, regex);
  return regex;
}

export function isSilentReplyText(
  text: string | undefined,
  token: string = SILENT_REPLY_TOKEN,
): boolean {
  if (!text) {
    return false;
  }
  // Match only the exact silent token with optional surrounding whitespace.
  // This prevents substantive replies ending with NO_REPLY from being suppressed (#19537).
  return getSilentExactRegex(token).test(text);
}

/**
 * Strip a trailing silent reply token from mixed-content text.
 * Returns the remaining text with the token removed (trimmed).
 * If the result is empty, the entire message should be treated as silent.
 */
export function stripSilentToken(text: string, token: string = SILENT_REPLY_TOKEN): string {
  return text.replace(getSilentTrailingRegex(token), "").trim();
}

/**
 * Strip a silent reply token from the start and/or end of mixed-content text.
 * Local models often bundle the token with a real reply ("NO_REPLY\nHi" or
 * "Hi NO_REPLY"); delivering the remaining text beats dropping the reply or
 * leaking the literal token. Returns "" when only the token was there.
 */
export function stripSilentTokenEdges(text: string, token: string = SILENT_REPLY_TOKEN): string {
  const escaped = escapeRegExp(token);
  // Leading token, optionally bold-wrapped, followed by whitespace/punctuation
  // or the end of text — never a word continuation ("NO_REPLYing").
  const leading = new RegExp(`^\\s*\\*{0,2}${escaped}\\*{0,2}(?:[\\s:.,;\\-—]+|$)`);
  return stripSilentToken(text.replace(leading, ""), token);
}

const silentAnywhereRegexByToken = new Map<string, RegExp>();

function getSilentAnywhereRegex(token: string): RegExp {
  const cached = silentAnywhereRegexByToken.get(token);
  if (cached) {
    return cached;
  }
  const escaped = escapeRegExp(token);
  // Standalone token: not glued to a word character on either side, so
  // "NO_REPLYing" / "MY_NO_REPLY" never match. Markdown bold ("**NO_REPLY**")
  // matches because "*" is not a word character.
  const regex = new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`);
  silentAnywhereRegexByToken.set(token, regex);
  return regex;
}

/**
 * True when the silent token appears as a standalone token anywhere in the
 * text (any line, any position). A reply that contains it is silent as a
 * whole: smaller models write a status line and then NO_REPLY, and the status
 * line must not reach the user.
 */
export function containsSilentToken(
  text: string | undefined,
  token: string = SILENT_REPLY_TOKEN,
): boolean {
  if (!text || !text.includes(token)) {
    return false;
  }
  return getSilentAnywhereRegex(token).test(text);
}

export function isSilentReplyPrefixText(
  text: string | undefined,
  token: string = SILENT_REPLY_TOKEN,
): boolean {
  if (!text) {
    return false;
  }
  const trimmed = text.trimStart();
  if (!trimmed) {
    return false;
  }
  // Guard against suppressing natural-language "No..." text while still
  // catching uppercase lead fragments like "NO" from streamed NO_REPLY.
  if (trimmed !== trimmed.toUpperCase()) {
    return false;
  }
  const normalized = trimmed.toUpperCase();
  if (!normalized) {
    return false;
  }
  if (normalized.length < 2) {
    return false;
  }
  if (/[^A-Z_]/.test(normalized)) {
    return false;
  }
  const tokenUpper = token.toUpperCase();
  if (!tokenUpper.startsWith(normalized)) {
    return false;
  }
  if (normalized.includes("_")) {
    return true;
  }
  // Keep underscore guard for generic tokens to avoid suppressing unrelated
  // uppercase words (e.g. HEART/HE with HEARTBEAT_OK). Only allow bare "NO"
  // because NO_REPLY streaming can transiently emit that fragment.
  return tokenUpper === SILENT_REPLY_TOKEN && normalized === "NO";
}
