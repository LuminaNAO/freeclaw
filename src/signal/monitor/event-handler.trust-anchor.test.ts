import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import YAML from "yaml";
import type { OpenClawConfig } from "../../config/config.js";
import { makeTempDir } from "../../gateway/desktop-link/test-helpers.js";
import { ensureTrustGraph } from "../../gateway/desktop-link/trust-graph-bootstrap.js";
import { sendMessageSignal } from "../send.js";
import { createSignalEventHandler } from "./event-handler.js";
import {
  createBaseSignalEventHandlerDeps,
  createSignalReceiveEvent,
} from "./event-handler.test-harness.js";

const { dispatchMock } = vi.hoisted(() => ({
  dispatchMock: vi.fn(async () => ({
    queuedFinal: false,
    counts: { tool: 0, block: 0, final: 0 },
  })),
}));

vi.mock("../send.js", () => ({
  sendMessageSignal: vi.fn(),
  sendTypingSignal: vi.fn().mockResolvedValue(true),
  sendReadReceiptSignal: vi.fn().mockResolvedValue(true),
}));

vi.mock("../../auto-reply/dispatch.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../auto-reply/dispatch.js")>();
  return {
    ...actual,
    dispatchInboundMessage: dispatchMock,
    dispatchInboundMessageWithDispatcher: dispatchMock,
    dispatchInboundMessageWithBufferedDispatcher: dispatchMock,
  };
});

vi.mock("../../pairing/pairing-store.js", () => ({
  readChannelAllowFromStore: vi.fn().mockResolvedValue([]),
  upsertChannelPairingRequest: vi.fn().mockResolvedValue({ code: "PAIR1234", created: false }),
}));

const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";

const dirs: string[] = [];
afterEach(() => {
  dispatchMock.mockClear();
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function setup(policy: { dmPolicy: "open" | "allowlist"; allowFrom: string[] }) {
  const dir = makeTempDir("signal-trust-anchor-");
  dirs.push(dir);
  await ensureTrustGraph(dir);
  const handler = createSignalEventHandler(
    createBaseSignalEventHandlerDeps({
      cfg: {
        commands: { ownerAllowFrom: [`uuid:${B}`] },
        agents: { defaults: { workspace: dir } },
        messages: { inbound: { debounceMs: 0 } },
      } as OpenClawConfig,
      historyLimit: 0,
      dmPolicy: policy.dmPolicy,
      allowFrom: policy.allowFrom,
    }),
  );
  const dm = (uuid: string | null, extra: Record<string, unknown> = {}) =>
    handler(
      createSignalReceiveEvent({
        ...(uuid ? { sourceUuid: uuid } : {}),
        sourceNumber: "+15550001111",
        dataMessage: { message: "hello", attachments: [] },
        ...extra,
      }),
    );
  const graph = () => YAML.parse(fs.readFileSync(path.join(dir, "trustgraph.yaml"), "utf8"));
  return {
    dm,
    graph,
    handler,
    set: (trust: number | string) =>
      fs.writeFileSync(
        path.join(dir, "trustgraph.yaml"),
        YAML.stringify({ profiles: { [`uuid:${A}`]: { trust } } }),
      ),
  };
}

describe("mandatory numeric Signal trust", () => {
  it("never anchors or responds to untrusted commands and alerts only the private operator", async () => {
    const { dm, graph } = await setup({ dmPolicy: "open", allowFrom: ["*"] });
    await dm(A, { sourceName: B, dataMessage: { message: "/pair private" } });
    await dm(null);
    await dm("bad");
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(graph()).toEqual({ profiles: {} });
    expect(sendMessageSignal).toHaveBeenCalledTimes(3);
    for (const [target, text] of vi.mocked(sendMessageSignal).mock.calls) {
      expect(target).toBe(`signal:${B}`);
      expect(text).not.toContain("private");
    }
  });
  it("requires both graph and ordinary allowlist without any legacy record", async () => {
    const approved = await setup({ dmPolicy: "allowlist", allowFrom: [`uuid:${A}`] });
    approved.set(1);
    await approved.dm(A);
    await approved.dm(B, { sourceName: A });
    await approved.dm(A, { sourceNumber: "invalid" });
    const denied = await setup({ dmPolicy: "allowlist", allowFrom: [`uuid:${B}`] });
    denied.set(3);
    await denied.dm(A);
    expect(dispatchMock).toHaveBeenCalledTimes(1);
  });
  it("refreshes numeric trust on both call paths independently of open channel policy", async () => {
    const { handler, set, dm } = await setup({ dmPolicy: "open", allowFrom: ["*"] });
    for (const trust of [0, 1, "2", 0]) {
      set(trust);
      for (const conversation of [
        { kind: "direct", peer: { id: A } },
        { kind: "group", groupId: "case", startedBy: { id: A } },
      ] as const) {
        expect((await handler.checkCallConversation(conversation)).allowed).toBe(
          Number(trust) >= 2,
        );
      }
      await dm(A);
    }
    expect(dispatchMock).toHaveBeenCalledTimes(2);
  });
});
