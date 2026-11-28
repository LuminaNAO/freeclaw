import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import { createDesktopLinkStore, hashDesktopPairToken } from "../../gateway/desktop-link/store.js";
import { makeSelfSignedCert, makeTempDir } from "../../gateway/desktop-link/test-helpers.js";
import { createOpenClawTools } from "../openclaw-tools.js";
import { createDesktopPairTool, shouldOfferDesktopPairTool } from "./desktop-pair-tool.js";

const A_UUID = "00000000-0000-4000-8000-00000000000a";
const B_UUID = "00000000-0000-4000-8000-00000000000b";
const A_DM = `agent:main:signal:direct:uuid:${A_UUID}`;
const GROUP = "agent:main:signal:group:placeholder-group";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function setup(overrides?: { enabled?: boolean; allowFrom?: string[] }) {
  const dir = makeTempDir("desktop-pair-tool-");
  dirs.push(dir);
  const tls = makeSelfSignedCert(dir);
  const config = {
    ui: { assistant: { name: "Placeholder Agent" } },
    channels: { signal: { allowFrom: overrides?.allowFrom ?? [`uuid:${A_UUID}`] } },
    gateway: {
      desktopLink: {
        enabled: overrides?.enabled ?? true,
        bind: "127.0.0.1",
        port: 18800,
        tls,
      },
    },
  } as OpenClawConfig;
  const store = createDesktopLinkStore({ dir: path.join(dir, "desktop") });
  return { config, store, dir };
}

async function run(params: {
  config: OpenClawConfig;
  store: ReturnType<typeof createDesktopLinkStore>;
  sessionKey?: string;
  channel?: string;
  groupId?: string | null;
  senderId?: string;
}) {
  const tool = createDesktopPairTool({
    config: params.config,
    store: params.store,
    agentSessionKey: params.sessionKey ?? A_DM,
    agentChannel: params.channel ?? "signal",
    agentGroupId: params.groupId ?? null,
    requesterSenderId: params.senderId ?? `uuid:${A_UUID}`,
  });
  const result = await tool.execute("call-1", {});
  return (result as { details: Record<string, unknown> }).details;
}

describe("desktop_pair tool (desktop-link §2, §5)", () => {
  it("returns the pairing block in a Signal DM for an allowed sender", async () => {
    const { config, store } = setup();
    const out = await run({ config, store });
    expect(out.status).toBe("ok");
    const block = out.block as Record<string, unknown>;
    expect(block).toMatchObject({ v: 1, agent: "Placeholder Agent" });
    expect(block.url).toBe("wss://127.0.0.1:18800/desktop");
    expect(block.fp).toMatch(/^[0-9a-f]{64}$/);
    expect(Buffer.from(String(block.token), "base64url")).toHaveLength(32);
    const now = Date.now() / 1000;
    expect(Number(block.exp)).toBeGreaterThan(now + 590);
    expect(Number(block.exp)).toBeLessThanOrEqual(now + 601);
    expect(String(out.reply)).toMatch(/^```freeclaw-pair\n\{.*\}\n```$/);
    // Only the hash is stored, bound to the DM sender.
    const records = await store.readTokenRecords();
    expect(records).toHaveLength(1);
    expect(records[0].hash).toBe(hashDesktopPairToken(String(block.token)));
    expect(records[0].signalId).toBe(`uuid:${A_UUID}`);
    expect(fs.readFileSync(store.tokensPath, "utf8")).not.toContain(String(block.token));
  });

  it("refuses in a group", async () => {
    const { config, store } = setup();
    expect(
      (await run({ config, store, sessionKey: GROUP, groupId: "placeholder-group" })).reason,
    ).toBe("not-signal-dm");
    expect((await run({ config, store, groupId: "placeholder-group" })).reason).toBe(
      "not-signal-dm",
    );
    expect((await run({ config, store, channel: "telegram" })).reason).toBe("not-signal-dm");
    expect(await store.readTokenRecords()).toEqual([]);
  });

  it("refuses when the link is disabled", async () => {
    const { config, store } = setup({ enabled: false });
    expect((await run({ config, store })).reason).toBe("disabled");
  });

  it("refuses a sender not in allowFrom (and a wildcard does not count)", async () => {
    const { config, store } = setup({ allowFrom: [`uuid:${B_UUID}`] });
    expect((await run({ config, store })).reason).toBe("not-allowed");
    const wildcard = setup({ allowFrom: ["*"] });
    expect((await run({ config: wildcard.config, store: wildcard.store })).reason).toBe(
      "not-allowed",
    );
  });

  it("refuses when the sender is not the DM's peer", async () => {
    const { config, store } = setup({ allowFrom: [`uuid:${A_UUID}`, `uuid:${B_UUID}`] });
    expect((await run({ config, store, senderId: `uuid:${B_UUID}` })).reason).toBe(
      "unknown-sender",
    );
  });

  it("is offered only in a Signal DM with the link enabled", () => {
    const { config } = setup();
    const base = { config, agentChannel: "signal", requesterSenderId: `uuid:${A_UUID}` };
    expect(shouldOfferDesktopPairTool({ ...base, agentSessionKey: A_DM })).toBe(true);
    expect(shouldOfferDesktopPairTool({ ...base, agentSessionKey: GROUP })).toBe(false);
    expect(
      shouldOfferDesktopPairTool({ ...base, agentSessionKey: A_DM, agentChannel: "telegram" }),
    ).toBe(false);
    expect(shouldOfferDesktopPairTool({ ...base, agentSessionKey: "agent:main:main" })).toBe(false);
    const off = setup({ enabled: false });
    expect(shouldOfferDesktopPairTool({ ...base, config: off.config, agentSessionKey: A_DM })).toBe(
      false,
    );
    const names = (key: string, cfg = config) =>
      createOpenClawTools({
        config: cfg,
        agentSessionKey: key,
        agentChannel: "signal",
        requesterSenderId: `uuid:${A_UUID}`,
      }).map((tool) => tool.name);
    expect(names(A_DM)).toContain("desktop_pair");
    expect(names(GROUP)).not.toContain("desktop_pair");
    expect(names(A_DM, off.config)).not.toContain("desktop_pair");
  });
});
