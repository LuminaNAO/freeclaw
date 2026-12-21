import { loadConfig, type OpenClawConfig } from "../config/config.js";
import { resolveMarkdownTableMode } from "../config/markdown-tables.js";
import { kindFromMime } from "../media/mime.js";
import { resolveOutboundAttachmentFromUrl } from "../media/outbound-attachment.js";
import { prepareReplyAttachment, type ReplyMediaScope } from "../media/reply-attachment.js";
import { resolveSignalAccount } from "./accounts.js";
import { signalRpcRequest } from "./client.js";
import { markdownToSignalText, type SignalTextStyleRange } from "./format.js";
import {
  buildSignalLinkPreview,
  findFirstHttpUrl,
  type SignalLinkPreview,
  type SignalLinkPreviewDeps,
} from "./link-preview.js";
import { resolveSignalRpcContext } from "./rpc-context.js";

export type SignalSendOpts = {
  cfg?: OpenClawConfig;
  baseUrl?: string;
  account?: string;
  accountId?: string;
  mediaUrl?: string;
  replyMediaScope?: ReplyMediaScope;
  onCallNoteSent?: (timestamp: number, text: string) => void;
  mediaLocalRoots?: readonly string[];
  maxBytes?: number;
  timeoutMs?: number;
  textMode?: "markdown" | "plain";
  textStyles?: SignalTextStyleRange[];
  /**
   * Mark an audio attachment as a Signal voice note (voice ARCH §2.3). Sent as the signal-cli
   * JSON-RPC `send` param `voiceNote` (the `--voice-note` flag, signal-cli >= 0.14.2). Ignored
   * when the attachment is not audio.
   */
  voiceNote?: boolean;
  /**
   * An in-memory attachment with an exact file name and content type (desktop-link §2.1). Sent
   * to signal-cli as a data URI (`data:<type>;filename=<name>;base64,<data>`), so the bytes never
   * touch the media store. Ignored when `mediaUrl` is set.
   */
  attachmentData?: SignalInlineAttachment;
  /**
   * desktop-link §9: `false` never adds a link preview to this message. Otherwise a text-only
   * message with an http(s) URL gets one when `channels.signal.linkPreviews` is on (default).
   */
  linkPreview?: boolean;
  /** Injectable preview builder (tests). */
  buildLinkPreview?: (
    url: string,
    deps?: SignalLinkPreviewDeps,
  ) => Promise<SignalLinkPreview | null>;
};

export type SignalInlineAttachment = {
  fileName: string;
  contentType: string;
  data: Buffer;
};

/** signal-cli data URI for an inline attachment; `;` and `,` would end the name early. */
export function formatSignalDataUriAttachment(attachment: SignalInlineAttachment): string {
  const fileName = attachment.fileName.replace(/[;,\r\n]/g, "_");
  const contentType = attachment.contentType.replace(/[;,\s]/g, "");
  return `data:${contentType};filename=${fileName};base64,${attachment.data.toString("base64")}`;
}

export type SignalSendResult = {
  messageId: string;
  timestamp?: number;
};

export type SignalRpcOpts = Pick<SignalSendOpts, "baseUrl" | "account" | "accountId" | "timeoutMs">;

export type SignalReceiptType = "read" | "viewed";

type SignalTarget =
  | { type: "recipient"; recipient: string }
  | { type: "group"; groupId: string }
  | { type: "username"; username: string };

function parseTarget(raw: string): SignalTarget {
  let value = raw.trim();
  if (!value) {
    throw new Error("Signal recipient is required");
  }
  const lower = value.toLowerCase();
  if (lower.startsWith("signal:")) {
    value = value.slice("signal:".length).trim();
  }
  const normalized = value.toLowerCase();
  if (normalized.startsWith("group:")) {
    return { type: "group", groupId: value.slice("group:".length).trim() };
  }
  if (normalized.startsWith("username:")) {
    return {
      type: "username",
      username: value.slice("username:".length).trim(),
    };
  }
  if (normalized.startsWith("u:")) {
    return { type: "username", username: value.trim() };
  }
  // uuid ARCH §2.2: `uuid:<uuid>` (pairing ids, sender ids) is sent to signal-cli as the bare uuid.
  if (normalized.startsWith("uuid:")) {
    const uuid = value.slice("uuid:".length).trim();
    if (!uuid) {
      throw new Error("Signal recipient is required");
    }
    return { type: "recipient", recipient: uuid };
  }
  return { type: "recipient", recipient: value };
}

type SignalTargetParams = {
  recipient?: string[];
  groupId?: string;
  username?: string[];
};

type SignalTargetAllowlist = {
  recipient?: boolean;
  group?: boolean;
  username?: boolean;
};

function buildTargetParams(
  target: SignalTarget,
  allow: SignalTargetAllowlist,
): SignalTargetParams | null {
  if (target.type === "recipient") {
    if (!allow.recipient) {
      return null;
    }
    return { recipient: [target.recipient] };
  }
  if (target.type === "group") {
    if (!allow.group) {
      return null;
    }
    return { groupId: target.groupId };
  }
  if (target.type === "username") {
    if (!allow.username) {
      return null;
    }
    return { username: [target.username] };
  }
  return null;
}

export async function sendMessageSignal(
  to: string,
  text: string,
  opts: SignalSendOpts = {},
): Promise<SignalSendResult> {
  const cfg = opts.cfg ?? loadConfig();
  const accountInfo = resolveSignalAccount({
    cfg,
    accountId: opts.accountId,
  });
  const { baseUrl, account } = resolveSignalRpcContext(opts, accountInfo);
  const target = parseTarget(to);
  let message = text ?? "";
  let textStyles: SignalTextStyleRange[] = [];
  const textMode = opts.textMode ?? "markdown";
  const maxBytes = (() => {
    if (typeof opts.maxBytes === "number") {
      return opts.maxBytes;
    }
    if (typeof accountInfo.config.mediaMaxMb === "number") {
      return accountInfo.config.mediaMaxMb * 1024 * 1024;
    }
    if (typeof cfg.agents?.defaults?.mediaMaxMb === "number") {
      return cfg.agents.defaults.mediaMaxMb * 1024 * 1024;
    }
    return 8 * 1024 * 1024;
  })();

  let note: Buffer | undefined;
  let attachments: string[] | undefined;
  let voiceNote = false;
  if (opts.replyMediaScope && opts.mediaUrl !== undefined) {
    const media = await prepareReplyAttachment(opts.replyMediaScope, opts.mediaUrl, maxBytes);
    if (media.stagedPath && opts.onCallNoteSent) {
      note = media.data;
    }
    attachments = [media.stagedPath ?? formatSignalDataUriAttachment(media)];
    voiceNote = opts.voiceNote === true && kindFromMime(media.contentType) === "audio";
  } else if (opts.mediaUrl?.trim()) {
    const resolved = await resolveOutboundAttachmentFromUrl(opts.mediaUrl.trim(), maxBytes, {
      localRoots: opts.mediaLocalRoots,
    });
    attachments = [resolved.path];
    // voice ARCH §2.2: an attachment-only message goes out with an empty body; Signal accepts
    // it, and a `<media:kind>` placeholder would be shown to the reader as literal text.
    voiceNote =
      opts.voiceNote === true && kindFromMime(resolved.contentType ?? undefined) === "audio";
  } else if (opts.attachmentData) {
    attachments = [formatSignalDataUriAttachment(opts.attachmentData)];
  }

  if (message.trim()) {
    if (textMode === "plain") {
      textStyles = opts.textStyles ?? [];
    } else {
      const tableMode = resolveMarkdownTableMode({
        cfg,
        channel: "signal",
        accountId: accountInfo.accountId,
      });
      const formatted = markdownToSignalText(message, { tableMode });
      message = formatted.text;
      textStyles = formatted.styles;
    }
  }

  if (!message.trim() && (!attachments || attachments.length === 0)) {
    throw new Error("Signal send requires text or media");
  }

  const params: Record<string, unknown> = { message };
  if (textStyles.length > 0) {
    params["text-style"] = textStyles.map(
      (style) => `${style.start}:${style.length}:${style.style}`,
    );
  }
  if (account) {
    params.account = account;
  }
  if (attachments && attachments.length > 0) {
    params.attachments = attachments;
  }
  if (voiceNote) {
    params.voiceNote = true;
  }

  const targetParams = buildTargetParams(target, {
    recipient: true,
    group: true,
    username: true,
  });
  if (!targetParams) {
    throw new Error("Signal recipient is required");
  }
  Object.assign(params, targetParams);

  const rpc = (sendParams: Record<string, unknown>) =>
    signalRpcRequest<{ timestamp?: number }>("send", sendParams, {
      baseUrl,
      timeoutMs: opts.timeoutMs,
    });
  // desktop-link §9: a link preview for the first URL of a text message. Building it never
  // throws; a send signal-cli rejects with the preview goes out once more without it.
  const preview =
    opts.linkPreview !== false && accountInfo.config.linkPreviews !== false && !attachments?.length
      ? await resolveLinkPreview(message, opts.buildLinkPreview ?? buildSignalLinkPreview)
      : null;
  let result: { timestamp?: number } | undefined;
  if (preview) {
    try {
      result = await rpc({ ...params, ...signalPreviewParams(preview) });
    } catch (err) {
      // Only a JSON-RPC rejection (e.g. signal-cli refusing the preview) is known not to have
      // sent anything; a timeout or a broken connection may have, so it is never re-sent.
      if (!isSignalRpcRejection(err)) {
        throw err;
      }
      result = await rpc(params);
    } finally {
      await preview.cleanup();
    }
  } else {
    result = await rpc(params);
  }
  const timestamp = result?.timestamp;
  if (note && timestamp && Number.isSafeInteger(timestamp) && timestamp > 0) {
    try {
      opts.onCallNoteSent?.(timestamp, note.toString("utf8"));
    } catch {
      /* Observation cannot change delivery. */
    }
  }
  return {
    messageId: timestamp ? String(timestamp) : "unknown",
    timestamp,
  };
}

function isSignalRpcRejection(err: unknown): boolean {
  return err instanceof Error && /^Signal RPC (?:-?\d+|unknown): /.test(err.message);
}

async function resolveLinkPreview(
  message: string,
  build: NonNullable<SignalSendOpts["buildLinkPreview"]>,
): Promise<SignalLinkPreview | null> {
  // Signal shows a card only for a URL that is in the body, so look in the final text.
  const url = findFirstHttpUrl(message);
  if (!url) {
    return null;
  }
  try {
    return await build(url);
  } catch {
    return null;
  }
}

/** signal-cli `send` params for `--preview-url/-title/-description/-image` (JSON-RPC names). */
export function signalPreviewParams(preview: SignalLinkPreview): Record<string, string> {
  return {
    previewUrl: preview.url,
    previewTitle: preview.title,
    ...(preview.description ? { previewDescription: preview.description } : {}),
    ...(preview.imagePath ? { previewImage: preview.imagePath } : {}),
  };
}

export async function sendTypingSignal(
  to: string,
  opts: SignalRpcOpts & { stop?: boolean } = {},
): Promise<boolean> {
  const { baseUrl, account } = resolveSignalRpcContext(opts);
  const targetParams = buildTargetParams(parseTarget(to), {
    recipient: true,
    group: true,
  });
  if (!targetParams) {
    return false;
  }
  const params: Record<string, unknown> = { ...targetParams };
  if (account) {
    params.account = account;
  }
  if (opts.stop) {
    params.stop = true;
  }
  await signalRpcRequest("sendTyping", params, {
    baseUrl,
    timeoutMs: opts.timeoutMs,
  });
  return true;
}

export async function sendReadReceiptSignal(
  to: string,
  targetTimestamp: number,
  opts: SignalRpcOpts & { type?: SignalReceiptType } = {},
): Promise<boolean> {
  if (!Number.isFinite(targetTimestamp) || targetTimestamp <= 0) {
    return false;
  }
  const { baseUrl, account } = resolveSignalRpcContext(opts);
  const targetParams = buildTargetParams(parseTarget(to), {
    recipient: true,
  });
  if (!targetParams) {
    return false;
  }
  const params: Record<string, unknown> = {
    ...targetParams,
    targetTimestamp,
    type: opts.type ?? "read",
  };
  if (account) {
    params.account = account;
  }
  await signalRpcRequest("sendReceipt", params, {
    baseUrl,
    timeoutMs: opts.timeoutMs,
  });
  return true;
}
