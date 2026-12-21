import { parseEnvelopeIdentity } from "./identity.js";

declare const trustedSenderBrand: unique symbol;
export type SignalTrustedSender = {
  readonly [trustedSenderBrand]: true;
  readonly uuid: string;
  readonly number?: string;
};

// Proofs are local to one account handler. Re-resolve the graph for the actual
// destination at every deferred sink; never cache a numeric authorization.
export function createSignalTrustGate(
  check: (
    uuid: unknown,
    number: unknown,
    groupId: string | undefined,
    minimum: number,
    notify: boolean,
  ) => Promise<boolean>,
) {
  const minted = new WeakSet<SignalTrustedSender>();
  return {
    async evaluate({
      envelope,
      groupId,
      minimum = 1,
    }: {
      envelope: { sourceUuid?: unknown; sourceNumber?: unknown };
      groupId?: string;
      minimum?: number;
    }) {
      const { uuid, number } = parseEnvelopeIdentity(envelope);
      if (
        !(await check(envelope.sourceUuid, envelope.sourceNumber, groupId, minimum, true)) ||
        uuid.state !== "valid" ||
        number.state === "malformed"
      ) {
        return null;
      }
      const trusted = Object.freeze({
        uuid: uuid.value,
        number: number.state === "valid" ? number.value : undefined,
      }) as SignalTrustedSender;
      minted.add(trusted);
      return trusted;
    },
    async recheck(
      trusted: SignalTrustedSender,
      { groupId, minimum = 1 }: { groupId?: string; minimum?: number },
    ) {
      return minted.has(trusted) && check(trusted.uuid, trusted.number, groupId, minimum, false);
    },
  };
}
export type SignalTrustGate = ReturnType<typeof createSignalTrustGate>;
