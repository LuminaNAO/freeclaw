import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Fixtures only: a temp session store and a stubbed listGroups; the gateway call is mocked.
const GROUP_ID = "Q2FzZVNlbnNpdGl2ZUdyb3VwSWQ+/Zz=";
const KEY = `agent:main:signal:group:${GROUP_ID.toLowerCase()}`;

const callGatewayMock = vi.fn();
vi.mock("../../gateway/call.js", () => ({
  callGateway: (opts: unknown) => callGatewayMock(opts),
}));

let storeDir = "";
vi.mock("../../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../config/config.js")>();
  return {
    ...actual,
    loadConfig: () => ({ session: { store: path.join(storeDir, "sessions.json") } }),
  };
});

const { createCronTool } = await import("./cron-tool.js");

function writeStore(entries: Record<string, unknown>) {
  fs.writeFileSync(path.join(storeDir, "sessions.json"), JSON.stringify(entries), "utf-8");
}

async function addAndReadDelivery(listSignalGroups: () => Promise<unknown>) {
  const tool = createCronTool({ agentSessionKey: KEY }, { listSignalGroups });
  await tool.execute("call", {
    action: "add",
    job: {
      name: "reminder",
      schedule: { at: new Date(123).toISOString() },
      payload: { kind: "agentTurn", message: "hello" },
    },
  });
  const call = callGatewayMock.mock.calls[0]?.[0] as {
    params?: { delivery?: Record<string, unknown> };
  };
  return call?.params?.delivery;
}

describe("cron tool: Signal group delivery inferred from a lowercased session key", () => {
  beforeAll(() => {
    storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-cron-signal-"));
  });
  afterAll(() => {
    fs.rmSync(storeDir, { recursive: true, force: true });
  });
  beforeEach(() => {
    callGatewayMock.mockReset();
    callGatewayMock.mockResolvedValue({ ok: true });
    writeStore({});
  });

  it("uses the session's deliveryContext.to", async () => {
    writeStore({
      [KEY]: {
        sessionId: "s1",
        updatedAt: 1,
        deliveryContext: { channel: "signal", to: `group:${GROUP_ID}`, accountId: "work" },
      },
    });
    const listSignalGroups = vi.fn(async () => []);
    await expect(addAndReadDelivery(listSignalGroups)).resolves.toEqual({
      mode: "announce",
      channel: "signal",
      to: `group:${GROUP_ID}`,
      accountId: "work",
    });
    expect(listSignalGroups).not.toHaveBeenCalled();
  });

  it("restores the id's case from listGroups when only the key is known", async () => {
    await expect(addAndReadDelivery(async () => [{ id: GROUP_ID }])).resolves.toEqual({
      mode: "announce",
      channel: "signal",
      to: `group:${GROUP_ID}`,
    });
  });

  it("refuses an ambiguous match and creates no job", async () => {
    await expect(
      addAndReadDelivery(async () => [
        { id: GROUP_ID },
        { id: "q2FzZVNlbnNpdGl2ZUdyb3VwSWQ+/zZ=" },
      ]),
    ).rejects.toThrow(/refusing to pick one/);
    expect(callGatewayMock).not.toHaveBeenCalled();
  });
});
