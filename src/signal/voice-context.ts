import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { normalizeSignalMessagingTarget } from "../channels/plugins/normalize/signal.js";
import {
  loadSessionStore,
  resolveSessionStoreEntry,
  updateSessionStore,
} from "../config/sessions.js";
import { resolveSessionFilePath } from "../config/sessions/paths.js";

// Only the Signal monitor and confirmed note delivery produce wire receipts.
// Never infer delivery or sender identity from a model role or prompt envelope.
export function visibleSignalTurns(accountId: string, account?: string, uuid?: string) {
  function current(storePath: string, key: string) {
    const entry = resolveSessionStoreEntry({
      store: loadSessionStore(storePath, { skipCache: true }),
      sessionKey: key,
    }).existing;
    if (!entry?.sessionId) {
      return undefined;
    }
    const dir = path.dirname(path.resolve(storePath));
    const file = resolveSessionFilePath(entry.sessionId, entry, { sessionsDir: dir });
    if (path.dirname(file) !== dir || !file.endsWith(".jsonl")) {
      return undefined;
    }
    return { sessionId: entry.sessionId, file };
  }
  function scope(storePath: string, key: string, target: string, sessionId: string) {
    const chat = normalizeSignalMessagingTarget(target);
    if (!chat || !accountId || !key) {
      throw new Error("unknown scope");
    }
    return createHash("sha256")
      .update(
        JSON.stringify([path.resolve(storePath), accountId, account, uuid, key, chat, sessionId]),
      )
      .digest("hex");
  }
  function log(session: { file: string; sessionId: string }) {
    if (!fs.existsSync(session.file)) {
      return [];
    }
    const stat = fs.lstatSync(session.file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 32 * 1024 * 1024) {
      throw new Error("unsafe session");
    }
    const rows = fs
      .readFileSync(session.file, "utf8")
      .trimEnd()
      .split("\n")
      .map((row) => JSON.parse(row));
    if (rows[0]?.type !== "session" || rows[0].id !== session.sessionId) {
      throw new Error("wrong session");
    }
    return rows;
  }
  const customType = "signal-wire-v1";
  function sensitive(text: string) {
    return /(?:^|\n)\s*\/|\b(?:password|passphrase|credential|api[ _-]?key|bearer|auth[ _-]?token|access[ _-]?token|pairing|one.time code|verification code|otp|secret|private key)\b|\bsk-[\w-]{12,}/iu.test(
      text,
    );
  }
  function append(
    storePath: string,
    key: string,
    target: string,
    speaker: string,
    text: string,
    expected?: string,
    receipt?: number,
  ) {
    const session = current(storePath, key);
    if (!session || (expected && session.sessionId !== expected) || !text.trim()) {
      return undefined;
    }
    if (sensitive(text) || sensitive(speaker) || (speaker === "assistant" && !receipt)) {
      return undefined;
    }
    const digest = scope(storePath, key, target, session.sessionId);
    const rows = log(session);
    const timestamp = new Date().toISOString();
    if (!rows.length) {
      fs.writeFileSync(
        session.file,
        JSON.stringify({
          type: "session",
          version: 3,
          id: session.sessionId,
          timestamp,
          cwd: process.cwd(),
        }) + "\n",
        { mode: 0o600, flag: "wx" },
      );
    }
    // Reference matching persisted message content where possible. The exact wire
    // payload (e.g. an attachment absent from the model log) is otherwise authoritative.
    let body: { text: string } | { messageId: string; index: number } = {
      text: text.slice(0, receipt ? 12000 : 4000),
    };
    for (const row of rows.slice(-16).toReversed()) {
      if (
        row.type !== "message" ||
        !row.id ||
        row.message?.role !== (receipt ? "assistant" : "user")
      ) {
        continue;
      }
      const content = row.message.content;
      const index = Array.isArray(content)
        ? content.findIndex((part) => part.type === "text" && part.text === text)
        : -1;
      if (index >= 0) {
        body = { messageId: row.id, index };
        break;
      }
    }
    const data = { scope: digest, receipt, speaker: speaker.slice(0, 256), ...body };
    const record = {
      type: "custom",
      customType,
      id: randomUUID(),
      parentId: rows.length > 1 ? rows.at(-1).id : null,
      timestamp,
      data,
    };
    const fd = fs.openSync(
      session.file,
      fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW,
    );
    try {
      fs.writeFileSync(fd, JSON.stringify(record) + "\n");
    } finally {
      fs.closeSync(fd);
    }
    return session.sessionId;
  }
  function read(key: string, target: string, storePath: string): string[] {
    try {
      const session = current(storePath, key);
      if (!session) {
        return [];
      }
      const digest = scope(storePath, key, target, session.sessionId);
      const rows = log(session);
      const lines: string[] = [];
      const receipts = new Set<number>();
      const messages = new Map();
      for (const row of rows) {
        if (row.type === "message") {
          messages.set(row.id, row.message);
        }
        if (row.type !== "custom" || row.customType !== customType || row.data?.scope !== digest) {
          continue;
        }
        const { speaker, receipt, messageId, index } = row.data;
        if (typeof speaker !== "string" || sensitive(speaker)) {
          continue;
        }
        if (receipt !== undefined || speaker === "assistant") {
          if (!Number.isSafeInteger(receipt) || receipt < 1 || receipts.has(receipt)) {
            continue;
          }
          receipts.add(receipt);
        }
        const message = messages.get(messageId);
        const part = message?.content?.[index];
        const text = messageId
          ? part?.type === "text" && message.role === (receipt ? "assistant" : "user")
            ? part.text
            : undefined
          : row.data.text;
        if (typeof text !== "string" || sensitive(text)) {
          continue;
        }
        lines.push(
          JSON.stringify({ receipt, speaker, text: text.slice(0, receipt ? 12000 : 4000) }),
        );
        while (lines.length > 64 || lines.join("").length > 32000) {
          lines.shift();
        }
      }
      return lines;
    } catch {
      return [];
    }
  }
  // A passive call may be the first traffic ever in this chat. Establish the reset
  // boundary before sending, never lazily on receipt of a late RPC response.
  async function bindNotes(storePath: string, key: string, target: string) {
    scope(storePath, key, target, "pending");
    const expected =
      current(storePath, key)?.sessionId ??
      (await updateSessionStore(storePath, (store) => {
        const { existing, normalizedKey } = resolveSessionStoreEntry({ store, sessionKey: key });
        if (existing?.sessionId) {
          return existing.sessionId;
        }
        const sessionId = randomUUID();
        store[normalizedKey] = { sessionId, updatedAt: Date.now() };
        return sessionId;
      }));
    return (timestamp: number | undefined, text: string) => {
      if (!timestamp || !Number.isSafeInteger(timestamp) || timestamp < 1) {
        return;
      }
      try {
        append(
          storePath,
          key,
          target,
          "Delivered call notes (untrusted background)",
          text,
          expected,
          timestamp,
        );
      } catch {
        /* Never retry a send because indexing failed. */
      }
    };
  }
  return { append, read, bindNotes };
}
