export const SIGNAL_TRUST_E164_RE = /^\+[1-9]\d{6,14}$/;
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const CANONICAL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type SignalTrustEntry = {
  number?: string;
  uuid?: string;
  addedAt?: string;
  /**
   * Agent peers ARCH §2.1: operator-set marker that this identity is another agent. Only ever
   * `true` when present; set and cleared by `openclaw signal mark-agent|unmark-agent`
   * (or the matching gateway method). Never inferred.
   */
  agent?: true;
};

/** A raw envelope field after strict validation. `raw` is kept only for hashing, never logged. */
export type SignalTrustField =
  | { state: "absent" }
  | { state: "valid"; value: string }
  | { state: "malformed"; raw: string };

export type SignalEnvelopeIdentity = {
  number: SignalTrustField;
  uuid: SignalTrustField;
};

function readRawField(value: unknown): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  // Non-string identity fields are never valid; JSON-encode so they hash as malformed.
  return typeof value === "string" ? value : JSON.stringify(value);
}

/** Strict: never coerces. Formatted, bare-digit, or prefixed numbers are malformed. */
export function parseEnvelopeNumber(value: unknown): SignalTrustField {
  const raw = readRawField(value);
  if (raw === null || raw.trim() === "") {
    return { state: "absent" };
  }
  const trimmed = raw.trim();
  return SIGNAL_TRUST_E164_RE.test(trimmed)
    ? { state: "valid", value: trimmed }
    : { state: "malformed", raw };
}

/** Strict: hyphenated 8-4-4-4-12 only (any case), lowercased. Compact hex is malformed. */
export function parseEnvelopeUuid(value: unknown): SignalTrustField {
  const raw = readRawField(value);
  if (raw === null || raw.trim() === "") {
    return { state: "absent" };
  }
  const trimmed = raw.trim();
  return UUID_RE.test(trimmed)
    ? { state: "valid", value: trimmed.toLowerCase() }
    : { state: "malformed", raw };
}

export function parseEnvelopeIdentity(envelope: {
  sourceNumber?: unknown;
  sourceUuid?: unknown;
}): SignalEnvelopeIdentity {
  return {
    number: parseEnvelopeNumber(envelope.sourceNumber),
    uuid: parseEnvelopeUuid(envelope.sourceUuid),
  };
}

export function isCanonicalTrustNumber(value: unknown): value is string {
  return typeof value === "string" && SIGNAL_TRUST_E164_RE.test(value);
}

export function isCanonicalTrustUuid(value: unknown): value is string {
  return typeof value === "string" && CANONICAL_UUID_RE.test(value);
}

/**
 * Operator input (CLI) -> canonical store value. Accepts `signal:` / `uuid:` prefixes and
 * uppercase UUIDs; still rejects anything that is not a strict E.164 number or hyphenated UUID.
 */
export function canonicalizeTrustInput(
  input: string,
): { kind: "number"; value: string } | { kind: "uuid"; value: string } | null {
  let value = input.trim();
  value = value.replace(/^signal:/i, "").trim();
  if (/^uuid:/i.test(value)) {
    const uuid = parseEnvelopeUuid(value.slice("uuid:".length));
    return uuid.state === "valid" ? { kind: "uuid", value: uuid.value } : null;
  }
  const uuid = parseEnvelopeUuid(value);
  if (uuid.state === "valid") {
    return { kind: "uuid", value: uuid.value };
  }
  const number = parseEnvelopeNumber(value);
  if (number.state === "valid") {
    return { kind: "number", value: number.value };
  }
  return null;
}
