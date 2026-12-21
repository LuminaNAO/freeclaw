import type { Command } from "commander";
import { normalizeAccountId } from "../routing/account-id.js";
import { defaultRuntime } from "../runtime.js";
import { canonicalizeTrustInput } from "../signal/trust/identity.js";
import {
  setSignalTrustAgentMark,
  readSignalAgents,
  retireSignalGate,
} from "../signal/trust/store.js";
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

function parseAgentUuidOrThrow(raw: string): string {
  const parsed = parseIdOrThrow(raw);
  if (parsed.kind !== "uuid") {
    throw new Error("Agent marks are keyed by sender uuid (uuid:<id>), not phone number.");
  }
  return parsed.value;
}

export function registerSignalTrustCli(program: Command) {
  const signal = program.command("signal").description("Signal channel operator tools");
  registerSignalLinkCli(signal);
  registerSignalCallNotesCli(signal);
  for (const [name, agent] of [
    ["mark-agent", true],
    ["unmark-agent", false],
  ] as const) {
    signal
      .command(name)
      .description(
        agent
          ? "Mark a sender as an agent: its group messages run a turn only when they mention us"
          : "Clear the agent mark from a sender",
      )
      .argument("<uuid>", "Sender uuid (optionally uuid:<id>)")
      .option("--account <accountId>", "Signal account id", "default")
      .action(async (id: string, opts) => {
        const accountId = resolveAccountOption(opts);
        const uuid = parseAgentUuidOrThrow(id);
        const result = await setSignalTrustAgentMark({ accountId, uuid, agent });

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

  signal
    .command("agents")
    .option("--account <accountId>")
    .action(async (opts) => {
      defaultRuntime.log(
        JSON.stringify(await readSignalAgents({ accountId: resolveAccountOption(opts) })),
      );
    });
  signal
    .command("migrate-metadata")
    .description("Retire obsolete Signal settings for this installation")
    .action(async () => {
      await retireSignalGate();
    });
}
