import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import type { PublishCanvasParams } from "../../gateway/desktop-link/server.js";
import {
  createDesktopCanvasTool,
  DESKTOP_CANVAS_NOT_CONNECTED,
  shouldOfferDesktopCanvasTool,
} from "./desktop-canvas-tool.js";

/** docs/design/desktop-link.md §6: the desktop_canvas tool. */

const A_DM = "agent:main:signal:direct:uuid:00000000-0000-4000-8000-00000000000a";
const cfg = {
  gateway: {
    desktopLink: {
      enabled: true,
      bind: "127.0.0.1",
      port: 18790,
      tls: { certFile: "/nonexistent/cert.pem", keyFile: "/nonexistent/key.pem" },
    },
  },
} as OpenClawConfig;

let dir: string;
let workspace: string;
let media: string;
let published: PublishCanvasParams[];

function makeTool(opts?: { connected?: boolean; sessionKey?: string }) {
  return createDesktopCanvasTool({
    config: cfg,
    agentSessionKey: opts?.sessionKey ?? A_DM,
    workspaceDir: workspace,
    mediaDir: media,
    hasAudience: () => opts?.connected ?? true,
    publish: async (p) => {
      published.push(p);
      return { devices: 1 };
    },
  });
}

async function run(args: Record<string, unknown>, opts?: { connected?: boolean }) {
  return (await makeTool(opts).execute("call", args)).details as Record<string, unknown>;
}

async function showPath(p: string) {
  return await run({ action: "show", path: p });
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-canvas-tool-"));
  workspace = path.join(dir, "workspace");
  media = path.join(dir, "media");
  fs.mkdirSync(workspace);
  fs.mkdirSync(path.join(media, "outbound"), { recursive: true });
  published = [];
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("desktop_canvas tool (desktop-link §6)", () => {
  it("is offered only with the link enabled, in Signal DM and group sessions", () => {
    expect(shouldOfferDesktopCanvasTool({ config: cfg, agentSessionKey: A_DM })).toBe(true);
    expect(
      shouldOfferDesktopCanvasTool({ config: cfg, agentSessionKey: "agent:main:signal:group:g1" }),
    ).toBe(true);
    // On by default (§1): only enabled: false turns it off.
    const off = { gateway: { desktopLink: { enabled: false } } };
    expect(shouldOfferDesktopCanvasTool({ config: {}, agentSessionKey: A_DM })).toBe(true);
    expect(shouldOfferDesktopCanvasTool({ config: off, agentSessionKey: A_DM })).toBe(false);
    for (const key of ["agent:main:main", "agent:main:cron:x", "agent:main:subagent:1"]) {
      expect(shouldOfferDesktopCanvasTool({ config: cfg, agentSessionKey: key })).toBe(false);
    }
  });

  it("is refused without a connected desktop, before reading anything", async () => {
    fs.writeFileSync(path.join(workspace, "a.txt"), "a");
    const readSpy = vi.spyOn(fs.promises, "open");
    for (const args of [
      { action: "show", path: "a.txt" },
      { action: "show", markdown: "x" },
      { action: "clear" },
    ]) {
      expect(await run(args, { connected: false })).toEqual({
        status: "refused",
        reason: "no-desktop",
        message: DESKTOP_CANVAS_NOT_CONNECTED,
      });
    }
    expect(readSpy).not.toHaveBeenCalled();
    readSpy.mockRestore();
    expect(published).toEqual([]);
  });

  it("path confinement: workspace and media only; escapes, symlinks and hard links refused", async () => {
    fs.writeFileSync(path.join(workspace, "ok.txt"), "inside");
    fs.writeFileSync(path.join(media, "outbound", "m.txt"), "media");
    fs.writeFileSync(path.join(dir, "secret.txt"), "outside");
    fs.symlinkSync(path.join(dir, "secret.txt"), path.join(workspace, "link.txt"));
    fs.linkSync(path.join(dir, "secret.txt"), path.join(workspace, "hard.txt"));
    fs.mkdirSync(path.join(workspace, "sub"));
    fs.symlinkSync(dir, path.join(workspace, "sub", "up"));

    expect(await showPath("ok.txt")).toMatchObject({ status: "ok", kind: "text" });
    expect(await showPath(path.join(workspace, "ok.txt"))).toMatchObject({ status: "ok" });
    expect(await showPath(path.join(media, "outbound", "m.txt"))).toMatchObject({ status: "ok" });

    for (const bad of [
      "../secret.txt",
      path.join(dir, "secret.txt"),
      "link.txt",
      "hard.txt",
      "sub/up/secret.txt",
      "~/secret.txt",
      "/etc/passwd",
      `${media}/../secret.txt`,
      "missing.txt",
      ".",
    ]) {
      await expect(showPath(bad), bad).rejects.toThrow();
    }
    expect(published).toHaveLength(3);
    expect(published.every((p) => p.op === "show" && !p.blob.toString().includes("outside"))).toBe(
      true,
    );
  });

  it("sandboxed: only the sandbox root (and its staged media); never the host media directory", async () => {
    const sandbox = path.join(dir, "sandbox");
    fs.mkdirSync(path.join(sandbox, "media", "inbound"), { recursive: true });
    fs.writeFileSync(path.join(sandbox, "media", "inbound", "x.png"), "png");
    fs.writeFileSync(path.join(sandbox, "own.txt"), "own");
    fs.mkdirSync(path.join(media, "inbound", "desktop", "u1"), { recursive: true });
    fs.writeFileSync(path.join(media, "inbound", "other.txt"), "other person");
    fs.writeFileSync(path.join(media, "inbound", "desktop", "u1", "up.txt"), "upload");
    fs.writeFileSync(path.join(workspace, "host.txt"), "host workspace");
    const sandboxed = createDesktopCanvasTool({
      config: cfg,
      agentSessionKey: A_DM,
      workspaceDir: workspace,
      sandboxRoot: sandbox,
      mediaDir: media,
      hasAudience: () => true,
      publish: async (p) => {
        published.push(p);
        return { devices: 1 };
      },
    });
    const show = async (p: string) =>
      (await sandboxed.execute("call", { action: "show", path: p })).details as Record<
        string,
        unknown
      >;
    expect(await show(path.join(sandbox, "media", "inbound", "x.png"))).toMatchObject({
      status: "ok",
    });
    expect(await show("media/inbound/x.png")).toMatchObject({ status: "ok" });
    expect(await show("own.txt")).toMatchObject({ status: "ok" });
    for (const bad of [
      path.join(media, "inbound", "other.txt"),
      path.join(media, "inbound", "desktop", "u1", "up.txt"),
      path.join(workspace, "host.txt"),
      "../media/inbound/other.txt",
    ]) {
      await expect(show(bad), bad).rejects.toThrow(/workspace or media/);
    }
    expect(published).toHaveLength(3);
  });

  it("each kind maps right", async () => {
    const files: Array<[string, Buffer | string, string, string]> = [
      ["a.png", Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"), "image", "image/png"],
      ["a.pdf", "%PDF-1.4\n%\u00e2\u00e3\n1 0 obj\n", "pdf", "application/pdf"],
      ["a.txt", "plain", "text", "text/plain"],
      ["a.md", "# Title", "markdown", "text/markdown"],
      ["a.csv", "h1,h2\n1,2\n", "table", "text/csv"],
      ["a.zip", Buffer.from("504b030414000000080000000000", "hex"), "file", "application/zip"],
      ["a.bin", Buffer.from([0, 1, 2, 3]), "file", "application/octet-stream"],
    ];
    for (const [name, content, kind, mime] of files) {
      fs.writeFileSync(path.join(workspace, name), content);
      expect(await showPath(name), name).toMatchObject({ status: "ok", kind });
      const last = published.at(-1) as Extract<PublishCanvasParams, { op: "show" }>;
      expect(last.item, name).toMatchObject({ kind, mime, name, title: name });
    }
    const items = published.map((p) => (p as Extract<PublishCanvasParams, { op: "show" }>).item);
    expect(items[2].text).toBe("plain");
    expect(items[3].text).toBe("# Title");
    expect(items[4].table).toEqual({ columns: ["h1", "h2"], rows: [["1", "2"]] });
    expect(items[0].text).toBeUndefined();

    await run({ action: "show", markdown: "**hi**", title: "Note" });
    expect(published.at(-1)).toMatchObject({
      op: "show",
      item: { kind: "markdown", title: "Note", text: "**hi**", mime: "text/markdown" },
    });
    await run({ action: "show", table: { columns: ["a", "b"], rows: [[1, "x"]] } });
    expect(published.at(-1)).toMatchObject({
      item: { kind: "table", table: { columns: ["a", "b"], rows: [[1, "x"]] } },
    });
    await run({ action: "clear" });
    expect(published.at(-1)).toEqual({ sessionKey: A_DM, op: "clear" });
  });

  it("limits: 50 MB files, 200 kB markdown, 5,000 rows, one source", async () => {
    const big = path.join(workspace, "big.bin");
    fs.writeFileSync(big, "");
    fs.truncateSync(big, 50 * 1024 * 1024 + 1);
    await expect(showPath("big.bin")).rejects.toThrow(/larger than/);
    expect(await run({ action: "show", markdown: "x".repeat(200 * 1024 + 1) })).toMatchObject({
      status: "refused",
      reason: "too-large",
    });
    expect(await run({ action: "show", markdown: "x".repeat(200 * 1024) })).toMatchObject({
      status: "ok",
    });
    const rows = Array.from({ length: 5001 }, () => [1]);
    expect(await run({ action: "show", table: { columns: ["a"], rows } })).toMatchObject({
      status: "refused",
      reason: "invalid-table",
    });
    await expect(
      run({ action: "show", markdown: "a", table: { columns: [], rows: [] } }),
    ).rejects.toThrow(/exactly one/);
    await expect(run({ action: "show" })).rejects.toThrow(/exactly one/);
    await expect(run({ action: "nope" })).rejects.toThrow(/action/);
  });
});
