import { drainDesktopUploads, type DesktopUpload } from "../../infra/desktop-uploads.js";
import type { MsgContext, TemplateContext } from "../templating.js";

/**
 * docs/design/desktop-link.md §6 "Back from the human": files uploaded from FreeClaw Desktop are
 * attached to the next turn of their session as normal inbound attachments (MediaPaths /
 * MediaTypes, so the media note, native images and sandbox staging treat them like any other),
 * with one line noting they came from FreeClaw Desktop.
 */

export const DESKTOP_UPLOAD_NOTE_PREFIX = "[from FreeClaw Desktop:";

function noteName(name: string): string {
  // The name is the human's; keep it from looking like another bracketed marker.
  return name.replace(/[[\]\r\n]/g, "_");
}

export function formatDesktopUploadNote(uploads: readonly DesktopUpload[]): string {
  const names = uploads.map((u) => noteName(u.name)).join(", ");
  const count = uploads.length === 1 ? "1 file" : `${uploads.length} files`;
  return `${DESKTOP_UPLOAD_NOTE_PREFIX} ${count}: ${names}]`;
}

function currentPaths(ctx: MsgContext): string[] {
  if (Array.isArray(ctx.MediaPaths) && ctx.MediaPaths.length > 0) {
    return [...ctx.MediaPaths];
  }
  return ctx.MediaPath?.trim() ? [ctx.MediaPath.trim()] : [];
}

function currentTypes(ctx: MsgContext, count: number): Array<string | undefined> {
  if (Array.isArray(ctx.MediaTypes) && ctx.MediaTypes.length === count) {
    return [...ctx.MediaTypes];
  }
  return Array.from({ length: count }, () => ctx.MediaType);
}

function appendNote(body: string | undefined, note: string): string {
  const trimmed = body?.trim() ?? "";
  return trimmed ? `${note}\n${body}` : note;
}

/**
 * Take the uploads waiting for `sessionKey` and add them to this turn. Returns what was added.
 * Heartbeat turns never take them (they are the human's, for their next message).
 */
export function applyDesktopUploadsToTurn(params: {
  ctx: MsgContext;
  sessionCtx: TemplateContext;
  sessionKey: string | undefined;
  isHeartbeat?: boolean;
}): DesktopUpload[] {
  if (params.isHeartbeat || !params.sessionKey) {
    return [];
  }
  const uploads = drainDesktopUploads(params.sessionKey);
  if (uploads.length === 0) {
    return [];
  }
  const paths = currentPaths(params.ctx);
  const types = currentTypes(params.ctx, paths.length);
  const nextPaths = [...paths, ...uploads.map((u) => u.path)];
  const nextTypes = [...types, ...uploads.map((u) => u.mime)].map((t) => t ?? "");
  const note = formatDesktopUploadNote(uploads);
  for (const target of [params.ctx, params.sessionCtx] as MsgContext[]) {
    target.MediaPaths = nextPaths;
    target.MediaTypes = nextTypes;
    target.MediaPath = nextPaths[0];
    target.MediaType = nextTypes[0];
    // Keep MediaUrls index-aligned with MediaPaths (an upload has no URL).
    if (Array.isArray(target.MediaUrls) && target.MediaUrls.length === paths.length) {
      target.MediaUrls = [...target.MediaUrls, ...uploads.map(() => "")];
    }
  }
  // The prompt body of the run is BodyStripped (falling back to Body).
  params.sessionCtx.BodyStripped = appendNote(
    params.sessionCtx.BodyStripped ?? params.sessionCtx.Body,
    note,
  );
  return uploads;
}
