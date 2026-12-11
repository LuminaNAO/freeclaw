/** §12 reference wire contract: one rev sequence per connection across subscribed and all
 * status frames, starting at 1. Every explicit subscribe (including gap recovery) gets one
 * full:true subscribed snapshot; reconnect starts over. Subsequent deltas omit full, replace
 * whole top-level fields (including the scope array), and clear missing fields with null.
 * Only sent frames advance rev. Streaming and command responses never pass through here.
 */
import { isDeepStrictEqual } from "node:util";
import type { DesktopServerMessage, DesktopStatus, DesktopSubscribedMessage } from "./protocol.js";

export function sparseFields(
  previous: Record<string, unknown> | undefined,
  value: Record<string, unknown>,
) {
  const delta: Record<string, unknown> = {};
  for (const key of new Set([...Object.keys(previous ?? {}), ...Object.keys(value)])) {
    if (!previous || !isDeepStrictEqual(previous[key], value[key])) {
      delta[key] = value[key] ?? null;
    }
  }
  return delta;
}

export function createStateFrames(send: (frame: DesktopServerMessage) => void) {
  let rev = 0;
  let subscribed: DesktopSubscribedMessage | undefined;
  const statuses = new Map<string, DesktopStatus>();
  return {
    subscribed(value: DesktopSubscribedMessage, full: boolean) {
      const fields = full ? value : sparseFields(subscribed, value);
      if (!Object.keys(fields).length) {
        return;
      }
      send({ ...fields, type: "subscribed", rev: rev + 1, ...(full ? { full: true } : {}) });
      rev++;
      subscribed = value;
      if (full || "scope" in fields) {
        statuses.clear();
        for (const entry of value.scope) {
          if (entry.status) {
            statuses.set(entry.sessionKey, entry.status);
          }
        }
      }
    },
    status(value: DesktopStatus) {
      if (!subscribed) {
        return;
      }
      const previous = statuses.get(value.sessionKey);
      const fields = sparseFields(previous, value);
      if (!Object.keys(fields).length) {
        return;
      }
      send({
        ...fields,
        type: "status",
        sessionKey: value.sessionKey,
        rev: rev + 1,
        ...(!previous ? { full: true } : {}),
      });
      rev++;
      statuses.set(value.sessionKey, value);
    },
  };
}
