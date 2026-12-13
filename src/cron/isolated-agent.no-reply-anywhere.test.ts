import "./isolated-agent.mocks.js";
import { beforeEach, describe, expect, it } from "vitest";
import { runSubagentAnnounceFlow } from "../agents/subagent-announce.js";
import { signalOutbound } from "../channels/plugins/outbound/signal.js";
import { telegramOutbound } from "../channels/plugins/outbound/telegram.js";
import type { CliDeps } from "../cli/deps.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import { createOutboundTestPlugin, createTestRegistry } from "../test-utils/channel-plugins.js";
import { createCliDeps, mockAgentPayloads } from "./isolated-agent.delivery.test-helpers.js";
import { runCronIsolatedAgentTurn } from "./isolated-agent.js";
import {
  makeCfg,
  makeJob,
  withTempCronHome,
  writeSessionStore,
} from "./isolated-agent.test-harness.js";
import { setupIsolatedAgentTurnMocks } from "./isolated-agent.test-setup.js";

// A cron announce whose final text carries NO_REPLY as a standalone token anywhere
// (not only the whole text) delivers nothing to the channel.

async function runSignalAnnounceTurn(params: { home: string; storePath: string; deps: CliDeps }) {
  return await runCronIsolatedAgentTurn({
    cfg: makeCfg(params.home, params.storePath),
    deps: params.deps,
    job: {
      ...makeJob({ kind: "agentTurn", message: "check status" }),
      delivery: { mode: "announce", channel: "signal", to: "+15550001111" },
    },
    message: "check status",
    sessionKey: "cron:job-1",
    lane: "cron",
  });
}

describe("runCronIsolatedAgentTurn with NO_REPLY anywhere in the final text", () => {
  beforeEach(() => {
    setupIsolatedAgentTurnMocks({ fast: true });
    setActivePluginRegistry(
      createTestRegistry([
        {
          pluginId: "signal",
          plugin: createOutboundTestPlugin({ id: "signal", outbound: signalOutbound }),
          source: "test",
        },
        {
          pluginId: "telegram",
          plugin: createOutboundTestPlugin({ id: "telegram", outbound: telegramOutbound }),
          source: "test",
        },
      ]),
    );
  });

  for (const text of [
    "Status line one\nNO_REPLY\nStatus line two",
    "line\nNO_REPLY\nline",
    "Checked inbox, nothing new. NO_REPLY",
    "NO_REPLY\nChecked inbox, nothing new.",
    "Checked inbox. **NO_REPLY**",
  ]) {
    it(`delivers nothing for ${JSON.stringify(text)}`, async () => {
      await withTempCronHome(async (home) => {
        const storePath = await writeSessionStore(home, { lastProvider: "webchat", lastTo: "" });
        const deps = createCliDeps();
        mockAgentPayloads([{ text }]);

        const res = await runSignalAnnounceTurn({ home, storePath, deps });

        expect(res.status).toBe("ok");
        // Same outcome as an exact NO_REPLY: handled, nothing sent, no summary fallback.
        expect(res.delivered).toBe(true);
        expect(res.error).toBeUndefined();
        expect(deps.sendMessageSignal).not.toHaveBeenCalled();
        expect(runSubagentAnnounceFlow).not.toHaveBeenCalled();
      });
    });
  }

  it("delivers nothing when the silent text is one of several payloads", async () => {
    await withTempCronHome(async (home) => {
      const storePath = await writeSessionStore(home, { lastProvider: "webchat", lastTo: "" });
      const deps = createCliDeps();
      mockAgentPayloads([{ text: "Working on it" }, { text: "Status\nNO_REPLY\nmore status" }]);

      const res = await runSignalAnnounceTurn({ home, storePath, deps });

      expect(res.status).toBe("ok");
      expect(deps.sendMessageSignal).not.toHaveBeenCalled();
    });
  });

  it("still sends media without the text when the caption carries NO_REPLY", async () => {
    await withTempCronHome(async (home) => {
      const storePath = await writeSessionStore(home, { lastProvider: "webchat", lastTo: "" });
      const deps = createCliDeps();
      mockAgentPayloads([
        { text: "chart\nNO_REPLY\nnotes", mediaUrl: "https://example.com/chart.png" },
      ]);

      const res = await runSignalAnnounceTurn({ home, storePath, deps });

      expect(res.status).toBe("ok");
      expect(res.delivered).toBe(true);
      expect(deps.sendMessageSignal).toHaveBeenCalledTimes(1);
      expect(deps.sendMessageSignal).toHaveBeenCalledWith(
        "+15550001111",
        "",
        expect.objectContaining({ mediaUrl: "https://example.com/chart.png" }),
      );
    });
  });

  for (const text of ["NO_REPLYing is not a word", "Daily status: all systems normal"]) {
    it(`still delivers ${JSON.stringify(text)}`, async () => {
      await withTempCronHome(async (home) => {
        const storePath = await writeSessionStore(home, { lastProvider: "webchat", lastTo: "" });
        const deps = createCliDeps();
        mockAgentPayloads([{ text }]);

        const res = await runSignalAnnounceTurn({ home, storePath, deps });

        expect(res.status).toBe("ok");
        expect(res.delivered).toBe(true);
        expect(deps.sendMessageSignal).toHaveBeenCalledTimes(1);
        expect(deps.sendMessageSignal).toHaveBeenCalledWith(
          "+15550001111",
          text,
          expect.any(Object),
        );
      });
    });
  }
});
