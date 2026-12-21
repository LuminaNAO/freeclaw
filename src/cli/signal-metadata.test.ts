import { Command } from "commander";
import { it, expect } from "vitest";
import { registerSignalTrustCli } from "./signal-trust-cli.js";
it("offers only metadata management, not admission mutations", () => {
  const cli = new Command();
  registerSignalTrustCli(cli);
  const names = cli.commands.find((c) => c.name() === "signal")?.commands.map((c) => c.name());
  expect(names).not.toContain("trust");
  expect(names).toEqual(
    expect.arrayContaining(["agents", "mark-agent", "unmark-agent", "migrate-metadata"]),
  );
});
