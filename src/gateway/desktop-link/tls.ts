import { X509Certificate } from "node:crypto";
import fs from "node:fs/promises";
import type { ResolvedDesktopLinkConfig } from "../../config/desktop-link.js";
import { normalizeFingerprint } from "../../infra/tls/fingerprint.js";
import { resolveUserPath } from "../../utils.js";

export type DesktopLinkTlsMaterial = {
  cert: string;
  key: string;
  /** SHA-256 of the certificate (DER), lowercase hex without separators. */
  fingerprintSha256: string;
};

/** §1: load the listener's TLS key pair; the cert's SHA-256 is what the pairing block pins. */
export async function loadDesktopLinkTls(
  resolved: Pick<ResolvedDesktopLinkConfig, "certFile" | "keyFile">,
): Promise<DesktopLinkTlsMaterial> {
  const cert = await fs.readFile(resolveUserPath(resolved.certFile), "utf8");
  const key = await fs.readFile(resolveUserPath(resolved.keyFile), "utf8");
  const fingerprintSha256 = normalizeFingerprint(new X509Certificate(cert).fingerprint256 ?? "");
  if (!fingerprintSha256) {
    throw new Error("desktop link: unable to compute the TLS certificate fingerprint");
  }
  return { cert, key, fingerprintSha256 };
}

/** `wss://<bind>:<port>/desktop`, bracketing an IPv6 bind. */
export function formatDesktopLinkUrl(resolved: Pick<ResolvedDesktopLinkConfig, "bind" | "port">) {
  const host = resolved.bind.includes(":") ? `[${resolved.bind}]` : resolved.bind;
  return `wss://${host}:${resolved.port}/desktop`;
}
