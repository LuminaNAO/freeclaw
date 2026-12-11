import { describe, expect, it, vi } from "vitest";
import type { AgentEventPayload } from "../../infra/agent-events.js";
import { createDesktopLinkHub } from "./hub.js";
import type { DesktopServerMessage, DesktopStatus } from "./protocol.js";
import { desktopReplyText, desktopVisibleText } from "./silent.js";

/** docs/design/desktop-link.md §14: silent control tokens never reach FreeClaw Desktop. */

const TOKENS = ["NO_REPLY", "ANNOUNCE_SKIP", "REPLY_SKIP", "HEARTBEAT_OK"];
const KEY = "agent:main:signal:direct:uuid:00000000-0000-4000-8000-00000000000a";
const SIGNAL_ID = "uuid:00000000-0000-4000-8000-00000000000a";

describe("desktopReplyText (the Signal rules, every token)", () => {
  it.each(TOKENS)("%s as the whole reply is silent, with or without whitespace", (token) => {
    expect(desktopReplyText(token)).toEqual({ kind: "silent" });
    expect(desktopReplyText(`  ${token}\n`)).toEqual({ kind: "silent" });
    expect(desktopVisibleText(token)).toBeNull();
  });

  it.each(TOKENS)("%s at the end of a real reply is stripped", (token) => {
    expect(desktopVisibleText(`Done, the file is saved. ${token}`)).toBe(
      "Done, the file is saved.",
    );
  });

  it.each(TOKENS)("%s at the start of a real reply is stripped", (token) => {
    expect(desktopVisibleText(`${token}\nDone, the file is saved.`)).toBe(
      "Done, the file is saved.",
    );
  });

  it("a token inside the text, or a word that merely starts like one, is left alone", () => {
    expect(desktopVisibleText("Reply NO_REPLY when you want silence, it says.")).toBe(
      "Reply NO_REPLY when you want silence, it says.",
    );
    expect(desktopVisibleText("No problem")).toBe("No problem");
    expect(desktopVisibleText("Plain text\nover two lines")).toBe("Plain text\nover two lines");
  });

  it("while streaming, the start of NO_REPLY is held back; the whole text decides", () => {
    expect(desktopReplyText("NO", { streaming: true })).toEqual({ kind: "pending" });
    expect(desktopReplyText("NO_RE", { streaming: true })).toEqual({ kind: "pending" });
    expect(desktopReplyText("NO", { streaming: false })).toEqual({ kind: "text", text: "NO" });
    expect(desktopReplyText("NO way", { streaming: true })).toEqual({
      kind: "text",
      text: "NO way",
    });
  });
});

function status(sessionKey: string): DesktopStatus {
  return {
    sessionKey,
    model: "provider-x/model-y",
    modelAlias: null,
    thinking: null,
    contextUsed: null,
    contextLimit: null,
    compactions: 0,
    queueDepth: 0,
    collaboration: { on: false, source: null, since: null },
    runInProgress: false,
  };
}

function rig() {
  const hub = createDesktopLinkHub({
    readStatus: status,
    rosters: { groupsFor: () => new Set() },
    statusMinMs: 0,
  });
  const sent: DesktopServerMessage[] = [];
  const sub = {
    deviceId: "device-1",
    signalId: SIGNAL_ID,
    subscription: { mode: "all-mine" as const },
    send: (msg: DesktopServerMessage) => sent.push(msg),
    close: vi.fn(),
  };
  hub.add(sub);
  let seq = 0;
  const emit = (runId: string, stream: string, data: Record<string, unknown>) =>
    hub.handleAgentEvent({
      runId,
      seq: ++seq,
      stream,
      ts: Date.now(),
      sessionKey: KEY,
      data,
    } as AgentEventPayload);
  /** A run streamed chunk by chunk, as the embedded runner emits it. */
  const run = (runId: string, chunks: string[], end: Record<string, unknown> = {}) => {
    emit(runId, "lifecycle", { phase: "start" });
    let text = "";
    for (const chunk of chunks) {
      text += chunk;
      emit(runId, "assistant", { text, delta: chunk });
    }
    emit(runId, "lifecycle", { phase: "end", ...end });
  };
  const of = (runId: string) =>
    sent.filter(
      (m) => (m.type === "assistant" || m.type === "assistant-retract") && m.runId === runId,
    );
  const texts = (runId: string) =>
    of(runId).flatMap((m) => (m.type === "assistant" ? [m.text] : []));
  return { hub, sub, sent, emit, run, of, texts };
}

describe("hub: the live stream and the run end obey §14", () => {
  it.each(TOKENS)("%s as the whole reply: nothing shown, nothing to retract", (token) => {
    const r = rig();
    r.run("run-1", [token]);
    expect(r.of("run-1")).toEqual([]);
    // The run itself still starts and ends (the working state is not text).
    expect(r.sent.filter((m) => m.type === "run").map((m) => m.type === "run" && m.phase)).toEqual([
      "start",
      "end",
    ]);
  });

  it("a streamed reply that ends as NO_REPLY: the lead fragment is held back, nothing shown", () => {
    const r = rig();
    r.run("run-1", ["NO", "_RE", "PLY"]);
    expect(r.of("run-1")).toEqual([]);
  });

  it("a streamed reply that ends as HEARTBEAT_OK is retracted before the run end", () => {
    const r = rig();
    r.run("run-1", ["HEART", "BEAT", "_OK"]);
    const frames = r.sent.filter((m) => m.type !== "status");
    const shown = frames.filter((m) => m.type === "assistant");
    expect(shown.length).toBeGreaterThan(0);
    const retractAt = frames.findIndex((m) => m.type === "assistant-retract");
    const endAt = frames.findIndex((m) => m.type === "run" && m.phase === "end");
    expect(frames[retractAt]).toEqual({
      type: "assistant-retract",
      runId: "run-1",
      sessionKey: KEY,
    });
    expect(retractAt).toBeGreaterThan(-1);
    expect(retractAt).toBeLessThan(endAt);
    expect(frames.filter((m) => m.type === "assistant-retract")).toHaveLength(1);
  });

  it("a run that ends with the no_reply tool (end carries silent) retracts its streamed text", () => {
    const r = rig();
    r.run("run-1", ["Let me think"], { silent: true });
    expect(r.of("run-1").map((m) => m.type)).toEqual(["assistant", "assistant-retract"]);
  });

  it("an error end of a silent reply retracts too", () => {
    const r = rig();
    r.emit("run-1", "lifecycle", { phase: "start" });
    r.emit("run-1", "assistant", { text: "REPLY", delta: "REPLY" });
    r.emit("run-1", "assistant", { text: "REPLY_SKIP", delta: "_SKIP" });
    r.emit("run-1", "lifecycle", { phase: "error" });
    expect(r.of("run-1").map((m) => m.type)).toEqual(["assistant", "assistant-retract"]);
  });

  it("NO_REPLY at the start of a real reply is stripped, and the rest streams as deltas", () => {
    const r = rig();
    r.run("run-1", ["NO_REPLY", "\nThe build", " is green."]);
    const frames = r.of("run-1");
    expect(frames).toEqual([
      expect.objectContaining({ type: "assistant", text: "The build", delta: "The build" }),
      expect.objectContaining({
        type: "assistant",
        text: "The build is green.",
        delta: " is green.",
      }),
    ]);
  });

  it.each(TOKENS)("%s at the end of a real reply is stripped by the run end", (token) => {
    const r = rig();
    r.run("run-1", ["The build is green.", ` ${token}`]);
    expect(r.texts("run-1").at(-1)).toBe("The build is green.");
    expect(r.texts("run-1").join("\n")).not.toContain(token);
    expect(r.of("run-1").some((m) => m.type === "assistant-retract")).toBe(false);
  });

  it.each(TOKENS)("%s at the start of a real reply never reaches the device", (token) => {
    const r = rig();
    r.run("run-1", [token, " ", "All set."]);
    expect(r.texts("run-1").at(-1)).toBe("All set.");
    expect(JSON.stringify(r.sent)).not.toContain(token);
  });

  it("plain replies are unchanged: same text, same deltas", () => {
    const r = rig();
    r.run("run-1", ["Hello", " world"]);
    expect(r.of("run-1").map((m) => m.type === "assistant" && [m.text, m.delta])).toEqual([
      ["Hello", "Hello"],
      ["Hello world", " world"],
    ]);
  });

  it("a device that connects mid-run gets the cleaned text, and the retract at the end", () => {
    const r = rig();
    r.hub.remove(r.sub);
    r.emit("run-1", "lifecycle", { phase: "start" });
    r.emit("run-1", "assistant", { text: "HEARTBEAT", delta: "HEARTBEAT" });
    r.hub.add(r.sub);
    r.emit("run-1", "assistant", { text: "HEARTBEAT_OK", delta: "_OK" });
    expect(r.of("run-1")).toEqual([]);
    r.emit("run-1", "lifecycle", { phase: "end" });
    // Nothing of it was ever shown to this device; nothing is left behind either way.
    expect(r.of("run-1").filter((m) => m.type === "assistant")).toEqual([]);
  });
});

describe("history and reconnect snapshot carry no silent replies", () => {
  it("earlier silent replies are not replayed: the snapshot holds state only, later runs only their own text", () => {
    const r = rig();
    for (const [i, token] of TOKENS.entries()) {
      r.run(`silent-${i}`, [token]);
    }
    r.run("edge", ["NO_REPLY\n", "Shown text"]);
    // The device reconnects: a fresh subscribe gets the full snapshot.
    r.hub.remove(r.sub);
    r.sent.length = 0;
    r.hub.add(r.sub);
    r.hub.sendSubscribed(
      r.sub,
      {
        type: "subscribed",
        agent: "agent",
        mode: "all-mine",
        sessions: [],
        refused: [],
        scope: [{ sessionKey: KEY, kind: "dm", status: r.hub.readStatus(KEY) }],
      },
      true,
    );
    const wire = JSON.stringify(r.sent);
    for (const token of TOKENS) {
      expect(wire).not.toContain(token);
    }
    expect(r.sent.map((m) => m.type)).toEqual(["subscribed"]);
    r.run("next", ["Next answer"]);
    expect(
      r.sent.filter((m) => m.type === "assistant").map((m) => m.type === "assistant" && m.text),
    ).toEqual(["Next answer"]);
    expect(JSON.stringify(r.sent)).not.toMatch(/NO_REPLY|ANNOUNCE_SKIP|REPLY_SKIP|HEARTBEAT_OK/);
  });
});
