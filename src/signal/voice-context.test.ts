import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it, expect } from "vitest";
import { readChatContext } from "./voice-context.js";
it("reads only the current routed conversation, last 64 turns without writes or private blocks", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "context-"));
  try {
    const store = path.join(root, "sessions.json");
    const dm = "agent:main:signal:direct:uuid:alice",
      group = "agent:main:signal:group:xyz";
    fs.writeFileSync(
      store,
      JSON.stringify({
        [dm]: { sessionId: "one", lastAccountId: "a" },
        [group]: { sessionId: "two" },
      }),
    );
    for (const id of ["one", "two"]) {
      const file = path.join(root, id + ".jsonl");
      const raw = [
        { type: "session", id },
        ...Array.from({ length: 66 }, (_, i) => ({
          type: "message",
          message: { role: "user", content: `${id} line ${i}` },
        })),
        {
          type: "message",
          message: {
            role: "assistant",
            content: [
              { type: "thinking", text: "hidden" },
              { type: "text", text: `${id} reply` },
            ],
          },
        },
        {
          type: "message",
          message: { role: "user", provenance: { kind: "internal_system" }, content: "hidden" },
        },
        { type: "message", message: { role: "toolResult", content: "hidden" } },
      ]
        .map((row) => JSON.stringify(row))
        .join("\n");
      fs.writeFileSync(file, raw);
      for (let i = 0; i < 2; i++) {
        const history = readChatContext(store, id === "one" ? dm : group, "a");
        expect(history).toHaveLength(64);
        expect(history[0]).toContain(`${id} line 3`);
        expect(history.at(-1)).toContain(`${id} reply`);
        expect(history.join()).not.toContain("hidden");
      }
      expect(fs.readFileSync(file, "utf8")).toBe(raw);
    }
    expect(readChatContext(store, dm, "b")).toEqual([]);
    expect(fs.readdirSync(root)).toHaveLength(3);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
