import { listAgentIds, resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import type { OpenClawConfig } from "../config/config.js";
import { readTrustProfiles } from "../gateway/desktop-link/trust-graph.js";
import { readStoreAllowFromForDmPolicy } from "../security/dm-policy-shared.js";
import type { ResolvedSignalAccount } from "./accounts.js";
import { resolveSignalSender, toSignalUuidAllowEntry } from "./identity.js";
import { resolveSignalInboundRoute } from "./inbound-route.js";
import { resolveSignalAccessState, resolveSignalMessagePolicy } from "./monitor/access-policy.js";

/** The trust a caller needs in the agent's trust graph. */
const CALL_TRUST = 2;

/**
 * Who may call this account now: everyone its trust graph or allow lists name, put through the
 * checks an incoming call goes through. Reads only; granting access is the operator's decision.
 */
export async function describeCallers(
  cfg: OpenClawConfig,
  account: ResolvedSignalAccount,
): Promise<{ anyone: boolean; detail: string; fix: string }> {
  const { accountId, config } = account;
  const policy = resolveSignalMessagePolicy(cfg, config);
  const { dmPolicy, groupPolicy } = policy;
  const agents = listAgentIds(cfg);
  const graphs = new Map(
    await Promise.all(
      agents.map(
        async (id) => [id, await readTrustProfiles(resolveAgentWorkspaceDir(cfg, id))] as const,
      ),
    ),
  );
  const paired = await readStoreAllowFromForDmPolicy({ provider: "signal", accountId, dmPolicy });
  const entries = [...policy.allowFrom, ...policy.groupAllowFrom, ...paired];
  const known = new Set([
    ...[...graphs.values()].flatMap((graph) => [...graph.keys()]),
    ...entries.flatMap((entry) => toSignalUuidAllowEntry(entry)?.slice("uuid:".length) ?? []),
  ]);
  known.delete(config.accountUuid?.toLowerCase() ?? "");

  const direct: string[] = [];
  const group: string[] = [];
  const refused: string[] = [];
  for (const uuid of known) {
    const sender = resolveSignalSender({ sourceUuid: uuid });
    if (!sender) {
      continue;
    }
    const { dmAccess, resolveAccessDecision } = await resolveSignalAccessState({
      accountId,
      ...policy,
      sender,
    });
    const profile = (isGroup: boolean) =>
      graphs
        .get(
          resolveSignalInboundRoute({ cfg, accountId, isGroup, senderPeerId: `uuid:${uuid}` })
            .agentId,
        )
        ?.get(uuid);
    const name = profile(false)?.name;
    const who = name ? `${name} (uuid:${uuid})` : `uuid:${uuid}`;
    const why: string[] = [];
    for (const [list, access, isGroup] of [
      [direct, dmAccess, false],
      [group, resolveAccessDecision(true), true],
    ] as const) {
      const trust = profile(isGroup)?.trust ?? 0;
      if (access.decision !== "allow") {
        why.push(access.reason);
      } else if (trust < CALL_TRUST) {
        why.push(`trust ${trust}, calls need ${CALL_TRUST}`);
      } else {
        list.push(who);
      }
    }
    if (why.length === 2) {
      refused.push(`${who}: ${[...new Set(why)].join(", ")}`);
    }
  }

  const groupsOn = Boolean(config.callNotes?.groupTunnelBin);
  const names = (list: string[]) => list.join(", ") || "nobody";
  const detail = [
    `who can call and use interactive mode: 1:1 ${names(direct)} (dmPolicy ${dmPolicy})`,
    groupsOn
      ? `in group calls ${names(group)} (groupPolicy ${groupPolicy}; one of them must start the call)`
      : "group calls are off",
    ...(refused.length ? [`cannot call: ${refused.join("; ")}`] : []),
    ...(entries.some((entry) => /^(signal:)?\+/i.test(entry))
      ? ["allow list entries that are phone numbers are only matched when that person calls"]
      : []),
    ...(agents.length > 1 ? ["a group routed to another agent uses that agent's trust graph"] : []),
  ].join("; ");
  return {
    anyone: direct.length > 0 || (groupsOn && group.length > 0),
    detail,
    fix: `ask the operator who may call (do not grant it yourself): that person needs trust ${CALL_TRUST} in the agent's trustgraph.yaml and must be allowed by dmPolicy/allowFrom or groupPolicy/groupAllowFrom`,
  };
}

/** Old keys that are still in the config and do nothing. */
export function ignoredCallKeys(cfg: OpenClawConfig): string[] {
  const signal = cfg.channels?.signal;
  return [
    ["channels.signal", signal?.callNotes] as const,
    ...Object.entries(signal?.accounts ?? {}).map(
      ([id, account]) => [`channels.signal.accounts.${id}`, account?.callNotes] as const,
    ),
  ].flatMap(([scope, notes]) =>
    ["allowFrom", "groups"]
      .filter((key) => notes && Object.hasOwn(notes, key))
      .map((key) => `${scope}.callNotes.${key}`),
  );
}
