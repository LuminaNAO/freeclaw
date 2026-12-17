import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import YAML from "yaml";
import type { OpenClawConfig } from "../../config/config.js";
import { makeTempDir } from "../../gateway/desktop-link/test-helpers.js";
import { ensureTrustGraph } from "../../gateway/desktop-link/trust-graph-bootstrap.js";
import { createSignalEventHandler } from "./event-handler.js";
import {
  createBaseSignalEventHandlerDeps,
  createSignalReceiveEvent,
} from "./event-handler.test-harness.js";

// desktop-link §2/§5: the first Signal DM sender the channel accepts (its normal DM policy)
// anchors an empty trust graph as trust 5, once. Placeholders only.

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
  return { dm, graph };
}

describe("first contact anchors the trust graph (desktop-link §2)", () => {
  it("the first accepted DM sender with a uuid becomes trust 5 + anchor; a second gets nothing", async () => {
    const { dm, graph } = await setup({ dmPolicy: "open", allowFrom: ["*"] });
    await dm(A);
    expect(graph().profiles[`uuid:${A}`]).toMatchObject({ trust: 5 });
    expect(graph().anchor.uuid).toBe(A);
    await dm(B);
    expect(graph().profiles[`uuid:${B}`]).toBeUndefined();
    expect(Object.keys(graph().profiles)).toEqual([`uuid:${A}`]);
  });

  it("a DM the channel does not accept never anchors", async () => {
    const { dm, graph } = await setup({ dmPolicy: "allowlist", allowFrom: [`uuid:${B}`] });
    await dm(A);
    expect(graph()).toEqual({ profiles: {} });
    await dm(B);
    expect(graph().anchor.uuid).toBe(B);
  });

  it("a sender without a uuid does not anchor; a group message does not anchor", async () => {
    const { dm, graph } = await setup({ dmPolicy: "open", allowFrom: ["*"] });
    await dm(null);
    await dm(A, { dataMessage: { message: "hi", attachments: [], groupInfo: { groupId: "g1" } } });
    expect(graph()).toEqual({ profiles: {} });
  });
});
