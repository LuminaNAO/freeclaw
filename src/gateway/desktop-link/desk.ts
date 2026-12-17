import { execFile } from "node:child_process";
import net from "node:net";
import type { ResolvedDesktopLinkConfig } from "../../config/desktop-link.js";

/**
 * docs/design/desktop-link.md §7: the agent desk on the desktop. A desk link is the agentdesk web
 * viewer link (`http://<address>:<web port>/`). It is accepted only when it is http(s), its host is
 * this gateway's desktop-link bind address (or one in `gateway.desktopLink.deskHosts`), and its
 * port is a web port of the agentdesk port block. Anything else is refused.
 */

export const DESKTOP_DESK_MAX_URL_LENGTH = 2048;
export const DESKTOP_DESK_MAX_REASON_LENGTH = 500;

export type DeskUrlCheck = { ok: true; url: string } | { ok: false; reason: string };

/** The canonical (WHATWG) spelling of an IP literal host, or null when it is not an IP. */
function canonicalIpHost(address: string): string | null {
  const raw = address.trim().replace(/^\[|\]$/g, "");
  const family = net.isIP(raw);
  if (family === 0) {
    return null;
  }
  try {
    const host = new URL(`http://${family === 6 ? `[${raw}]` : raw}/`).hostname;
    return host.toLowerCase();
  } catch {
    return null;
  }
}

/** The allowed desk hosts (canonical spelling): the bind address plus `deskHosts`. */
export function allowedDeskHosts(cfg: Pick<ResolvedDesktopLinkConfig, "bind" | "deskHosts">) {
  const out = new Set<string>();
  for (const address of [...(cfg.bind ? [cfg.bind] : []), ...cfg.deskHosts]) {
    const host = canonicalIpHost(address);
    if (host) {
      out.add(host);
    }
  }
  return out;
}

/** agentdesk desk k uses lo+2k (VNC) and lo+2k+1 (web): only the web ports are accepted. */
export function isDeskWebPort(port: number, range: readonly [number, number]): boolean {
  const [lo, hi] = range;
  return Number.isInteger(port) && port > lo && port <= hi && (port - lo) % 2 === 1;
}

/** §7 URL host and port rules. Returns the normalized URL or why it is refused. */
export function checkDeskUrl(
  raw: unknown,
  cfg: Pick<ResolvedDesktopLinkConfig, "bind" | "deskHosts" | "deskPorts">,
): DeskUrlCheck {
  if (typeof raw !== "string" || !raw.trim()) {
    return { ok: false, reason: "url is required" };
  }
  const text = raw.trim();
  if (text.length > DESKTOP_DESK_MAX_URL_LENGTH) {
    return { ok: false, reason: "url is too long" };
  }
  // Control characters or whitespace inside a link are never an agentdesk link.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0020\u007f\\]/.test(text)) {
    return { ok: false, reason: "url must not contain spaces, control characters or backslashes" };
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, reason: "url is not a valid URL" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, reason: "url must be http or https" };
  }
  if (url.username || url.password) {
    return { ok: false, reason: "url must not carry credentials" };
  }
  const host = url.hostname.toLowerCase();
  // The literal must itself be an IP: names (even ones that resolve here) are refused.
  if (!canonicalIpHost(host)) {
    return { ok: false, reason: "url host must be an IP address of this gateway's desktop link" };
  }
  if (!allowedDeskHosts(cfg).has(host)) {
    return { ok: false, reason: "url host is not this gateway's desktop link address" };
  }
  if (!url.port) {
    return { ok: false, reason: "url must name the agentdesk web port" };
  }
  const port = Number(url.port);
  if (!isDeskWebPort(port, cfg.deskPorts)) {
    return {
      ok: false,
      reason: `url port must be an agentdesk web port in ${cfg.deskPorts[0]}-${cfg.deskPorts[1]}`,
    };
  }
  return { ok: true, url: url.toString() };
}

/** A reason as sent: trimmed, single line, capped; null when empty. */
export function normalizeDeskReason(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  // eslint-disable-next-line no-control-regex
  const text = raw.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return text ? text.slice(0, DESKTOP_DESK_MAX_REASON_LENGTH) : null;
}

/**
 * §7.1: a certificate SHA-256 as sent: lowercase hex, no colons (64 hex digits). Colons and
 * surrounding spaces are accepted on input. Returns null when it is not a SHA-256 fingerprint.
 */
export function normalizeCertSha256(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const hex = raw.trim().replace(/:/g, "").toLowerCase();
  return /^[0-9a-f]{64}$/.test(hex) ? hex : null;
}

export const AGENTDESK_STATUS_TIMEOUT_MS = 5_000;

type DeskExecFile = (
  file: string,
  args: string[],
  opts: { timeout: number; maxBuffer: number },
) => Promise<{ stdout: string }>;

const defaultDeskExecFile: DeskExecFile = (file, args, opts) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { ...opts, encoding: "utf8" }, (err, stdout) => {
      if (err) {
        reject(err);
        return;
      }
      resolve({ stdout });
    });
  });

function sameDeskUrl(a: unknown, b: string): boolean {
  if (typeof a !== "string" || !a.trim()) {
    return false;
  }
  try {
    return new URL(a.trim()).toString() === new URL(b).toString();
  } catch {
    return false;
  }
}

/**
 * §7.1: the fingerprint of the desk whose `web` link equals `url`, read from
 * `agentdesk status --json` (`certSha256`). Null when agentdesk is missing, fails, prints no
 * JSON, or no open desk has that link or a valid fingerprint.
 */
export async function findDeskCertSha256(
  url: string,
  deps?: { execFile?: DeskExecFile },
): Promise<string | null> {
  let stdout: string;
  try {
    ({ stdout } = await (deps?.execFile ?? defaultDeskExecFile)("agentdesk", ["status", "--json"], {
      timeout: AGENTDESK_STATUS_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
    }));
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    return null;
  }
  const desks = Array.isArray(parsed) ? parsed : [parsed];
  for (const desk of desks) {
    if (!desk || typeof desk !== "object") {
      continue;
    }
    const entry = desk as Record<string, unknown>;
    if (sameDeskUrl(entry.web, url)) {
      return normalizeCertSha256(entry.certSha256);
    }
  }
  return null;
}
