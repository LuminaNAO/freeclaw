import fs from "node:fs";
import path from "node:path";
import { stripThinkingTagsFromText } from "../agents/pi-embedded-utils.js";
import {
  loadSessionStore,
  resolveSessionStoreEntry,
  resolveSessionFilePath,
} from "../config/sessions.js";
import { stripEnvelopeFromMessages } from "../gateway/chat-sanitize.js";
import { readSessionMessages } from "../gateway/session-utils.fs.js";
import { redactSensitiveText } from "../logging/redact.js";
import { extractTextFromChatContent } from "../shared/chat-content.js";

// Use the same conversation as chat.history, never the store summary or tool traces.
export function readChatContext(
  storePath: string,
  sessionKey: string,
  accountId: string,
): string[] {
  const entry = resolveSessionStoreEntry({
    store: loadSessionStore(storePath, { skipCache: true }),
    sessionKey,
  }).existing;
  if (!entry?.sessionId || (entry.lastAccountId && entry.lastAccountId !== accountId)) {
    return [];
  }
  // Don't let a missing current file fall through to an unrelated legacy store.
  const sessionsDir = path.dirname(path.resolve(storePath));
  const file = resolveSessionFilePath(entry.sessionId, entry, { sessionsDir });
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (path.dirname(file) !== sessionsDir || !stat?.isFile() || stat.nlink !== 1) {
    return [];
  }
  const messages = readSessionMessages(entry.sessionId, storePath, file);
  return stripEnvelopeFromMessages(messages)
    .flatMap((raw) => {
      const msg = raw as {
        role?: string;
        content?: unknown;
        provenance?: { kind?: string };
        senderLabel?: string;
      };
      if (
        (msg?.role !== "user" && msg?.role !== "assistant") ||
        (msg.provenance?.kind && msg.provenance.kind !== "external_user")
      ) {
        return [];
      }
      const text = extractTextFromChatContent(msg.content, {
        sanitizeText: msg.role === "assistant" ? stripThinkingTagsFromText : undefined,
      });
      return text
        ? [
            JSON.stringify({
              role: msg.role,
              sender:
                typeof msg.senderLabel === "string"
                  ? redactSensitiveText(msg.senderLabel)
                  : undefined,
              text: redactSensitiveText(text),
            }),
          ]
        : [];
    })
    .slice(-64);
}
