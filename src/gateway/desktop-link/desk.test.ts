import fs from "node:fs";
import { describe, expect, it } from "vitest";
import {
  checkDeskUrl,
  findDeskCertSha256,
  isDeskWebPort,
  normalizeCertSha256,
  normalizeDeskReason,
} from "./desk.js";
import { installFakeAgentdesk, makeTempDir } from "./test-helpers.js";

/** docs/design/desktop-link.md §7: desk URL host and port rules. */

const cfg = {
  bind: "192.0.2.10",
  deskHosts: ["192.0.2.11", "fd00::2"],
  deskPorts: [40830, 40839] as [number, number],
};

describe("desk URL rules (desktop-link §7)", () => {
  it("accepts http(s) on the bind address or a deskHosts address, on an agentdesk web port", () => {
    for (const [url, want] of [
      ["http://192.0.2.10:40831/", "http://192.0.2.10:40831/"],
      ["https://192.0.2.10:40839/", "https://192.0.2.10:40839/"],
      ["http://192.0.2.11:40833", "http://192.0.2.11:40833/"],
      ["http://[fd00::2]:40835/", "http://[fd00::2]:40835/"],
      ["http://[FD00:0:0:0:0:0:0:2]:40835/", "http://[fd00::2]:40835/"],
      ["http://192.0.2.10:40831/?view_only=1#x", "http://192.0.2.10:40831/?view_only=1#x"],
    ]) {
      expect(checkDeskUrl(url, cfg), url).toEqual({ ok: true, url: want });
    }
  });

  it("refuses foreign hosts", () => {
    for (const url of [
      "http://192.0.2.99:40831/",
      "http://127.0.0.1:40831/",
      "http://localhost:40831/",
      "http://desk.example:40831/",
      "http://0.0.0.0:40831/",
      "http://[::]:40831/",
      "http://[::1]:40831/",
      "http://[fd00::3]:40831/",
      // Other spellings that are not the bind address, and tricks around the authority.
      "http://192.0.2.10.example:40831/",
      "http://192.0.2.10@198.51.100.7:40831/",
      "http://user:pw@192.0.2.10:40831/",
    ]) {
      expect(checkDeskUrl(url, cfg).ok, url).toBe(false);
    }
    // 3221225994 is 192.0.2.10 as an integer: WHATWG canonicalizes it to the same host, and the
    // normalized spelling is what is sent.
    expect(checkDeskUrl("http://3221225994:40831/", cfg)).toEqual({
      ok: true,
      url: "http://192.0.2.10:40831/",
    });
    expect(checkDeskUrl("http://3221225996:40831/", cfg).ok).toBe(false);
  });

  it("refuses foreign ports: outside the range, VNC ports, default ports", () => {
    for (const url of [
      "http://192.0.2.10/",
      "http://192.0.2.10:80/",
      "https://192.0.2.10:443/",
      "http://192.0.2.10:40830/",
      "http://192.0.2.10:40832/",
      "http://192.0.2.10:40838/",
      "http://192.0.2.10:40829/",
      "http://192.0.2.10:40840/",
      "http://192.0.2.10:40841/",
      "http://192.0.2.10:18800/",
    ]) {
      expect(checkDeskUrl(url, cfg).ok, url).toBe(false);
    }
    expect(isDeskWebPort(40831, [40830, 40839])).toBe(true);
    expect(isDeskWebPort(40830, [40830, 40839])).toBe(false);
  });

  it("refuses other schemes and malformed links", () => {
    for (const url of [
      undefined,
      "",
      "   ",
      "ftp://192.0.2.10:40831/",
      "ws://192.0.2.10:40831/",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "192.0.2.10:40831",
      "http://192.0.2.10:40831/a b",
      "http:\\\\192.0.2.10:40831\\",
      `http://192.0.2.10:40831/${"a".repeat(3000)}`,
    ]) {
      expect(checkDeskUrl(url, cfg).ok, String(url)).toBe(false);
    }
  });

  it("normalizes the reason", () => {
    expect(normalizeDeskReason(undefined)).toBeNull();
    expect(normalizeDeskReason("  ")).toBeNull();
    expect(normalizeDeskReason(" log in\nplease ")).toBe("log in please");
    expect(normalizeDeskReason("x".repeat(900))).toHaveLength(500);
  });
});

/** docs/design/desktop-link.md §7.1: the certificate fingerprint of an https desk. */
const FP = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
const FP_COLONS = FP.toUpperCase().match(/../g)!.join(":");

describe("desk certificate fingerprint (desktop-link §7.1)", () => {
  it("normalizes to lowercase hex without colons", () => {
    expect(normalizeCertSha256(FP)).toBe(FP);
    expect(normalizeCertSha256(FP_COLONS)).toBe(FP);
    expect(normalizeCertSha256(`  ${FP.toUpperCase()} `)).toBe(FP);
    for (const bad of [undefined, null, 42, "", "abc", `${FP}00`, FP.replace("a", "g")]) {
      expect(normalizeCertSha256(bad), String(bad)).toBeNull();
    }
  });

  it("finds the fingerprint of the desk with that web link via a fake agentdesk status", async () => {
    const dir = makeTempDir("desk-fp-");
    const restore = installFakeAgentdesk(dir, [
      { name: "other", web: "https://192.0.2.10:40833/", certSha256: "0".repeat(64) },
      { name: "default", web: "https://192.0.2.10:40831/", certSha256: FP_COLONS },
    ]);
    try {
      expect(await findDeskCertSha256("https://192.0.2.10:40831/")).toBe(FP);
      expect(await findDeskCertSha256("https://192.0.2.10:40835/")).toBeNull();
    } finally {
      restore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is null when agentdesk fails, prints no JSON, or the desk has no fingerprint", async () => {
    for (const status of [null, [{ web: "https://192.0.2.10:40831/" }], []]) {
      const dir = makeTempDir("desk-fp-");
      const restore = installFakeAgentdesk(dir, status);
      try {
        expect(await findDeskCertSha256("https://192.0.2.10:40831/"), JSON.stringify(status)).toBe(
          null,
        );
      } finally {
        restore();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    expect(
      await findDeskCertSha256("https://192.0.2.10:40831/", {
        execFile: async () => ({ stdout: "not json" }),
      }),
    ).toBeNull();
  });
});
