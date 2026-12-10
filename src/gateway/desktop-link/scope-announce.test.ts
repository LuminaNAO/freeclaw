import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import type { DesktopStatus } from "./protocol.js";
import { createDesktopRosterCache, signalAccountSelfIds } from "./rosters.js";
import {
  buildDesktopScope,
  desktopScopeFingerprint,
  resolveDesktopDmSessionKey,
  resolveDesktopGroupSessionKey,
} from "./scope-announce.js";

/** docs/design/desktop-link.md §10: every chat in scope, announced at subscribe. */

const A = "uuid:00000000-0000-4000-8000-00000000000a";
const B = "uuid:00000000-0000-4000-8000-00000000000b";
const AGENT = "uuid:00000000-0000-4000-8000-0000000000ff";
const AGENT_NUMBER = "+15550000099";
const uuidOf = (id: string) => id.slice("uuid:".length);

function status(sessionKey: string): DesktopStatus {
  return {
    sessionKey,
    model: "provider-x/model-y",
    modelAlias: null,
    thinking: "low",
    contextUsed: 10,
    contextLimit: 100,
    compactions: 0,
    queueDepth: 0,
    collaboration: { on: false, source: null, since: null },
    runInProgress: false,
  };
}

describe("shared groups in the roster cache (desktop-link §10)", () => {
  it("keeps only groups that hold both the person and the agent's own account", async () => {
    const cache = createDesktopRosterCache({
      listGroups: async () => [
        {
          accountId: "default",
          selfIds: [AGENT],
          groups: [
            // Agent listed by uuid, person in: shared.
            { id: "Shared+One/=", members: [{ uuid: uuidOf(A) }, { uuid: uuidOf(AGENT) }] },
            // Agent listed by number only, and only its uuid is known here: not recognised.
            {
              id: "SharedTwo",
              members: [{ uuid: uuidOf(A) }, { number: AGENT_NUMBER }],
            },
            // The person is in it, the agent is not: excluded from §10 (still §3 roster data).
            { id: "NoAgent", members: [{ uuid: uuidOf(A) }, { uuid: uuidOf(B) }] },
            // The agent is in it, the person is not.
            { id: "NoPerson", members: [{ uuid: uuidOf(B) }, { uuid: uuidOf(AGENT) }] },
            // signal-cli says the account left: skipped entirely.
            {
              id: "Left",
              isMember: false,
              members: [{ uuid: uuidOf(A) }, { uuid: uuidOf(AGENT) }],
            },
          ],
        },
      ],
      now: () => 0,
    });
    // Self ids from config: uuid first, then the number, canonical.
    expect(signalAccountSelfIds({ accountUuid: uuidOf(AGENT).toUpperCase() })).toEqual([AGENT]);
    expect(cache.sharedGroupsFor(A)).toBeNull();
    await cache.refresh();
    expect(cache.sharedGroupsFor(A)?.map((g) => g.groupId)).toEqual(["Shared+One/="]);

    // With the number configured too, the number-only listing is recognised.
    const withNumber = createDesktopRosterCache({
      listGroups: async () => [
        {
          accountId: "default",
          selfIds: signalAccountSelfIds({ accountUuid: uuidOf(AGENT), account: AGENT_NUMBER }),
          groups: [{ id: "SharedTwo", members: [{ uuid: uuidOf(A) }, { number: AGENT_NUMBER }] }],
        },
      ],
      now: () => 0,
    });
    await withNumber.refresh();
    expect(withNumber.sharedGroupsFor(A)).toEqual([{ groupId: "SharedTwo", accountId: "default" }]);
    expect(cache.sharedGroupsFor(B)?.map((g) => g.groupId)).toEqual(["NoPerson"]);
    expect(cache.groupsFor(A)?.has("noagent")).toBe(true);
  });

  it("isMember: true from the agent's own listGroups counts as the agent being in it", async () => {
    const cache = createDesktopRosterCache({
      listGroups: async () => [[{ id: "g1", isMember: true, members: [{ uuid: uuidOf(A) }] }]],
      now: () => 0,
    });
    await cache.refresh();
    expect(cache.sharedGroupsFor(A)).toEqual([{ groupId: "g1", accountId: null }]);
  });

  it("fails closed: no fresh roster, no shared groups", async () => {
    let now = 0;
    const cache = createDesktopRosterCache({
      listGroups: async () => [[{ id: "g1", isMember: true, members: [{ uuid: uuidOf(A) }] }]],
      now: () => now,
      windowMs: 1000,
    });
    await cache.refresh();
    expect(cache.sharedGroupsFor(A)).toHaveLength(1);
    now = 1000;
    expect(cache.sharedGroupsFor(A)).toBeNull();
  });

  it("calls onRefresh after each successful load only", async () => {
    let fail = false;
    let calls = 0;
    const cache = createDesktopRosterCache({
      listGroups: async () => {
        if (fail) {
          throw new Error("daemon down");
        }
        return [[]];
      },
      onRefresh: () => (calls += 1),
    });
    await cache.refresh();
    fail = true;
    await cache.refresh();
    expect(calls).toBe(1);
  });
});

describe("buildDesktopScope (desktop-link §10)", () => {
  const cfg = {} as OpenClawConfig;
  const rostersFor = (groups: string[]) => ({
    groupsFor: () => new Set(groups.map((g) => g.toLowerCase())),
  });

  it("uses the session keys the gateway routes Signal chats to", () => {
    expect(resolveDesktopDmSessionKey(cfg, A)).toBe(`agent:main:signal:direct:${A}`);
    expect(resolveDesktopGroupSessionKey(cfg, { groupId: "AbC+/=", accountId: null })).toBe(
      "agent:main:signal:group:abc+/=",
    );
    const multi = {
      agents: { list: [{ id: "main" }, { id: "helper", default: true }] },
    } as OpenClawConfig;
    expect(resolveDesktopDmSessionKey(multi, A)).toBe(`agent:helper:signal:direct:${A}`);
  });

  it("lists the DM and every shared group, status only where the session exists", () => {
    const groupOne = "agent:main:signal:group:groupone";
    const scope = buildDesktopScope({
      cfg,
      signalId: A,
      sharedGroups: [
        { groupId: "GroupOne", accountId: "default" },
        { groupId: "GroupTwo", accountId: "default" },
      ],
      rosters: rostersFor(["GroupOne", "GroupTwo"]),
      sessionExists: (key) => key === groupOne,
      readStatus: status,
    });
    expect(scope).toEqual([
      { sessionKey: `agent:main:signal:direct:${A}`, kind: "dm" },
      { sessionKey: groupOne, kind: "group", groupId: "GroupOne", status: status(groupOne) },
      { sessionKey: "agent:main:signal:group:grouptwo", kind: "group", groupId: "GroupTwo" },
    ]);
  });

  it("no roster: the DM only; a group the §3 check refuses is never listed", () => {
    const base = {
      cfg,
      signalId: A,
      sessionExists: () => false,
      readStatus: status,
    };
    expect(
      buildDesktopScope({ ...base, sharedGroups: null, rosters: { groupsFor: () => null } }),
    ).toEqual([{ sessionKey: `agent:main:signal:direct:${A}`, kind: "dm" }]);
    expect(
      buildDesktopScope({
        ...base,
        sharedGroups: [{ groupId: "other", accountId: null }],
        rosters: rostersFor([]),
      }).map((e) => e.kind),
    ).toEqual(["dm"]);
  });

  it("the fingerprint follows the chats in scope, not their status", () => {
    const one = [{ sessionKey: "k1", kind: "dm" as const }];
    expect(desktopScopeFingerprint(one)).toBe(
      desktopScopeFingerprint([{ sessionKey: "k1", kind: "dm", status: status("k1") }]),
    );
    expect(desktopScopeFingerprint(one)).not.toBe(
      desktopScopeFingerprint([...one, { sessionKey: "k2", kind: "group", groupId: "g" }]),
    );
  });
});
