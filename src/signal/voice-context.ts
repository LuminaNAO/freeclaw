import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { normalizeSignalMessagingTarget } from "../channels/plugins/normalize/signal.js";
import {
  loadSessionStore,
  resolveSessionStoreEntry,
  updateSessionStore,
} from "../config/sessions.js";

// A JSONL is not a delivery record. Persist only observed channel traffic next
// to the private store. Hash the full scope, not just the folded routing key.
export function visibleSignalTurns(accountId: string, account?: string, uuid?: string) {
  function current(storePath: string, key: string) {
    const entry = resolveSessionStoreEntry({
      store: loadSessionStore(storePath, { skipCache: true }),
      sessionKey: key,
    }).existing;
    if (!entry?.sessionId) {
      return undefined;
    }
    const epoch = entry.signalVisibleEpoch;
    return {
      sessionId: entry.sessionId,
      id: epoch?.sessionId === entry.sessionId ? epoch.id : entry.sessionId,
    };
  }
  function file(storePath: string, key: string, target: string) {
    const chat = normalizeSignalMessagingTarget(target);
    if (!chat || !accountId || !key) {
      throw new Error("unknown scope");
    }
    const digest = createHash("sha256")
      .update(JSON.stringify([accountId, account, uuid, key, chat]))
      .digest("hex");
    return `${storePath}.signal-visible-${digest}`;
  }
  function load(path: string, id: string): string[] {
    try {
      const stat = fs.lstatSync(path);
      if (!stat.isFile() || stat.size > 300000 || stat.mode & 0o077) {
        return [];
      }
      const entry = JSON.parse(fs.readFileSync(path, "utf8"));
      if (
        entry.id === id &&
        Array.isArray(entry.lines) &&
        entry.lines.length <= 64 &&
        entry.lines.every((line: unknown) => typeof line === "string") &&
        entry.lines.join("").length <= 32000
      ) {
        return entry.lines;
      }
    } catch {
      /* No proven traffic. Never fall back to the agent transcript. */
    }
    return [];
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
    const { id } = session;
    const path = file(storePath, key, target);
    const lines = load(path, id);
    if (receipt && lines.some((line) => line.startsWith(`{"receipt":${receipt},`))) {
      return session.sessionId;
    }
    const bounded =
      receipt && text.length > 12000
        ? `${text.slice(0, 6000)} … ${text.slice(-6000)}`
        : text.slice(0, receipt ? 12000 : 4000);
    lines.push(JSON.stringify({ receipt, speaker: speaker.slice(0, 256), text: bounded }));
    while (lines.length > 64 || lines.join("").length > 32000) {
      lines.shift();
    }
    const temp = `${path}.${randomUUID()}`;
    try {
      fs.writeFileSync(temp, JSON.stringify({ id, lines }), { mode: 0o600, flag: "wx" });
      fs.renameSync(temp, path);
    } finally {
      fs.rmSync(temp, { force: true });
    }
    return session.sessionId;
  }
  function read(key: string, target: string, storePath: string) {
    try {
      const session = current(storePath, key);
      return session ? load(file(storePath, key, target), session.id) : [];
    } catch {
      return [];
    }
  }
  // A passive call may be the first traffic ever in this chat. Establish the reset
  // boundary before sending, never lazily on receipt of a late RPC response.
  async function bindNotes(storePath: string, key: string, target: string) {
    file(storePath, key, target);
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
