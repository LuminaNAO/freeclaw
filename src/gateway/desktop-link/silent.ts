import { stripHeartbeatToken } from "../../auto-reply/heartbeat.js";
import {
  HEARTBEAT_TOKEN,
  isSilentReplyPrefixText,
  isSilentReplyText,
  SILENT_CONTROL_TOKENS,
  stripSilentTokenEdges,
} from "../../auto-reply/tokens.js";

/**
 * docs/design/desktop-link.md §14: silent control tokens never reach FreeClaw Desktop. Built only
 * from the helpers the Signal path already uses (src/auto-reply/tokens.ts, the outbound
 * heartbeat strip); no matcher of its own.
 *
 * - `silent`: the whole text is a control token (the `isSilentReplyText` rule, for every token),
 *   or nothing is left once edge tokens are stripped. The desktop shows nothing.
 * - `pending` (streaming only): the text so far is the start of a control token ("NO",
 *   "NO_RE"); it is held back until the stream shows what it is.
 * - `text`: what the desktop may show, with tokens at either edge stripped as for Signal.
 */
export type DesktopReplyText =
  | { kind: "text"; text: string }
  | { kind: "silent" }
  | { kind: "pending" };

export function desktopReplyText(raw: string, opts?: { streaming?: boolean }): DesktopReplyText {
  if (SILENT_CONTROL_TOKENS.some((token) => isSilentReplyText(raw, token))) {
    return { kind: "silent" };
  }
  if (
    opts?.streaming &&
    SILENT_CONTROL_TOKENS.some((token) => isSilentReplyPrefixText(raw, token))
  ) {
    return { kind: "pending" };
  }
  let text = raw;
  for (const token of SILENT_CONTROL_TOKENS) {
    if (!text.includes(token)) {
      continue;
    }
    if (token === HEARTBEAT_TOKEN) {
      // The outbound rule for HEARTBEAT_OK (normalizeReplyPayload, message mode).
      const stripped = stripHeartbeatToken(text, { mode: "message" });
      if (stripped.shouldSkip) {
        return { kind: "silent" };
      }
      text = stripped.text;
    } else {
      text = stripSilentTokenEdges(text, token);
    }
  }
  if (!text.trim() && raw.trim()) {
    return { kind: "silent" };
  }
  return { kind: "text", text };
}

/** §14: the desktop-visible text, or null when the desktop must show nothing. */
export function desktopVisibleText(raw: string): string | null {
  const result = desktopReplyText(raw);
  return result.kind === "text" ? result.text : null;
}
