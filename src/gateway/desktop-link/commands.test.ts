import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions.js";
import { makeTempDir } from "./test-helpers.js";

/** docs/design/desktop-link.md §8: the command runner (the chat commands' own code paths). */

const mocks = vi.hoisted(() => ({
  compact: vi.fn(),
  runActive: vi.fn((_sessionId: string) => false),
  sendSignal: vi.fn(),
  deliver: vi.fn(),
  loaded: null as null | {
    cfg: OpenClawConfig;
    storePath: string;
    store: Record<string, SessionEntry>;
    entry?: SessionEntry;
    canonicalKey: string;
  },
}));

vi.mock("../../agents/pi-embedded.js", () => ({
  compactEmbeddedPiSession: (...args: unknown[]) => mocks.compact(...args),
  isEmbeddedPiRunActive: (id: string) => mocks.runActive(id),
  resolveEmbeddedSessionLane: (key: string) => `session:${key.trim()}`,
}));
vi.mock("../../signal/send.js", () => ({
  sendMessageSignal: (...args: unknown[]) => mocks.sendSignal(...args),
}));
vi.mock("../../infra/outbound/deliver.js", () => ({
  deliverOutboundPayloads: (...args: unknown[]) => mocks.deliver(...args),
}));
vi.mock("../session-utils.js", () => ({
  loadSessionEntry: (key: string) => {
    const loaded = mocks.loaded!;
    return { ...loaded, entry: loaded.store[key], canonicalKey: key, legacyKey: undefined };
  },
}));

const { readDesktopSessionStatus } = await import("./session-status.js");
const { runDesktopCommand, DESKTOP_COMMAND_BUSY_TEXT } = await import("./commands.js");
const { enqueueCommandInLane } = await import("../../process/command-queue.js");
const { peekSystemEvents, resetSystemEventsForTest } = await import("../../infra/system-events.js");

const A = "uuid:00000000-0000-4000-8000-00000000000a";
const A_DM = `agent:main:signal:direct:${A}`;
const GROUP = "agent:main:signal:group:groupab";

let dir: string;
let storePath: string;

function setup(entries: Record<string, Partial<SessionEntry>>, cfg?: Partial<OpenClawConfig>) {
  const store: Record<string, SessionEntry> = {};
  for (const [key, entry] of Object.entries(entries)) {
    store[key] = { sessionId: `sid-${key.length}`, updatedAt: 1_700_000_000_000, ...entry };
  }
  fs.writeFileSync(storePath, JSON.stringify(store));
  mocks.loaded = {
    cfg: {
      agents: {
        defaults: {
          model: { primary: "provider-a/model-one" },
          models: { "provider-a/model-one": { alias: "one" } },
          workspace: dir,
        },
      },
      channels: { signal: { allowFrom: [A] } },
      ...cfg,
    } as OpenClawConfig,
    storePath,
    store,
    canonicalKey: "",
  };
}

beforeEach(() => {
  dir = makeTempDir("desktop-commands-");
  storePath = path.join(dir, "sessions.json");
  mocks.compact.mockReset();
  mocks.runActive.mockReset().mockReturnValue(false);
  mocks.sendSignal.mockReset();
  mocks.deliver.mockReset();
  resetSystemEventsForTest();
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("desktop commands (desktop-link §8)", () => {
  it("compact runs the /compact path and answers with its short line, posting nothing", async () => {
    setup({ [A_DM]: { totalTokens: 90_000, totalTokensFresh: true, compactionCount: 2 } });
    mocks.compact.mockResolvedValue({
      ok: true,
      compacted: true,
      result: { tokensBefore: 90_000, tokensAfter: 12_000 },
    });
    const res = await runDesktopCommand({ sessionKey: A_DM, command: "compact", signalId: A });
    expect(res.ok).toBe(true);
    expect(res.text).toMatch(/^⚙️ Compacted \(90k → 12k\) • Context 12k\//);
    expect(mocks.compact).toHaveBeenCalledOnce();
    expect(mocks.compact.mock.calls[0][0]).toMatchObject({
      sessionKey: A_DM,
      sessionId: `sid-${A_DM.length}`,
      trigger: "manual",
      messageChannel: "signal",
      provider: "provider-a",
      model: "model-one",
      senderIsOwner: true,
    });
    // The session continues: the count goes up and the summary line is noted for the next turn.
    const stored = JSON.parse(fs.readFileSync(storePath, "utf8")) as Record<string, SessionEntry>;
    expect(stored[A_DM].compactionCount).toBe(3);
    expect(peekSystemEvents(A_DM)).toEqual([res.text.replace(/^⚙️ /, "")]);
    // Nothing is posted to the Signal chat.
    expect(mocks.sendSignal).not.toHaveBeenCalled();
    expect(mocks.deliver).not.toHaveBeenCalled();
  });

  it("a failed compaction answers ok=false with the /compact line", async () => {
    setup({ [A_DM]: {} });
    mocks.compact.mockResolvedValue({ ok: false, compacted: false, reason: "no model" });
    const res = await runDesktopCommand({ sessionKey: A_DM, command: "compact", signalId: A });
    expect(res).toMatchObject({ ok: false });
    expect(res.text).toMatch(/^⚙️ Compaction failed: no model • /);
  });

  it("compact is refused while a run of that session is in progress", async () => {
    setup({ [A_DM]: {} });
    mocks.runActive.mockReturnValue(true);
    expect(await runDesktopCommand({ sessionKey: A_DM, command: "compact", signalId: A })).toEqual({
      ok: false,
      text: DESKTOP_COMMAND_BUSY_TEXT,
    });

    // Work queued on the session lane counts as a run in progress too.
    mocks.runActive.mockReturnValue(false);
    let release!: () => void;
    const busy = enqueueCommandInLane(
      `session:${A_DM}`,
      () => new Promise<void>((resolve) => (release = resolve)),
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(await runDesktopCommand({ sessionKey: A_DM, command: "compact", signalId: A })).toEqual({
      ok: false,
      text: DESKTOP_COMMAND_BUSY_TEXT,
    });
    release();
    await busy;
    expect(mocks.compact).not.toHaveBeenCalled();
    expect(mocks.sendSignal).not.toHaveBeenCalled();
  });

  it.each([
    ["removed provider", "retired", "old", {}, "wide", 1_000_000],
    ["changed ID", "local", "old", {}, "wide", 1_000_000],
    ["stale window", "local", "wide", {}, "wide", 1_000_000],
    [
      "disallowed pin",
      "local",
      "old",
      { providerOverride: "local", modelOverride: "old" },
      "wide",
      1_000_000,
    ],
    [
      "valid pin",
      "retired",
      "old",
      { providerOverride: "local", modelOverride: "small" },
      "small",
      200_000,
    ],
    ["session cap", "retired", "old", { contextLimit: 400_000 }, "wide", 400_000],
    ["agent cap", "retired", "old", {}, "wide", 500_000],
  ] as const)(
    "keeps live and command status aligned: %s",
    async (scenario, modelProvider, model, overrides, expected, limit) => {
      const key = GROUP.replace("agent:main:", "agent:other:");
      setup(
        {
          [key]: {
            modelProvider,
            model,
            contextTokens: 200_000,
            totalTokens: 250_000,
            totalTokensFresh: true,
            ...overrides,
          },
        },
        {
          agents: {
            defaults: {
              model: { primary: "local/small" },
              models: { "local/wide": { alias: "wide" }, "local/small": { alias: "small" } },
              contextTokens: scenario === "agent cap" ? 500_000 : undefined,
            },
            list: [{ id: "main" }, { id: "other", model: "local/wide" }],
          },
          models: {
            providers: {
              local: {
                baseUrl: "https://example.invalid",
                models: ["small", "wide"].map((id) => ({
                  id,
                  name: id,
                  contextWindow: id === "wide" ? 1_000_000 : 200_000,
                  reasoning: false,
                  input: ["text"],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  maxTokens: 4096,
                })),
              },
            },
          },
        },
      );
      const { cfg, store } = mocks.loaded!;
      const before = structuredClone(store);
      const fields = {
        model: `local/${expected}`,
        modelAlias: expected,
        contextUsed: 250_000,
        contextLimit: limit,
      };
      expect(readDesktopSessionStatus(key, cfg, store[key])).toMatchObject(fields);
      const res = await runDesktopCommand({ sessionKey: key, command: "status", signalId: A });
      expect(res.status).toMatchObject(fields);
      expect(res.text).toContain(`Model: local/${expected}`);
      expect(res.text).toContain(
        `Context: 250k/${limit === 1_000_000 ? "1.0m" : `${limit / 1000}k`}`,
      );
      expect(store).toEqual(before);
      expect(JSON.parse(fs.readFileSync(storePath, "utf8"))).toEqual(before);
    },
  );

  it("status returns the /status data structured and as one plain block", async () => {
    setup({
      [GROUP]: {
        totalTokens: 50_000,
        totalTokensFresh: true,
        compactionCount: 4,
        thinkingLevel: "low",
        updatedAt: 1_700_000_123_000,
        chatType: "group",
      },
    });
    const res = await runDesktopCommand({ sessionKey: GROUP, command: "status", signalId: A });
    expect(res.ok).toBe(true);
    expect(res.status).toEqual({
      sessionKey: GROUP,
      model: "provider-a/model-one",
      modelAlias: "one",
      thinking: "low",
      contextUsed: 50_000,
      contextLimit: expect.any(Number),
      compactions: 4,
      queueDepth: 0,
      lastRunAt: 1_700_000_123_000,
      runInProgress: false,
      collaboration: { on: false, source: null, since: null },
    });
    expect(res.text).toContain(`Session: ${GROUP}`);
    expect(res.text).toContain("provider-a/model-one");
    expect(res.text).toContain("Compactions: 4");
    expect(res.text).toContain("Run in progress: no");
    expect(res.text).toContain("Collaboration: off");
    expect(mocks.sendSignal).not.toHaveBeenCalled();
    expect(mocks.deliver).not.toHaveBeenCalled();

    mocks.runActive.mockReturnValue(true);
    const busy = await runDesktopCommand({ sessionKey: GROUP, command: "status", signalId: A });
    expect(busy.status?.runInProgress).toBe(true);
    expect(busy.text).toContain("Run in progress: yes");
  });

  it("a chat without a session answers plainly", async () => {
    setup({});
    expect(
      await runDesktopCommand({ sessionKey: A_DM, command: "status", signalId: A }),
    ).toMatchObject({ ok: false, text: "this chat has no session yet" });
  });
});

describe("desktop model commands (§11)", () => {
  it("lists only allowed choices and switches through /model with status, hooks and persistence", async () => {
    setup({ [A_DM]: {} });
    mocks.loaded!.cfg.agents!.defaults!.models!["provider-b/model-two"] = { alias: "two" };
    const before = await runDesktopCommand({ sessionKey: A_DM, signalId: A, command: "models" });
    expect(before).toMatchObject({
      ok: true,
      current: "provider-a/model-one",
      choices: [
        { key: "provider-a/model-one", alias: "one" },
        { key: "provider-b/model-two", alias: "two" },
      ],
    });
    expect(before.text).toMatch(/^Current: provider-a\/model-one/);
    const switched = await runDesktopCommand({
      sessionKey: A_DM,
      signalId: A,
      command: "set-model",
      model: "two",
    });
    expect(switched).toMatchObject({
      ok: true,
      status: { model: "provider-b/model-two", modelAlias: "two" },
    });
    expect(JSON.parse(fs.readFileSync(storePath, "utf8"))[A_DM]).toMatchObject({
      providerOverride: "provider-b",
      modelOverride: "model-two",
    });
    expect(peekSystemEvents(A_DM).join(" ")).toContain("provider-b/model-two");
    expect(
      (await runDesktopCommand({ sessionKey: A_DM, signalId: A, command: "models" })).current,
    ).toBe("provider-b/model-two");
    expect(mocks.sendSignal).not.toHaveBeenCalled();
    expect(mocks.deliver).not.toHaveBeenCalled();
  });

  it("rejects forbidden, missing and command-injected models and busy sessions without mutation", async () => {
    setup({ [A_DM]: {} });
    for (const model of [
      undefined,
      "",
      "provider-x/forbidden",
      "one\n/elevated full",
      "one /elevated full",
    ]) {
      expect(
        (await runDesktopCommand({ sessionKey: A_DM, signalId: A, command: "set-model", model }))
          .ok,
      ).toBe(false);
    }
    mocks.runActive.mockReturnValue(true);
    expect(
      await runDesktopCommand({
        sessionKey: A_DM,
        signalId: A,
        command: "set-model",
        model: "one",
      }),
    ).toEqual({ ok: false, text: DESKTOP_COMMAND_BUSY_TEXT });
    expect(mocks.loaded!.store[A_DM].modelOverride).toBeUndefined();
    expect(mocks.loaded!.store[A_DM].elevatedLevel).toBeUndefined();
  });

  it("applies the same human command authorization to both model commands", async () => {
    setup(
      { [A_DM]: {} },
      { commands: { allowFrom: { signal: ["uuid:00000000-0000-4000-8000-00000000000b"] } } },
    );
    for (const command of ["models", "set-model"] as const) {
      expect(
        (await runDesktopCommand({ sessionKey: A_DM, signalId: A, command, model: "one" })).ok,
      ).toBe(false);
    }
  });
});
