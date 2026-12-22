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
import { upgradeScope, wireHash, wireReference } from "./wire-reference.js";

// Only the Signal monitor and confirmed note delivery produce wire receipts.
// Never infer delivery or sender identity from a model role or prompt envelope.
export function visibleSignalTurns(
  accountId: string,
  account?: string,
  uuid?: string,
  report?: (line: string) => void,
) {
  function skipped(reason: string) {
    report?.(`voice why=history-skipped fault=${reason}`);
  }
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
      skipped(!session ? "missing-session" : !text.trim() ? "empty" : "reset");
      return undefined;
    }
    if (sensitive(text) || sensitive(speaker) || (speaker === "assistant" && !receipt)) {
      skipped(speaker === "assistant" && !receipt ? "missing-delivery" : "sensitive");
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
      const reference = wireReference(row.message, text, Boolean(receipt));
      if (reference) {
        body = { messageId: row.id, ...reference };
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
  function read(key: string, target: string, storePath: string, partial?: () => void): string[] {
    try {
      const session = current(storePath, key);
      if (!session) {
        skipped("missing-session");
        return [];
      }
      const digest = scope(storePath, key, target, session.sessionId);
      const rows = log(session);
      const priorScope = upgradeScope(
        path.resolve(storePath),
        key,
        session.sessionId,
        wireHash(
          JSON.stringify([accountId, account, uuid, key, normalizeSignalMessagingTarget(target)]),
        ),
      );
      const reasons = new Set<string>();
      if (!rows.length) {
        reasons.add("missing-log");
      } else if (rows.length === 1) {
        reasons.add("empty-log");
      }
      const lines: string[] = [];
      const receipts = new Set<number>();
      const messages = new Map();
      const unverified = new Set<string>();
      // Cycles appended the scoped wire text before the runner persisted its
      // user envelope. Consume it once, on the next user row only. Never project
      // the envelope itself or use a later receipt to clear an older gap.
      let inbound: string | undefined;
      for (const row of rows) {
        if (row.type === "message") {
          messages.set(row.id, row.message);
          // The runner stores our own review prompts as user rows. Never
          // infer this from a prompt prefix that a sender could reproduce.
          if (row.message?.role === "user" && row.message.provenance?.kind !== "internal_system") {
            const content = row.message.content;
            const body = typeof content === "string" ? content : content?.at?.(-1)?.text;
            if (
              !inbound ||
              !(body === inbound || (typeof body === "string" && body.endsWith(`\n\n${inbound}`)))
            ) {
              unverified.add(row.id);
            }
            inbound = undefined;
          }
        }
        if (row.type !== "custom" || row.customType !== customType) {
          continue;
        }
        inbound = undefined;
        if (row.data?.scope !== digest && row.data?.scope !== priorScope) {
          reasons.add("scope-mismatch");
          continue;
        }
        const { speaker, receipt, messageId, index } = row.data;
        if (typeof speaker !== "string" || sensitive(speaker)) {
          reasons.add("invalid-speaker");
          continue;
        }
        if (receipt !== undefined || speaker === "assistant") {
          if (!Number.isSafeInteger(receipt) || receipt < 1 || receipts.has(receipt)) {
            reasons.add(receipts.has(receipt) ? "duplicate-delivery" : "invalid-delivery");
            continue;
          }
          receipts.add(receipt);
        }
        const message = messages.get(messageId);
        const content = message?.content;
        const part =
          typeof content === "string" && index === 0
            ? { type: "text", text: content }
            : content?.[index];
        let text = messageId
          ? part?.type === "text" && message.role === (receipt ? "assistant" : "user")
            ? part.text
            : undefined
          : row.data.text;
        if (messageId && row.data.hash !== undefined && typeof text === "string") {
          const { offset, length, hash } = row.data;
          text = text.slice(offset, offset + length);
          if (wireHash(text) !== hash) {
            reasons.add("reference-changed");
            continue;
          }
        }
        if (typeof text !== "string" || sensitive(text)) {
          reasons.add(typeof text !== "string" ? "invalid-reference" : "sensitive");
          continue;
        }
        if (messageId) {
          unverified.delete(messageId);
        } else if (!receipt) {
          inbound = text;
        }
        lines.push(
          JSON.stringify({ receipt, speaker, text: text.slice(0, receipt ? 12000 : 4000) }),
        );
        while (lines.length > 64 || lines.join("").length > 32000) {
          lines.shift();
        }
      }
      if (!lines.length && rows.length > 1 && !reasons.size) {
        reasons.add(messages.size ? "unverified-messages" : "no-wire-evidence");
      }
      if (lines.length && unverified.size) {
        reasons.add("unverified-messages");
        partial?.();
      }
      reasons.forEach(skipped);
      return lines;
    } catch (error) {
      skipped(
        error instanceof SyntaxError
          ? "malformed-log"
          : error instanceof Error && error.message === "unsafe session"
            ? "unsafe-log"
            : error instanceof Error && error.message === "wrong session"
              ? "session-mismatch"
              : "read-failed",
      );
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
        skipped("notes-write-failed");
      }
    };
  }
  return {
    append,
    read,
    bindNotes,
    sessionId: (store: string, key: string) => current(store, key)?.sessionId,
  };
}
