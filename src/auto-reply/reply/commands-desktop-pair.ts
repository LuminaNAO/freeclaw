// docs/design/desktop-link.md §2: a bare `/pair` in a Signal DM is desktop pairing, answered
// without the model. Every `/pair <argument>` and `/pair` on any other channel stay with the
// bundled `device-pair` plugin, unchanged.
import { type DesktopPairDeps, runDesktopPairing } from "../../gateway/desktop-link/pair.js";
import type { CommandHandler } from "./commands-types.js";

const BARE_PAIR_RE = /^\/pair\s*$/i;

let depsForTest: DesktopPairDeps | undefined;

/** Test-only: inject the pairing function's dependencies. */
export function setDesktopPairCommandDepsForTest(deps: DesktopPairDeps | undefined) {
  depsForTest = deps;
}

export const handleDesktopPairCommand: CommandHandler = async (params, allowTextCommands) => {
  if (!allowTextCommands || !BARE_PAIR_RE.test(params.command.commandBodyNormalized.trim())) {
    return null;
  }
  const channel = (params.ctx.Provider ?? params.command.channel ?? "").trim().toLowerCase();
  if (channel !== "signal" || params.isGroup || params.ctx.ChatType === "group") {
    // Not a Signal DM: device-pair keeps `/pair`.
    return null;
  }
  const result = await runDesktopPairing(
    {
      channel,
      isGroup: false,
      sessionKey: params.sessionKey,
      senderId: params.ctx.SenderId ?? params.command.senderId,
      signalDeviceId: params.ctx.SenderDeviceId,
      accountId: params.ctx.AccountId,
      agentId: params.agentId,
    },
    depsForTest,
  );
  // §2: on success `/pair` posts nothing else (the pairing message is the answer).
  return result.status === "sent"
    ? { shouldContinue: false }
    : { shouldContinue: false, reply: { text: result.line } };
};
