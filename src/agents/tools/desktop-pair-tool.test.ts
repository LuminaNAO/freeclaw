import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import { createDesktopLinkStore, hashDesktopPairToken } from "../../gateway/desktop-link/store.js";
import {
  makeDeviceKeyPair,
  makeSelfSignedCert,
  makeTempDir,
} from "../../gateway/desktop-link/test-helpers.js";
import { createOpenClawTools } from "../openclaw-tools.js";
import {
  cleanDesktopAgentName,
  createDesktopPairTool,
  shouldOfferDesktopPairTool,
} from "./desktop-pair-tool.js";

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

function setup(overrides?: { enabled?: boolean; allowFrom?: string[]; name?: string }) {
  const dir = makeTempDir("desktop-pair-tool-");
  dirs.push(dir);
  const tls = makeSelfSignedCert(dir);
  const config = {
    ui: { assistant: { name: overrides?.name ?? "Placeholder Agent" } },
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
  signalDeviceId?: number;
  sendSignal?: ReturnType<typeof vi.fn>;
}) {
  const sendSignal = params.sendSignal ?? vi.fn(async () => ({ messageId: "1", timestamp: 1 }));
  const tool = createDesktopPairTool({
    sendSignal: sendSignal as never,
    config: params.config,
    store: params.store,
    agentSessionKey: params.sessionKey ?? A_DM,
    agentChannel: params.channel ?? "signal",
    agentGroupId: params.groupId ?? null,
    requesterSenderId: params.senderId ?? `uuid:${A_UUID}`,
    requesterSignalDeviceId: params.signalDeviceId,
  });
  const result = (await tool.execute("call-1", {})) as {
    details: Record<string, unknown>;
    content: Array<{ type: string; text?: string }>;
  };
  return Object.assign(result.details, {
    sendSignal,
    modelText: result.content.map((part) => part.text ?? "").join("\n"),
  });
}

type SendCall = [
  string,
  string,
  {
    accountId?: string;
    textMode?: string;
    attachmentData?: { fileName: string; contentType: string; data: Buffer };
  },
];

function sentBlock(sendSignal: ReturnType<typeof vi.fn>): Record<string, unknown> {
  expect(sendSignal).toHaveBeenCalledTimes(1);
  const [, , opts] = sendSignal.mock.calls[0] as SendCall;
  return JSON.parse(opts.attachmentData?.data.toString("utf8") ?? "null");
}

describe("desktop_pair tool (desktop-link §2, §5)", () => {
  it("sends one attachment message with the pairing block to the requesting DM (§2.1)", async () => {
    const { config, store } = setup();
    const out = await run({ config, store });
    expect(out.sendSignal).toHaveBeenCalledTimes(1);
    const [to, body, opts] = out.sendSignal.mock.calls[0] as SendCall;
    expect(to).toBe(`uuid:${A_UUID}`);
    expect(body).toBe("FreeClaw Desktop pairing");
    expect(opts.accountId).toBe("default");
    expect(opts.textMode).toBe("plain");
    expect(opts.attachmentData?.fileName).toBe("freeclaw-pair.json");
    expect(opts.attachmentData?.contentType).toBe("application/vnd.freeclaw-pair+json");
    const block = sentBlock(out.sendSignal);
    expect(Object.keys(block).toSorted()).toEqual(["agent", "exp", "fp", "token", "url", "v"]);
    expect(block).toMatchObject({ v: 1, agent: "Placeholder Agent" });
    expect(block.url).toBe("wss://127.0.0.1:18800/desktop");
    expect(block.fp).toMatch(/^[0-9a-f]{64}$/);
    expect(Buffer.from(String(block.token), "base64url")).toHaveLength(32);
    const now = Date.now() / 1000;
    expect(Number(block.exp)).toBeGreaterThan(now + 590);
    expect(Number(block.exp)).toBeLessThanOrEqual(now + 601);
    // Only the hash is stored, bound to the DM sender.
    const records = await store.readTokenRecords();
    expect(records).toHaveLength(1);
    expect(records[0].hash).toBe(hashDesktopPairToken(String(block.token)));
    expect(records[0].signalId).toBe(`uuid:${A_UUID}`);
    expect(records[0].usedAtMs).toBeUndefined();
    expect(fs.readFileSync(store.tokensPath, "utf8")).not.toContain(String(block.token));
    // The sent token can be claimed.
    const { deviceKey } = makeDeviceKeyPair();
    expect((await store.claimPairToken({ token: block.token, deviceKey })).ok).toBe(true);
  });

  it("gives the model no token and no block (§2.1)", async () => {
    const { config, store } = setup();
    const out = await run({ config, store });
    const block = sentBlock(out.sendSignal);
    const { sendSignal: _send, modelText, ...details } = out;
    expect(details).toEqual({
      sent: true,
      pairing: "untargeted",
      agent: "Placeholder Agent",
      expiresAt: new Date(Number(block.exp) * 1000).toISOString(),
      instruction:
        "Tell the person, in one short sentence, that their desktop is pairing; do not repeat any code.",
    });
    for (const text of [modelText, JSON.stringify(details)]) {
      expect(text).not.toContain(String(block.token));
      expect(text).not.toContain(String(block.fp));
      expect(text).not.toContain("freeclaw-pair");
    }
  });

  it("uses the clean agent name in the block (§2.1)", async () => {
    const { config, store } = setup({ name: "Test Claw (given by X, date)" });
    const out = await run({ config, store });
    expect(sentBlock(out.sendSignal).agent).toBe("Test Claw");
    expect(out.agent).toBe("Test Claw");
  });

  it("a send failure returns a plain error and burns the token (§2.1)", async () => {
    const { config, store } = setup();
    const sendSignal = vi.fn(async () => {
      throw new Error("Signal RPC -1: boom");
    });
    const out = await run({ config, store, sendSignal });
    expect(sendSignal).toHaveBeenCalledTimes(1);
    const block = sentBlock(sendSignal);
    expect(out.sent).toBe(false);
    expect(typeof out.error).toBe("string");
    expect(out.modelText).not.toContain(String(block.token));
    expect(out.modelText).not.toContain("boom");
    const records = await store.readTokenRecords();
    expect(records).toHaveLength(1);
    expect(records[0].usedAtMs).toBeTypeOf("number");
    const { deviceKey } = makeDeviceKeyPair();
    expect(await store.claimPairToken({ token: block.token, deviceKey })).toEqual({
      ok: false,
      reason: "used-token",
    });
  });

  it("refuses in a group", async () => {
    const { config, store } = setup();
    const group = await run({ config, store, sessionKey: GROUP, groupId: "placeholder-group" });
    expect(group.reason).toBe("not-signal-dm");
    expect(group.sendSignal).not.toHaveBeenCalled();
    expect((await run({ config, store, groupId: "placeholder-group" })).reason).toBe(
      "not-signal-dm",
    );
    const telegram = await run({ config, store, channel: "telegram" });
    expect(telegram.reason).toBe("not-signal-dm");
    expect(telegram.sendSignal).not.toHaveBeenCalled();
    expect(await store.readTokenRecords()).toEqual([]);
  });

  it("refuses when the link is disabled", async () => {
    const { config, store } = setup({ enabled: false });
    expect((await run({ config, store })).reason).toBe("disabled");
  });

  it("refuses a sender not in allowFrom (and a wildcard does not count)", async () => {
    const { config, store } = setup({ allowFrom: [`uuid:${B_UUID}`] });
    const refused = await run({ config, store });
    expect(refused.reason).toBe("not-allowed");
    expect(refused.sendSignal).not.toHaveBeenCalled();
    expect(await store.readTokenRecords()).toEqual([]);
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

  it("cleans parenthesised notes from the agent name (§2.1)", () => {
    expect(cleanDesktopAgentName("Test Claw (given by X, date)")).toBe("Test Claw");
    expect(cleanDesktopAgentName("Test Claw")).toBe("Test Claw");
    expect(cleanDesktopAgentName("  Test  (a) Claw (b (c)) ")).toBe("Test Claw");
    expect(cleanDesktopAgentName("Test Claw (unclosed")).toBe("Test Claw");
    expect(cleanDesktopAgentName("(only a note)")).toBe("(only a note)");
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

describe("desktop pairing per source device (§11)", () => {
  it("only reports already paired for the requesting device, and permits revoked devices again", async () => {
    const { config, store } = setup();
    const first = await run({ config, store, signalDeviceId: 2 });
    const block = sentBlock(first.sendSignal);
    expect(block.forDevice).toBe(2);
    expect(first).toMatchObject({ pairing: "device", forDevice: 2 });
    const key = makeDeviceKeyPair();
    const claimed = await store.claimPairToken({
      token: block.token,
      deviceKey: key.deviceKey,
      signalDeviceId: 2,
    });
    expect(claimed.ok).toBe(true);
    const again = await run({ config, store, signalDeviceId: 2 });
    expect(again).toMatchObject({ status: "already-paired", sent: false, forDevice: 2 });
    expect(again.sendSignal).not.toHaveBeenCalled();
    const second = await run({ config, store, signalDeviceId: 3 });
    expect(sentBlock(second.sendSignal).forDevice).toBe(3);
    for (const signalDeviceId of [1, undefined]) {
      const phone = await run({ config, store, signalDeviceId });
      expect(phone.pairing).toBe("untargeted");
      expect(sentBlock(phone.sendSignal)).not.toHaveProperty("forDevice");
    }
    if (claimed.ok) {
      await store.revokeDevice(claimed.device.deviceId);
    }
    expect((await run({ config, store, signalDeviceId: 2 })).sent).toBe(true);
  });

  it("legacy account-only pairing never blocks another desktop", async () => {
    const { config, store } = setup();
    const { token } = await store.createPairToken(`uuid:${A_UUID}`);
    await store.claimPairToken({ token, deviceKey: makeDeviceKeyPair().deviceKey });
    expect((await run({ config, store, signalDeviceId: 2 })).sent).toBe(true);
  });
});

it("the pair block carries only the identity name from an inline IDENTITY file (§11)", async () => {
  const { config, store, dir } = setup();
  delete config.ui;
  config.agents = { defaults: { workspace: dir } };
  fs.writeFileSync(path.join(dir, "IDENTITY.md"), "Name: Example ⚡ · **Creature:** assistant");
  expect(sentBlock((await run({ config, store })).sendSignal).agent).toBe("Example ⚡");
});
