import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import { makeTempDir } from "../gateway/desktop-link/test-helpers.js";
import type { LookupFn } from "../infra/net/ssrf.js";
import { buildSignalLinkPreview, type SignalLinkPreviewDeps } from "./link-preview.js";
import { sendMessageSignal } from "./send.js";

const urlOf = (u: RequestInfo | URL) =>
  typeof u === "string" ? u : u instanceof URL ? u.href : u.url;

/** docs/design/desktop-link.md §9: link previews ride along with a Signal send. */

const rpcMock = vi.fn();
const accountConfig: { linkPreviews?: boolean } = {};

vi.mock("./accounts.js", () => ({
  resolveSignalAccount: () => ({
    accountId: "default",
    enabled: true,
    baseUrl: "http://signal.local",
    configured: true,
    config: { account: "+15550001111", ...accountConfig },
  }),
}));

vi.mock("./client.js", () => ({
  signalRpcRequest: (...args: unknown[]) => rpcMock(...args),
}));

const cfg = {} as OpenClawConfig;
const TO = "uuid:00000000-0000-4000-8000-00000000000a";
const PAGE = `<html><head><title>Release notes</title>
<meta property="og:description" content="What changed.">
<meta property="og:image" content="https://example.com/card.jpg"></head><body></body></html>`;

let dir: string;
let fetchImpl: ReturnType<typeof vi.fn>;
let lookupAddress: string;

/** The real builder, with a fake fetch and DNS (nothing leaves the test). */
function realBuilder(overrides: Partial<SignalLinkPreviewDeps> = {}) {
  return (url: string) =>
    buildSignalLinkPreview(url, {
      fetchImpl: fetchImpl as unknown as SignalLinkPreviewDeps["fetchImpl"],
      lookupFn: vi.fn(async () => [{ address: lookupAddress, family: 4 }]) as unknown as LookupFn,
      localNetworks: () => [],
      tmpDir: dir,
      ...overrides,
    });
}

function lastSendParams(): Record<string, unknown> {
  return rpcMock.mock.lastCall?.[1] as Record<string, unknown>;
}

beforeEach(() => {
  dir = makeTempDir("signal-send-preview-");
  rpcMock.mockReset().mockResolvedValue({ timestamp: 42 });
  delete accountConfig.linkPreviews;
  lookupAddress = "93.184.216.34";
  fetchImpl = vi.fn(async (url: RequestInfo | URL) =>
    urlOf(url).endsWith("card.jpg")
      ? new Response(Buffer.from([0xff, 0xd8, 0xff, 0xe0]), {
          headers: { "content-type": "image/jpeg" },
        })
      : new Response(PAGE, { headers: { "content-type": "text/html" } }),
  );
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("Signal link previews (desktop-link §9)", () => {
  it("passes the preview fields for a public URL and removes the image after the send", async () => {
    let imageAtSend: string | undefined;
    rpcMock.mockImplementation(async (_m: string, params: Record<string, unknown>) => {
      imageAtSend = params.previewImage as string;
      expect(fs.existsSync(imageAtSend)).toBe(true);
      return { timestamp: 42 };
    });
    const res = await sendMessageSignal(
      TO,
      "Notes: https://example.com/notes and https://example.org/other",
      { cfg, buildLinkPreview: realBuilder() },
    );
    expect(res).toEqual({ messageId: "42", timestamp: 42 });
    expect(rpcMock).toHaveBeenCalledOnce();
    expect(lastSendParams()).toMatchObject({
      message: "Notes: https://example.com/notes and https://example.org/other",
      previewUrl: "https://example.com/notes",
      previewTitle: "Release notes",
      previewDescription: "What changed.",
      previewImage: expect.stringMatching(/signal-preview-.*\.jpg$/),
    });
    // First URL only.
    expect(fetchImpl.mock.calls.map((c) => urlOf(c[0] as RequestInfo | URL))).toEqual([
      "https://example.com/notes",
      "https://example.com/card.jpg",
    ]);
    expect(fs.existsSync(imageAtSend!)).toBe(false);
  });

  it("a private address is refused: the message goes out without a preview", async () => {
    lookupAddress = "192.168.1.20";
    await sendMessageSignal(TO, "see http://intranet.example/page", {
      cfg,
      buildLinkPreview: realBuilder(),
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(rpcMock).toHaveBeenCalledOnce();
    const params = lastSendParams();
    expect(params.message).toBe("see http://intranet.example/page");
    expect(Object.keys(params).filter((k) => k.startsWith("preview"))).toEqual([]);
  });

  it("a fetch timeout sends without a preview, never blocking the message", async () => {
    fetchImpl.mockImplementation(() => new Promise<Response>(() => {}));
    await sendMessageSignal(TO, "https://example.com/slow", {
      cfg,
      buildLinkPreview: realBuilder({ timeoutMs: 50 }),
    });
    expect(rpcMock).toHaveBeenCalledOnce();
    expect(lastSendParams()).not.toHaveProperty("previewUrl");
    expect(lastSendParams().message).toBe("https://example.com/slow");
  });

  it("a builder that throws sends without a preview", async () => {
    await sendMessageSignal(TO, "https://example.com/", {
      cfg,
      buildLinkPreview: async () => {
        throw new Error("boom");
      },
    });
    expect(rpcMock).toHaveBeenCalledOnce();
    expect(lastSendParams()).not.toHaveProperty("previewUrl");
  });

  it("signal-cli rejecting the preview re-sends once without it; other failures are not re-sent", async () => {
    rpcMock.mockRejectedValueOnce(new Error("Signal RPC -1: invalid preview"));
    await sendMessageSignal(TO, "https://example.com/notes", {
      cfg,
      buildLinkPreview: realBuilder(),
    });
    expect(rpcMock).toHaveBeenCalledTimes(2);
    expect(rpcMock.mock.calls[0][1]).toHaveProperty("previewUrl");
    expect(rpcMock.mock.calls[1][1]).not.toHaveProperty("previewUrl");
    expect(fs.readdirSync(dir)).toEqual([]);

    rpcMock.mockReset().mockRejectedValueOnce(new Error("Signal RPC send timed out after 1ms"));
    await expect(
      sendMessageSignal(TO, "https://example.com/notes", { cfg, buildLinkPreview: realBuilder() }),
    ).rejects.toThrow("timed out");
    expect(rpcMock).toHaveBeenCalledOnce();
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("off switch: channels.signal.linkPreviews=false fetches nothing", async () => {
    accountConfig.linkPreviews = false;
    const build = vi.fn(realBuilder());
    await sendMessageSignal(TO, "https://example.com/notes", { cfg, buildLinkPreview: build });
    expect(build).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(lastSendParams()).not.toHaveProperty("previewUrl");
  });

  it("no preview for a message with media, without a URL, or with linkPreview=false", async () => {
    const build = vi.fn(realBuilder());
    await sendMessageSignal(TO, "no links", { cfg, buildLinkPreview: build });
    await sendMessageSignal(TO, "https://example.com/", {
      cfg,
      buildLinkPreview: build,
      linkPreview: false,
    });
    await sendMessageSignal(TO, "https://example.com/", {
      cfg,
      buildLinkPreview: build,
      textMode: "plain",
      attachmentData: { fileName: "a.txt", contentType: "text/plain", data: Buffer.from("a") },
    });
    expect(build).not.toHaveBeenCalled();
    for (const call of rpcMock.mock.calls) {
      expect(call[1]).not.toHaveProperty("previewUrl");
    }
  });
});
