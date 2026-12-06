import { resolveThinkingDefault } from "../../agents/model-selection.js";
import { getFollowupQueueDepth } from "../../auto-reply/reply/queue/enqueue.js";
import type { OpenClawConfig } from "../../config/config.js";
import { resolveFreshSessionTotalTokens } from "../../config/sessions/types.js";
import { resolveSessionContextWindowSummary } from "../../sessions/context-limit-summary.js";
import { loadSessionEntry, resolveSessionModelRef } from "../session-utils.js";
import type { DesktopStatus } from "./protocol.js";

/** §4 `status` for one session, read from the session store (read-only). */
export function readDesktopSessionStatus(sessionKey: string): DesktopStatus {
  let cfg: OpenClawConfig | undefined;
  try {
    const loaded = loadSessionEntry(sessionKey);
    cfg = loaded.cfg;
    const entry = loaded.entry;
    const ref = resolveSessionModelRef(cfg, entry, undefined);
    const thinking =
      entry?.thinkingLevel ??
      resolveThinkingDefault({ cfg, provider: ref.provider, model: ref.model });
    const window = resolveSessionContextWindowSummary({
      cfg,
      provider: ref.provider,
      model: ref.model,
      entry,
    });
    return {
      sessionKey,
      model: ref.model ? `${ref.provider}/${ref.model}` : null,
      thinking: thinking ?? null,
      contextUsed: resolveFreshSessionTotalTokens(entry) ?? null,
      contextLimit: window.tokens ?? null,
      compactions: entry?.compactionCount ?? 0,
      queueDepth: getFollowupQueueDepth(sessionKey),
    };
  } catch {
    return {
      sessionKey,
      model: null,
      thinking: null,
      contextUsed: null,
      contextLimit: null,
      compactions: 0,
      queueDepth: 0,
    };
  }
}
