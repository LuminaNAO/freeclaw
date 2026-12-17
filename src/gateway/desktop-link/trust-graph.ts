import fs from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";

/**
 * docs/design/desktop-link.md §2: the agent's trust graph, `<workspace>/trustgraph.yaml`.
 * Read at the moment of the request (never cached), so an edit applies to the very next ask.
 */
export const TRUST_GRAPH_FILE_NAME = "trustgraph.yaml";

export function resolveTrustGraphPath(workspaceDir: string): string {
  return path.join(workspaceDir, TRUST_GRAPH_FILE_NAME);
}

/** A trust value as a number: a finite number, or a numeric string; anything else is 0. */
export function parseTrustValue(raw: unknown): number {
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? raw : 0;
  }
  if (typeof raw === "string" && raw.trim()) {
    const value = Number(raw.trim());
    return Number.isFinite(value) ? value : 0;
  }
  return 0;
}

/**
 * §2: the trust of `profiles["uuid:<uuid>"]`. A sender without a uuid, a missing or unreadable
 * graph and a missing profile all count as trust 0.
 */
export async function readSenderTrust(params: {
  workspaceDir: string;
  senderUuid: string | null | undefined;
}): Promise<number> {
  const uuid = (params.senderUuid ?? "").trim().toLowerCase();
  if (!uuid) {
    return 0;
  }
  let text: string;
  try {
    text = await fs.readFile(resolveTrustGraphPath(params.workspaceDir), "utf8");
  } catch {
    return 0;
  }
  let doc: unknown;
  try {
    doc = YAML.parse(text);
  } catch {
    return 0;
  }
  const profiles =
    doc && typeof doc === "object" ? (doc as { profiles?: unknown }).profiles : undefined;
  if (!profiles || typeof profiles !== "object") {
    return 0;
  }
  for (const [key, profile] of Object.entries(profiles as Record<string, unknown>)) {
    if (key.trim().toLowerCase() !== `uuid:${uuid}`) {
      continue;
    }
    return profile && typeof profile === "object"
      ? parseTrustValue((profile as { trust?: unknown }).trust)
      : 0;
  }
  return 0;
}
