import { describe, expect, it, vi } from "vitest";
import {
  parseSignalGroupTarget,
  resolveSignalGroupIdIgnoringCase,
  resolveSignalGroupTargetFromSessionKey,
} from "./group-target.js";

// Fixture group lists only (the shape of signal-cli's JSON-RPC listGroups result).
const GROUP_ID = "Q2FzZVNlbnNpdGl2ZUdyb3VwSWQ+/Zz=";
const KEY_ID = GROUP_ID.toLowerCase();

describe("resolveSignalGroupIdIgnoringCase", () => {
  it("restores the group id's case from listGroups", async () => {
    const listGroupsFn = vi.fn(async () => [
      { id: "T3RoZXJHcm91cA==", name: "other" },
      { id: GROUP_ID, name: "ops" },
    ]);
    await expect(
      resolveSignalGroupIdIgnoringCase({ cfg: {}, groupId: KEY_ID, listGroupsFn }),
    ).resolves.toEqual({ ok: true, groupId: GROUP_ID });
  });

  it("refuses an ambiguous match", async () => {
    const twin = "q2FzZVNlbnNpdGl2ZUdyb3VwSWQ+/zZ=";
    expect(twin.toLowerCase()).toBe(KEY_ID);
    const result = await resolveSignalGroupIdIgnoringCase({
      cfg: {},
      groupId: KEY_ID,
      listGroupsFn: async () => [{ id: GROUP_ID }, { id: twin }],
    });
    expect(result).toMatchObject({ ok: false, reason: "ambiguous" });
  });

  it("reports an unknown group and a failing daemon without guessing", async () => {
    await expect(
      resolveSignalGroupIdIgnoringCase({
        cfg: {},
        groupId: KEY_ID,
        listGroupsFn: async () => [{ id: "T3RoZXJHcm91cA==" }, { name: "no id" }, null],
      }),
    ).resolves.toMatchObject({ ok: false, reason: "not-found" });
    await expect(
      resolveSignalGroupIdIgnoringCase({
        cfg: {},
        groupId: KEY_ID,
        listGroupsFn: async () => {
          throw new Error("socket closed");
        },
      }),
    ).resolves.toMatchObject({ ok: false, reason: "unavailable" });
  });

  it("does not double count one group listed twice", async () => {
    await expect(
      resolveSignalGroupIdIgnoringCase({
        cfg: {},
        groupId: KEY_ID,
        listGroupsFn: async () => [{ id: GROUP_ID }, { id: GROUP_ID }],
      }),
    ).resolves.toEqual({ ok: true, groupId: GROUP_ID });
  });
});

describe("resolveSignalGroupTargetFromSessionKey", () => {
  it("prefers the recorded delivery target and does not call listGroups", async () => {
    const listGroupsFn = vi.fn(async () => []);
    await expect(
      resolveSignalGroupTargetFromSessionKey({
        cfg: {},
        keyGroupId: KEY_ID,
        deliveryTo: `signal:group:${GROUP_ID}`,
        listGroupsFn,
      }),
    ).resolves.toEqual({ ok: true, to: `group:${GROUP_ID}`, source: "delivery-context" });
    expect(listGroupsFn).not.toHaveBeenCalled();
  });

  it("falls back to listGroups when the recorded target is another chat", async () => {
    const listGroupsFn = vi.fn(async () => [{ id: GROUP_ID }]);
    await expect(
      resolveSignalGroupTargetFromSessionKey({
        cfg: {},
        keyGroupId: KEY_ID,
        deliveryTo: "group:T3RoZXJHcm91cA==",
        listGroupsFn,
      }),
    ).resolves.toEqual({ ok: true, to: `group:${GROUP_ID}`, source: "list-groups" });
  });

  it("never returns the lowercased id", async () => {
    const result = await resolveSignalGroupTargetFromSessionKey({
      cfg: {},
      keyGroupId: KEY_ID,
      listGroupsFn: async () => [],
    });
    expect(result.ok).toBe(false);
  });
});

describe("parseSignalGroupTarget", () => {
  it("reads group targets with or without the signal prefix", () => {
    expect(parseSignalGroupTarget(`signal:group:${GROUP_ID}`)).toBe(GROUP_ID);
    expect(parseSignalGroupTarget(`Group:${GROUP_ID}`)).toBe(GROUP_ID);
    expect(parseSignalGroupTarget("+15550001")).toBeUndefined();
    expect(parseSignalGroupTarget(undefined)).toBeUndefined();
  });
});
