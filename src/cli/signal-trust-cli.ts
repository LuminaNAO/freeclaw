import type { Command } from "commander";
import { loadConfig } from "../config/config.js";
import { normalizeAccountId } from "../routing/account-id.js";
import { defaultRuntime } from "../runtime.js";
import { resolveSignalAccount } from "../signal/accounts.js";
import { readSignalTrustAttempts } from "../signal/trust/attempts.js";
import { isSignalTrustGateEnforced, SIGNAL_TRUST_GATE_ENV } from "../signal/trust/gate.js";
import { canonicalizeTrustInput, type SignalTrustEntry } from "../signal/trust/identity.js";
import {
  listSignalAgentUuids,
  readSignalTrustStoreForCli,
  setSignalTrustAgentMark,
  updateSignalTrustStore,
} from "../signal/trust/store.js";
import { getTerminalTableWidth, renderTable } from "../terminal/table.js";
import { theme } from "../terminal/theme.js";
import { registerSignalCallNotesCli } from "./signal-call-notes-cli.js";
import { registerSignalLinkCli } from "./signal-link-cli.js";

function resolveAccountOption(opts: { account?: unknown }): string {
  return normalizeAccountId(typeof opts.account === "string" ? opts.account : undefined);
}

function parseIdOrThrow(raw: string) {
  const parsed = canonicalizeTrustInput(raw);
  if (!parsed) {
    throw new Error(
      `Not a valid Signal sender id: expected E.164 (+15550000001) or a hyphenated uuid (optionally uuid:<id>).`,
    );
  }
  return parsed;
}

function formatEntry(entry: SignalTrustEntry): string {
  return [entry.number, entry.uuid ? `uuid:${entry.uuid}` : undefined].filter(Boolean).join(" ");
}

function parseAgentUuidOrThrow(raw: string): string {
  const parsed = parseIdOrThrow(raw);
  if (parsed.kind !== "uuid") {
    throw new Error("Agent marks are keyed by sender uuid (uuid:<id>), not phone number.");
  }
  return parsed.value;
}

/**
 * Operator-only trust store writer. The trust store is never written by chat commands, agent
 * tools or pairing approval. This CLI and hand edits are the writers; the only gateway method
 * that writes it is the operator.admin `signal.trust.markAgent|unmarkAgent` pair, which toggles
 * the agent flag on an existing entry (agent peers ARCH §2.1) and never adds or removes trust.
 */
export function registerSignalTrustCli(program: Command) {
  const signal = program.command("signal").description("Signal channel operator tools");
  registerSignalLinkCli(signal);
  registerSignalCallNotesCli(signal);
  const trust = signal
    .command("trust")
    .description(
      `Manage the Signal ingress trust store (enforced when ${SIGNAL_TRUST_GATE_ENV}=enforce)`,
    );

  trust
    .command("add")
    .description("Trust a sender by uuid (Signal identity is the uuid, not the phone number)")
    .argument("<uuid>", "Sender uuid (optionally uuid:<id>)")
    .argument("[id2]", "Deprecated second id; a number here is accepted but never stored")
    .option("--account <accountId>", "Signal account id", "default")
    .action(async (id: string, id2: string | undefined, opts) => {
      const accountId = resolveAccountOption(opts);
      const parsedIds = [parseIdOrThrow(id), ...(id2 ? [parseIdOrThrow(id2)] : [])];
      // uuid ARCH §3.3: `signal trust add` writes the uuid only. Existing number entries
      // keep matching (no lock-outs); they are never created here.
      const uuids = parsedIds.filter((parsed) => parsed.kind === "uuid");
      if (uuids.length !== 1) {
        throw new Error(
          "signal trust add takes exactly one sender uuid (uuid:<id>); phone numbers are not written. Existing number entries keep working.",
        );
      }
      const parsedId = uuids[0];
      if (parsedIds.length > uuids.length) {
        defaultRuntime.log(
          theme.warn("Ignoring the phone number: trust entries are stored by uuid only."),
        );
      }
      const entry: SignalTrustEntry = { uuid: parsedId.value, addedAt: new Date().toISOString() };
      const result = await updateSignalTrustStore({
        accountId,
        mutate: (current) => {
          const clash = current.trusted.find(
            (existing) =>
              (entry.number !== undefined && existing.number === entry.number) ||
              (entry.uuid !== undefined && existing.uuid === entry.uuid),
          );
          if (clash) {
            if (
              (clash.number ?? null) === (entry.number ?? null) &&
              (clash.uuid ?? null) === (entry.uuid ?? null)
            ) {
              return null;
            }
            throw new Error(
              `An entry already covers this id (${formatEntry(clash)}). Remove it first to change its binding.`,
            );
          }
          return { ...current, trusted: [...current.trusted, entry] };
        },
      });
      defaultRuntime.log(
        result.changed
          ? `${theme.success("Trusted")} ${formatEntry(entry)} ${theme.muted(`(account=${accountId})`)}`
          : theme.muted(`Already trusted: ${formatEntry(entry)}`),
      );
    });

  trust
    .command("remove")
    .description("Revoke trust (removes every entry containing this id)")
    .argument("<id>", "E.164 number or uuid")
    .option("--account <accountId>", "Signal account id", "default")
    .action(async (id: string, opts) => {
      const accountId = resolveAccountOption(opts);
      const parsed = parseIdOrThrow(id);
      const result = await updateSignalTrustStore({
        accountId,
        mutate: (current) => {
          const next = current.trusted.filter((entry) => entry[parsed.kind] !== parsed.value);
          return next.length === current.trusted.length ? null : { ...current, trusted: next };
        },
      });
      defaultRuntime.log(
        result.changed
          ? `${theme.success("Revoked")} ${parsed.value} ${theme.muted(`(account=${accountId}; effective on next inbound event)`)}`
          : theme.muted(`Not in trust store: ${parsed.value}`),
      );
    });

  // Agent peers ARCH §2.1: operator-only agent marks on existing trust entries.
  for (const [name, agent] of [
    ["mark-agent", true],
    ["unmark-agent", false],
  ] as const) {
    trust
      .command(name)
      .description(
        agent
          ? "Mark a trusted sender as an agent: its group messages run a turn only when they mention us"
          : "Clear the agent mark from a trusted sender",
      )
      .argument("<uuid>", "Sender uuid (optionally uuid:<id>)")
      .option("--account <accountId>", "Signal account id", "default")
      .action(async (id: string, opts) => {
        const accountId = resolveAccountOption(opts);
        const uuid = parseAgentUuidOrThrow(id);
        const result = await setSignalTrustAgentMark({ accountId, uuid, agent });
        if (!result.ok) {
          throw new Error(result.error);
        }
        const label = agent ? "Marked as agent" : "Cleared agent mark";
        defaultRuntime.log(
          result.changed
            ? `${theme.success(label)} uuid:${uuid} ${theme.muted(`(account=${accountId}; effective on next inbound event)`)}`
            : theme.muted(
                agent
                  ? `Already marked as agent: uuid:${uuid}`
                  : `Not marked as agent: uuid:${uuid}`,
              ),
        );
      });
  }

  trust
    .command("list")
    .description("List trusted senders")
    .option("--account <accountId>", "Signal account id", "default")
    .option("--json", "Print JSON", false)
    .action(async (opts) => {
      const accountId = resolveAccountOption(opts);
      const { filePath, snapshot } = await readSignalTrustStoreForCli({ accountId });
      if (opts.json) {
        defaultRuntime.log(JSON.stringify({ accountId, filePath, ...snapshot }, null, 2));
        return;
      }
      if (!snapshot.ok) {
        defaultRuntime.error(theme.error(`Trust store unusable (${snapshot.error}): ${filePath}`));
        return;
      }
      if (snapshot.trusted.length === 0) {
        defaultRuntime.log(theme.muted(`No trusted senders (account=${accountId}).`));
        return;
      }
      defaultRuntime.log(
        renderTable({
          width: getTerminalTableWidth(),
          columns: [
            { key: "Number", header: "Number", minWidth: 14 },
            { key: "Uuid", header: "Uuid", minWidth: 36, flex: true },
            { key: "Added", header: "Added", minWidth: 12 },
            { key: "Agent", header: "Agent", minWidth: 5 },
          ],
          rows: snapshot.trusted.map((entry) => ({
            Number: entry.number ?? "",
            Uuid: entry.uuid ?? "",
            Added: entry.addedAt ?? "",
            Agent: entry.agent === true ? "yes" : "",
          })),
        }).trimEnd(),
      );
    });

  trust
    .command("import-allowfrom")
    .description(
      "One-shot copy of canonical channels.signal allowFrom uuid entries into the trust store",
    )
    .option("--account <accountId>", "Signal account id", "default")
    .action(async (opts) => {
      const accountId = resolveAccountOption(opts);
      const account = resolveSignalAccount({ cfg: loadConfig(), accountId });
      const skipped: string[] = [];
      const additions: SignalTrustEntry[] = [];
      for (const raw of account.config.allowFrom ?? []) {
        const value = String(raw).trim();
        const parsed = value === "*" ? null : canonicalizeTrustInput(value);
        if (!parsed) {
          skipped.push(
            value === "*" ? '"*" (wildcards are never imported)' : "<non-canonical entry>",
          );
          continue;
        }
        // uuid ARCH §3.3: only uuids are written; a phone entry is reported, never copied.
        if (parsed.kind !== "uuid") {
          skipped.push("<phone entry> (numbers are not written; replace it with the uuid)");
          continue;
        }
        additions.push({ [parsed.kind]: parsed.value, addedAt: new Date().toISOString() });
      }
      const result = await updateSignalTrustStore({
        accountId,
        mutate: (current) => {
          const trusted = [...current.trusted];
          for (const entry of additions) {
            const covered = trusted.some(
              (existing) =>
                (entry.number !== undefined && existing.number === entry.number) ||
                (entry.uuid !== undefined && existing.uuid === entry.uuid),
            );
            if (!covered) {
              trusted.push(entry);
            }
          }
          return trusted.length === current.trusted.length ? null : { ...current, trusted };
        },
      });
      defaultRuntime.log(
        `${theme.success("Imported")} ${result.store.trusted.length} trusted sender(s) ${theme.muted(`(account=${accountId})`)}`,
      );
      for (const item of skipped) {
        defaultRuntime.log(theme.warn(`Skipped ${item}`));
      }
    });

  trust
    .command("attempts")
    .description("Show flagged denied ingress attempts")
    .option("--account <accountId>", "Signal account id")
    .option("--limit <n>", "Maximum records", "50")
    .option("--json", "Print JSON", false)
    .action(async (opts) => {
      const records = await readSignalTrustAttempts({
        accountId: typeof opts.account === "string" ? normalizeAccountId(opts.account) : undefined,
        limit: Math.max(1, Number.parseInt(String(opts.limit), 10) || 50),
      });
      if (opts.json) {
        defaultRuntime.log(JSON.stringify(records, null, 2));
        return;
      }
      if (records.length === 0) {
        defaultRuntime.log(theme.muted("No flagged attempts."));
        return;
      }
      defaultRuntime.log(
        renderTable({
          width: getTerminalTableWidth(),
          columns: [
            { key: "Time", header: "Time", minWidth: 20 },
            { key: "Account", header: "Account", minWidth: 8 },
            { key: "Sender", header: "Sender", minWidth: 14, flex: true },
            { key: "Reason", header: "Reason", minWidth: 12 },
            { key: "Kind", header: "Kind", minWidth: 6 },
            { key: "Count", header: "Count", minWidth: 5 },
          ],
          rows: records.map((record) => ({
            Time: record.ts,
            Account: record.accountId,
            Sender: [record.number, record.uuid ? `uuid:${record.uuid}` : null]
              .filter(Boolean)
              .join(" "),
            Reason: record.reason,
            Kind: record.kind,
            Count: String(record.count),
          })),
        }).trimEnd(),
      );
    });

  trust
    .command("status")
    .description("Show whether the gate is enforcing and whether the store is valid")
    .option("--account <accountId>", "Signal account id", "default")
    .action(async (opts) => {
      const accountId = resolveAccountOption(opts);
      const { filePath, snapshot } = await readSignalTrustStoreForCli({ accountId });
      const enforced = isSignalTrustGateEnforced();
      defaultRuntime.log(
        `gate: ${enforced ? "enforce" : `off (set ${SIGNAL_TRUST_GATE_ENV}=enforce in the gateway service environment)`}`,
      );
      defaultRuntime.log(`store: ${filePath}`);
      defaultRuntime.log(
        snapshot.ok
          ? `store state: valid, ${snapshot.trusted.length} trusted sender(s)`
          : `store state: INVALID (${snapshot.error}) - all senders denied while enforcing`,
      );
      // Agent peers ARCH §2.4.
      const agents = snapshot.ok ? listSignalAgentUuids(snapshot.trusted) : [];
      if (agents.length === 0) {
        defaultRuntime.log("marked agents: none");
      } else {
        defaultRuntime.log(`marked agents: ${agents.length}`);
        for (const uuid of agents) {
          defaultRuntime.log(`  uuid:${uuid}`);
        }
      }
    });
}
