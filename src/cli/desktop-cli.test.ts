import { Command } from "commander";
import { beforeEach, describe, expect, it, vi } from "vitest";

const callGatewayFromCli = vi.hoisted(() => vi.fn());
const logs = vi.hoisted(() => [] as string[]);

vi.mock("./gateway-rpc.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./gateway-rpc.js")>();
  return { ...actual, callGatewayFromCli };
});
vi.mock("../runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../runtime.js")>();
  return {
    ...actual,
    defaultRuntime: { ...actual.defaultRuntime, log: (msg: string) => logs.push(msg) },
  };
});

const { registerDesktopCli } = await import("./desktop-cli.js");

const DEVICE = "a".repeat(64);

async function run(...args: string[]) {
  const program = new Command();
  program.exitOverride();
  registerDesktopCli(program);
  await program.parseAsync(["node", "openclaw", "desktop", "devices", ...args]);
}

beforeEach(() => {
  callGatewayFromCli.mockReset();
  logs.length = 0;
});

describe("openclaw desktop devices (desktop-link §2)", () => {
  it("list calls desktop.devices.list", async () => {
    callGatewayFromCli.mockResolvedValue({
      listening: true,
      devices: [
        {
          deviceId: DEVICE,
          deviceName: "Test Desktop",
          signalId: "uuid:00000000-0000-4000-8000-00000000000a",
          pairedAtMs: 0,
          connections: 1,
        },
      ],
    });
    await run("list");
    expect(callGatewayFromCli.mock.calls[0][0]).toBe("desktop.devices.list");
    expect(logs.join("\n")).toContain(DEVICE.slice(0, 12));
  });

  it("revoke calls desktop.devices.revoke with the id", async () => {
    callGatewayFromCli.mockResolvedValue({ deviceId: DEVICE, removed: true, dropped: 2 });
    await run("revoke", DEVICE.slice(0, 12));
    expect(callGatewayFromCli.mock.calls[0][0]).toBe("desktop.devices.revoke");
    expect(callGatewayFromCli.mock.calls[0][2]).toEqual({ deviceId: DEVICE.slice(0, 12) });
    expect(logs.join("\n")).toContain("dropped 2 live connections");
  });
});
