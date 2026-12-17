import fs from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import type { PublishDeskParams } from "../../gateway/desktop-link/server.js";
import { installFakeAgentdesk, makeTempDir } from "../../gateway/desktop-link/test-helpers.js";
import { DESKTOP_CANVAS_NOT_CONNECTED } from "./desktop-canvas-tool.js";
import { createDesktopDeskTool, shouldOfferDesktopDeskTool } from "./desktop-desk-tool.js";

/** docs/design/desktop-link.md §7: the desktop_desk tool. */

const A_DM = "agent:main:signal:direct:uuid:00000000-0000-4000-8000-00000000000a";
const link = {
  enabled: true,
  bind: "192.0.2.10",
  port: 18790,
  tls: { certFile: "/nonexistent/cert.pem", keyFile: "/nonexistent/key.pem" },
};
const cfg = { gateway: { desktopLink: link } } as OpenClawConfig;

let published: PublishDeskParams[];

function makeTool(opts?: { connected?: boolean; sessionKey?: string; config?: OpenClawConfig }) {
  return createDesktopDeskTool({
    config: opts?.config ?? cfg,
    agentSessionKey: opts?.sessionKey ?? A_DM,
    hasAudience: () => opts?.connected ?? true,
    publish: async (p) => {
      published.push(p);
      return { devices: 1 };
    },
  });
}

async function run(args: Record<string, unknown>, opts?: Parameters<typeof makeTool>[0]) {
  return (await makeTool(opts).execute("call", args)).details as Record<string, unknown>;
}

beforeEach(() => {
  published = [];
});

describe("desktop_desk tool (desktop-link §7)", () => {
  it("is offered in Signal DM and group sessions while the link is enabled", () => {
    expect(shouldOfferDesktopDeskTool({ config: cfg, agentSessionKey: A_DM })).toBe(true);
    expect(
      shouldOfferDesktopDeskTool({ config: cfg, agentSessionKey: "agent:main:signal:group:g1" }),
    ).toBe(true);
    // On by default (§1): only enabled: false turns it off.
    const off = { gateway: { desktopLink: { enabled: false } } };
    expect(shouldOfferDesktopDeskTool({ config: {}, agentSessionKey: A_DM })).toBe(true);
    expect(shouldOfferDesktopDeskTool({ config: off, agentSessionKey: A_DM })).toBe(false);
    expect(shouldOfferDesktopDeskTool({ config: cfg, agentSessionKey: "agent:main:main" })).toBe(
      false,
    );
    expect(
      shouldOfferDesktopDeskTool({ config: cfg, agentSessionKey: "agent:main:cron:job-1" }),
    ).toBe(false);
  });

  it("is refused without a desktop and sends nothing", async () => {
    for (const args of [{ action: "show", url: "http://192.0.2.10:40831/" }, { action: "close" }]) {
      const res = await run(args, { connected: false });
      expect(res).toMatchObject({ status: "refused", message: DESKTOP_CANVAS_NOT_CONNECTED });
    }
    const disabled = await run(
      { action: "show", url: "http://192.0.2.10:40831/" },
      { config: { gateway: { desktopLink: { ...link, enabled: false } } } as OpenClawConfig },
    );
    expect(disabled).toMatchObject({ status: "refused", reason: "no-desktop" });
    const cron = await run(
      { action: "show", url: "http://192.0.2.10:40831/" },
      { sessionKey: "agent:main:cron:job-1" },
    );
    expect(cron).toMatchObject({ status: "refused", reason: "no-desktop" });
    expect(published).toEqual([]);
  });

  it("show sends open with the checked url and reason; close sends close", async () => {
    const shown = await run({
      action: "show",
      url: " http://192.0.2.10:40831 ",
      reason: "log in, please",
    });
    expect(shown).toMatchObject({ status: "ok", action: "show", url: "http://192.0.2.10:40831/" });
    const closed = await run({ action: "close" });
    expect(closed).toMatchObject({ status: "ok", action: "close", url: null });
    expect(published).toEqual([
      {
        sessionKey: A_DM,
        op: "open",
        url: "http://192.0.2.10:40831/",
        reason: "log in, please",
        certSha256: null,
      },
      { sessionKey: A_DM, op: "close", url: null, reason: null, certSha256: null },
    ]);
  });

  it("refuses foreign hosts and ports (show, and a close that names a url)", async () => {
    for (const url of [
      undefined,
      "http://198.51.100.7:40831/",
      "http://localhost:40831/",
      "http://192.0.2.10:40830/",
      "http://192.0.2.10:40841/",
      "http://192.0.2.10:18790/",
      "file:///etc/passwd",
    ]) {
      const res = await run({ action: "show", url });
      expect(res, String(url)).toMatchObject({ status: "refused", reason: "url" });
    }
    expect(await run({ action: "close", url: "http://198.51.100.7:40831/" })).toMatchObject({
      status: "refused",
      reason: "url",
    });
    expect(published).toEqual([]);
  });

  it("honours deskHosts and deskPorts", async () => {
    const custom = {
      gateway: {
        desktopLink: { ...link, deskHosts: ["192.0.2.20"], deskPorts: [40850, 40859] },
      },
    } as OpenClawConfig;
    expect(
      await run({ action: "show", url: "http://192.0.2.20:40851/" }, { config: custom }),
    ).toMatchObject({ status: "ok" });
    expect(
      await run({ action: "show", url: "http://192.0.2.10:40859/" }, { config: custom }),
    ).toMatchObject({ status: "ok" });
    expect(
      await run({ action: "show", url: "http://192.0.2.10:40831/" }, { config: custom }),
    ).toMatchObject({ status: "refused", reason: "url" });
  });

  it("rejects an unknown action", async () => {
    await expect(makeTool().execute("call", { action: "open" })).rejects.toThrow(/action/);
  });
});

/** docs/design/desktop-link.md §7.1: https desks carry the certificate fingerprint. */
const HTTPS_DESK = "https://192.0.2.10:40831/";
const FP = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
const FP_COLONS = FP.toUpperCase().match(/../g)!.join(":");

async function withFakeAgentdesk<T>(status: unknown, fn: () => Promise<T>): Promise<T> {
  const dir = makeTempDir("desk-tool-fp-");
  const restore = installFakeAgentdesk(dir, status);
  try {
    return await fn();
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("desktop_desk tool https desks (desktop-link §7.1)", () => {
  it("https show with an explicit fingerprint sends it normalized", async () => {
    // agentdesk failing proves the explicit value is used without asking it.
    const res = await withFakeAgentdesk(null, () =>
      run({ action: "show", url: HTTPS_DESK, certSha256: FP_COLONS, reason: "log in" }),
    );
    expect(res).toMatchObject({ status: "ok", url: HTTPS_DESK, certSha256: FP });
    expect(published).toEqual([
      { sessionKey: A_DM, op: "open", url: HTTPS_DESK, reason: "log in", certSha256: FP },
    ]);
  });

  it("https show without one finds it via agentdesk status --json", async () => {
    const res = await withFakeAgentdesk(
      [
        { name: "other", web: "https://192.0.2.10:40833/", certSha256: "0".repeat(64) },
        { name: "default", web: "https://192.0.2.10:40831", certSha256: FP_COLONS },
      ],
      () => run({ action: "show", url: HTTPS_DESK }),
    );
    expect(res).toMatchObject({ status: "ok", certSha256: FP });
    expect(published).toEqual([
      { sessionKey: A_DM, op: "open", url: HTTPS_DESK, reason: null, certSha256: FP },
    ]);
  });

  it("https with no fingerprint found is refused with a plain reason and sends nothing", async () => {
    for (const status of [
      null,
      [],
      [{ name: "default", web: HTTPS_DESK }],
      [{ name: "default", web: "https://192.0.2.10:40833/", certSha256: FP }],
    ]) {
      const res = await withFakeAgentdesk(status, () => run({ action: "show", url: HTTPS_DESK }));
      expect(res, JSON.stringify(status)).toMatchObject({ status: "refused", reason: "cert" });
      expect(String(res.message)).toMatch(/certificate fingerprint/);
    }
    // A malformed explicit fingerprint is refused too.
    expect(
      await run({ action: "show", url: HTTPS_DESK, certSha256: "not-a-fingerprint" }),
    ).toMatchObject({ status: "refused", reason: "cert" });
    expect(published).toEqual([]);
  });

  it("http is unchanged: no lookup, certSha256 null", async () => {
    const res = await withFakeAgentdesk(null, () =>
      run({ action: "show", url: "http://192.0.2.10:40831/", certSha256: FP }),
    );
    expect(res).toMatchObject({ status: "ok", certSha256: null });
    expect(published).toEqual([
      {
        sessionKey: A_DM,
        op: "open",
        url: "http://192.0.2.10:40831/",
        reason: null,
        certSha256: null,
      },
    ]);
  });

  it("the description says the link is https", () => {
    expect(makeTool().description).toMatch(/https web viewer/);
  });
});
