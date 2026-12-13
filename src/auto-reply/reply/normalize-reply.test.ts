import { describe, expect, it } from "vitest";
import { normalizeReplyPayload } from "./normalize-reply.js";

function expectSilent(text: string) {
  const skips: string[] = [];
  expect(normalizeReplyPayload({ text }, { onSkip: (r) => skips.push(r) }), text).toBeNull();
  expect(skips, text).toEqual(["silent"]);
}

describe("normalizeReplyPayload silent token handling", () => {
  it("drops an exact NO_REPLY", () => {
    expectSilent("NO_REPLY");
    expectSilent("  NO_REPLY  ");
  });

  it("drops the whole reply when NO_REPLY trails a status line", () => {
    expectSilent("Architect check 15:10: 2 open\nNO_REPLY");
    expectSilent("Done.\n\nNO_REPLY");
  });

  it("drops the whole reply when NO_REPLY leads", () => {
    expectSilent("NO_REPLY\nHere is the answer.");
    expectSilent("NO_REPLY: ok");
    expectSilent("NO_REPLY ok NO_REPLY");
  });

  it("drops the whole reply when NO_REPLY sits between lines", () => {
    expectSilent("line one\nNO_REPLY\nline two");
  });

  it("drops the whole reply when NO_REPLY is mid-sentence", () => {
    expectSilent("hi NO_REPLY there");
  });

  it("drops the whole reply when **NO_REPLY** is bold mid-text", () => {
    expectSilent("Status: all green\n**NO_REPLY**\nnothing else");
    expectSilent("ok **NO_REPLY** ok");
  });

  it("treats NO_REPLY plus HEARTBEAT_OK as silent", () => {
    expectSilent("HEARTBEAT_OK\nNO_REPLY");
  });

  it("keeps media but removes the text when the token is anywhere", () => {
    const exact = normalizeReplyPayload({ text: "NO_REPLY", mediaUrl: "file:///tmp/a.png" });
    expect(exact?.mediaUrl).toBe("file:///tmp/a.png");
    expect(exact?.text ?? "").toBe("");

    const mixed = normalizeReplyPayload({
      text: "Here is the chart\nNO_REPLY",
      mediaUrl: "file:///tmp/a.png",
    });
    expect(mixed?.mediaUrl).toBe("file:///tmp/a.png");
    expect(mixed?.text ?? "").toBe("");
  });

  it("keeps channelData but removes the text when the token is anywhere", () => {
    const out = normalizeReplyPayload({
      text: "status line\nNO_REPLY",
      channelData: { line: { flexMessage: { type: "bubble" } } },
    });
    expect(out).not.toBeNull();
    expect(out?.text ?? "").toBe("");
    expect(out?.channelData).toEqual({ line: { flexMessage: { type: "bubble" } } });
  });

  it("never treats a word-joined token as silent", () => {
    expect(normalizeReplyPayload({ text: "NO_REPLYING is a word" })?.text).toBe(
      "NO_REPLYING is a word",
    );
    expect(normalizeReplyPayload({ text: "NO_REPLYing is fun" })?.text).toBe("NO_REPLYing is fun");
  });

  it("leaves HEARTBEAT_OK handling unchanged", () => {
    const skips: string[] = [];
    expect(
      normalizeReplyPayload({ text: "HEARTBEAT_OK" }, { onSkip: (r) => skips.push(r) }),
    ).toBeNull();
    expect(skips).toEqual(["heartbeat"]);
  });
});
