import { describe, expect, it } from "vitest";
import {
  isDesktopLinkEnabled,
  isUnspecifiedAddress,
  listDesktopLinkConfigIssues,
  resolveDesktopLinkConfig,
} from "./desktop-link.js";
import { validateConfigObject } from "./validation.js";

const TLS = { certFile: "/tmp/desktop-cert.pem", keyFile: "/tmp/desktop-key.pem" };

describe("gateway.desktopLink config (desktop-link §1, §5)", () => {
  it("is on by default: no config resolves to a link with everything picked at start", () => {
    const picked = {
      bind: null,
      port: null,
      certFile: null,
      keyFile: null,
      deskHosts: [],
      deskPorts: [40830, 40839],
    };
    expect(resolveDesktopLinkConfig(undefined)).toEqual(picked);
    expect(resolveDesktopLinkConfig({})).toEqual(picked);
    expect(resolveDesktopLinkConfig({ bind: "192.0.2.10", port: 18800, tls: TLS })).toMatchObject({
      bind: "192.0.2.10",
      port: 18800,
    });
    expect(validateConfigObject({}).ok).toBe(true);
    expect(validateConfigObject({ gateway: { desktopLink: {} } }).ok).toBe(true);
  });

  it("enabled: false is the only way off", () => {
    expect(isDesktopLinkEnabled(undefined)).toBe(true);
    expect(isDesktopLinkEnabled({})).toBe(true);
    expect(isDesktopLinkEnabled({ enabled: false })).toBe(false);
    expect(resolveDesktopLinkConfig({ enabled: false, bind: "192.0.2.10" })).toBeNull();
  });

  it("refuses a bind of 0.0.0.0 and ::", () => {
    for (const bind of [
      "0.0.0.0",
      "::",
      "[::]",
      "0:0:0:0:0:0:0:0",
      "::ffff:0.0.0.0",
      // Other spellings of the same wildcard (audit): judged on bytes, not text.
      "::0.0.0.0",
      "::%lo",
      "0::0%lo",
      "::ffff:0:0",
      "::ffff:0000:0000",
      "0:0:0:0:0:ffff:0:0",
      "0:0::0",
      "[::0]",
      "0:0:0:0:0:0:0.0.0.0",
    ]) {
      expect(isUnspecifiedAddress(bind), bind).toBe(true);
      const issues = listDesktopLinkConfigIssues({ enabled: true, bind, port: 18800, tls: TLS });
      expect(
        issues.map((i) => i.path),
        bind,
      ).toContain("bind");
      const res = validateConfigObject({
        gateway: { desktopLink: { enabled: true, bind, port: 18800, tls: TLS } },
      });
      expect(res.ok, bind).toBe(false);
    }
  });

  it("an unset bind is picked; an empty bind or a host name is refused", () => {
    expect(listDesktopLinkConfigIssues({ enabled: true, port: 18800, tls: TLS })).toEqual([]);
    expect(
      listDesktopLinkConfigIssues({ bind: " ", port: 18800, tls: TLS }).map((i) => i.path),
    ).toEqual(["bind"]);
    expect(
      listDesktopLinkConfigIssues({ enabled: true, bind: "localhost", port: 18800, tls: TLS }).map(
        (i) => i.path,
      ),
    ).toEqual(["bind"]);
  });

  it("TLS is required: unset creates a pair; a set tls needs both files", () => {
    expect(listDesktopLinkConfigIssues({ enabled: true, bind: "192.0.2.10", port: 18800 })).toEqual(
      [],
    );
    const issues = listDesktopLinkConfigIssues({ bind: "192.0.2.10", tls: {} });
    expect(issues.map((i) => i.path)).toEqual(["tls.certFile", "tls.keyFile"]);
    const res = validateConfigObject({
      gateway: { desktopLink: { enabled: true, bind: "192.0.2.10", port: 18800, tls: {} } },
    });
    expect(res.ok).toBe(false);
  });

  it("accepts an explicit address with TLS", () => {
    const cfg = { enabled: true, bind: "192.0.2.10", port: 18800, tls: TLS };
    expect(listDesktopLinkConfigIssues(cfg)).toEqual([]);
    expect(resolveDesktopLinkConfig(cfg)).toEqual({
      bind: "192.0.2.10",
      port: 18800,
      certFile: TLS.certFile,
      keyFile: TLS.keyFile,
      deskHosts: [],
      deskPorts: [40830, 40839],
    });
    expect(validateConfigObject({ gateway: { desktopLink: cfg } }).ok).toBe(true);
    for (const ok of ["fd00::2", "::1", "::ffff:192.0.2.10", "2001:db8::1", "::2", "1::"]) {
      expect(isUnspecifiedAddress(ok), ok).toBe(false);
    }
    // A zone id is never an explicit address, even on a link-local one.
    expect(
      listDesktopLinkConfigIssues({
        enabled: true,
        bind: "fe80::1%eth0",
        port: 18800,
        tls: TLS,
      }).map((i) => i.path),
    ).toEqual(["bind"]);
  });

  it("§7: deskHosts must be explicit addresses and deskPorts whole VNC + web pairs", () => {
    const base = { enabled: true, bind: "192.0.2.10", port: 18800, tls: TLS };
    for (const bad of [["0.0.0.0"], ["::"], ["desk.example"], [""], ["fe80::1%eth0"]]) {
      expect(
        listDesktopLinkConfigIssues({ ...base, deskHosts: bad }).map((i) => i.path),
        String(bad),
      ).toEqual(["deskHosts"]);
      expect(
        validateConfigObject({ gateway: { desktopLink: { ...base, deskHosts: bad } } }).ok,
      ).toBe(false);
    }
    for (const bad of [
      [40839, 40830],
      [40830, 40838],
      [0, 1],
    ] as Array<[number, number]>) {
      expect(
        listDesktopLinkConfigIssues({ ...base, deskPorts: bad }).map((i) => i.path),
        String(bad),
      ).toEqual(["deskPorts"]);
    }
    const ok = { ...base, deskHosts: ["192.0.2.11", "[fd00::2]"], deskPorts: [40840, 40849] };
    expect(listDesktopLinkConfigIssues(ok as never)).toEqual([]);
    expect(validateConfigObject({ gateway: { desktopLink: ok } }).ok).toBe(true);
    expect(resolveDesktopLinkConfig(ok as never)).toMatchObject({
      deskHosts: ["192.0.2.11", "fd00::2"],
      deskPorts: [40840, 40849],
    });
  });
});
