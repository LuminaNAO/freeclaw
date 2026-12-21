import type { RuntimeEnv } from "../../runtime.js";
import { readSignalAgents } from "./store.js";
export type SignalAgentPeers = { isMarkedAgent: (uuid: string | undefined) => Promise<boolean> };
export function createSignalAgentPeers(opts: {
  accountId: string;
  runtime?: RuntimeEnv;
  env?: NodeJS.ProcessEnv;
  storePath?: string;
}): SignalAgentPeers {
  return {
    async isMarkedAgent(uuid) {
      if (!uuid) {
        return false;
      }
      try {
        return (await readSignalAgents(opts)).includes(uuid.toLowerCase());
      } catch {
        opts.runtime?.error?.("Signal agent metadata unavailable; requiring group mentions");
        return true;
      }
    },
  };
}
