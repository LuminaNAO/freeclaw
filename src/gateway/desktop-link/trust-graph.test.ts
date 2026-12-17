import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import YAML from "yaml";
import type { OpenClawConfig } from "../../config/config.js";
import { runDesktopPairing } from "./pair.js";
import { createDesktopLinkStore } from "./store.js";
import { makeTempDir } from "./test-helpers.js";
import {
  anchorFirstContact,
  EMPTY_TRUST_GRAPH,
  ensureTrustGraph,
} from "./trust-graph-bootstrap.js";
import { readSenderTrust } from "./trust-graph.js";

/** docs/design/desktop-link.md §2 "Trust graph from install" and §5 "Trust graph". */

const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
function workspace() {
  const dir = makeTempDir("trust-graph-");
  dirs.push(dir);
  return dir;
}
const graphFile = (dir: string) => path.join(dir, "trustgraph.yaml");
const readGraph = (dir: string) => YAML.parse(fs.readFileSync(graphFile(dir), "utf8"));

describe("trust graph from install (§2, §5)", () => {
  it("is created empty when missing: the schema header and profiles: {}, nobody in it", async () => {
    const dir = workspace();
    expect(await ensureTrustGraph(dir)).toBe(true);
    const text = fs.readFileSync(graphFile(dir), "utf8");
    expect(text).toBe(EMPTY_TRUST_GRAPH);
    expect(text.startsWith("# ")).toBe(true);
    expect(readGraph(dir)).toEqual({ profiles: {} });
  });

  it("an existing graph is untouched", async () => {
    const dir = workspace();
    const existing = `# mine\nprofiles:\n  "uuid:${A}":\n    trust: 2\n`;
    fs.writeFileSync(graphFile(dir), existing);
    expect(await ensureTrustGraph(dir)).toBe(false);
    expect(fs.readFileSync(graphFile(dir), "utf8")).toBe(existing);
  });

  it("the first accepted DM sender with a uuid becomes trust 5 + anchor, exactly once; a second gets nothing", async () => {
    const dir = workspace();
    await ensureTrustGraph(dir);
    const now = () => new Date("2026-12-17T00:00:00.000Z");
    expect(await anchorFirstContact({ workspaceDir: dir, senderUuid: A, name: "Ann", now })).toBe(
      true,
    );
    const graph = readGraph(dir);
    expect(graph.profiles[`uuid:${A}`]).toEqual({
      first_seen: "2026-12-17T00:00:00.000Z",
      trust: 5,
      name: "Ann",
    });
    expect(graph.anchor).toEqual({ uuid: A, at: "2026-12-17T00:00:00.000Z" });
    const after = fs.readFileSync(graphFile(dir), "utf8");
    // The header survives.
    expect(after.startsWith("# ")).toBe(true);
    expect(await anchorFirstContact({ workspaceDir: dir, senderUuid: B })).toBe(false);
    expect(await anchorFirstContact({ workspaceDir: dir, senderUuid: A })).toBe(false);
    expect(fs.readFileSync(graphFile(dir), "utf8")).toBe(after);
  });

  it("a sender without a uuid never becomes the anchor (it waits for the first one with a uuid)", async () => {
    const dir = workspace();
    await ensureTrustGraph(dir);
    expect(await anchorFirstContact({ workspaceDir: dir, senderUuid: null })).toBe(false);
    expect(await anchorFirstContact({ workspaceDir: dir, senderUuid: "" })).toBe(false);
    expect(fs.readFileSync(graphFile(dir), "utf8")).toBe(EMPTY_TRUST_GRAPH);
    expect(await anchorFirstContact({ workspaceDir: dir, senderUuid: B })).toBe(true);
    expect(readGraph(dir).anchor.uuid).toBe(B);
  });

  it("a graph with a trust-5 profile (number or numeric string) is not re-anchored", async () => {
    for (const trust of ["5", '"5"']) {
      const dir = workspace();
      const existing = `profiles:\n  "uuid:${B}":\n    trust: ${trust}\n`;
      fs.writeFileSync(graphFile(dir), existing);
      expect(await anchorFirstContact({ workspaceDir: dir, senderUuid: A })).toBe(false);
      expect(fs.readFileSync(graphFile(dir), "utf8")).toBe(existing);
    }
    const anchored = workspace();
    const withAnchor = `profiles: {}\nanchor:\n  uuid: ${B}\n  at: x\n`;
    fs.writeFileSync(graphFile(anchored), withAnchor);
    expect(await anchorFirstContact({ workspaceDir: anchored, senderUuid: A })).toBe(false);
    expect(fs.readFileSync(graphFile(anchored), "utf8")).toBe(withAnchor);
  });

  it("concurrent first DMs anchor exactly one sender", async () => {
    const dir = workspace();
    await ensureTrustGraph(dir);
    const results = await Promise.all([
      anchorFirstContact({ workspaceDir: dir, senderUuid: A }),
      anchorFirstContact({ workspaceDir: dir, senderUuid: B }),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(Object.keys(readGraph(dir).profiles)).toHaveLength(1);
  });

  it("that first sender can then /pair straight away", async () => {
    const dir = workspace();
    await ensureTrustGraph(dir);
    await anchorFirstContact({ workspaceDir: dir, senderUuid: A });
    expect(await readSenderTrust({ workspaceDir: dir, senderUuid: A })).toBe(5);
    const sendSignal = vi.fn(async () => ({ messageId: "1", timestamp: 1 }));
    const result = await runDesktopPairing(
      {
        channel: "signal",
        isGroup: false,
        sessionKey: `agent:main:signal:direct:uuid:${A}`,
        senderId: `uuid:${A}`,
      },
      {
        getConfig: () => ({ agents: { defaults: { workspace: dir } } }) as OpenClawConfig,
        getEndpoint: () => ({ host: "127.0.0.1", port: 18800, fingerprintSha256: "ab".repeat(32) }),
        store: createDesktopLinkStore({ dir: path.join(dir, "desktop") }),
        sendSignal: sendSignal as never,
      },
    );
    expect(result.line).toBe("Pairing sent.");
    expect(sendSignal).toHaveBeenCalledTimes(1);
  });
});
