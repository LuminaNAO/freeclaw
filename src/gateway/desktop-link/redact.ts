import { redactSensitiveText } from "../../logging/redact.js";

/**
 * docs/design/desktop-link.md §4: the tool stream is complete and raw, but the gateway's log
 * redaction of secrets applies before sending. Every string is run through the configured
 * redaction patterns (always on for the desktop link, even when log redaction is off), and the
 * value of a secret-named field is masked whatever its shape.
 */
const SECRET_KEY_RE =
  /^(?:api[-_]?key|token|secret|password|passwd|access[-_]?token|refresh[-_]?token|authorization|client[-_]?secret|private[-_]?key|[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD))$/i;

const MAX_DEPTH = 64;

function maskValue(value: string): string {
  if (value.length < 18) {
    return "***";
  }
  return `${value.slice(0, 6)}…${value.slice(-4)}`;
}

function isSecretKey(key: string): boolean {
  return SECRET_KEY_RE.test(key) && !/^(?:max|min|num|count)/i.test(key) && !/tokens$/i.test(key);
}

export function redactDesktopValue(value: unknown, patterns?: string[], depth = 0): unknown {
  if (typeof value === "string") {
    return redactSensitiveText(value, { mode: "tools", patterns });
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  if (depth >= MAX_DEPTH) {
    return "[depth limit]";
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactDesktopValue(item, patterns, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === "string" && isSecretKey(key)) {
      out[key] = maskValue(entry);
      continue;
    }
    out[key] = redactDesktopValue(entry, patterns, depth + 1);
  }
  return out;
}
