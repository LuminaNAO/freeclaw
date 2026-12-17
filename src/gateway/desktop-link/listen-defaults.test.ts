import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import { desktopLinkDoctorLine } from "./doctor.js";
import {
  DESKTOP_LINK_NO_PRIVATE_ADDRESS,
  ensureDesktopLinkTlsFiles,
  type NetworkInterfaces,
  pickPrivateAddress,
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
  it("is the first free port from the gateway port + 1, kept in link.json across restarts", async () => {
    const dir = tempDir();
    const tried: number[] = [];
    const port = await resolveDesktopLinkPort({
      dir,
      host: "10.8.0.2",
      gatewayPort: 18789,
      isPortFree: async (_host, p) => {
        tried.push(p);
        return p >= 18792;
      },
    });
    expect(port).toBe(18792);
    expect(tried).toEqual([18790, 18791, 18792]);
    expect(JSON.parse(fs.readFileSync(path.join(dir, "link.json"), "utf8"))).toMatchObject({
      port: 18792,
    });
    // The next start keeps it without probing.
    const again = await resolveDesktopLinkPort({
      dir,
      host: "10.8.0.2",
      gatewayPort: 18789,
      isPortFree: async () => {
        throw new Error("must not probe");
      },
    });
    expect(again).toBe(18792);
  });

  it("tries at most 20 ports", async () => {
    const tried: number[] = [];
    const port = await resolveDesktopLinkPort({
      dir: tempDir(),
      host: "10.8.0.2",
      gatewayPort: 18789,
      isPortFree: async (_host, p) => {
        tried.push(p);
        return false;
      },
    });
    expect(port).toBeNull();
    expect(tried).toHaveLength(20);
    expect(tried.at(-1)).toBe(18809);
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

describe("doctor line (§1)", () => {
  it("says so when the link is on, bind unset and no private address exists", () => {
    expect(desktopLinkDoctorLine({} as OpenClawConfig, LO)).toBe(DESKTOP_LINK_NO_PRIVATE_ADDRESS);
    expect(DESKTOP_LINK_NO_PRIVATE_ADDRESS).toContain("gateway.desktopLink.bind");
    expect(desktopLinkDoctorLine({} as OpenClawConfig, { ...LO, wg0: [iface("10.8.0.2")] })).toBe(
      null,
    );
    const off = { gateway: { desktopLink: { enabled: false } } } as OpenClawConfig;
    expect(desktopLinkDoctorLine(off, LO)).toBeNull();
    const explicit = { gateway: { desktopLink: { bind: "127.0.0.1" } } } as OpenClawConfig;
    expect(desktopLinkDoctorLine(explicit, LO)).toBeNull();
  });
});
