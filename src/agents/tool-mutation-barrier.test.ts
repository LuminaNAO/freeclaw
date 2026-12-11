import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "./test-helpers/fast-coding-tools.js";
import type { OpenClawConfig } from "../config/config.js";
import { setActiveDesktopLinkServer } from "../gateway/desktop-link/runtime.js";
import type { PublishCanvasParams } from "../gateway/desktop-link/server.js";
import { createOpenClawCodingTools } from "./pi-tools.js";
import type { AnyAgentTool } from "./pi-tools.types.js";
import { applyToolMutationBarrier, createToolMutationBarrier } from "./tool-mutation-barrier.js";

/**
 * collaboration-mode §3: desktop_canvas returned "file not found" for a workspace file that existed.
 * The model wrote the file and showed it in the same assistant message; the agent loop executes the
 * tool calls of one message in parallel, so the canvas read ran before the write had landed.
 */

const A_DM = "agent:main:signal:direct:uuid:00000000-0000-4000-8000-00000000000a";

function cfg(workspaceOnly: boolean): OpenClawConfig {
  return {
    tools: { fs: { workspaceOnly } },
    gateway: {
      desktopLink: {
        enabled: true,
        bind: "127.0.0.1",
        port: 18790,
        tls: { certFile: "/nonexistent/cert.pem", keyFile: "/nonexistent/key.pem" },
      },
    },
  } as OpenClawConfig;
}

let workspace: string;
let published: PublishCanvasParams[];

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "tool-barrier-"));
  published = [];
  setActiveDesktopLinkServer({
    hub: { audienceDevices: () => ["device-1"] },
    audienceFor: async () => ["device-1"],
    publishCanvas: async (p: PublishCanvasParams) => {
      published.push(p);
      return { devices: 1 };
    },
  } as never);
});

afterEach(() => {
  setActiveDesktopLinkServer(null);
  fs.rmSync(workspace, { recursive: true, force: true });
});

function tool(tools: AnyAgentTool[], name: string) {
  const found = tools.find((t) => t.name === name);
  if (!found) {
    throw new Error(`missing tool ${name}`);
  }
  return found;
}

describe("desktop_canvas after a write in the same message (collaboration-mode §3)", () => {
  for (const workspaceOnly of [false, true]) {
    it(`shows the file written by a parallel write call (workspaceOnly=${workspaceOnly})`, async () => {
      const tools = createOpenClawCodingTools({
        workspaceDir: workspace,
        sessionKey: A_DM,
        senderIsOwner: true,
        config: cfg(workspaceOnly),
      });
      const rel = "demo/email-draft.md";
      // Same order and timing as the agent loop's parallel mode: both started, then awaited.
      const writeRun = tool(tools, "write").execute("w1", { path: rel, content: "# Draft\n\nHi" });
      const canvasRun = tool(tools, "desktop_canvas").execute("c1", { action: "show", path: rel });
      await writeRun;
      const result = (await canvasRun).details as Record<string, unknown>;
      expect(result.status).toBe("ok");
      expect(result.kind).toBe("markdown");
      expect(published).toHaveLength(1);
      const shown = published[0];
      expect(shown.op === "show" && shown.item.text).toBe("# Draft\n\nHi");
    });
  }

  it("an existing file still shows without any write", async () => {
    fs.mkdirSync(path.join(workspace, "demo"));
    fs.writeFileSync(path.join(workspace, "demo", "report.md"), "x");
    const tools = createOpenClawCodingTools({
      workspaceDir: workspace,
      sessionKey: A_DM,
      senderIsOwner: true,
      config: cfg(false),
    });
    const result = (
      await tool(tools, "desktop_canvas").execute("c1", { action: "show", path: "demo/report.md" })
    ).details as Record<string, unknown>;
    expect(result.status).toBe("ok");
  });
});

describe("tool mutation barrier", () => {
  function fakeTool(name: string, run: () => Promise<unknown>): AnyAgentTool {
    return {
      name,
      label: name,
      description: name,
      parameters: { type: "object", properties: {} } as never,
      execute: async () => {
        await run();
        return { content: [], details: { name } };
      },
    };
  }

  it("a reader waits only for mutations started before it", async () => {
    const order: string[] = [];
    let releaseWrite!: () => void;
    const tools = applyToolMutationBarrier([
      fakeTool("write", async () => {
        await new Promise<void>((r) => (releaseWrite = r));
        order.push("write");
      }),
      fakeTool("desktop_canvas", async () => {
        order.push("canvas");
      }),
      fakeTool("read", async () => {
        order.push("read");
      }),
    ]);
    const w = tools[0].execute("1", {});
    const c = tools[1].execute("2", {});
    await tools[2].execute("3", {});
    expect(order).toEqual(["read"]);
    releaseWrite();
    await Promise.all([w, c]);
    expect(order).toEqual(["read", "write", "canvas"]);
    // Nothing in flight: the reader runs at once.
    await tools[1].execute("4", {});
    expect(order.at(-1)).toBe("canvas");
  });

  it("a failed mutation does not block or fail the reader", async () => {
    const tools = applyToolMutationBarrier([
      fakeTool("edit", async () => {
        throw new Error("boom");
      }),
      fakeTool("desktop_canvas", async () => {}),
    ]);
    const e = tools[0].execute("1", {});
    const c = tools[1].execute("2", {});
    await expect(e).rejects.toThrow("boom");
    await expect(c).resolves.toBeTruthy();
  });

  it("the wait is capped", async () => {
    const barrier = createToolMutationBarrier();
    barrier.track(new Promise(() => {}));
    const started = Date.now();
    await barrier.settled(20);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
