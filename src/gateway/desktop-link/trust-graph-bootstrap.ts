import fs from "node:fs/promises";
import YAML from "yaml";
import { createAsyncLock } from "../../infra/json-files.js";
import { parseTrustValue, resolveTrustGraphPath } from "./trust-graph.js";

/**
 * docs/design/desktop-link.md §2 "Trust graph from install; the first contact is trusted"
 * (operator 17 Dec 2026).
 *  - Every install and the first start of an upgraded gateway create `<workspace>/trustgraph.yaml`
 *    when it is missing: the schema header and `profiles: {}`. Nobody is put in it.
 *  - While the graph has no trust-5 profile and no `anchor`, the first accepted Signal DM sender
 *    with a uuid is written in as `trust: 5` with `first_seen`, and the graph gets
 *    `anchor: { uuid, at }`. Once. An existing graph is otherwise never rewritten.
 */

export const TRUST_GRAPH_HEADER = [
  "# trustgraph.yaml: the agent's trust graph (L3 social memory)",
  "# Primary key: Signal UUID (uuid:<uuid>)",
  "# Trust scale: 0=unknown, 1=introduced, 2=brief, 3=working, 4=demonstrated, 5=deep trust",
  "# Fields: name, first_seen, last_seen, trust, nature, preferences, expertise, history, contact",
].join("\n");

export const EMPTY_TRUST_GRAPH = `${TRUST_GRAPH_HEADER}\nprofiles: {}\n`;

/** Creates the empty graph when missing; never touches an existing one. True when created. */
export async function ensureTrustGraph(workspaceDir: string): Promise<boolean> {
  const file = resolveTrustGraphPath(workspaceDir);
  await fs.mkdir(workspaceDir, { recursive: true });
  try {
    // "wx": fails when the file exists, so an existing graph is never overwritten.
    await fs.writeFile(file, EMPTY_TRUST_GRAPH, { encoding: "utf8", flag: "wx", mode: 0o600 });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      return false;
    }
    throw err;
  }
}

const anchorLock = createAsyncLock();

function isAnchored(doc: unknown): boolean {
  if (!doc || typeof doc !== "object") {
    return false;
  }
  const graph = doc as { anchor?: unknown; profiles?: unknown };
  if (graph.anchor !== undefined && graph.anchor !== null) {
    return true;
  }
  const profiles = graph.profiles;
  if (!profiles || typeof profiles !== "object") {
    return false;
  }
  return Object.values(profiles as Record<string, unknown>).some(
    (p) => p && typeof p === "object" && parseTrustValue((p as { trust?: unknown }).trust) >= 5,
  );
}

/**
 * The first-contact rule. Call for a Signal DM the channel accepted. A sender without a uuid
 * never becomes the anchor. Returns true when this sender was anchored now.
 */
export async function anchorFirstContact(params: {
  workspaceDir: string;
  senderUuid: string | null | undefined;
  name?: string | null;
  now?: () => Date;
}): Promise<boolean> {
  const uuid = (params.senderUuid ?? "").trim().toLowerCase();
  if (!uuid) {
    return false;
  }
  const file = resolveTrustGraphPath(params.workspaceDir);
  return await anchorLock(async () => {
    let text: string;
    try {
      text = await fs.readFile(file, "utf8");
    } catch {
      // No graph: nothing to anchor into (it is created at install and first start).
      return false;
    }
    const doc = YAML.parseDocument(text);
    if (doc.errors.length > 0 || isAnchored(doc.toJS())) {
      return false;
    }
    const at = (params.now ?? (() => new Date()))().toISOString();
    const profiles = doc.get("profiles");
    if (!YAML.isMap(profiles)) {
      doc.set("profiles", doc.createNode({}));
    }
    const profile: Record<string, unknown> = { first_seen: at, trust: 5 };
    const name = params.name?.trim();
    if (name) {
      profile.name = name;
    }
    doc.setIn(["profiles", `uuid:${uuid}`], doc.createNode(profile));
    doc.set("anchor", doc.createNode({ uuid, at }));
    const out = doc.toString();
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, out, { encoding: "utf8", mode: 0o600 });
    await fs.rename(tmp, file);
    return true;
  });
}
