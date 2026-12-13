import { containsSilentToken, SILENT_REPLY_TOKEN } from "../../auto-reply/tokens.js";

/**
 * True when a cron reply is silent: the bare token (any case), or the token as a
 * standalone word anywhere in the text. A status line written next to NO_REPLY
 * is silent as a whole, the same rule the outbound delivery layer applies.
 */
export function isSilentCronReply(value: string | undefined): boolean {
  const trimmed = value?.trim();
  if (!trimmed) {
    return false;
  }
  return trimmed.toUpperCase() === SILENT_REPLY_TOKEN.toUpperCase() || containsSilentToken(trimmed);
}
