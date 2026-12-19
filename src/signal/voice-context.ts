import { loadSessionStore, resolveSessionStoreEntry } from "../config/sessions.js";

// A session JSONL is not a record of what the chat saw: it can contain tool
// results, local prompts and unsent output. Index only actual channel traffic.
// One instance per account monitor; exact target also disambiguates case-sensitive group IDs.
export function visibleSignalTurns() {
  const chats = new Map<string, { storePath: string; id: string; lines: string[] }>();
  function current(storePath: string, sessionKey: string) {
    return resolveSessionStoreEntry({ store: loadSessionStore(storePath), sessionKey }).existing;
  }
  function append(storePath: string, key: string, target: string, speaker: string, text: string) {
    if (!text.trim()) {
      return;
    }
    const id = current(storePath, key)?.sessionId;
    if (!id) {
      return;
    }
    const scope = JSON.stringify([key, target]);
    const prior = chats.get(scope);
    const lines = prior?.id === id ? prior.lines : [];
    lines.push(JSON.stringify({ speaker, text: text.slice(0, 4000) }));
    while (lines.length > 64 || lines.join("").length > 32000) {
      lines.shift();
    }
    chats.delete(scope);
    chats.set(scope, { storePath, id, lines });
    if (chats.size > 128) {
      chats.delete(chats.keys().next().value!);
    }
  }
  function read(key: string, target: string) {
    const chat = chats.get(JSON.stringify([key, target]));
    return chat && current(chat.storePath, key)?.sessionId === chat.id ? chat.lines.slice() : [];
  }
  return { append, read };
}
