import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import { normalizeCallNotesAllowFrom, withCallRecordingLimits } from "./call-notes-runtime.js";

describe("call notes runtime helpers", () => {
  it("normalizes allowFrom to lower-case bare uuids", () => {
    expect([
      ...normalizeCallNotesAllowFrom([
        " uuid:AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE ",
        "11111111-2222-4333-8444-555555555555",
        "",
      ]),
    ]).toEqual(["aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", "11111111-2222-4333-8444-555555555555"]);
    expect(normalizeCallNotesAllowFrom(undefined).size).toBe(0);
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

    const small = withCallRecordingLimits(
      { tools: { media: { audio: { maxBytes: 50_000_000, timeoutSeconds: 600 } } } },
      44 + 10 * 96_000,
    );
    expect(small.tools?.media?.audio?.maxBytes).toBe(50_000_000);
    expect(small.tools?.media?.audio?.timeoutSeconds).toBe(600);
    expect(withCallRecordingLimits({}, 1000).tools?.media?.audio).toEqual({
      maxBytes: 20 * 1024 * 1024,
      timeoutSeconds: 61,
    });
  });
});
