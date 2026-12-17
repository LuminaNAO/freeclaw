import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import { desktopLinkDoctorLine } from "./doctor.js";
import {
  DESKTOP_LINK_NO_PRIVATE_ADDRESS,
  DESKTOP_LINK_PORT_RANGE,
  ensureDesktopLinkTlsFiles,
  formatDesktopLinkListeningLine,
  isDesktopLinkPortOpenRange,
  type NetworkInterfaces,
  pickPrivateAddress,
  readKeptDesktopLinkPort,
  resolveDesktopLinkPort,
} from "./listen-defaults.js";
import { makeTempDir } from "./test-helpers.js";

/** docs/design/desktop-link.md §1 and §5: what an install with no config listens on. */

function iface(address: string, opts?: { internal?: boolean }) {
  const family = address.includes(":") ? "IPv6" : "IPv4";
  return {
    address,
    netmask: family === "IPv4" ? "255.255.255.0" : "ffff:ffff:ffff:ffff::",
    family,
    mac: "00:00:00:00:00:00",
    internal: opts?.internal ?? false,
    cidr: null,
  } as NetworkInterfaces[string] extends Array<infer T> | undefined ? T : never;
}

const LO = { lo: [iface("127.0.0.1", { internal: true }), iface("::1", { internal: true })] };

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
function tempDir() {
  const dir = makeTempDir("desktop-link-defaults-");
  dirs.push(dir);
  return dir;
}

describe("picked bind (§1)", () => {
  it("prefers a WireGuard or Tailscale address, else the first RFC 1918 / ULA address", () => {
    expect(
      pickPrivateAddress({
        ...LO,
        eth0: [iface("192.168.1.20")],
        wg0: [iface("10.8.0.2")],
      }),
    ).toBe("10.8.0.2");
    expect(
      pickPrivateAddress({
        ...LO,
        eth0: [iface("192.168.1.20")],
        tailscale0: [iface("100.80.1.2")],
      }),
    ).toBe("100.80.1.2");
    expect(pickPrivateAddress({ ...LO, eth0: [iface("172.20.0.5")] })).toBe("172.20.0.5");
    expect(pickPrivateAddress({ ...LO, eth0: [iface("fd12:3456::7")] })).toBe("fd12:3456::7");
  });

  it("with several tunnels picks the lowest interface name, not the OS listing order", () => {
    expect(
      pickPrivateAddress({
        ...LO,
        wlan0: [iface("10.20.0.142")],
        wg1: [iface("10.9.2.7")],
        wg0: [iface("10.9.1.7")],
      }),
    ).toBe("10.9.1.7");
  });

  it("never picks 0.0.0.0, loopback, link-local or a public address", () => {
    expect(pickPrivateAddress(LO)).toBeNull();
    expect(
      pickPrivateAddress({
        ...LO,
        eth0: [iface("203.0.113.9"), iface("2001:db8::9"), iface("fe80::1"), iface("169.254.1.1")],
        any: [iface("0.0.0.0"), iface("::")],
        // A CGNAT address on a normal interface is not a tunnel address.
        wwan0: [iface("100.80.1.2")],
        // Loopback-only, even on a tunnel-named interface.
        wg1: [iface("127.0.0.2", { internal: true })],
      }),
    ).toBeNull();
  });
});

describe("picked port (§1)", () => {
  it("is the first free port in 40850-40899, kept in link.json across restarts", async () => {
    expect(DESKTOP_LINK_PORT_RANGE).toEqual([40850, 40899]);
    const dir = tempDir();
    const tried: number[] = [];
    // Probes are injected: no test touches 40700-40899 on the host.
    const port = await resolveDesktopLinkPort({
      dir,
      host: "10.8.0.2",
      isPortFree: async (_host, p) => {
        tried.push(p);
        return p >= 40853;
      },
    });
    expect(port).toBe(40853);
    expect(tried).toEqual([40850, 40851, 40852, 40853]);
    expect(JSON.parse(fs.readFileSync(path.join(dir, "link.json"), "utf8"))).toMatchObject({
      port: 40853,
    });
    // The next start keeps it without probing.
    const again = await resolveDesktopLinkPort({
      dir,
      host: "10.8.0.2",
      isPortFree: async () => {
        throw new Error("must not probe");
      },
    });
    expect(again).toBe(40853);
  });

  it("tries every port in the range and no other; none free and none kept = null", async () => {
    const tried: number[] = [];
    const port = await resolveDesktopLinkPort({
      dir: tempDir(),
      host: "10.8.0.2",
      isPortFree: async (_host, p) => {
        tried.push(p);
        return false;
      },
    });
    expect(port).toBeNull();
    expect(tried).toHaveLength(50);
    expect(tried[0]).toBe(40850);
    expect(tried.at(-1)).toBe(40899);
  });

  it("moves a port kept from an earlier start outside the range into it, once", async () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "link.json"), JSON.stringify({ version: 1, port: 18790 }));
    const tried: number[] = [];
    const moved = await resolveDesktopLinkPort({
      dir,
      host: "10.8.0.2",
      isPortFree: async (_host, p) => {
        tried.push(p);
        return true;
      },
    });
    expect(moved).toBe(40850);
    expect(tried).toEqual([40850]);
    expect(JSON.parse(fs.readFileSync(path.join(dir, "link.json"), "utf8")).port).toBe(40850);
    // Once: the next start keeps the moved port without probing.
    const again = await resolveDesktopLinkPort({
      dir,
      host: "10.8.0.2",
      isPortFree: async () => {
        throw new Error("must not probe");
      },
    });
    expect(again).toBe(40850);
  });

  it("keeps an old port outside the range when no port in the range is free (moved next time)", async () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "link.json"), JSON.stringify({ version: 1, port: 18790 }));
    expect(
      await resolveDesktopLinkPort({ dir, host: "10.8.0.2", isPortFree: async () => false }),
    ).toBe(18790);
    expect(JSON.parse(fs.readFileSync(path.join(dir, "link.json"), "utf8")).port).toBe(18790);
    expect(
      await resolveDesktopLinkPort({ dir, host: "10.8.0.2", isPortFree: async () => true }),
    ).toBe(40850);
  });

  it("ignores a broken link.json and picks again", async () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "link.json"), "{ not json");
    expect(
      await resolveDesktopLinkPort({ dir, host: "10.8.0.2", isPortFree: async () => true }),
    ).toBe(40850);
    fs.writeFileSync(path.join(dir, "link.json"), JSON.stringify({ version: 1, port: 70000 }));
    expect(await readKeptDesktopLinkPort(dir)).toBeNull();
  });
});

describe("start log line (§1.1)", () => {
  it("names the address, the port and whether the port is inside 40700-40900", () => {
    expect(formatDesktopLinkListeningLine("10.8.0.2", 40850)).toBe(
      "desktop link listening on wss://10.8.0.2:40850/desktop; port 40850 is inside 40700-40900 (open on every node)",
    );
    expect(formatDesktopLinkListeningLine("fd12:3456::7", 40900)).toBe(
      "desktop link listening on wss://[fd12:3456::7]:40900/desktop; port 40900 is inside 40700-40900 (open on every node)",
    );
    expect(formatDesktopLinkListeningLine("10.8.0.2", 18800)).toBe(
      "desktop link listening on wss://10.8.0.2:18800/desktop; port 18800 is outside 40700-40900, so a firewall may block it (openclaw doctor names the rule to add)",
    );
    expect(isDesktopLinkPortOpenRange(40700)).toBe(true);
    expect(isDesktopLinkPortOpenRange(40699)).toBe(false);
    expect(isDesktopLinkPortOpenRange(40901)).toBe(false);
  });
});

describe("created key pair (§1)", () => {
  it("is created at first start in the state dir (key 0600) and reused", async () => {
    const dir = path.join(tempDir(), "desktop");
    const first = await ensureDesktopLinkTlsFiles(dir);
    expect(first.created).toBe(true);
    expect(path.dirname(first.certFile)).toBe(dir);
    expect(fs.statSync(first.keyFile).mode & 0o777).toBe(0o600);
    const cert = fs.readFileSync(first.certFile, "utf8");
    const second = await ensureDesktopLinkTlsFiles(dir);
    expect(second).toEqual({ ...first, created: false });
    expect(fs.readFileSync(second.certFile, "utf8")).toBe(cert);
  });
});

describe("doctor line (§1, §1.1)", () => {
  const WG = { ...LO, wg0: [iface("10.8.0.2")] };
  const cfg = (desktopLink: Record<string, unknown>) =>
    ({ gateway: { desktopLink } }) as unknown as OpenClawConfig;

  it("says so when the link is on, bind unset and no private address exists", async () => {
    const stateDir = tempDir();
    expect(await desktopLinkDoctorLine({} as OpenClawConfig, { interfaces: LO, stateDir })).toEqual(
      { level: "warn", text: DESKTOP_LINK_NO_PRIVATE_ADDRESS },
    );
    expect(DESKTOP_LINK_NO_PRIVATE_ADDRESS).toContain("gateway.desktopLink.bind");
    expect(await desktopLinkDoctorLine(cfg({ enabled: false }), { interfaces: LO })).toBeNull();
  });

  it("picked port: the address and kept port, inside the range", async () => {
    const stateDir = tempDir();
    expect(await desktopLinkDoctorLine({} as OpenClawConfig, { interfaces: WG, stateDir })).toEqual(
      {
        level: "info",
        text: "desktop link: 10.8.0.2, port picked at the next start from 40850-40899 (inside 40700-40900, open on every node)",
      },
    );
    fs.writeFileSync(path.join(stateDir, "link.json"), JSON.stringify({ version: 1, port: 40851 }));
    expect(await desktopLinkDoctorLine({} as OpenClawConfig, { interfaces: WG, stateDir })).toEqual(
      {
        level: "info",
        text: "desktop link: wss://10.8.0.2:40851/desktop; port 40851 is inside 40700-40900 (open on every node)",
      },
    );
    // An old kept port outside the range: said, and that the next start moves it in.
    fs.writeFileSync(path.join(stateDir, "link.json"), JSON.stringify({ version: 1, port: 18790 }));
    const old = await desktopLinkDoctorLine({} as OpenClawConfig, { interfaces: WG, stateDir });
    expect(old?.text).toBe(
      "desktop link: wss://10.8.0.2:18790/desktop; port 18790 is outside 40700-40900, so a firewall may block it; it was kept from an earlier start, and the next gateway start moves it into 40850-40899",
    );
  });

  it("explicit port inside 40700-40900: used as written, no WARN", async () => {
    for (const port of [40700, 40800, 40900]) {
      const line = await desktopLinkDoctorLine(cfg({ bind: "10.8.0.2", port }), {
        interfaces: WG,
      });
      expect(line).toEqual({
        level: "info",
        text: `desktop link: wss://10.8.0.2:${port}/desktop (gateway.desktopLink.port); port ${port} is inside 40700-40900 (open on every node)`,
      });
    }
  });

  it("explicit port outside 40700-40900: one WARN naming the firewall rule to add", async () => {
    const line = await desktopLinkDoctorLine(cfg({ port: 18800 }), { interfaces: WG });
    expect(line).toEqual({
      level: "warn",
      text:
        "WARN desktop link: wss://10.8.0.2:18800/desktop (gateway.desktopLink.port); port 18800 is outside 40700-40900, so a firewall may block it. " +
        "Add a rule that lets TCP 18800 in from the WireGuard and LAN networks: ufw allow proto tcp from 10.8.0.0/24 to any port 18800 " +
        "(or set a port in 40700-40900)",
    });
    expect((await desktopLinkDoctorLine(cfg({ port: 40901 }), { interfaces: WG }))?.level).toBe(
      "warn",
    );
    expect((await desktopLinkDoctorLine(cfg({ port: 40699 }), { interfaces: WG }))?.level).toBe(
      "warn",
    );
    // A bind not on this host's interfaces: the rule names the network to fill in.
    const elsewhere = await desktopLinkDoctorLine(cfg({ bind: "192.168.7.9", port: 18800 }), {
      interfaces: LO,
    });
    expect(elsewhere?.text).toContain(
      "ufw allow proto tcp from <WireGuard/LAN network> to any port 18800",
    );
  });
});
