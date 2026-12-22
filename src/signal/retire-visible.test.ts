import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it, expect } from "vitest";
import { retireVisibleSidecars } from "./retire-visible.js";
import { visibleSignalTurns } from "./voice-context.js";
it("purges inactive and configured stores twice without following links, touching sessions or recreating sidecars", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "retire-"));
  try {
    const env = { OPENCLAW_STATE_DIR: root };
    const inactive = path.join(root, "agents", "retired", "sessions");
    const outside = path.join(root, "elsewhere");
    fs.mkdirSync(inactive, { recursive: true });
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(root, "agents", "link"));
    fs.mkdirSync(path.join(outside, "sessions"));
    const suffix = ".signal-visible-" + "a".repeat(64);
    const protectedFile = path.join(outside, "sessions", "sessions.json" + suffix);
    fs.writeFileSync(protectedFile, "keep");
    const store = path.join(root, "custom.json");
    const key = "agent:main:signal:group:abc";
    const raw = JSON.stringify({ [key]: { sessionId: "session", updatedAt: 1 } });
    fs.writeFileSync(store, raw);
    fs.writeFileSync(store + suffix, "remove");
    fs.writeFileSync(store + suffix + ".bak", "keep");
    fs.writeFileSync(path.join(inactive, "sessions.json" + suffix), "remove");
    fs.symlinkSync(
      protectedFile,
      path.join(inactive, "sessions.json.signal-visible-" + "b".repeat(64)),
    );
    for (let i = 0; i < 2; i++) {
      retireVisibleSidecars({ session: { store } }, env);
    }
    expect(fs.readFileSync(store, "utf8")).toBe(raw);
    expect(fs.readFileSync(protectedFile, "utf8")).toBe("keep");
    expect(fs.readdirSync(inactive)).toHaveLength(1);
    const scope = visibleSignalTurns("test");
    for (let i = 0; i < 66; i++) {
      scope.append(store, key, "group:Abc", "peer", `line ${i}`);
    }
    scope.append(store, key, "group:Abc", "peer", "/login 1234");
    scope.append(store, key, "group:Abc", "assistant", "unsent");
    const history = scope.read(key, "group:Abc", store);
    expect(history).toHaveLength(64);
    expect(history[0]).toContain("line 2");
    expect(history.at(-1)).toContain("line 65");
    expect(fs.readdirSync(root).filter((name) => name.includes("signal-visible"))).toEqual([
      "custom.json" + suffix + ".bak",
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
