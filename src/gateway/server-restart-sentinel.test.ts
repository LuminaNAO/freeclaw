import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  resolveSessionAgentId: vi.fn(() => "agent-from-key"),
  consumeRestartSentinel: vi.fn(async () => ({
    payload: {
      sessionKey: "agent:main:main",
      deliveryContext: {
        channel: "whatsapp",
        to: "+15550002",
        accountId: "acct-2",
      },
    },
  })),
  formatRestartSentinelMessage: vi.fn(() => "restart message"),
  summarizeRestartSentinel: vi.fn(() => "restart summary"),
  resolveMainSessionKeyFromConfig: vi.fn(() => "agent:main:main"),
  parseSessionThreadInfo: vi.fn(() => ({ baseSessionKey: null, threadId: undefined })),
  loadSessionEntry: vi.fn(() => ({ cfg: {}, entry: {} })),
  resolveAnnounceTargetFromKey: vi.fn(() => null),
  deliveryContextFromSession: vi.fn(() => undefined),
  mergeDeliveryContext: vi.fn((a?: Record<string, unknown>, b?: Record<string, unknown>) => ({
    ...b,
    ...a,
  })),
  normalizeChannelId: vi.fn((channel: string) => channel),
  resolveOutboundTarget: vi.fn(() => ({ ok: true as const, to: "+15550002" })),
  deliverOutboundPayloads: vi.fn(async () => []),
  enqueueSystemEvent: vi.fn(),
  resolveKeyDerivedAnnounceTarget: vi.fn(async (): Promise<Record<string, unknown> | null> => null),
}));

vi.mock("../agents/tools/key-derived-target.js", () => ({
  resolveKeyDerivedAnnounceTarget: mocks.resolveKeyDerivedAnnounceTarget,
}));

vi.mock("../agents/agent-scope.js", () => ({
  resolveSessionAgentId: mocks.resolveSessionAgentId,
}));

vi.mock("../infra/restart-sentinel.js", () => ({
  consumeRestartSentinel: mocks.consumeRestartSentinel,
  formatRestartSentinelMessage: mocks.formatRestartSentinelMessage,
  summarizeRestartSentinel: mocks.summarizeRestartSentinel,
}));

vi.mock("../config/sessions.js", () => ({
  resolveMainSessionKeyFromConfig: mocks.resolveMainSessionKeyFromConfig,
}));

vi.mock("../config/sessions/delivery-info.js", () => ({
  parseSessionThreadInfo: mocks.parseSessionThreadInfo,
}));

vi.mock("./session-utils.js", () => ({
  loadSessionEntry: mocks.loadSessionEntry,
}));

vi.mock("../agents/tools/sessions-send-helpers.js", () => ({
  resolveAnnounceTargetFromKey: mocks.resolveAnnounceTargetFromKey,
}));

vi.mock("../utils/delivery-context.js", () => ({
  deliveryContextFromSession: mocks.deliveryContextFromSession,
  mergeDeliveryContext: mocks.mergeDeliveryContext,
}));

vi.mock("../channels/plugins/index.js", () => ({
  normalizeChannelId: mocks.normalizeChannelId,
}));

vi.mock("../infra/outbound/targets.js", () => ({
  resolveOutboundTarget: mocks.resolveOutboundTarget,
}));

vi.mock("../infra/outbound/deliver.js", () => ({
  deliverOutboundPayloads: mocks.deliverOutboundPayloads,
}));

vi.mock("../infra/system-events.js", () => ({
  enqueueSystemEvent: mocks.enqueueSystemEvent,
}));

const { scheduleRestartSentinelWake, deliverRestartFailure } =
  await import("./server-restart-sentinel.js");

describe("scheduleRestartSentinelWake", () => {
  it("forwards session context to outbound delivery", async () => {
    await scheduleRestartSentinelWake({ deps: {} as never });

    expect(mocks.deliverOutboundPayloads).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: "whatsapp",
        to: "+15550002",
        session: { key: "agent:main:main", agentId: "agent-from-key" },
      }),
    );
    expect(mocks.enqueueSystemEvent).not.toHaveBeenCalled();
  });

  it("resolves a Signal group id read from a lowercased key instead of sending to it", async () => {
    const keyGroup = "q2fzzvnlbnnpdgl2zuddcm91cel=";
    const realGroup = "Q2FzZVNlbnNpdGl2ZUdyb3VwSWQ=";
    const sessionKey = `agent:main:signal:group:${keyGroup}`;
    mocks.consumeRestartSentinel.mockResolvedValueOnce({
      payload: { sessionKey } as never,
    });
    mocks.deliveryContextFromSession.mockReturnValueOnce(undefined);
    mocks.resolveAnnounceTargetFromKey.mockReturnValueOnce({
      channel: "signal",
      to: `group:${keyGroup}`,
      caseFoldedGroupId: keyGroup,
    } as never);
    mocks.resolveKeyDerivedAnnounceTarget.mockResolvedValueOnce({
      channel: "signal",
      to: `group:${realGroup}`,
    });
    mocks.resolveOutboundTarget.mockImplementationOnce(((params: { to: string }) => ({
      ok: true as const,
      to: params.to,
    })) as never);
    mocks.deliverOutboundPayloads.mockClear();

    await scheduleRestartSentinelWake({ deps: {} as never });

    expect(mocks.resolveKeyDerivedAnnounceTarget).toHaveBeenCalledTimes(1);
    expect(mocks.deliverOutboundPayloads).toHaveBeenCalledWith(
      expect.objectContaining({ channel: "signal", to: `group:${realGroup}` }),
    );
  });

  it("falls back to a system event when the group cannot be resolved", async () => {
    const keyGroup = "q2fzzvnlbnnpdgl2zuddcm91cel=";
    const sessionKey = `agent:main:signal:group:${keyGroup}`;
    mocks.consumeRestartSentinel.mockResolvedValueOnce({
      payload: { sessionKey } as never,
    });
    mocks.deliveryContextFromSession.mockReturnValueOnce(undefined);
    mocks.resolveAnnounceTargetFromKey.mockReturnValueOnce({
      channel: "signal",
      to: `group:${keyGroup}`,
      caseFoldedGroupId: keyGroup,
    } as never);
    mocks.resolveKeyDerivedAnnounceTarget.mockResolvedValueOnce(null);
    mocks.deliverOutboundPayloads.mockClear();
    mocks.enqueueSystemEvent.mockClear();

    await scheduleRestartSentinelWake({ deps: {} as never });

    expect(mocks.deliverOutboundPayloads).not.toHaveBeenCalled();
    expect(mocks.enqueueSystemEvent).toHaveBeenCalledWith("restart message", { sessionKey });
  });

  it("does not resolve the key's group when the session recorded its delivery target", async () => {
    const keyGroup = "q2fzzvnlbnnpdgl2zuddcm91cel=";
    const realGroup = "Q2FzZVNlbnNpdGl2ZUdyb3VwSWQ=";
    mocks.consumeRestartSentinel.mockResolvedValueOnce({
      payload: { sessionKey: `agent:main:signal:group:${keyGroup}` } as never,
    });
    mocks.deliveryContextFromSession.mockReturnValueOnce({
      channel: "signal",
      to: `group:${realGroup}`,
    } as never);
    mocks.resolveAnnounceTargetFromKey.mockReturnValueOnce({
      channel: "signal",
      to: `group:${keyGroup}`,
      caseFoldedGroupId: keyGroup,
    } as never);
    mocks.resolveOutboundTarget.mockImplementationOnce(((params: { to: string }) => ({
      ok: true as const,
      to: params.to,
    })) as never);
    mocks.resolveKeyDerivedAnnounceTarget.mockClear();
    mocks.deliverOutboundPayloads.mockClear();

    await scheduleRestartSentinelWake({ deps: {} as never });

    expect(mocks.resolveKeyDerivedAnnounceTarget).not.toHaveBeenCalled();
    expect(mocks.deliverOutboundPayloads).toHaveBeenCalledWith(
      expect.objectContaining({ to: `group:${realGroup}` }),
    );
  });
});

it("delivers a failure directly to the original account and Slack thread without a gateway queue", async () => {
  mocks.resolveOutboundTarget.mockReturnValueOnce({ ok: true, to: "C123" });
  await deliverRestartFailure(
    {
      kind: "restart",
      status: "ok",
      ts: 1,
      sessionKey: "agent:main:slack:channel:c123:thread:12.34",
      deliveryContext: { channel: "slack", to: "C123", accountId: "workspace" },
      threadId: "12.34",
    },
    "restart failed",
  );
  expect(mocks.deliverOutboundPayloads).toHaveBeenLastCalledWith(
    expect.objectContaining({
      channel: "slack",
      to: "C123",
      accountId: "workspace",
      replyToId: "12.34",
      threadId: undefined,
      skipQueue: true,
      payloads: [{ text: "restart failed" }],
    }),
  );
});
