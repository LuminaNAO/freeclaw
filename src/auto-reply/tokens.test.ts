import { describe, it, expect } from "vitest";
import {
  containsSilentToken,
  isSilentReplyPrefixText,
  isSilentReplyText,
  stripSilentToken,
  stripSilentTokenEdges,
} from "./tokens.js";

describe("isSilentReplyText", () => {
  it("returns true for exact token", () => {
    expect(isSilentReplyText("NO_REPLY")).toBe(true);
  });

  it("returns true for token with surrounding whitespace", () => {
    expect(isSilentReplyText("  NO_REPLY  ")).toBe(true);
    expect(isSilentReplyText("\nNO_REPLY\n")).toBe(true);
  });

  it("returns false for undefined/empty", () => {
    expect(isSilentReplyText(undefined)).toBe(false);
    expect(isSilentReplyText("")).toBe(false);
  });

  it("returns false for substantive text ending with token (#19537)", () => {
    const text = "Here is a helpful response.\n\nNO_REPLY";
    expect(isSilentReplyText(text)).toBe(false);
  });

  it("returns false for substantive text starting with token", () => {
    const text = "NO_REPLY but here is more content";
    expect(isSilentReplyText(text)).toBe(false);
  });

  it("returns false for token embedded in text", () => {
    expect(isSilentReplyText("Please NO_REPLY to this")).toBe(false);
  });

  it("works with custom token", () => {
    expect(isSilentReplyText("HEARTBEAT_OK", "HEARTBEAT_OK")).toBe(true);
    expect(isSilentReplyText("Checked inbox. HEARTBEAT_OK", "HEARTBEAT_OK")).toBe(false);
  });
});

describe("stripSilentToken", () => {
  it("strips token from end of text", () => {
    expect(stripSilentToken("Done.\n\nNO_REPLY")).toBe("Done.");
  });

  it("does not strip token from start of text", () => {
    expect(stripSilentToken("NO_REPLY 👍")).toBe("NO_REPLY 👍");
  });

  it("strips token with emoji (#30916)", () => {
    expect(stripSilentToken("😄 NO_REPLY")).toBe("😄");
  });

  it("does not strip embedded token suffix without whitespace delimiter", () => {
    expect(stripSilentToken("interject.NO_REPLY")).toBe("interject.NO_REPLY");
  });

  it("strips only trailing occurrence", () => {
    expect(stripSilentToken("NO_REPLY ok NO_REPLY")).toBe("NO_REPLY ok");
  });

  it("returns empty string when only token remains", () => {
    expect(stripSilentToken("NO_REPLY")).toBe("");
    expect(stripSilentToken("  NO_REPLY  ")).toBe("");
  });

  it("strips token preceded by bold markdown formatting", () => {
    expect(stripSilentToken("**NO_REPLY")).toBe("");
    expect(stripSilentToken("some text **NO_REPLY")).toBe("some text");
    expect(stripSilentToken("reasoning**NO_REPLY")).toBe("reasoning");
  });

  it("works with custom token", () => {
    expect(stripSilentToken("done HEARTBEAT_OK", "HEARTBEAT_OK")).toBe("done");
  });
});

describe("isSilentReplyPrefixText", () => {
  it("matches uppercase token lead fragments", () => {
    expect(isSilentReplyPrefixText("NO")).toBe(true);
    expect(isSilentReplyPrefixText("NO_")).toBe(true);
    expect(isSilentReplyPrefixText("NO_RE")).toBe(true);
    expect(isSilentReplyPrefixText("NO_REPLY")).toBe(true);
    expect(isSilentReplyPrefixText("  HEARTBEAT_", "HEARTBEAT_OK")).toBe(true);
  });

  it("rejects ambiguous natural-language prefixes", () => {
    expect(isSilentReplyPrefixText("N")).toBe(false);
    expect(isSilentReplyPrefixText("No")).toBe(false);
    expect(isSilentReplyPrefixText("no")).toBe(false);
    expect(isSilentReplyPrefixText("Hello")).toBe(false);
  });

  it("keeps underscore guard for non-NO_REPLY tokens", () => {
    expect(isSilentReplyPrefixText("HE", "HEARTBEAT_OK")).toBe(false);
    expect(isSilentReplyPrefixText("HEART", "HEARTBEAT_OK")).toBe(false);
    expect(isSilentReplyPrefixText("HEARTBEAT", "HEARTBEAT_OK")).toBe(false);
    expect(isSilentReplyPrefixText("HEARTBEAT_", "HEARTBEAT_OK")).toBe(true);
  });

  it("rejects non-prefixes and mixed characters", () => {
    expect(isSilentReplyPrefixText("NO_X")).toBe(false);
    expect(isSilentReplyPrefixText("NO_REPLY more")).toBe(false);
    expect(isSilentReplyPrefixText("NO-")).toBe(false);
  });
});

describe("stripSilentTokenEdges", () => {
  it("strips a leading token and keeps the reply (local models bundle it)", () => {
    expect(stripSilentTokenEdges("NO_REPLY\nHere is the answer.")).toBe("Here is the answer.");
    expect(stripSilentTokenEdges("NO_REPLY: ok")).toBe("ok");
    expect(stripSilentTokenEdges("**NO_REPLY** ok")).toBe("ok");
  });

  it("strips a trailing token", () => {
    expect(stripSilentTokenEdges("Here is the answer.\n\nNO_REPLY")).toBe("Here is the answer.");
  });

  it("strips both edges", () => {
    expect(stripSilentTokenEdges("NO_REPLY ok NO_REPLY")).toBe("ok");
  });

  it("returns empty when only the token was there", () => {
    expect(stripSilentTokenEdges("NO_REPLY")).toBe("");
    expect(stripSilentTokenEdges("  NO_REPLY  ")).toBe("");
  });

  it("leaves embedded or word-joined tokens alone", () => {
    expect(stripSilentTokenEdges("Please NO_REPLY to this")).toBe("Please NO_REPLY to this");
    expect(stripSilentTokenEdges("NO_REPLYing is fun")).toBe("NO_REPLYing is fun");
  });

  it("works with a custom token", () => {
    expect(stripSilentTokenEdges("HEARTBEAT_OK all quiet", "HEARTBEAT_OK")).toBe("all quiet");
  });
});

describe("containsSilentToken", () => {
  it("matches a standalone token on its own line after a status line", () => {
    expect(containsSilentToken("Architect check 15:10: 2 open\nNO_REPLY")).toBe(true);
  });

  it("matches a standalone token between lines", () => {
    expect(containsSilentToken("line one\nNO_REPLY\nline two")).toBe(true);
  });

  it("matches a standalone token mid-sentence", () => {
    expect(containsSilentToken("hi NO_REPLY there")).toBe(true);
  });

  it("matches a bold-wrapped token mid-text", () => {
    expect(containsSilentToken("status ok **NO_REPLY** done")).toBe(true);
    expect(containsSilentToken("status ok\n**NO_REPLY**")).toBe(true);
  });

  it("matches the exact token and edge forms", () => {
    expect(containsSilentToken("NO_REPLY")).toBe(true);
    expect(containsSilentToken("NO_REPLY: ok")).toBe(true);
    expect(containsSilentToken("Done. NO_REPLY.")).toBe(true);
  });

  it("never matches inside a word", () => {
    expect(containsSilentToken("NO_REPLYING is a word")).toBe(false);
    expect(containsSilentToken("NO_REPLYing is fun")).toBe(false);
    expect(containsSilentToken("see MY_NO_REPLY flag")).toBe(false);
    expect(containsSilentToken("NO_REPLY2 is not it")).toBe(false);
  });

  it("returns false for undefined, empty or token-free text", () => {
    expect(containsSilentToken(undefined)).toBe(false);
    expect(containsSilentToken("")).toBe(false);
    expect(containsSilentToken("No reply needed")).toBe(false);
  });

  it("works with a custom token", () => {
    expect(containsSilentToken("a\nHEARTBEAT_OK\nb", "HEARTBEAT_OK")).toBe(true);
    expect(containsSilentToken("a\nNO_REPLY\nb", "HEARTBEAT_OK")).toBe(false);
  });
});
