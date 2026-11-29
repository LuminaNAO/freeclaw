/**
 * docs/design/desktop-link.md §6 "Back from the human": files uploaded from FreeClaw Desktop wait
 * here, per session, until that session's next turn takes them as normal inbound attachments.
 * In memory only; the files themselves are already in the media inbox.
 */

export type DesktopUpload = {
  /** Absolute path in the media inbox. */
  path: string;
  mime: string;
  name: string;
  size: number;
  sha256: string;
  deviceId: string;
  receivedAtMs: number;
};

/** At most this many uploads wait per session; the oldest is dropped beyond it. */
export const DESKTOP_UPLOADS_MAX_PENDING = 20;

const pending = new Map<string, DesktopUpload[]>();

function normalizeKey(sessionKey: string): string {
  return sessionKey.trim().toLowerCase();
}

export function queueDesktopUpload(sessionKey: string, upload: DesktopUpload): void {
  const key = normalizeKey(sessionKey);
  if (!key) {
    return;
  }
  const list = pending.get(key) ?? [];
  list.push(upload);
  while (list.length > DESKTOP_UPLOADS_MAX_PENDING) {
    list.shift();
  }
  pending.set(key, list);
}

/** Take every upload waiting for `sessionKey` (the turn that calls this owns them). */
export function drainDesktopUploads(sessionKey: string | null | undefined): DesktopUpload[] {
  const key = normalizeKey(sessionKey ?? "");
  if (!key) {
    return [];
  }
  const list = pending.get(key);
  pending.delete(key);
  return list ?? [];
}

export function peekDesktopUploads(sessionKey: string): DesktopUpload[] {
  return (pending.get(normalizeKey(sessionKey)) ?? []).map((u) => ({ ...u }));
}

export function resetDesktopUploadsForTest(): void {
  pending.clear();
}
