import { afterEach, describe, expect, it } from "vitest";
import { streamSocketEvents, type SignalCallEventPayload } from "./socket-client.js";
import { startSocketStub, type StubHandler, type StubRequest } from "./socket-test-stub.js";

const stubs: Array<{ close: () => Promise<void> }> = [];
async function stub(handler: StubHandler) {
  const s = await startSocketStub(handler);
  stubs.push(s);
  return s;
}

afterEach(async () => {
  while (stubs.length) {
    await stubs.pop()?.close();
  }
});

function waitFor(cond: () => boolean, timeoutMs = 5_000): Promise<void> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (cond()) {
        resolve();
      } else if (Date.now() - started > timeoutMs) {
        reject(new Error("timed out waiting for condition"));
      } else {
        setTimeout(tick, 10);
      }
    };
    tick();
  });
}

describe("streamSocketEvents call events", () => {
  it("never sends subscribeCallEvents without a callEvents subscriber", async () => {
    const methods: string[] = [];
    const s = await stub((req, conn) => {
      methods.push(req.method);
      conn.send({ jsonrpc: "2.0", result: 0, id: req.id });
      conn.socket.end();
    });
    await streamSocketEvents({ socketPath: s.socketPath, onEvent: () => {} });
    expect(methods).toEqual(["subscribeReceive"]);
  });

  it("subscribes after subscribeReceive and delivers call events with an exact 64-bit callId", async () => {
    const requests: StubRequest[] = [];
    const s = await stub((req, conn) => {
      requests.push(req);
      if (req.method === "subscribeReceive") {
        conn.send({ jsonrpc: "2.0", result: 0, id: req.id });
      } else if (req.method === "subscribeCallEvents") {
        // The notification can precede the response on the wire.
        conn.sendRaw(
          '{"jsonrpc":"2.0","method":"callEvent","params":{"subscription":1,"result":{"callId":9223372036854775807,"state":"RINGING_INCOMING","uuid":"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee","isOutgoing":false}}}\n',
        );
        conn.send({ jsonrpc: "2.0", result: 1, id: req.id });
        // A notification for another subscription is ignored.
        conn.send({
          jsonrpc: "2.0",
          method: "callEvent",
          params: { subscription: 7, result: { callId: 1, state: "ENDED" } },
        });
        conn.sendRaw(
          '{"jsonrpc":"2.0","method":"callEvent","params":{"subscription":1,"result":{"callId":-42,"state":"ENDED","reason":"remote_hangup"}}}\n',
        );
      }
    });
    const events: SignalCallEventPayload[] = [];
    let subscribed = 0;
    const abort = new AbortController();
    const done = streamSocketEvents({
      socketPath: s.socketPath,
      account: "+15550001111",
      abortSignal: abort.signal,
      onEvent: () => {},
      callEvents: { onEvent: (e) => events.push(e), onSubscribed: () => (subscribed += 1) },
    });
    await waitFor(() => events.length === 2);
    abort.abort();
    await done;
    expect(subscribed).toBe(1);
    expect(requests.map((r) => r.method)).toEqual(["subscribeReceive", "subscribeCallEvents"]);
    expect(requests[1]?.params).toEqual({ account: "+15550001111" });
    expect(events[0]).toMatchObject({ callId: "9223372036854775807", state: "RINGING_INCOMING" });
    expect(events[1]).toMatchObject({ callId: "-42", state: "ENDED", reason: "remote_hangup" });
  });

  it("reports a failed subscribeCallEvents and keeps receiving messages", async () => {
    const s = await stub((req, conn) => {
      if (req.method === "subscribeReceive") {
        conn.send({ jsonrpc: "2.0", result: 0, id: req.id });
      } else if (req.method === "subscribeCallEvents") {
        conn.send({
          jsonrpc: "2.0",
          error: { code: -32601, message: "Method not implemented" },
          id: req.id,
        });
        conn.send({
          jsonrpc: "2.0",
          method: "receive",
          params: {
            subscription: 0,
            result: { envelope: { sourceNumber: "+1555", timestamp: 1 } },
          },
        });
      }
    });
    const errors: Error[] = [];
    const received: unknown[] = [];
    const abort = new AbortController();
    const done = streamSocketEvents({
      socketPath: s.socketPath,
      abortSignal: abort.signal,
      onEvent: (e) => received.push(e),
      callEvents: { onEvent: () => {}, onError: (err) => errors.push(err) },
    });
    await waitFor(() => received.length === 1 && errors.length === 1);
    abort.abort();
    await done;
    expect(errors[0]?.message).toMatch(/subscribeCallEvents failed: -32601/);
  });
});
