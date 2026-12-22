import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { derivePromptTokens, normalizeUsage } from "../../agents/usage.js";
import { resolveSessionFilePath } from "../../config/sessions/paths.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { sessionIndexWrites } from "../../sessions/status-events.js";
import { parseDesktopSessionTarget } from "./scope.js";

// Keep only the handful of scalar fields needed by status, never the full store or its entries.
function project(e: SessionEntry): SessionEntry {
  const {
    sessionId,
    sessionFile,
    updatedAt,
    channel,
    model,
    modelProvider,
    providerOverride,
    modelOverride,
    groupId,
    groupChannel,
    subject,
    thinkingLevel,
    totalTokens,
    totalTokensFresh,
    contextLimit,
    compactionCount,
  } = e;
  return {
    channel: channel ?? e.origin?.provider ?? e.lastChannel,
    sessionId,
    sessionFile,
    updatedAt,
    model,
    modelProvider,
    providerOverride,
    modelOverride,
    groupId,
    groupChannel,
    subject,
    thinkingLevel,
    totalTokens,
    totalTokensFresh,
    contextLimit,
    compactionCount,
  };
}
function stamp(file: string) {
  const st = fs.statSync(file, { throwIfNoEntry: false });
  return st ? `${st.ino}:${st.size}:${st.mtimeMs}` : "missing";
}

/** Only inspect the bounded tail of this transcript. New transcript observations can precede
 * index persistence; never let an older transcript override a more recent model/context edit. */
function transcriptFields(file: string, entry: SessionEntry): Partial<SessionEntry> {
  const fd = fs.openSync(
    file,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.mtimeMs < entry.updatedAt) {
      return {};
    }
    const length = Math.min(stat.size, 128 * 1024);
    const data = Buffer.alloc(length);
    const read = fs.readSync(fd, data, 0, length, stat.size - length);
    const lines = data.toString("utf8", 0, read).split("\n");
    if (length < stat.size) {
      lines.shift();
    }
    const fields: Partial<SessionEntry> = {};
    for (const line of lines) {
      if (!line) {
        continue;
      }
      try {
        const row = JSON.parse(line);
        const ts = typeof row.timestamp === "number" ? row.timestamp : Date.parse(row.timestamp);
        if (Number.isFinite(ts) && ts < entry.updatedAt) {
          continue;
        }
        if (
          row.type === "model_change" &&
          typeof row.modelId === "string" &&
          typeof row.provider === "string"
        ) {
          fields.model = row.modelId;
          fields.modelProvider = row.provider;
        } else if (row.type === "thinking_level_change" && typeof row.thinkingLevel === "string") {
          fields.thinkingLevel = row.thinkingLevel;
        } else if (row.message?.role === "assistant") {
          const used = derivePromptTokens(normalizeUsage(row.message.usage));
          if (used !== undefined) {
            fields.totalTokens = used;
            fields.totalTokensFresh = true;
          }
        }
      } catch {
        /* partial or unrelated record */
      }
    }
    return fields;
  } finally {
    fs.closeSync(fd);
  }
}

/** One event-driven watcher for all configured store directories, independent of device count.
 * A legacy monolithic index needs one bootstrap read and one read per foreign index replacement.
 * Neither per-session reads nor transcript writes go through that path. */
export async function watchDesktopStatusStore(params: {
  paths: string[];
  /** Route canonical keys to their configured index, including shared store layouts. */
  pathForAgent?: (id: string) => string;
  changed: (key: string) => void;
  debounceMs?: number;
  warn?: (message: string) => void;
}) {
  const stores = new Map(
    params.paths.map((file) => [path.resolve(file), new Map<string, SessionEntry>()]),
  );
  const entries = new Map<string, { entry: SessionEntry; file?: string; store: string }>();
  const byFile = new Map<string, Set<string>>();
  const stamps = new Map<string, string>();
  const dirty = new Set<string>();
  let timer: NodeJS.Timeout | undefined;
  let fullIndexReads = 0;
  function apply(store: string, data: Record<string, SessionEntry>) {
    const previous = stores.get(store)!;
    const next = new Map<string, SessionEntry>();
    for (const [raw, entry] of Object.entries(data)) {
      const target = parseDesktopSessionTarget(raw);
      if (
        !entry ||
        !target ||
        (params.pathForAgent && path.resolve(params.pathForAgent(target.agentId)) !== store)
      ) {
        continue;
      }
      next.set(raw.toLowerCase(), project(entry));
    }
    stores.set(store, next);
    const changed: string[] = [];
    for (const key of new Set([...previous.keys(), ...next.keys()])) {
      const entry = next.get(key);
      if (isDeepStrictEqual(previous.get(key), entry)) {
        continue;
      }
      const old = entries.get(key);
      if (old?.file) {
        const keys = byFile.get(old.file);
        keys?.delete(key);
        if (!keys?.size) {
          byFile.delete(old.file);
          stamps.delete(old.file);
        }
      }
      if (entry) {
        let file: string | undefined;
        try {
          file = resolveSessionFilePath(entry.sessionId, entry, {
            sessionsDir: path.dirname(store),
          });
        } catch {
          /* malformed id */
        }
        entries.set(key, { entry, file, store });
        if (file) {
          const keys = byFile.get(file) ?? new Set<string>();
          keys.add(key);
          byFile.set(file, keys);
        }
      } else {
        entries.delete(key);
      }
      changed.push(key);
    }
    for (const key of changed) {
      params.changed(key);
    }
  }
  function refresh(file: string) {
    const current = stamp(file);
    if (stamps.get(file) === current) {
      return;
    }
    if (stores.has(file)) {
      let data = {};
      if (current !== "missing") {
        fullIndexReads++;
        data = JSON.parse(fs.readFileSync(file, "utf8"));
      }
      apply(file, data);
    } else {
      for (const key of byFile.get(file) ?? []) {
        params.changed(key);
      }
    }
    stamps.set(file, current);
  }
  function safeRefresh(file: string) {
    try {
      refresh(file);
    } catch {
      params.warn?.("desktop link: unreadable session update");
    }
  }
  function queue(file: string) {
    if (!stores.has(file) && !byFile.has(file)) {
      return;
    }
    dirty.add(file);
    // Fixed window from the first event; a busy writer cannot postpone delivery forever.
    timer ??= setTimeout(() => {
      timer = undefined;
      for (const item of dirty) {
        safeRefresh(item);
      }
      dirty.clear();
    }, params.debounceMs ?? 1000);
    timer.unref();
  }
  const dirs = [...new Set([...stores.keys()].map((file) => path.dirname(file)))];
  for (const dir of dirs) {
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  }
  // Watch directories, not files: atomic rename replaces the inode. One subscription per
  // distinct store directory, shared by every device and every transcript in that store.
  const watchers: fs.FSWatcher[] = [];
  try {
    for (const dir of dirs) {
      const watcher = fs.watch(dir, { persistent: false }, (_event, name) => {
        if (name) {
          queue(path.join(dir, name));
          return;
        }
        // Some platforms omit the filename. Stat candidates and only read changed files.
        for (const file of [...stores.keys(), ...byFile.keys()]) {
          if (path.dirname(file) === dir) {
            queue(file);
          }
        }
      });
      watcher.on("error", () => params.warn?.("desktop link: session watcher error"));
      watchers.push(watcher);
    }
  } catch (err) {
    for (const watcher of watchers) {
      watcher.close();
    }
    throw err;
  }
  for (const file of stores.keys()) {
    safeRefresh(file);
  }
  const off = sessionIndexWrites.listen(({ storePath, store }) => {
    const file = path.resolve(storePath);
    if (stores.has(file)) {
      apply(file, store);
      stamps.set(file, stamp(file));
    }
  });
  return {
    exists: (key: string) => entries.has(key.toLowerCase()),
    read(key: string) {
      const item = entries.get(key.toLowerCase());
      if (!item?.file) {
        return item?.entry;
      }
      try {
        return { ...item.entry, ...transcriptFields(item.file, item.entry) };
      } catch {
        return item.entry;
      }
    },
    fullIndexReads: () => fullIndexReads,
    close() {
      off();
      clearTimeout(timer);
      for (const watcher of watchers) {
        watcher.close();
      }
    },
  };
}
