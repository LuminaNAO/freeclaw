import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { validateSessionId } from "../config/sessions/paths.js";
import { upgradeScope, wireReference } from "./wire-reference.js";

function privateFile(file: string, max: number) {
  const stat = fs.lstatSync(file);
  if (
    !stat.isFile() ||
    stat.nlink !== 1 ||
    stat.size > max ||
    stat.uid !== process.getuid?.() ||
    stat.mode & 0o022
  ) {
    return undefined;
  }
  return stat;
}

// Startup only, before retiring a committed legacy observation file. No payload
// is imported. A matching session message gets a range receipt, nothing else.
export function attestExistingMessages(store: string, file: string, digest: string) {
  const stat = privateFile(file, 300000);
  if (!stat || stat.mode & 0o077 || !privateFile(store, 32 * 1024 * 1024)) {
    return;
  }
  const legacy = JSON.parse(fs.readFileSync(file, "utf8"));
  if (
    typeof legacy?.id !== "string" ||
    !Array.isArray(legacy.lines) ||
    legacy.lines.length > 64 ||
    legacy.lines.join("").length > 32000
  ) {
    return;
  }
  const sessions: Record<string, { sessionId: string; sessionFile?: string }> = JSON.parse(
    fs.readFileSync(store, "utf8"),
  );
  const matches = Object.entries(sessions).filter(([, entry]) => entry?.sessionId === legacy.id);
  if (matches.length !== 1) {
    return;
  }
  const [[key, entry]] = matches;
  if (!/^agent:[^:]+:signal:(direct|group):/u.test(key)) {
    return;
  }
  const dir = path.dirname(path.resolve(store));
  const name = entry.sessionFile || `${validateSessionId(entry.sessionId)}.jsonl`;
  const log = path.resolve(dir, name);
  if (name !== log && name !== path.basename(log)) {
    return;
  }
  if (path.dirname(log) !== dir || !log.endsWith(".jsonl") || !privateFile(log, 32 * 1024 * 1024)) {
    return;
  }
  const raw = fs.readFileSync(log, "utf8");
  const rows = raw
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  if (rows[0]?.type !== "session" || rows[0].id !== entry.sessionId || !rows.at(-1)?.id) {
    return;
  }
  const scope = upgradeScope(path.resolve(store), key, entry.sessionId, digest);
  if (rows.some((row) => row.customType === "signal-wire-v1" && row.data?.scope === scope)) {
    return;
  }
  const records = [];
  let parentId = rows.at(-1).id;
  let cursor = 0;
  for (const line of legacy.lines) {
    if (typeof line !== "string") {
      return;
    }
    const { speaker, text, receipt } = JSON.parse(line);
    if (typeof text !== "string" || !text.trim() || typeof speaker !== "string") {
      continue;
    }
    const outbound = Number.isSafeInteger(receipt) && receipt > 0;
    // Old plain assistant lines also came from versions without a timestamp check.
    if (
      outbound
        ? speaker !== "Delivered call notes (untrusted background)" && speaker !== "assistant"
        : receipt !== undefined || !/^(?:uuid:[a-f0-9-]{36}|\+\d{7,15})$/iu.test(speaker)
    ) {
      continue;
    }
    for (let i = cursor; i < rows.length; i++) {
      const row = rows[i];
      if (row.type !== "message" || typeof row.id !== "string") {
        continue;
      }
      const reference = wireReference(row.message, text, outbound);
      if (!reference) {
        continue;
      }
      const id = randomUUID();
      records.push(
        JSON.stringify({
          type: "custom",
          customType: "signal-wire-v1",
          id,
          parentId,
          timestamp: new Date().toISOString(),
          data: { scope, speaker, receipt, messageId: row.id, ...reference },
        }),
      );
      parentId = id;
      cursor = i + 1;
      break;
    }
  }
  if (records.length) {
    const fd = fs.openSync(
      log,
      fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW,
    );
    try {
      fs.writeFileSync(fd, (raw.endsWith("\n") ? "" : "\n") + records.join("\n") + "\n");
    } finally {
      fs.closeSync(fd);
    }
  }
}
