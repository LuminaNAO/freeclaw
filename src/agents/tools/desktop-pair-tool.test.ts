import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setDesktopPairCommandDepsForTest } from "../../auto-reply/reply/commands-desktop-pair.js";
import { handleCommands } from "../../auto-reply/reply/commands.js";
import { buildCommandTestParams } from "../../auto-reply/reply/commands.test-harness.js";
import type { OpenClawConfig } from "../../config/config.js";
import {
  cleanDesktopAgentName,
  type DesktopPairDeps,
  DESKTOP_PAIR_LINES,
} from "../../gateway/desktop-link/pair.js";
import { createDesktopLinkStore, hashDesktopPairToken } from "../../gateway/desktop-link/store.js";
import { makeDeviceKeyPair, makeTempDir } from "../../gateway/desktop-link/test-helpers.js";
import { createOpenClawTools } from "../openclaw-tools.js";
import { createDesktopPairTool, shouldOfferDesktopPairTool } from "./desktop-pair-tool.js";

const A_UUID = "00000000-0000-4000-8000-00000000000a";
const B_UUID = "00000000-0000-4000-8000-00000000000b";
const A = `uuid:${A_UUID}`;
const A_DM = `agent:main:signal:direct:${A}`;
const GROUP = "agent:main:signal:group:placeholder-group";
const FP = "ab".repeat(32);

const dirs: string[] = [];
afterEach(() => {
  setDesktopPairCommandDepsForTest(undefined);
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

type Env = {
  dir: string;
  config: OpenClawConfig;
  store: ReturnType<typeof createDesktopLinkStore>;
  sendSignal: ReturnType<typeof vi.fn>;
  deps: DesktopPairDeps;
  writeGraph: (yaml: string | null) => void;
};

function setup(opts?: { trust?: number | string; name?: string; allowFrom?: string[] }): Env {
  const dir = makeTempDir("desktop-pair-");
  dirs.push(dir);
  const config = {
    ui: { assistant: { name: opts?.name ?? "Placeholder Agent" } },
    agents: { defaults: { workspace: dir } },
    channels: { signal: { allowFrom: opts?.allowFrom ?? [] } },
  } as OpenClawConfig;
  const store = createDesktopLinkStore({ dir: path.join(dir, "desktop") });
  const sendSignal = vi.fn(async () => ({ messageId: "1", timestamp: 1 }));
  const env: Env = {
    dir,
    config,
    store,
    sendSignal,
    // The config is read at the moment of the request (through getConfig), never captured.
    deps: {
      getConfig: () => env.config,
      getEndpoint: () => ({ host: "127.0.0.1", port: 18800, fingerprintSha256: FP }),
      store,
      sendSignal: sendSignal as never,
    },
    writeGraph: (yaml) => {
      const file = path.join(dir, "trustgraph.yaml");
      if (yaml === null) {
        fs.rmSync(file, { force: true });
      } else {
        fs.writeFileSync(file, yaml);
      }
    },
  };
  if (opts?.trust !== undefined) {
    env.writeGraph(`profiles:\n  "uuid:${A_UUID}":\n    name: A\n    trust: ${opts.trust}\n`);
  }
  return env;
}

type Ask = { senderId?: string; channel?: string; groupId?: string | null; device?: number };

async function viaTool(env: Env, ask: Ask = {}) {
  const tool = createDesktopPairTool({
    config: env.config,
    agentSessionKey: ask.groupId ? GROUP : A_DM,
    agentChannel: ask.channel ?? "signal",
    agentGroupId: ask.groupId ?? null,
    requesterSenderId: ask.senderId ?? A,
    requesterSignalDeviceId: ask.device,
    deps: env.deps,
  });
  const result = (await tool.execute("call-1", {})) as {
    content: Array<{ type: string; text?: string }>;
    details: unknown;
  };
  return {
    line: result.content.map((part) => part.text ?? "").join("\n"),
    raw: JSON.stringify(result),
  };
}

async function viaCommand(env: Env, ask: Ask & { body?: string } = {}) {
  setDesktopPairCommandDepsForTest(env.deps);
  const channel = ask.channel ?? "signal";
  const params = buildCommandTestParams(ask.body ?? "/pair", env.config, {
    Provider: channel,
    Surface: channel,
    SenderId: ask.senderId ?? A,
    From: `signal:${ask.senderId ?? A}`,
    ChatType: ask.groupId ? "group" : "direct",
    SenderDeviceId: ask.device,
  });
  params.sessionKey = ask.groupId ? GROUP : A_DM;
  params.isGroup = Boolean(ask.groupId);
  const result = await handleCommands(params);
  return { result, line: result.reply?.text ?? "" };
}

const WAYS = [
  ["desktop_pair", viaTool],
  ["/pair", viaCommand],
] as const;

function sentBlock(sendSignal: ReturnType<typeof vi.fn>): Record<string, unknown> {
  expect(sendSignal).toHaveBeenCalledTimes(1);
  const [, , opts] = sendSignal.mock.calls[0] as [
    string,
    string,
    { attachmentData?: { data: Buffer } },
  ];
  return JSON.parse(opts.attachmentData?.data.toString("utf8") ?? "null");
}

describe.each(WAYS)("desktop pairing through %s (desktop-link §2, §5)", (_name, ask) => {
  it("trust 3 pairs: one attachment message to the asking DM, single-use token, only its hash stored", async () => {
    const env = setup({ trust: 3 });
    const out = await ask(env);
    const [to, body, opts] = env.sendSignal.mock.calls[0] as [
      string,
      string,
      { textMode?: string; attachmentData?: { fileName: string; contentType: string } },
    ];
    expect(to).toBe(A);
    expect(body).toBe("FreeClaw Desktop pairing");
    expect(opts.textMode).toBe("plain");
    expect(opts.attachmentData?.fileName).toBe("freeclaw-pair.json");
    expect(opts.attachmentData?.contentType).toBe("application/vnd.freeclaw-pair+json");
    const block = sentBlock(env.sendSignal);
    expect(Object.keys(block).toSorted()).toEqual(["agent", "exp", "fp", "token", "url", "v"]);
    expect(block).toMatchObject({
      v: 1,
      agent: "Placeholder Agent",
      url: "wss://127.0.0.1:18800/desktop",
      fp: FP,
    });
    expect(Buffer.from(String(block.token), "base64url")).toHaveLength(32);
    const now = Date.now() / 1000;
    expect(Number(block.exp)).toBeGreaterThan(now + 590);
    expect(Number(block.exp)).toBeLessThanOrEqual(now + 601);
    const records = await env.store.readTokenRecords();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      hash: hashDesktopPairToken(String(block.token)),
      signalId: A,
    });
    expect(fs.readFileSync(env.store.tokensPath, "utf8")).not.toContain(String(block.token));
    // Single use.
    const key = makeDeviceKeyPair();
    expect(
      (await env.store.claimPairToken({ token: block.token, deviceKey: key.deviceKey })).ok,
    ).toBe(true);
    expect(
      await env.store.claimPairToken({
        token: block.token,
        deviceKey: makeDeviceKeyPair().deviceKey,
      }),
    ).toEqual({ ok: false, reason: "used-token" });
    // The answer never carries the token.
    expect(JSON.stringify(out)).not.toContain(String(block.token));
    expect(JSON.stringify(out)).not.toContain(FP);
  });

  it("numeric-string trust counts; trust 2, no profile, no graph and no uuid are refused with their line", async () => {
    const env = setup({ trust: '"4"' });
    await ask(env);
    expect(env.sendSignal).toHaveBeenCalledTimes(1);

    const two = setup({ trust: 2 });
    expect((await ask(two)).line).toBe(
      "Pairing needs trust 3 or higher in my trust graph; you are at 2.",
    );
    const noProfile = setup({ trust: 5 });
    expect((await ask(noProfile, { senderId: `uuid:${B_UUID}` })).line).toBe(
      "Pairing needs trust 3 or higher in my trust graph; you are at 0.",
    );
    const noGraph = setup();
    expect((await ask(noGraph)).line).toBe(DESKTOP_PAIR_LINES.lowTrust(0));
    const noUuid = setup({ trust: 5 });
    expect((await ask(noUuid, { senderId: "+15550000001" })).line).toBe(
      DESKTOP_PAIR_LINES.lowTrust(0),
    );
    for (const env2 of [two, noProfile, noGraph, noUuid]) {
      expect(env2.sendSignal).not.toHaveBeenCalled();
      expect(await env2.store.readTokenRecords()).toEqual([]);
    }
  });

  it("allowFrom content changes nothing (listed but untrusted is refused; unlisted or wildcard with trust passes)", async () => {
    const listed = setup({ trust: 1, allowFrom: [A] });
    expect((await ask(listed)).line).toBe(DESKTOP_PAIR_LINES.lowTrust(1));
    for (const allowFrom of [[], ["*"], [`uuid:${B_UUID}`]]) {
      const env = setup({ trust: 3, allowFrom });
      await ask(env);
      expect(env.sendSignal, JSON.stringify(allowFrom)).toHaveBeenCalledTimes(1);
    }
  });

  it("a trust graph or config edit between two asks applies to the second ask", async () => {
    const env = setup({ trust: 2 });
    expect((await ask(env)).line).toBe(DESKTOP_PAIR_LINES.lowTrust(2));
    env.writeGraph(`profiles:\n  "uuid:${A_UUID}":\n    trust: 3\n`);
    await ask(env);
    expect(env.sendSignal).toHaveBeenCalledTimes(1);
    env.config = { ...env.config, gateway: { desktopLink: { enabled: false } } };
    expect((await ask(env)).line).toBe(
      "The desktop link is off on this gateway (gateway.desktopLink.enabled is false).",
    );
    expect(env.sendSignal).toHaveBeenCalledTimes(1);
  });

  it("refuses outside a Signal DM", async () => {
    const env = setup({ trust: 5 });
    if (ask === viaTool) {
      expect((await ask(env, { groupId: "placeholder-group" })).line).toBe(
        "Pairing works in a direct chat with me.",
      );
      expect((await ask(env, { channel: "telegram" })).line).toBe(DESKTOP_PAIR_LINES.notDm);
    } else {
      // In a group or on another channel, `/pair` is not desktop pairing (device-pair keeps it).
      expect((await ask(env, { groupId: "placeholder-group" })).line).not.toBe(
        DESKTOP_PAIR_LINES.alreadyPaired,
      );
    }
    expect(env.sendSignal).not.toHaveBeenCalled();
  });

  it("no listener: refused with the reason", async () => {
    const env = setup({ trust: 5 });
    env.deps.getEndpoint = () => null;
    env.deps.offReason = () => "no private address; set gateway.desktopLink.bind";
    expect((await ask(env)).line).toBe(
      "The desktop link is off on this gateway (no private address; set gateway.desktopLink.bind).",
    );
  });

  it("a paired, unrevoked desktop on the asking Signal device: already paired; others get forDevice", async () => {
    const env = setup({ trust: 3 });
    await ask(env, { device: 2 });
    const block = sentBlock(env.sendSignal);
    expect(block.forDevice).toBe(2);
    const claimed = await env.store.claimPairToken({
      token: block.token,
      deviceKey: makeDeviceKeyPair().deviceKey,
      signalDeviceId: 2,
    });
    expect((await ask(env, { device: 2 })).line).toBe("This desktop is already paired.");
    env.sendSignal.mockClear();
    await ask(env, { device: 1 });
    expect(sentBlock(env.sendSignal)).not.toHaveProperty("forDevice");
    if (claimed.ok) {
      await env.store.revokeDevice(claimed.device.deviceId);
    }
    env.sendSignal.mockClear();
    await ask(env, { device: 2 });
    expect(sentBlock(env.sendSignal).forDevice).toBe(2);
  });

  it("a send failure burns the token and answers the retry line", async () => {
    const env = setup({ trust: 3 });
    env.sendSignal.mockImplementation(async () => {
      throw new Error("Signal RPC -1: boom");
    });
    const out = await ask(env);
    expect(out.line).toBe("The pairing message could not be sent; try again in a minute.");
    const block = sentBlock(env.sendSignal);
    expect(JSON.stringify(out)).not.toContain(String(block.token));
    expect(
      await env.store.claimPairToken({
        token: block.token,
        deviceKey: makeDeviceKeyPair().deviceKey,
      }),
    ).toEqual({ ok: false, reason: "used-token" });
  });
});

describe("desktop_pair result and offer (desktop-link §2)", () => {
  it("the model-facing result is only the line", async () => {
    const env = setup({ trust: 3 });
    const out = await viaTool(env);
    expect(out.line).toBe("Pairing sent.");
    const block = sentBlock(env.sendSignal);
    expect(out.raw).not.toContain(String(block.token));
    expect(out.raw).not.toContain("freeclaw-pair");
  });

  it("is offered in every Signal DM session while the link is on (on by default)", () => {
    const env = setup();
    const base = { config: env.config, agentChannel: "signal", requesterSenderId: A };
    expect(shouldOfferDesktopPairTool({ ...base, agentSessionKey: A_DM })).toBe(true);
    // dmScope "main": the DM runs in the main session.
    expect(shouldOfferDesktopPairTool({ ...base, agentSessionKey: "agent:main:main" })).toBe(true);
    expect(
      shouldOfferDesktopPairTool({
        ...base,
        agentSessionKey: GROUP,
        agentGroupId: "placeholder-group",
      }),
    ).toBe(false);
    expect(
      shouldOfferDesktopPairTool({ ...base, agentSessionKey: A_DM, agentChannel: "telegram" }),
    ).toBe(false);
    const off = { ...env.config, gateway: { desktopLink: { enabled: false } } } as OpenClawConfig;
    expect(shouldOfferDesktopPairTool({ ...base, config: off, agentSessionKey: A_DM })).toBe(false);
    const names = (cfg: OpenClawConfig) =>
      createOpenClawTools({
        config: cfg,
        agentSessionKey: A_DM,
        agentChannel: "signal",
        requesterSenderId: A,
      }).map((tool) => tool.name);
    expect(names(env.config)).toContain("desktop_pair");
    expect(names(off)).not.toContain("desktop_pair");
  });

  it("cleans parenthesised notes from the agent name", async () => {
    expect(cleanDesktopAgentName("Test Claw (given by X, date)")).toBe("Test Claw");
    expect(cleanDesktopAgentName("  Test  (a) Claw (b (c)) ")).toBe("Test Claw");
    expect(cleanDesktopAgentName("Test Claw (unclosed")).toBe("Test Claw");
    expect(cleanDesktopAgentName("(only a note)")).toBe("(only a note)");
    const env = setup({ trust: 3, name: "Test Claw (given by X, date)" });
    await viaTool(env);
    expect(sentBlock(env.sendSignal).agent).toBe("Test Claw");
  });

  it("the pair block carries only the identity name from an inline IDENTITY file (§11)", async () => {
    const env = setup({ trust: 3 });
    delete env.config.ui;
    fs.writeFileSync(
      path.join(env.dir, "IDENTITY.md"),
      "Name: Example ⚡ · **Creature:** assistant",
    );
    await viaTool(env);
    expect(sentBlock(env.sendSignal).agent).toBe("Example ⚡");
  });
});

describe("/pair routing (desktop-link §2)", () => {
  it("bare /pair in a Signal DM never runs the model and posts nothing else on success", async () => {
    const env = setup({ trust: 3 });
    const { result } = await viaCommand(env);
    expect(result.shouldContinue).toBe(false);
    expect(result.reply).toBeUndefined();
    expect(env.sendSignal).toHaveBeenCalledTimes(1);
  });

  it("/pair <argument> and /pair on another channel are not desktop pairing", async () => {
    const env = setup({ trust: 5 });
    for (const ask of [
      { body: "/pair approve" },
      { body: "/pair status" },
      { channel: "telegram" },
      { groupId: "placeholder-group" },
    ]) {
      const { line } = await viaCommand(env, ask);
      expect(Object.values(DESKTOP_PAIR_LINES)).not.toContain(line);
    }
    expect(env.sendSignal).not.toHaveBeenCalled();
    expect(await env.store.readTokenRecords()).toEqual([]);
  });
});
