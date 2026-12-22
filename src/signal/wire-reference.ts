import { createHash } from "node:crypto";

export function wireHash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

// A channel observation, not the shape of a prompt, supplies the exact bytes.
// Bind only that range, never an injected prefix, adjacent text or reasoning part.
export function wireReference(
  message: { role?: string; content?: unknown },
  text: string,
  outbound: boolean,
) {
  if (!text || message?.role !== (outbound ? "assistant" : "user")) {
    return undefined;
  }
  const parts =
    typeof message.content === "string"
      ? [{ type: "text", text: message.content }]
      : message.content;
  if (!Array.isArray(parts)) {
    return undefined;
  }
  for (const [index, part] of parts.entries()) {
    if (part?.type !== "text" || typeof part.text !== "string") {
      continue;
    }
    const offset = part.text.indexOf(text);
    if (offset >= 0) {
      return { index, offset, length: text.length, hash: wireHash(text) };
    }
  }
  return undefined;
}

// The old filename committed the account, routed key and case-sensitive target.
// Complete the binding at read time, when the exact target is known.
export function upgradeScope(store: string, key: string, id: string, digest: string) {
  return wireHash(JSON.stringify(["upgrade", store, key, id, digest]));
}
