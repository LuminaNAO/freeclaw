import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// signal-call-notes §6.1: the call notes core never imports a channel.
describe("call notes core boundary", () => {
  it("has no Signal (or other channel) imports", () => {
    const dir = path.dirname(new URL(import.meta.url).pathname);
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const source = fs.readFileSync(path.join(dir, file), "utf8");
      const imports = [...source.matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1] ?? "");
      for (const spec of imports) {
        expect(spec, `${file} imports ${spec}`).not.toMatch(
          /signal|telegram|discord|whatsapp|slack|imessage|\.\.\/(channels|plugins)\//i,
        );
      }
    }
  });
});
