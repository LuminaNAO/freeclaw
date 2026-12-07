import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveRelativeToWorkspace } from "./workspace-dir.js";

// docs/design/gateway-plain-errors-and-stale-cwd.md §2: relative tool paths resolve against the
// run's own workspace, never against the process working directory.
describe("resolveRelativeToWorkspace", () => {
  const ws = path.resolve("/srv/agents/a");

  it("resolves relative paths against the workspace", () => {
    expect(resolveRelativeToWorkspace("img/cat.png", ws)).toBe(path.join(ws, "img/cat.png"));
    expect(resolveRelativeToWorkspace("./cat.png", ws)).toBe(path.join(ws, "cat.png"));
  });

  it("leaves absolute paths, ~, URLs and data: unchanged", () => {
    for (const raw of [
      "/abs/cat.png",
      "~/cat.png",
      "https://x.test/a.png",
      "file:///a.png",
      "data:image/png;base64,AA",
    ]) {
      expect(resolveRelativeToWorkspace(raw, ws)).toBe(raw);
    }
  });

  it("is a no-op without a workspace", () => {
    expect(resolveRelativeToWorkspace("cat.png", undefined)).toBe("cat.png");
  });
});
