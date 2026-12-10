import { beforeEach, describe, expect, it, vi } from "vitest";

// Fixtures only: the gateway session list and the daemon's listGroups are mocked.
const GROUP_ID = "Q2FzZVNlbnNpdGl2ZUdyb3VwSWQ+/Zz=";
const KEY = `agent:main:signal:group:${GROUP_ID.toLowerCase()}`;

const callGatewayMock = vi.fn();
vi.mock("../../gateway/call.js", () => ({
  callGateway: (opts: unknown) => callGatewayMock(opts),
}));

const signalRpcRequestMock = vi.fn();
vi.mock("../../signal/client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../signal/client.js")>();
  return {
    ...actual,
    signalRpcRequest: (...args: unknown[]) => signalRpcRequestMock(...args),
  };
});

vi.mock("../../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../config/config.js")>();
  return {
    ...actual,
    loadConfig: () => ({
      channels: { signal: { httpUrl: "http://signal.invalid", account: "+15550000" } },
    }),
  };
});

const { resolveAnnounceTarget } = await import("./sessions-announce-target.js");
const { resolveAnnounceTargetFromKey } = await import("./sessions-send-helpers.js");
const { resolveKeyDerivedAnnounceTarget } = await import("./key-derived-target.js");

describe("Signal group targets derived from a lowercased session key", () => {
  beforeEach(() => {
    callGatewayMock.mockReset();
    signalRpcRequestMock.mockReset();
  });

  it("marks the folded group id instead of passing it off as a target", () => {
    expect(resolveAnnounceTargetFromKey(KEY)).toMatchObject({
      channel: "signal",
      caseFoldedGroupId: GROUP_ID.toLowerCase(),
    });
    expect(resolveAnnounceTargetFromKey("agent:main:discord:group:dev")).not.toHaveProperty(
      "caseFoldedGroupId",
    );
  });

  it("prefers the session's deliveryContext.to", async () => {
    callGatewayMock.mockResolvedValueOnce({
      sessions: [
        {
          key: KEY,
          deliveryContext: { channel: "signal", to: `group:${GROUP_ID}`, accountId: "default" },
        },
      ],
    });
    await expect(resolveAnnounceTarget({ sessionKey: KEY, displayKey: KEY })).resolves.toEqual({
      channel: "signal",
      to: `group:${GROUP_ID}`,
      accountId: "default",
    });
    expect(signalRpcRequestMock).not.toHaveBeenCalled();
  });

  it("resolves the id case-insensitively against listGroups when only the key is known", async () => {
    callGatewayMock.mockResolvedValueOnce({ sessions: [] });
    signalRpcRequestMock.mockResolvedValueOnce([{ id: "T3RoZXI=" }, { id: GROUP_ID }]);
    await expect(resolveAnnounceTarget({ sessionKey: KEY, displayKey: KEY })).resolves.toEqual({
      channel: "signal",
      to: `group:${GROUP_ID}`,
    });
    expect(signalRpcRequestMock).toHaveBeenCalledWith(
      "listGroups",
      { account: "+15550000" },
      expect.objectContaining({ baseUrl: expect.any(String) }),
    );
  });

  it("refuses an ambiguous or unknown group (no target, nothing sent)", async () => {
    callGatewayMock.mockResolvedValue({ sessions: [] });
    signalRpcRequestMock.mockResolvedValueOnce([
      { id: GROUP_ID },
      { id: "q2FzZVNlbnNpdGl2ZUdyb3VwSWQ+/zZ=" },
    ]);
    await expect(resolveAnnounceTarget({ sessionKey: KEY, displayKey: KEY })).resolves.toBeNull();
    signalRpcRequestMock.mockResolvedValueOnce([]);
    await expect(resolveAnnounceTarget({ sessionKey: KEY, displayKey: KEY })).resolves.toBeNull();
  });

  it("leaves other targets untouched", async () => {
    const target = { channel: "telegram", to: "-100123" };
    await expect(resolveKeyDerivedAnnounceTarget({ cfg: {}, target })).resolves.toBe(target);
  });

  it("reports why it refused", async () => {
    const onRefused = vi.fn();
    const target = resolveAnnounceTargetFromKey(KEY);
    expect(target).not.toBeNull();
    await expect(
      resolveKeyDerivedAnnounceTarget({
        cfg: {},
        target: target!,
        listGroupsFn: async () => [],
        onRefused,
      }),
    ).resolves.toBeNull();
    expect(onRefused).toHaveBeenCalledWith(expect.stringContaining("no Signal group"));
  });
});
