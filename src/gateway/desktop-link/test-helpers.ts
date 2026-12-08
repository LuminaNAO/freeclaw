import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** A throwaway self-signed cert for 127.0.0.1 (desktop-link tests only). */
export function makeSelfSignedCert(dir: string): { certFile: string; keyFile: string } {
  const certFile = path.join(dir, "desktop-cert.pem");
  const keyFile = path.join(dir, "desktop-key.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-sha256",
      "-days",
      "1",
      "-nodes",
      "-keyout",
      keyFile,
      "-out",
      certFile,
      "-subj",
      "/CN=desktop-link-test",
    ],
    { stdio: "ignore" },
  );
  return { certFile, keyFile };
}

export function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function makeDeviceKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const spki = publicKey.export({ type: "spki", format: "der" });
  const raw = spki.subarray(spki.length - 32);
  const deviceKey = raw.toString("base64url");
  const sign = (payload: string) =>
    crypto.sign(null, Buffer.from(payload, "utf8"), privateKey).toString("base64url");
  return { deviceKey, sign };
}

/**
 * §7.1 tests: put a fake `agentdesk` first on PATH. `status --json` prints `status` (any JSON),
 * or exits 1 when `status` is null. Returns a restore function for PATH.
 */
export function installFakeAgentdesk(dir: string, status: unknown): () => void {
  const binDir = path.join(dir, "fake-agentdesk-bin");
  fs.mkdirSync(binDir, { recursive: true });
  const jsonFile = path.join(binDir, "status.json");
  const bin = path.join(binDir, "agentdesk");
  if (status === null) {
    fs.writeFileSync(bin, "#!/bin/sh\necho 'agentdesk: failed' >&2\nexit 1\n", { mode: 0o755 });
  } else {
    fs.writeFileSync(jsonFile, JSON.stringify(status));
    fs.writeFileSync(
      bin,
      `#!/bin/sh\nif [ "$1" = status ] && [ "$2" = --json ]; then cat '${jsonFile}'; exit 0; fi\nexit 2\n`,
      { mode: 0o755 },
    );
  }
  const prev = process.env.PATH;
  process.env.PATH = `${binDir}${path.delimiter}${prev ?? ""}`;
  return () => {
    process.env.PATH = prev;
  };
}
