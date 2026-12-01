import type { CallSource, CallSourceSink } from "../call-notes/types.js";
import type { SignalCallEventPayload } from "./socket-client.js";

/**
 * signal-call-notes §6.1 source `signal-direct`: milestone 1's 1:1 calls. signal-cli `callEvent`
 * notifications become core events; the core's actions become `acceptCall` / `rejectCall` /
 * `hangupCall` / `listCalls`. The source never records, transcribes, or starts a call.
 */

const CALL_ID_RE = /^-?\d{1,20}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type SignalDirectCallSource = CallSource & {
  /** Feed one signal-cli `callEvent` result. */
  onCallEvent: (event: SignalCallEventPayload) => void;
};

/** signal-cli call ids are Java longs: send them as the exact JSON number. */
export function callIdParam(callId: string): unknown {
  const rawJSON = (JSON as unknown as { rawJSON?: (text: string) => unknown }).rawJSON;
  if (rawJSON) {
    return rawJSON(callId);
  }
  const asNumber = Number(callId);
  if (!Number.isSafeInteger(asNumber)) {
    throw new Error("this Node.js cannot send a 64-bit call id exactly (needs JSON.rawJSON)");
  }
  return asNumber;
}

export function normalizeSignalCallId(value: unknown): string | undefined {
  if (typeof value === "string" && CALL_ID_RE.test(value)) {
    return value;
  }
  if (typeof value === "number" && Number.isSafeInteger(value)) {
    return String(value);
  }
  return undefined;
}

function readString(event: SignalCallEventPayload, key: string): string | undefined {
  const value = event[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function createSignalDirectCallSource(params: {
  /** signal-cli JSON-RPC on the channel's daemon (account already bound). */
  rpc: (method: string, params: Record<string, unknown>) => Promise<unknown>;
  /** Set once the source is attached to the core. */
  sink: () => CallSourceSink | undefined;
}): SignalDirectCallSource {
  const call = async (method: string, callId: string) =>
    await params.rpc(method, { callId: callIdParam(callId) });

  return {
    id: "signal-direct",
    turnLabel: "Signal voice call",
    // The 1:1 tunnel has an input device, but call notes never write to it.
    capabilities: { receive: true, send: false },
    accept: async (callId) => {
      const accepted = await call("acceptCall", callId);
      if (accepted && typeof accepted === "object") {
        const record = accepted as Record<string, unknown>;
        const pick = (key: string) =>
          typeof record[key] === "string" && record[key].trim() ? record[key].trim() : undefined;
        const outputDevice = pick("outputDeviceName");
        const inputDevice = pick("inputDeviceName");
        return {
          ...(outputDevice ? { outputDevice } : {}),
          ...(inputDevice ? { inputDevice } : {}),
        };
      }
      return {};
    },
    decline: async (callId) => {
      await call("rejectCall", callId);
    },
    hangup: async (callId) => {
      await call("hangupCall", callId);
    },
    isLive: async (callId) => {
      const calls = await params.rpc("listCalls", {});
      if (!Array.isArray(calls)) {
        return undefined;
      }
      return calls.some(
        (entry) =>
          entry &&
          typeof entry === "object" &&
          normalizeSignalCallId((entry as Record<string, unknown>).callId) === callId,
      );
    },
    onCallEvent: (event) => {
      const sink = params.sink();
      const callId = normalizeSignalCallId(event.callId);
      const state = readString(event, "state");
      if (!sink || !callId || !state) {
        return;
      }
      switch (state) {
        case "RINGING_INCOMING": {
          const uuid = readString(event, "uuid")?.toLowerCase();
          const number = readString(event, "number");
          // A caller without a valid uuid is offered with an empty id: never allowed.
          const id = uuid && UUID_RE.test(uuid) ? uuid : "";
          sink({
            type: "offered",
            callId,
            conversation: { kind: "direct", peer: number ? { id, number } : { id } },
            outputDevice: readString(event, "outputDeviceName"),
            outgoing: event.isOutgoing === true,
          });
          return;
        }
        case "CONNECTED":
          sink({
            type: "connected",
            callId,
            outputDevice: readString(event, "outputDeviceName"),
            inputDevice: readString(event, "inputDeviceName"),
          });
          return;
        case "ENDED":
          sink({ type: "ended", callId, reason: readString(event, "reason") });
          return;
        default:
          return;
      }
    },
  };
}
