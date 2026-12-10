import type { ChannelAccountSnapshot } from "../../channels/plugins/types.js";
import type { OpenClawConfig } from "../../config/config.js";
import { resolveSignalAccount } from "../../signal/accounts.js";
import { signalCheck } from "../../signal/client.js";
import { sleepWithAbort } from "../backoff.js";
import type { WaitForChannelReadyFn } from "./delivery-queue.js";

/** Default bound for one channel account to become ready during delivery recovery. */
export const DEFAULT_CHANNEL_READY_TIMEOUT_MS = 90_000;
const DEFAULT_CHANNEL_READY_POLL_MS = 500;

export type ChannelReadyCheck = (params: {
  cfg: OpenClawConfig;
  accountId?: string;
}) => Promise<boolean>;

/** Signal can send once its daemon answers (unix socket or HTTP endpoint up). */
const checkSignalReady: ChannelReadyCheck = async ({ cfg, accountId }) => {
  const account = resolveSignalAccount({ cfg, accountId });
  if (account.transportError || !account.baseUrl) {
    return false;
  }
  const res = await signalCheck(account.baseUrl, 1_000);
  return res.ok;
};

/**
 * Channels whose sends need a transport that comes up after the channel starts. Others are
 * ready as soon as their account is running.
 */
const CHANNEL_READY_CHECKS: Partial<Record<string, ChannelReadyCheck>> = {
  signal: checkSignalReady,
};

type RuntimeSnapshotLike = {
  channels: Partial<Record<string, ChannelAccountSnapshot>>;
  channelAccounts: Partial<Record<string, Record<string, ChannelAccountSnapshot>>>;
};

function findAccountSnapshot(
  snapshot: RuntimeSnapshotLike,
  channel: string,
  accountId?: string,
): ChannelAccountSnapshot | undefined {
  const id = accountId?.trim();
  if (id) {
    return snapshot.channelAccounts[channel]?.[id];
  }
  return snapshot.channels[channel];
}

/**
 * Build the readiness wait used by delivery recovery at gateway start (bounded; resolves false
 * on timeout). An account that is disabled, unconfigured or unknown, or a gateway that does not
 * start channels, is not waited for: its entries replay as before.
 */
export function createChannelReadyWaiter(params: {
  cfg: OpenClawConfig;
  getRuntimeSnapshot: () => RuntimeSnapshotLike;
  channelsStarted?: boolean;
  timeoutMs?: number;
  pollIntervalMs?: number;
  abortSignal?: AbortSignal;
  checks?: Partial<Record<string, ChannelReadyCheck>>;
}): WaitForChannelReadyFn {
  const checks = params.checks ?? CHANNEL_READY_CHECKS;
  const timeoutMs = Math.max(0, params.timeoutMs ?? DEFAULT_CHANNEL_READY_TIMEOUT_MS);
  const pollIntervalMs = Math.max(10, params.pollIntervalMs ?? DEFAULT_CHANNEL_READY_POLL_MS);
  return async ({ channel, accountId }) => {
    if (params.channelsStarted === false) {
      return true;
    }
    const initial = findAccountSnapshot(params.getRuntimeSnapshot(), channel, accountId);
    if (!initial || initial.enabled === false || initial.configured === false) {
      return true;
    }
    const check = checks[channel];
    const deadline = Date.now() + timeoutMs;
    while (true) {
      if (params.abortSignal?.aborted) {
        return false;
      }
      const current = findAccountSnapshot(params.getRuntimeSnapshot(), channel, accountId);
      if (current?.running) {
        let ok = true;
        if (check) {
          try {
            ok = await check({ cfg: params.cfg, accountId: current.accountId ?? accountId });
          } catch {
            ok = false;
          }
        }
        if (ok) {
          return true;
        }
      }
      if (Date.now() >= deadline) {
        return false;
      }
      try {
        await sleepWithAbort(pollIntervalMs, params.abortSignal);
      } catch {
        return false;
      }
    }
  };
}
