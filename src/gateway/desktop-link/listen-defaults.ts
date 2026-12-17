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
 *  - port (operator 18 Dec 2026): the first free port in the house range 40850-40899, chosen once
 *    and kept in `<state>/desktop/link.json`; a port kept from an earlier start outside the range
 *    is moved into it once. An explicit port is used as written.
 *  - tls: a self-signed key pair created at first start in `<state>/desktop/` (key 0600), reused.
 */

/** §1: where an unset link port is picked, inclusive. */
export const DESKTOP_LINK_PORT_RANGE: readonly [number, number] = [40850, 40899];
/** §1/§1.1: what every node already lets in from the WireGuard and LAN networks, inclusive. */
export const DESKTOP_LINK_OPEN_RANGE: readonly [number, number] = [40700, 40900];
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
  // §1: several tunnels -> the lowest interface name (wg0 before wg1), never the OS listing order.
  const tunnel = entries
    .filter(
      (e) =>
        TUNNEL_INTERFACE_RE.test(e.name) &&
        (isRfc1918Address(e.address) || isUlaAddress(e.address) || isTailscaleIpv4(e.address)),
    )
    .toSorted((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))[0];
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

function inRange(port: number, range: readonly [number, number]): boolean {
  return port >= range[0] && port <= range[1];
}

/** §1.1: true when the port is inside 40700-40900, the range every node already lets in. */
export function isDesktopLinkPortOpenRange(port: number): boolean {
  return inRange(port, DESKTOP_LINK_OPEN_RANGE);
}

function isValidPort(port: unknown): port is number {
  return typeof port === "number" && Number.isInteger(port) && port > 0 && port <= 65535;
}

/** §1: the port kept in `<dir>/link.json`, or null. */
export async function readKeptDesktopLinkPort(dir: string): Promise<number | null> {
  const kept = await readJsonFile<Partial<LinkState>>(path.join(dir, DESKTOP_LINK_STATE_FILE));
  return isValidPort(kept?.port) ? kept.port : null;
}

/**
 * §1: the kept port from `<dir>/link.json` when it is inside 40850-40899, else the first free
 * port in that range, written there. A kept port outside the range is moved in once; when no port
 * in the range is free it stays as it is (tried again at the next start). Null only when nothing
 * is kept and no port in the range is free.
 */
export async function resolveDesktopLinkPort(params: {
  dir: string;
  host: string;
  isPortFree?: (host: string, port: number) => Promise<boolean>;
  /** Tests only: a range other than 40850-40899 (no test touches the house range). */
  range?: readonly [number, number];
}): Promise<number | null> {
  const range = params.range ?? DESKTOP_LINK_PORT_RANGE;
  const file = path.join(params.dir, DESKTOP_LINK_STATE_FILE);
  const kept = await readKeptDesktopLinkPort(params.dir);
  if (kept !== null && inRange(kept, range)) {
    return kept;
  }
  const isFree = params.isPortFree ?? isPortFreeOn;
  for (let port = range[0]; port <= range[1]; port += 1) {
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
  return kept;
}

/** §1.1: "wss://host:port/desktop" (IPv6 in brackets). */
export function formatDesktopLinkUrl(host: string, port: number): string {
  return `wss://${net.isIPv6(host) ? `[${host}]` : host}:${port}/desktop`;
}

/** §1.1: whether the port is inside 40700-40900, in words. */
export function describeDesktopLinkPortRange(port: number): string {
  const [lo, hi] = DESKTOP_LINK_OPEN_RANGE;
  return isDesktopLinkPortOpenRange(port)
    ? `port ${port} is inside ${lo}-${hi} (open on every node)`
    : `port ${port} is outside ${lo}-${hi}, so a firewall may block it`;
}

/** §1.1: the start log line: the address and port the listener is on, inside the range or not. */
export function formatDesktopLinkListeningLine(host: string, port: number): string {
  const hint = isDesktopLinkPortOpenRange(port) ? "" : " (openclaw doctor names the rule to add)";
  return `desktop link listening on ${formatDesktopLinkUrl(host, port)}; ${describeDesktopLinkPortRange(port)}${hint}`;
}

/** The network (CIDR) of the interface that holds `address`, or null when none does. */
export function networkOfAddress(
  address: string,
  interfaces: NetworkInterfaces = os.networkInterfaces(),
): string | null {
  for (const addrs of Object.values(interfaces)) {
    const hit = (addrs ?? []).find((a) => a.address === address);
    if (!hit) {
      continue;
    }
    const a = ipv4Bytes(hit.address);
    const m = ipv4Bytes(hit.netmask);
    if (a && m) {
      const bits = m.reduce((n, byte) => n + byte.toString(2).replaceAll("0", "").length, 0);
      return `${a.map((byte, i) => byte & m[i]).join(".")}/${bits}`;
    }
    return hit.cidr ?? null;
  }
  return null;
}

/**
 * §1.1: the firewall rule a port outside 40700-40900 needs: TCP in on that port from the WireGuard
 * and LAN networks (`network` is the bind's own network when known).
 */
export function formatDesktopLinkFirewallRule(port: number, network?: string | null): string {
  const from = network || "<WireGuard/LAN network>";
  return `ufw allow proto tcp from ${from} to any port ${port}`;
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
