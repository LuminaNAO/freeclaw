import { getActiveDesktopLinkServer } from "../desktop-link/runtime.js";
import { createDesktopLinkStore, type DesktopDevice } from "../desktop-link/store.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import type { GatewayRequestHandlers } from "./types.js";

/**
 * docs/design/desktop-link.md §2: `desktop.devices.list` and `desktop.devices.revoke`, the
 * gateway counterparts of `openclaw desktop devices list|revoke`. operator.admin
 * (method-scopes.ts). A device key is public, but it is still not echoed here.
 */
function publicDevice(device: DesktopDevice) {
  return {
    deviceId: device.deviceId,
    deviceName: device.deviceName,
    signalId: device.signalId,
    pairedAtMs: device.pairedAtMs,
  };
}

function storeFor() {
  return getActiveDesktopLinkServer()?.store ?? createDesktopLinkStore();
}

export const desktopLinkHandlers: GatewayRequestHandlers = {
  "desktop.devices.list": async ({ respond }) => {
    try {
      const devices = await storeFor().listDevices();
      const server = getActiveDesktopLinkServer();
      const live = new Map<string, number>();
      for (const sub of server?.hub.subscribers() ?? []) {
        live.set(sub.deviceId, (live.get(sub.deviceId) ?? 0) + 1);
      }
      respond(
        true,
        {
          listening: Boolean(server),
          devices: devices.map((d) => ({
            ...publicDevice(d),
            connections: live.get(d.deviceId) ?? 0,
          })),
        },
        undefined,
      );
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },
  "desktop.devices.revoke": async ({ params, respond }) => {
    const raw = typeof params.deviceId === "string" ? params.deviceId.trim().toLowerCase() : "";
    if (!raw) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "deviceId required"));
      return;
    }
    try {
      const store = storeFor();
      // Accept a unique prefix (the CLI list shows shortened ids).
      const matches = (await store.listDevices()).filter((d) => d.deviceId.startsWith(raw));
      if (matches.length !== 1) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            matches.length === 0 ? "unknown device" : "ambiguous device id prefix",
          ),
        );
        return;
      }
      const deviceId = matches[0].deviceId;
      const server = getActiveDesktopLinkServer();
      const result = server
        ? await server.revokeDevice(deviceId)
        : { removed: Boolean(await store.revokeDevice(deviceId)), dropped: 0 };
      respond(true, { deviceId, ...result }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },
};
