import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it, expect } from "vitest";
import { visibleSignalTurns } from "./voice-context.js";
it("isolates monitor accounts, exact group targets and session resets without reading private JSONL", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "visible-"));
  try {
    const store = path.join(root, "sessions.json"),
      key = "agent:test:signal:group:ab";
    const write = (sessionId: string) =>
      fs.writeFileSync(
        store,
        JSON.stringify({ [key]: { sessionId, updatedAt: 100, summary: "hidden" } }),
      );
    write("first");
    const a = visibleSignalTurns(),
      b = visibleSignalTurns();
    a.append(store, key, "group:Ab", "peer", "visible");
    a.append(store, key, "group:ab", "assistant", "other");
    expect(a.read(key, "group:Ab")).toEqual([JSON.stringify({ speaker: "peer", text: "visible" })]);
    expect(b.read(key, "group:Ab")).toEqual([]);
    expect(a.read(key, "signal:Ab")).toEqual([]);
    write("new-session");
    expect(a.read(key, "group:Ab")).toEqual([]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
