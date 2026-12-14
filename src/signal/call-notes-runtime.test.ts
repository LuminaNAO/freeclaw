import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import {
  findRemovedCallNotesKeys,
  formatRemovedCallNotesKeysWarning,
  withCallRecordingLimits,
} from "./call-notes-runtime.js";

describe("call notes runtime helpers", () => {
  it("finds the removed allow list keys (present even when empty), and nothing else", () => {
    expect(findRemovedCallNotesKeys(undefined)).toEqual([]);
    expect(findRemovedCallNotesKeys({ enabled: true, tunnelBin: "/x" })).toEqual([]);
    expect(findRemovedCallNotesKeys({ allowFrom: [] })).toEqual(["callNotes.allowFrom"]);
    expect(findRemovedCallNotesKeys({ allowFrom: ["u"], groups: ["g"] })).toEqual([
      "callNotes.allowFrom",
      "callNotes.groups",
    ]);
    const line = formatRemovedCallNotesKeysWarning(["callNotes.allowFrom", "callNotes.groups"]);
    expect(line).toMatch(
      /^signal call notes: callNotes.allowFrom and callNotes.groups are deprecated and ignored; /,
    );
    expect(line).toContain("dmPolicy/allowFrom");
    expect(line).toContain("any group the agent is in");
    expect(line).not.toContain("\n");
  });

  it("raises the audio limits to fit a long recording, never lowers them, keeps the rest", () => {
    const hour = 44 + 3600 * 96_000;
    const cfg = {
      tools: { media: { audio: { models: [{ type: "cli", command: "/x" }] }, image: {} } },
    } as unknown as OpenClawConfig;
    const raised = withCallRecordingLimits(cfg, hour);
    expect(raised.tools?.media?.audio?.maxBytes).toBe(hour);
    expect(raised.tools?.media?.audio?.timeoutSeconds).toBe(3660);
    expect(raised.tools?.media?.audio?.models).toEqual([{ type: "cli", command: "/x" }]);
    expect(raised.tools?.media?.image).toEqual({});
    expect(cfg.tools?.media?.audio?.maxBytes).toBeUndefined();

    expect(withCallRecordingLimits(cfg, hour, "fr").tools?.media?.audio?.language).toBe("fr");
    const small = withCallRecordingLimits(
      { tools: { media: { audio: { maxBytes: 50_000_000, timeoutSeconds: 600 } } } },
      44 + 10 * 96_000,
    );
    expect(small.tools?.media?.audio?.maxBytes).toBe(50_000_000);
    expect(small.tools?.media?.audio?.timeoutSeconds).toBe(600);
    expect(withCallRecordingLimits({}, 1000).tools?.media?.audio).toEqual({
      maxBytes: 20 * 1024 * 1024,
      timeoutSeconds: 61,
      language: "en",
    });
  });
});
