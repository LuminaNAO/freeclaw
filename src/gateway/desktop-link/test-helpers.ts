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
