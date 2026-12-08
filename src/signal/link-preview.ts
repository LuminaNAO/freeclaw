import { randomUUID } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fetchWithSsrFGuard } from "../infra/net/fetch-guard.js";
import { type LookupFn, SsrFBlockedError } from "../infra/net/ssrf.js";
import { resolvePreferredOpenClawTmpDir } from "../infra/tmp-openclaw-dir.js";
import { type ParsedIpAddress, parseCanonicalIpAddress } from "../shared/net/ip.js";

/**
 * docs/design/desktop-link.md §9: link previews on agent replies. Signal previews are built by
 * the sender, so the Signal channel fetches the page head itself and sends the card fields with
 * signal-cli's `--preview-*` options. Any failure means "no preview"; it never blocks a message.
 */

export const SIGNAL_LINK_PREVIEW_TIMEOUT_MS = 5_000;
export const SIGNAL_LINK_PREVIEW_MAX_BYTES = 2 * 1024 * 1024;
const MAX_TITLE_CHARS = 300;
const MAX_DESCRIPTION_CHARS = 1_000;
const MAX_REDIRECTS = 3;
const IMAGE_TYPES: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/gif": ".gif",
  "image/webp": ".webp",
};

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export type SignalLinkPreview = {
  url: string;
  title: string;
  description?: string;
  /** Local temp file of the og:image; call `cleanup` after the send. */
  imagePath?: string;
  cleanup: () => Promise<void>;
};

export type LocalInterface = { name: string; address: string; netmask: string };

export type SignalLinkPreviewDeps = {
  /** Injectable fetch (tests). */
  fetchImpl?: FetchLike;
  /** Injectable DNS lookup (tests). */
  lookupFn?: LookupFn;
  timeoutMs?: number;
  /** This host's interfaces (tests); defaults to os.networkInterfaces(). */
  localNetworks?: () => LocalInterface[];
  tmpDir?: string;
};

/** The first http(s) URL in `text`, exactly as written (Signal wants it in the body). */
export function findFirstHttpUrl(text: string): string | null {
  const match = /\bhttps?:\/\/[^\s<>"'`]+/i.exec(text ?? "");
  if (!match) {
    return null;
  }
  // Trailing sentence punctuation and an unbalanced closing bracket are not part of the link.
  let url = match[0].replace(/[.,;:!?]+$/, "");
  while (/[)\]}]$/.test(url)) {
    const close = url.at(-1)!;
    const open = close === ")" ? "(" : close === "]" ? "[" : "{";
    if (url.split(open).length >= url.split(close).length) {
      break;
    }
    url = url.slice(0, -1).replace(/[.,;:!?]+$/, "");
  }
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
    if (code[0] === "#") {
      const n =
        code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : Number(code.slice(1));
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : whole;
    }
    return ENTITIES[code.toLowerCase()] ?? whole;
  });
}

function clean(value: string | undefined, max: number): string | undefined {
  if (!value) {
    return undefined;
  }
  const text = decodeEntities(value).replace(/\s+/g, " ").trim();
  if (!text) {
    return undefined;
  }
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

function readAttr(tag: string, name: string): string | undefined {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i");
  const m = re.exec(tag);
  return m ? (m[1] ?? m[2] ?? m[3]) : undefined;
}

/** Title, description and og:image from a page's head (og: first, then the plain tags). */
export function parseLinkPreviewHead(
  html: string,
  baseUrl: string,
): { title?: string; description?: string; image?: string } {
  const headEnd = html.search(/<\/head\s*>|<body[\s>]/i);
  const head = headEnd >= 0 ? html.slice(0, headEnd) : html;
  const meta = new Map<string, string>();
  for (const tag of head.match(/<meta\b[^>]*>/gi) ?? []) {
    const key = (readAttr(tag, "property") ?? readAttr(tag, "name"))?.trim().toLowerCase();
    const content = readAttr(tag, "content");
    if (key && content !== undefined && !meta.has(key)) {
      meta.set(key, content);
    }
  }
  const titleTag = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(head)?.[1];
  const title = clean(
    meta.get("og:title") ?? titleTag ?? meta.get("twitter:title"),
    MAX_TITLE_CHARS,
  );
  const description = clean(
    meta.get("og:description") ?? meta.get("description") ?? meta.get("twitter:description"),
    MAX_DESCRIPTION_CHARS,
  );
  let image: string | undefined;
  const rawImage = (meta.get("og:image:secure_url") ?? meta.get("og:image"))?.trim();
  if (rawImage) {
    try {
      const resolved = new URL(decodeEntities(rawImage), baseUrl);
      if (resolved.protocol === "http:" || resolved.protocol === "https:") {
        image = resolved.toString();
      }
    } catch {
      image = undefined;
    }
  }
  return { title, description, image };
}

function defaultLocalNetworks(): LocalInterface[] {
  const out: LocalInterface[] = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const info of list ?? []) {
      out.push({ name, address: info.address, netmask: info.netmask });
    }
  }
  return out;
}

/** VPN tunnel interfaces (WireGuard and the like): their whole subnet is refused. */
const TUNNEL_INTERFACE = /^(wg|wt|tun|tap|tailscale|nebula|zt)/i;

function sameNetwork(target: ParsedIpAddress, own: ParsedIpAddress, mask: ParsedIpAddress) {
  const a = target.toByteArray();
  const b = own.toByteArray();
  const m = mask.toByteArray();
  return a.length === b.length && a.every((byte, i) => (byte & m[i]) === (b[i] & m[i]));
}

/**
 * Whether `address` is this host itself (any interface address) or on a VPN tunnel network of
 * this host (WireGuard, whatever range it uses). Loopback and private ranges are refused by the
 * SSRF guard already; this closes public-looking tunnel and interface addresses.
 */
export function isOwnOrTunnelAddress(address: string, interfaces: LocalInterface[]): boolean {
  const target = parseCanonicalIpAddress(address);
  if (!target) {
    return false;
  }
  for (const iface of interfaces) {
    const own = parseCanonicalIpAddress(iface.address);
    if (!own || own.kind() !== target.kind()) {
      continue;
    }
    if (own.toString() === target.toString()) {
      return true;
    }
    const mask = parseCanonicalIpAddress(iface.netmask);
    if (TUNNEL_INTERFACE.test(iface.name) && mask?.kind() === target.kind()) {
      if (sameNetwork(target, own, mask)) {
        return true;
      }
    }
  }
  return false;
}

/** A DNS lookup that refuses any answer on one of this host's own networks. */
function guardLocalNetworks(
  lookup: LookupFn | undefined,
  interfaces: () => LocalInterface[],
): LookupFn {
  const base = lookup ?? dnsLookup;
  return (async (host: string, opts: unknown) => {
    const results = (await (base as (h: string, o: unknown) => Promise<unknown>)(host, opts)) as
      | Array<{ address: string; family: number }>
      | { address: string; family: number };
    const list = Array.isArray(results) ? results : [results];
    const own = interfaces();
    for (const entry of list) {
      if (isOwnOrTunnelAddress(entry.address, own)) {
        throw new SsrFBlockedError("Blocked: resolves to this host or one of its tunnel networks");
      }
    }
    return results;
  }) as unknown as LookupFn;
}

async function readLimited(res: Response, maxBytes: number): Promise<Buffer> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error("too large");
  }
  const reader = res.body?.getReader();
  if (!reader) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) {
      throw new Error("too large");
    }
    return buf;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error("too large");
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

/** For an HTML page only the head matters: stop reading once it has ended. */
async function readHead(res: Response, maxBytes: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) {
    return (await readLimited(res, maxBytes)).toString("utf8");
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error("too large");
    }
    chunks.push(Buffer.from(value));
    if (/<\/head\s*>|<body[\s>]/i.test(Buffer.concat(chunks).toString("utf8"))) {
      await reader.cancel().catch(() => undefined);
      break;
    }
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function guardedGet(params: {
  url: string;
  accept: string;
  signal: AbortSignal;
  deps: SignalLinkPreviewDeps;
  lookupFn: LookupFn;
}) {
  return await fetchWithSsrFGuard({
    url: params.url,
    fetchImpl: params.deps.fetchImpl,
    lookupFn: params.lookupFn,
    signal: params.signal,
    maxRedirects: MAX_REDIRECTS,
    // No cookies: no jar, no credentials, nothing but a plain GET.
    init: {
      method: "GET",
      credentials: "omit",
      headers: { accept: params.accept, "user-agent": "FreeClaw-LinkPreview/1.0" },
    },
    auditContext: "signal-link-preview",
  });
}

/**
 * §9: build the preview for `url`, or null on any failure (not public, not http(s), timeout,
 * too large, not HTML, no title). The whole attempt, image included, is bounded by 5 s.
 */
export async function buildSignalLinkPreview(
  url: string,
  deps: SignalLinkPreviewDeps = {},
): Promise<SignalLinkPreview | null> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error("link preview timed out")),
    deps.timeoutMs ?? SIGNAL_LINK_PREVIEW_TIMEOUT_MS,
  );
  timer.unref?.();
  const lookupFn = guardLocalNetworks(deps.lookupFn, deps.localNetworks ?? defaultLocalNetworks);
  let imagePath: string | undefined;
  const cleanup = async () => {
    if (imagePath) {
      await fs.rm(imagePath, { force: true }).catch(() => undefined);
    }
  };
  // Every await below races the deadline, so a fetch that ignores the abort signal still ends.
  const deadline = new Promise<never>((_, reject) => {
    controller.signal.addEventListener("abort", () => reject(controller.signal.reason), {
      once: true,
    });
  });
  deadline.catch(() => undefined);
  const withDeadline = <T>(p: Promise<T>) => Promise.race([p, deadline]);
  try {
    const page = await withDeadline(
      guardedGet({
        url: parsed.toString(),
        accept: "text/html,application/xhtml+xml",
        signal: controller.signal,
        deps,
        lookupFn,
      }),
    );
    let head: { title?: string; description?: string; image?: string };
    try {
      const type = page.response.headers.get("content-type") ?? "";
      if (!page.response.ok || !/text\/html|application\/xhtml\+xml/i.test(type)) {
        return null;
      }
      const html = await withDeadline(readHead(page.response, SIGNAL_LINK_PREVIEW_MAX_BYTES));
      head = parseLinkPreviewHead(html, page.finalUrl);
    } finally {
      await page.release();
    }
    if (!head.title) {
      return null;
    }
    if (head.image) {
      try {
        const img = await withDeadline(
          guardedGet({
            url: head.image,
            accept: "image/jpeg,image/png,image/webp,image/gif",
            signal: controller.signal,
            deps,
            lookupFn,
          }),
        );
        try {
          const type = (img.response.headers.get("content-type") ?? "").split(";")[0].trim();
          const ext = IMAGE_TYPES[type.toLowerCase()];
          if (img.response.ok && ext) {
            const data = await withDeadline(
              readLimited(img.response, SIGNAL_LINK_PREVIEW_MAX_BYTES),
            );
            if (data.length > 0) {
              const dir = deps.tmpDir ?? resolvePreferredOpenClawTmpDir();
              const file = path.join(dir, `signal-preview-${randomUUID()}${ext}`);
              await fs.writeFile(file, data, { mode: 0o600 });
              imagePath = file;
            }
          }
        } finally {
          await img.release();
        }
      } catch {
        // A card without an image is still a card.
        await cleanup();
        imagePath = undefined;
      }
    }
    return {
      url,
      title: head.title,
      ...(head.description ? { description: head.description } : {}),
      ...(imagePath ? { imagePath } : {}),
      cleanup,
    };
  } catch {
    await cleanup();
    return null;
  } finally {
    clearTimeout(timer);
    if (!controller.signal.aborted) {
      controller.abort();
    }
  }
}
