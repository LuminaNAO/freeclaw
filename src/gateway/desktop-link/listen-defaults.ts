import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { readJsonFile, writeJsonAtomic } from "../../infra/json-files.js";

/**
 * docs/design/desktop-link.md §1 (operator 17 Dec 2026): what an install with no
 * `gateway.desktopLink` config listens on.
 *  - bind: a WireGuard or Tailscale interface address first, else the first RFC 1918 / ULA
 *    address. Never 0.0.0.0, never loopback-only, never a public address.
 *  - port: the first free port from the gateway port + 1 upward (at most 20 tries), chosen once
 *    and kept in `<state>/desktop/link.json`.
 *  - tls: a self-signed key pair created at first start in `<state>/desktop/` (key 0600), reused.
 */

export const DESKTOP_LINK_PORT_TRIES = 20;
export const DESKTOP_LINK_STATE_FILE = "link.json";
export const DESKTOP_LINK_CERT_FILE = "link-cert.pem";
export const DESKTOP_LINK_KEY_FILE = "link-key.pem";

/** One log line and one doctor line say this when no address can be picked. */
export const DESKTOP_LINK_NO_PRIVATE_ADDRESS =
  "desktop link: no private address (WireGuard, Tailscale, RFC 1918 or ULA) on this host, so it is not listening; set gateway.desktopLink.bind to choose one";
/** The pairing refusal reason for the same case. */
export const DESKTOP_LINK_NO_PRIVATE_ADDRESS_REASON =
  "no private address; set gateway.desktopLink.bind";

export type NetworkInterfaces = ReturnType<typeof os.networkInterfaces>;

function ipv4Bytes(address: string): number[] | null {
  if (!net.isIPv4(address)) {
    return null;
  }
  return address.split(".").map(Number);
}

/** RFC 1918: 10/8, 172.16/12, 192.168/16. */
export function isRfc1918Address(address: string): boolean {
  const b = ipv4Bytes(address);
  if (!b) {
    return false;
  }
  return (
    b[0] === 10 || (b[0] === 172 && b[1] >= 16 && b[1] <= 31) || (b[0] === 192 && b[1] === 168)
  );
}

/** ULA: fc00::/7. */
export function isUlaAddress(address: string): boolean {
  if (!net.isIPv6(address)) {
    return false;
  }
  const first = Number.parseInt(address.split(":")[0] || "0", 16);
  return (first & 0xfe00) === 0xfc00;
}

/** Tailscale's IPv4 range (CGNAT 100.64/10); its IPv6 range is inside the ULA block. */
function isTailscaleIpv4(address: string): boolean {
  const b = ipv4Bytes(address);
  return Boolean(b && b[0] === 100 && b[1] >= 64 && b[1] <= 127);
}

const TUNNEL_INTERFACE_RE = /^(wg|tailscale|ts\d)/i;

/**
 * §1: the picked bind, or null when the host has no private address. Loopback (internal),
 * link-local, wildcard and public addresses are never picked.
 */
export function pickPrivateAddress(
  interfaces: NetworkInterfaces = os.networkInterfaces(),
): string | null {
  const entries = Object.entries(interfaces).flatMap(([name, addrs]) =>
    (addrs ?? [])
      .filter((a) => !a.internal && !a.address.includes("%"))
      .map((a) => ({ name, address: a.address })),
  );
  const tunnel = entries.find(
    (e) =>
      TUNNEL_INTERFACE_RE.test(e.name) &&
      (isRfc1918Address(e.address) || isUlaAddress(e.address) || isTailscaleIpv4(e.address)),
  );
  if (tunnel) {
    return tunnel.address;
  }
  return (
    entries.find((e) => isRfc1918Address(e.address) || isUlaAddress(e.address))?.address ?? null
  );
}

async function isPortFreeOn(host: string, port: number): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    const probe = net.createServer();
    probe.once("error", () => resolve(false));
    probe.listen({ port, host, exclusive: true }, () => probe.close(() => resolve(true)));
  });
}

type LinkState = { version: 1; port: number };

/**
 * §1: the kept port from `<dir>/link.json`, else the first free port from `gatewayPort + 1`
 * (at most 20 tries), written there. Null when none of the 20 is free.
 */
export async function resolveDesktopLinkPort(params: {
  dir: string;
  host: string;
  gatewayPort: number;
  isPortFree?: (host: string, port: number) => Promise<boolean>;
}): Promise<number | null> {
  const file = path.join(params.dir, DESKTOP_LINK_STATE_FILE);
  const kept = await readJsonFile<Partial<LinkState>>(file);
  if (
    typeof kept?.port === "number" &&
    Number.isInteger(kept.port) &&
    kept.port > 0 &&
    kept.port <= 65535
  ) {
    return kept.port;
  }
  const isFree = params.isPortFree ?? isPortFreeOn;
  for (let i = 1; i <= DESKTOP_LINK_PORT_TRIES; i += 1) {
    const port = params.gatewayPort + i;
    if (port > 65535) {
      break;
    }
    // oxlint-disable-next-line no-await-in-loop
    if (await isFree(params.host, port)) {
      await writeJsonAtomic(file, { version: 1, port } satisfies LinkState, {
        mode: 0o600,
        ensureDirMode: 0o700,
        trailingNewline: true,
      });
      return port;
    }
  }
  return null;
}

const execFileAsync = promisify(execFile);

async function exists(file: string): Promise<boolean> {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

/** §1: the self-signed pair in `<dir>/`, created at first start (key 0600) and reused after. */
export async function ensureDesktopLinkTlsFiles(
  dir: string,
): Promise<{ certFile: string; keyFile: string; created: boolean }> {
  const certFile = path.join(dir, DESKTOP_LINK_CERT_FILE);
  const keyFile = path.join(dir, DESKTOP_LINK_KEY_FILE);
  if ((await exists(certFile)) && (await exists(keyFile))) {
    return { certFile, keyFile, created: false };
  }
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await execFileAsync("openssl", [
    "req",
    "-x509",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:prime256v1",
    "-sha256",
    "-days",
    "3650",
    "-nodes",
    "-keyout",
    keyFile,
    "-out",
    certFile,
    "-subj",
    "/CN=freeclaw-desktop-link",
  ]);
  await fs.chmod(keyFile, 0o600);
  return { certFile, keyFile, created: true };
}
