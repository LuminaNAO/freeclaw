import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEventPayload } from "../infra/agent-events.js";
import {
  COLLABORATION_PAUSED_NOTICE,
  COLLABORATION_SETTLE_MS,
  createCollaborationManager,
  type CollaborationWake,
} from "./manager.js";
import type { CollaborationSnapshot } from "./sources.js";

/** docs/design/collaboration-mode.md §1: the model-free watcher. */

const SESSION = "agent:main:signal:direct:uuid:00000000-0000-4000-8000-00000000000a";

let workspace: string;
let wakes: CollaborationWake[];
let notices: Array<{ sessionKey: string; text: string }>;
let statusChanges: string[];
let emit: (evt: Partial<AgentEventPayload> & { runId: string; stream: string }) => void;
let desk: { text: string | null; screenHash: string; url: string; title: string };
let deskReads: number;
/** Resolves the current wake run when called. */
let finishWake: (() => void) | null;
let holdWakes: boolean;

function deskSnapshot(): CollaborationSnapshot {
  return {
    fingerprint: JSON.stringify(desk),
    text: desk.text,
    textHash: desk.text,
    screenHash: desk.screenHash,
    url: desk.url,
    title: desk.title,
  };
}

function makeManager() {
  return createCollaborationManager({
    runAgent: async (wake) => {
      wakes.push(wake);
      if (holdWakes) {
        await new Promise<void>((resolve) => (finishWake = resolve));
      }
    },
    notify: async (sessionKey, text) => {
      notices.push({ sessionKey, text });
    },
    snapshotDesk: async (params) => {
      deskReads++;
      if (params.screenshotPath) {
        fs.writeFileSync(params.screenshotPath, "png");
      }
      return deskSnapshot();
    },
    onStatusChange: (key) => statusChanges.push(key),
    subscribeAgentEvents: (listener) => {
      emit = (evt) =>
        listener({
          seq: 0,
          ts: Date.now(),
          data: {},
          sessionKey: SESSION,
          ...evt,
        } as AgentEventPayload);
      return () => {
        emit = () => {};
      };
    },
  });
}

let manager: ReturnType<typeof makeManager>;

async function tick(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
  await manager.idle(SESSION);
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  vi.useFakeTimers({ now: 1_800_000_000_000 });
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "collab-"));
  wakes = [];
  notices = [];
  statusChanges = [];
  emit = () => {};
  desk = { text: "A1: hello\nA2: ", screenHash: "s1", url: "https://sheet.test/1", title: "Sheet" };
  deskReads = 0;
  finishWake = null;
  holdWakes = false;
  manager = makeManager();
});

afterEach(() => {
  manager.stopAll();
  vi.useRealTimers();
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe("collaboration manager", () => {
  it("on / status / off; on again replaces the watch", async () => {
    expect(manager.status(SESSION)).toEqual({ on: false, source: null, since: null });
    const info = await manager.on({ sessionKey: SESSION, source: { kind: "desk", desk: "main" } });
    expect(info).toMatchObject({ on: true, intervalSec: 5, idleOffMin: 15 });
    expect(manager.status(SESSION)).toEqual({
      on: true,
      source: { kind: "desk", desk: "main" },
      since: Date.now(),
    });
    fs.writeFileSync(path.join(workspace, "notes.md"), "x");
    await manager.on({
      sessionKey: SESSION,
      source: { kind: "file", path: "notes.md" },
      workspaceDir: workspace,
      intervalSec: 1,
    });
    expect(manager.size()).toBe(1);
    expect(manager.info(SESSION)).toMatchObject({
      source: { kind: "file", path: "notes.md" },
      intervalSec: 2,
    });
    expect(manager.off(SESSION)).toBe(true);
    expect(manager.status(SESSION).on).toBe(false);
    expect(manager.off(SESSION)).toBe(false);
    expect(statusChanges.length).toBeGreaterThanOrEqual(3);
  });

  it("an unchanged source never wakes", async () => {
    await manager.on({ sessionKey: SESSION, source: { kind: "desk" } });
    await tick(60_000);
    expect(deskReads).toBeGreaterThan(10);
    expect(wakes).toEqual([]);
  });

  it("a change wakes once, after the 1.5 s settle, with the diff", async () => {
    await manager.on({ sessionKey: SESSION, source: { kind: "desk", desk: "main" } });
    desk.text = "A1: hello\nA2: hi from the person";
    await tick(5000); // poll sees the change
    expect(wakes).toEqual([]);
    await tick(COLLABORATION_SETTLE_MS - 100);
    expect(wakes).toEqual([]);
    await tick(200);
    expect(wakes).toHaveLength(1);
    const text = wakes[0].text;
    expect(text.startsWith('[collaboration] desk "main" changed:')).toBe(true);
    expect(text).toContain("- A2: ");
    expect(text).toContain("+ A2: hi from the person");
    expect(text).toContain("no_action");
    expect(wakes[0].sessionKey).toBe(SESSION);
    await tick(60_000);
    expect(wakes).toHaveLength(1);
  });

  it("keeps waiting while the person is still typing", async () => {
    await manager.on({ sessionKey: SESSION, source: { kind: "desk" } });
    desk.text = "A1: hello\nA2: h";
    await tick(5000);
    desk.text = "A1: hello\nA2: hel";
    await tick(COLLABORATION_SETTLE_MS);
    desk.text = "A1: hello\nA2: hello";
    await tick(COLLABORATION_SETTLE_MS);
    expect(wakes).toHaveLength(0);
    await tick(COLLABORATION_SETTLE_MS);
    expect(wakes).toHaveLength(1);
    expect(wakes[0].text).toContain("+ A2: hello");
  });

  it("the diff is capped at 4,000 characters", async () => {
    await manager.on({ sessionKey: SESSION, source: { kind: "desk" } });
    desk.text = Array.from({ length: 2000 }, (_, i) => `row ${i} changed`).join("\n");
    await tick(5000);
    await tick(COLLABORATION_SETTLE_MS);
    const body = wakes[0].text.split("\n").slice(1, -2).join("\n");
    expect(body.length).toBeLessThanOrEqual(4000 + 200);
    expect(wakes[0].text).toContain("diff truncated");
  });

  it("text unchanged but screen changed: 'the screen changed' and a fresh screenshot", async () => {
    await manager.on({ sessionKey: SESSION, source: { kind: "desk" }, workspaceDir: workspace });
    desk.screenHash = "s2";
    await tick(5000);
    await tick(COLLABORATION_SETTLE_MS);
    expect(wakes).toHaveLength(1);
    expect(wakes[0].text).toContain("the screen changed");
    const shot = /screenshot: (.+\.png)/.exec(wakes[0].text)?.[1];
    expect(shot && fs.existsSync(shot)).toBe(true);
  });

  it("no wake while a run of the session is in progress; one coalesced wake after", async () => {
    await manager.on({ sessionKey: SESSION, source: { kind: "desk" } });
    emit({ runId: "r1", stream: "lifecycle", data: { phase: "start" } });
    desk.text = "A1: hello\nA2: one";
    await tick(5000);
    desk.text = "A1: hello\nA2: one two";
    await tick(5000);
    desk.text = "A1: hello\nA2: one two three";
    await tick(5000);
    await tick(10_000);
    expect(wakes).toHaveLength(0);
    emit({ runId: "r1", stream: "lifecycle", data: { phase: "end" } });
    await tick(0);
    await tick(COLLABORATION_SETTLE_MS);
    expect(wakes).toHaveLength(1);
    expect(wakes[0].text).toContain("+ A2: one two three");
    await tick(30_000);
    expect(wakes).toHaveLength(1);
  });

  it("no second wake while the wake run itself is in progress", async () => {
    holdWakes = true;
    await manager.on({ sessionKey: SESSION, source: { kind: "desk" } });
    desk.text = "first";
    await tick(5000 + COLLABORATION_SETTLE_MS);
    expect(wakes).toHaveLength(1);
    desk.text = "second";
    await tick(10_000);
    expect(wakes).toHaveLength(1);
    finishWake?.();
    await tick(0);
    await tick(COLLABORATION_SETTLE_MS);
    expect(wakes).toHaveLength(2);
    expect(wakes[1].text).toContain("+ second");
  });

  it("the agent's own edits do not wake it (file written by a tool during its run)", async () => {
    const file = path.join(workspace, "draft.md");
    fs.writeFileSync(file, "line 1\n");
    await manager.on({
      sessionKey: SESSION,
      source: { kind: "file", path: "draft.md" },
      workspaceDir: workspace,
      runId: "r1",
    });
    // The run that turned it on writes the file with a tool.
    emit({ runId: "r1", stream: "tool", data: { phase: "start", toolCallId: "t1" } });
    fs.writeFileSync(file, "line 1\nline 2 by the agent\n");
    await tick(5000); // a poll while the tool is in flight
    emit({ runId: "r1", stream: "tool", data: { phase: "result", toolCallId: "t1" } });
    await tick(0);
    // A second edit, observed only at the end of the run (baseline refresh).
    fs.writeFileSync(file, "line 1\nline 2 by the agent\nline 3 by the agent\n");
    emit({ runId: "r1", stream: "lifecycle", data: { phase: "end" } });
    await tick(0);
    await tick(60_000);
    expect(wakes).toEqual([]);
    // Then the person edits it: that wakes.
    fs.writeFileSync(
      file,
      "line 1\nline 2 by the agent\nline 3 by the agent\nline 4 by the person\n",
    );
    await tick(5000);
    await tick(COLLABORATION_SETTLE_MS);
    expect(wakes).toHaveLength(1);
    expect(wakes[0].text).toContain("[collaboration] file draft.md changed:");
    expect(wakes[0].text).toContain("+ line 4 by the person");
    expect(wakes[0].text).not.toContain("by the agent\n+");
  });

  it("goes off by itself, silently, after idleOffMin without a human change", async () => {
    await manager.on({ sessionKey: SESSION, source: { kind: "desk" }, idleOffMin: 2 });
    desk.text = "a change";
    await tick(5000 + COLLABORATION_SETTLE_MS);
    expect(wakes).toHaveLength(1);
    await tick(90_000);
    expect(manager.status(SESSION).on).toBe(true);
    await tick(60_000);
    expect(manager.status(SESSION).on).toBe(false);
    expect(notices).toEqual([]);
    expect(wakes).toHaveLength(1);
  });

  it("cost guard: more than 120 wakes in an hour -> off and one plain line to the chat", async () => {
    await manager.on({ sessionKey: SESSION, source: { kind: "desk" }, intervalSec: 2 });
    for (let i = 0; i < 125; i++) {
      desk.text = `change ${i}`;
      await tick(2000);
      await tick(COLLABORATION_SETTLE_MS);
    }
    expect(wakes).toHaveLength(120);
    expect(manager.status(SESSION).on).toBe(false);
    expect(notices).toEqual([{ sessionKey: SESSION, text: COLLABORATION_PAUSED_NOTICE }]);
  });

  it("a file source outside the workspace is refused", async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "collab-outside-"));
    fs.writeFileSync(path.join(outside, "secret.txt"), "x");
    try {
      for (const p of [
        path.join(outside, "secret.txt"),
        "../" + path.basename(outside) + "/secret.txt",
        "~/secret.txt",
      ]) {
        await expect(
          manager.on({
            sessionKey: SESSION,
            source: { kind: "file", path: p },
            workspaceDir: workspace,
          }),
        ).rejects.toThrow(/inside your workspace/);
      }
      // A symlink inside the workspace that points outside is refused too.
      fs.symlinkSync(path.join(outside, "secret.txt"), path.join(workspace, "link.txt"));
      await expect(
        manager.on({
          sessionKey: SESSION,
          source: { kind: "file", path: "link.txt" },
          workspaceDir: workspace,
        }),
      ).rejects.toThrow(/regular file inside your workspace/);
      expect(manager.status(SESSION).on).toBe(false);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("a missing file is refused at on; a removed file wakes with 'removed'", async () => {
    await expect(
      manager.on({
        sessionKey: SESSION,
        source: { kind: "file", path: "nope.md" },
        workspaceDir: workspace,
      }),
    ).rejects.toThrow(/not found/);
    fs.writeFileSync(path.join(workspace, "a.md"), "x");
    await manager.on({
      sessionKey: SESSION,
      source: { kind: "file", path: "a.md" },
      workspaceDir: workspace,
    });
    fs.rmSync(path.join(workspace, "a.md"));
    // Real file I/O: let the poll's read finish before the settle time passes.
    await tick(5000);
    await tick(COLLABORATION_SETTLE_MS);
    expect(wakes[0]?.text).toContain("the file was removed");
  });
});
