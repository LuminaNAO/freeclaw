import type { Command } from "commander";
import { defaultRuntime } from "../runtime.js";
import { getTerminalTableWidth, renderTable } from "../terminal/table.js";
import { theme } from "../terminal/theme.js";
import { addGatewayClientOptions, callGatewayFromCli, type GatewayRpcOpts } from "./gateway-rpc.js";

/** docs/design/desktop-link.md §2: `openclaw desktop devices list|revoke`. */

type ListedDevice = {
  deviceId: string;
  deviceName: string;
  signalId: string;
  pairedAtMs: number;
  connections: number;
};

type DevicesCliOpts = GatewayRpcOpts & { json?: boolean };

export function registerDesktopCli(program: Command) {
  const desktop = program.command("desktop").description("FreeClaw Desktop link (paired devices)");
  const devices = desktop.command("devices").description("List or revoke paired desktop devices");

  addGatewayClientOptions(
    devices
      .command("list")
      .description("List paired desktop devices")
      .option("--json", "JSON output", false),
  ).action(async (opts: DevicesCliOpts) => {
    const res = (await callGatewayFromCli("desktop.devices.list", opts, {})) as {
      listening?: boolean;
      devices?: ListedDevice[];
    };
    if (opts.json) {
      defaultRuntime.log(JSON.stringify(res, null, 2));
      return;
    }
    const list = res.devices ?? [];
    if (!res.listening) {
      defaultRuntime.log(theme.muted("Desktop link listener: off"));
    }
    if (list.length === 0) {
      defaultRuntime.log(theme.muted("No paired desktop devices."));
      return;
    }
    defaultRuntime.log(
      renderTable({
        width: getTerminalTableWidth(),
        columns: [
          { key: "Device", header: "Device", minWidth: 14 },
          { key: "Name", header: "Name", minWidth: 10, flex: true },
          { key: "Signal", header: "Signal id", minWidth: 16, flex: true },
          { key: "Paired", header: "Paired", minWidth: 20 },
          { key: "Live", header: "Live", minWidth: 4 },
        ],
        rows: list.map((d) => ({
          Device: d.deviceId.slice(0, 12),
          Name: d.deviceName,
          Signal: d.signalId,
          Paired: new Date(d.pairedAtMs).toISOString(),
          Live: String(d.connections ?? 0),
        })),
      }).trimEnd(),
    );
  });

  addGatewayClientOptions(
    devices
      .command("revoke")
      .description("Revoke a paired desktop device and drop its live connections")
      .argument("<deviceId>", "Device id (or a unique prefix, as shown by list)")
      .option("--json", "JSON output", false),
  ).action(async (deviceId: string, opts: DevicesCliOpts) => {
    const res = (await callGatewayFromCli("desktop.devices.revoke", opts, { deviceId })) as {
      deviceId: string;
      removed: boolean;
      dropped: number;
    };
    if (opts.json) {
      defaultRuntime.log(JSON.stringify(res, null, 2));
      return;
    }
    defaultRuntime.log(
      `${theme.success("Revoked")} ${res.deviceId.slice(0, 12)} (dropped ${res.dropped} live connection${res.dropped === 1 ? "" : "s"})`,
    );
  });
}
