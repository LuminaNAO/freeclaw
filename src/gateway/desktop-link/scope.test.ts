import { describe, expect, it } from "vitest";
import { redactDesktopValue } from "./redact.js";
import { createDesktopRosterCache } from "./rosters.js";
import {
  canonicalDesktopSignalId,
  isDesktopSessionAllowed,
  parseDesktopSessionTarget,
} from "./scope.js";

const A = "uuid:00000000-0000-4000-8000-00000000000a";
const B = "uuid:00000000-0000-4000-8000-00000000000b";
const rosters = {
  groupsFor: (id: string) => (id === A ? new Set(["groupab"]) : new Set(["groupab", "groupb"])),
};

describe("desktop link scope (desktop-link §3)", () => {
  it("classifies only Signal DM and group session keys", () => {
    expect(parseDesktopSessionTarget(`agent:main:signal:direct:${A}`)).toEqual({
      kind: "direct",
      agentId: "main",
      peerId: A,
    });
    expect(parseDesktopSessionTarget(`agent:main:signal:default:direct:${A}`)?.kind).toBe("direct");
    expect(parseDesktopSessionTarget("agent:main:signal:group:groupab")).toEqual({
      kind: "group",
      agentId: "main",
      groupId: "groupab",
    });
    for (const key of [
      "agent:main:main",
      `agent:main:direct:${A}`,
      "agent:main:cron:nightly",
      "agent:main:cron:nightly:run:1",
      "agent:main:subagent:abc",
      "agent:main:acp:abc",
      "agent:main:swarm:task:build",
      `agent:main:signal:direct:${A}:thread:1`,
      "agent:main:signal:group:groupab:thread:1",
      "agent:main:telegram:direct:123",
      `agent:main:signal:group:direct:${A}`,
      "",
    ]) {
      expect(parseDesktopSessionTarget(key), key).toBeNull();
    }
  });

  it("A sees A's DM and A's groups only", () => {
    const allowed = (key: string) =>
      isDesktopSessionAllowed({ signalId: A, sessionKey: key, rosters });
    expect(allowed(`agent:main:signal:direct:${A}`)).toBe(true);
    expect(allowed("agent:main:signal:group:groupab")).toBe(true);
    expect(allowed(`agent:main:signal:direct:${B}`)).toBe(false);
    expect(allowed("agent:main:signal:group:groupb")).toBe(false);
    expect(allowed("agent:main:cron:nightly")).toBe(false);
    expect(allowed("agent:main:subagent:abc")).toBe(false);
  });

  it("no roster means no groups (fail closed)", () => {
    expect(
      isDesktopSessionAllowed({
        signalId: A,
        sessionKey: "agent:main:signal:group:groupab",
        rosters: { groupsFor: () => null },
      }),
    ).toBe(false);
  });

  it("canonical Signal ids", () => {
    expect(canonicalDesktopSignalId("uuid:00000000-0000-4000-8000-00000000000A")).toBe(A);
    expect(canonicalDesktopSignalId("*")).toBeNull();
    expect(canonicalDesktopSignalId("")).toBeNull();
  });
});

describe("desktop roster cache (desktop-link §3: listGroups, cached 5 minutes)", () => {
  it("indexes members by uuid and number, skips groups the account left, and expires", async () => {
    let now = 0;
    let groups: unknown[] = [
      {
        id: "GroupAB",
        isMember: true,
        members: [{ uuid: A.slice(5) }, { number: "+15550000002" }],
      },
      { id: "left", isMember: false, members: [{ uuid: A.slice(5) }] },
    ];
    const cache = createDesktopRosterCache({ listGroups: async () => [groups], now: () => now });
    expect(cache.groupsFor(A)).toBeNull();
    await cache.refresh();
    expect([...(cache.groupsFor(A) ?? [])]).toEqual(["groupab"]);
    expect([...(cache.groupsFor("+15550000002") ?? [])]).toEqual(["groupab"]);
    expect([...(cache.groupsFor(B) ?? [])]).toEqual([]);
    groups = [];
    now = 5 * 60 * 1000 - 1;
    expect([...(cache.groupsFor(A) ?? [])]).toEqual(["groupab"]);
    now = 5 * 60 * 1000;
    expect(cache.groupsFor(A)).toBeNull();
  });

  it("a failed listGroups keeps the old data only until the window ends", async () => {
    let now = 0;
    let fail = false;
    const cache = createDesktopRosterCache({
      listGroups: async () => {
        if (fail) {
          throw new Error("daemon down");
        }
        return [[{ id: "g", members: [{ uuid: A.slice(5) }] }]];
      },
      now: () => now,
    });
    await cache.refresh();
    fail = true;
    now = 3 * 60 * 1000;
    await cache.refresh();
    expect(cache.groupsFor(A)?.has("g")).toBe(true);
    now = 5 * 60 * 1000;
    expect(cache.groupsFor(A)).toBeNull();
  });
});

describe("desktop stream redaction (desktop-link §4)", () => {
  it("masks secrets in strings and secret-named fields, keeps everything else whole", () => {
    const long = "y".repeat(50_000);
    const out = redactDesktopValue({
      args: { command: "curl -H 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456'" },
      result: {
        content: [
          { type: "text", text: `${long}\nAWS_SECRET_ACCESS_KEY=abcdEFGHijklMNOPqrstUVWX` },
        ],
        details: {
          apiKey: "short",
          password: "hunter2-but-longer-value",
          maxTokens: 10,
          totalTokens: 5,
        },
      },
    }) as Record<string, Record<string, unknown>>;
    const wire = JSON.stringify(out);
    expect(wire).not.toContain("abcdefghijklmnopqrstuvwxyz123456");
    expect(wire).not.toContain("abcdEFGHijklMNOPqrstUVWX");
    expect(wire).not.toContain("hunter2-but-longer-value");
    expect(wire).toContain(long);
    const details = (out.result as { details: Record<string, unknown> }).details;
    expect(details.apiKey).toBe("***");
    expect(details.maxTokens).toBe(10);
    expect(details.totalTokens).toBe(5);
  });

  it("redacts even when log redaction is configured off", () => {
    // The desktop link always uses mode "tools"; config `logging.redactSensitive` does not apply.
    expect(redactDesktopValue("token=sk-abcdefghijklmnopqrstuvwxyz")).not.toContain(
      "sk-abcdefghijklmnopqrstuvwxyz",
    );
  });
});
