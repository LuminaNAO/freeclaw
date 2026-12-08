import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTempDir } from "../gateway/desktop-link/test-helpers.js";
import type { LookupFn } from "../infra/net/ssrf.js";
import {
  buildSignalLinkPreview,
  findFirstHttpUrl,
  isOwnOrTunnelAddress,
  type LocalInterface,
  parseLinkPreviewHead,
} from "./link-preview.js";

const urlOf = (u: RequestInfo | URL) =>
  typeof u === "string" ? u : u instanceof URL ? u.href : u.url;

/** docs/design/desktop-link.md §9: the page-head fetch behind Signal link previews. */

const PUBLIC = "93.184.216.34";
const PAGE = `<!doctype html><html><head>
<title>Plain title</title>
<meta property="og:title" content="Example &amp; Co">
<meta name="description" content="A page about things.">
<meta property="og:image" content="/card.png">
</head><body>${"x".repeat(100)}</body></html>`;
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

const lookupTo = (address: string) =>
  vi.fn(async () => [{ address, family: address.includes(":") ? 6 : 4 }]) as unknown as LookupFn;

function html(body: string, headers: Record<string, string> = {}) {
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8", ...headers },
  });
}

let dir: string;
const noInterfaces = (): LocalInterface[] => [];

beforeEach(() => {
  dir = makeTempDir("signal-preview-");
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("findFirstHttpUrl", () => {
  it("takes the first http(s) URL only, without trailing punctuation", () => {
    expect(findFirstHttpUrl("see https://example.com/a. and http://example.org")).toBe(
      "https://example.com/a",
    );
    expect(findFirstHttpUrl("(https://example.com/wiki/Foo_(bar))")).toBe(
      "https://example.com/wiki/Foo_(bar)",
    );
    expect(findFirstHttpUrl("link: https://example.com/x),")).toBe("https://example.com/x");
    expect(findFirstHttpUrl("ftp://example.com and file:///etc/passwd")).toBeNull();
    expect(findFirstHttpUrl("no links here")).toBeNull();
  });
});

describe("parseLinkPreviewHead", () => {
  it("prefers og: tags, falls back to title/description, resolves the image", () => {
    expect(parseLinkPreviewHead(PAGE, "https://example.com/p/")).toEqual({
      title: "Example & Co",
      description: "A page about things.",
      image: "https://example.com/card.png",
    });
    expect(
      parseLinkPreviewHead("<head><title> Only\n title </title></head>", "https://e.com/"),
    ).toEqual({ title: "Only title", description: undefined, image: undefined });
    // Tags after the head are ignored; non-http images are dropped.
    expect(
      parseLinkPreviewHead(
        `<head><meta content="javascript:x" property="og:image"></head><body><title>no</title>`,
        "https://e.com/",
      ),
    ).toEqual({ title: undefined, description: undefined, image: undefined });
  });
});

describe("isOwnOrTunnelAddress", () => {
  const ifaces: LocalInterface[] = [
    { name: "eth0", address: "203.0.113.10", netmask: "255.255.255.0" },
    { name: "wg0", address: "198.51.100.1", netmask: "255.255.255.0" },
  ];
  it("refuses this host's own addresses and its WireGuard network", () => {
    expect(isOwnOrTunnelAddress("203.0.113.10", ifaces)).toBe(true);
    expect(isOwnOrTunnelAddress("198.51.100.77", ifaces)).toBe(true);
    // A neighbour on a public LAN is not refused by this rule.
    expect(isOwnOrTunnelAddress("203.0.113.11", ifaces)).toBe(false);
    expect(isOwnOrTunnelAddress(PUBLIC, ifaces)).toBe(false);
  });
});

describe("buildSignalLinkPreview", () => {
  it("builds title, description and a temp image for a public URL (fake fetch)", async () => {
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const u = urlOf(url);
      expect(init?.credentials).toBe("omit");
      expect(new Headers(init?.headers).has("cookie")).toBe(false);
      if (u === "https://example.com/p/") {
        return html(PAGE);
      }
      if (u === "https://example.com/card.png") {
        return new Response(PNG, { headers: { "content-type": "image/png" } });
      }
      throw new Error(`unexpected ${u}`);
    });
    const preview = await buildSignalLinkPreview("https://example.com/p/", {
      fetchImpl,
      lookupFn: lookupTo(PUBLIC),
      localNetworks: noInterfaces,
      tmpDir: dir,
    });
    expect(preview).toMatchObject({
      url: "https://example.com/p/",
      title: "Example & Co",
      description: "A page about things.",
    });
    expect(preview!.imagePath && path.dirname(preview!.imagePath)).toBe(dir);
    expect(fs.readFileSync(preview!.imagePath!)).toEqual(PNG);
    await preview!.cleanup();
    expect(fs.existsSync(preview!.imagePath!)).toBe(false);
  });

  it("refuses private, loopback and own-tunnel targets without fetching", async () => {
    const fetchImpl = vi.fn(async () => html(PAGE));
    for (const [url, address] of [
      ["http://127.0.0.1/", "127.0.0.1"],
      ["http://localhost/", "127.0.0.1"],
      ["http://10.0.0.5/", "10.0.0.5"],
      ["http://intranet.example/", "192.168.1.20"],
      ["http://metadata.example/", "169.254.169.254"],
      ["http://v6.example/", "fd00::1"],
      ["http://vpn.example/", "198.51.100.9"],
    ]) {
      const preview = await buildSignalLinkPreview(url, {
        fetchImpl,
        lookupFn: lookupTo(address),
        localNetworks: () => [{ name: "wg0", address: "198.51.100.1", netmask: "255.255.255.0" }],
        tmpDir: dir,
      });
      expect(preview, url).toBeNull();
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("refuses a redirect to a private address", async () => {
    const lookupFn = vi.fn(async (host: string) => [
      { address: host === "inside.example" ? "10.0.0.7" : PUBLIC, family: 4 },
    ]) as unknown as LookupFn;
    const fetchImpl = vi.fn(async (url: RequestInfo | URL) =>
      urlOf(url).startsWith("https://example.com")
        ? new Response(null, { status: 302, headers: { location: "http://inside.example/" } })
        : html(PAGE),
    );
    expect(
      await buildSignalLinkPreview("https://example.com/", {
        fetchImpl,
        lookupFn,
        localNetworks: noInterfaces,
      }),
    ).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("only http(s)", async () => {
    const fetchImpl = vi.fn();
    for (const url of ["ftp://example.com/", "file:///etc/hosts", "javascript:alert(1)"]) {
      expect(await buildSignalLinkPreview(url, { fetchImpl })).toBeNull();
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("a fetch timeout gives no preview within the time limit", async () => {
    const fetchImpl = vi.fn(() => new Promise<Response>(() => {}));
    const started = Date.now();
    const preview = await buildSignalLinkPreview("https://example.com/", {
      fetchImpl,
      lookupFn: lookupTo(PUBLIC),
      localNetworks: noInterfaces,
      timeoutMs: 50,
    });
    expect(preview).toBeNull();
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("a page over 2 MB, a non-HTML page or a page without a title gives no preview", async () => {
    const deps = { lookupFn: lookupTo(PUBLIC), localNetworks: noInterfaces, tmpDir: dir };
    const big = `<html><head>${"<!-- pad -->".repeat(200_000)}<title>t</title></head>`;
    expect(
      await buildSignalLinkPreview("https://example.com/", {
        ...deps,
        fetchImpl: async () => html(big),
      }),
    ).toBeNull();
    expect(
      await buildSignalLinkPreview("https://example.com/", {
        ...deps,
        fetchImpl: async () =>
          new Response("{}", { headers: { "content-type": "application/json" } }),
      }),
    ).toBeNull();
    expect(
      await buildSignalLinkPreview("https://example.com/", {
        ...deps,
        fetchImpl: async () => html("<html><head></head><body></body></html>"),
      }),
    ).toBeNull();
  });

  it("an image that fails still gives a card without an image", async () => {
    const fetchImpl = vi.fn(async (url: RequestInfo | URL) =>
      urlOf(url).endsWith("card.png") ? new Response("no", { status: 404 }) : html(PAGE),
    );
    const preview = await buildSignalLinkPreview("https://example.com/p/", {
      fetchImpl,
      lookupFn: lookupTo(PUBLIC),
      localNetworks: noInterfaces,
      tmpDir: dir,
    });
    expect(preview).toMatchObject({ title: "Example & Co" });
    expect(preview?.imagePath).toBeUndefined();
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});
