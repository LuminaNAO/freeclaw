# Desktop link: the gateway side of FreeClaw Desktop (operator-owned)

Operator, 28 Nov 2026. Engineers never edit this file; a gap is BLOCKED with the exact question.

A freeclaw gateway can serve a FreeClaw Desktop app that a paired human runs on their own machine. The app shows
that human the agent's live work in the chats they share with the agent. This file is the gateway side only. The app
is a separate repository; its contract with the gateway is section 4.

## 1. Switch and listener

- Config `gateway.desktopLink`: `{ enabled: false (default), bind: "<address>", port: <int>, tls: { certFile,
keyFile } }`.
  - Off by default. When off, nothing listens and nothing changes.
  - The listener is separate from the main gateway port, which stays where it is (loopback).
  - It is TLS only, and `bind` must be an explicit address, never 0.0.0.0. On our hosts that is the WireGuard address.
  - A self-signed key pair is fine. Its SHA-256 fingerprint is what the pairing block pins.
- Its own WebSocket endpoint `/desktop`. Plain JSON messages. There is no other route on that listener.

## 2. Pairing (by DM; no QR, no typed codes)

- **New tool `desktop_pair`**, available to the agent in a Signal DM only. When the human asks in plain words to pair
  their FreeClaw Desktop, the agent calls it.
  - The tool creates a one-time token bound to the DM sender's Signal id: 32 random bytes, valid 10 minutes, single
    use, and only its hash is stored.
  - It returns the pairing block, which the agent sends back in that DM as one fenced block tagged `freeclaw-pair`:
    `{ v: 1, agent: <display name>, url: "wss://<bind>:<port>/desktop", fp: "<sha256 of the TLS cert>",
token: "<base64url>", exp: <unix seconds> }`.
  - The tool refuses in a group, refuses when the link is disabled, and refuses a sender not in `allowFrom`.
- **Claim:** the app connects and sends `{ type: "pair", token, deviceKey: <ed25519 public key>, deviceName }`.
  - The gateway checks the token (hash, unused, not expired), then binds `deviceKey` to the token's Signal id in
    `<state>/desktop/devices.json` (0600), and marks the token used.
  - It replies `{ type: "paired", agent, signalId }`.
- **Later connections:** a signed challenge with the device key (`hello` -> `challenge` -> `prove`). Revoke with
  `openclaw desktop devices list|revoke` (CLI and gateway method).

## 3. Scope (enforced here, never in the app)

- A device belongs to exactly one Signal id, the human's. It may see only sessions that human takes part in:
  - their DM session with the agent (`...:signal:direct:<their id>`);
  - Signal group sessions whose group roster (signal-cli `listGroups`, cached 5 minutes) includes their id.
- It never sees anyone else's DM, cron or isolated runs, sub-agents or swarms. Those are only shown if a session it
  may see is their parent, and that is not in v1: v1 excludes them.
- One agent per chat (multi-agent groups are not in scope).

## 4. Protocol (server to app)

After `hello`/`prove`, the app sends `{ type: "subscribe", sessions: [<session key>...] }` (or `"all-mine"`). The
gateway streams, per allowed session:

- `run`: `{ runId, sessionKey, phase: start|end|error, model, thinking }`;
- `assistant`: `{ runId, seq, text, delta }`, the streamed answer;
- `tool`: `{ runId, seq, phase, name, args, result, partialResult, durationMs, error }`. This is the COMPLETE raw
  tool stream (operator, 28 Nov). Results are not stripped. The gateway's existing log redaction of secrets applies
  before sending.
- `status`: `{ sessionKey, model, thinking, contextUsed, contextLimit, compactions, queueDepth }`, sent on every run
  start and end, and on change;
- `delivered`: `{ runId, sessionKey, channel: "signal", messageTimestamp }`. This is the Signal timestamp of the
  final reply the gateway delivered, so the app can link the streamed run to its Signal message;
- `canvas`: reserved for M4 (not built now).
  Source: the same agent events the WebSocket broadcaster already gets (`server-chat.ts`), plus the Signal outbound
  result for `delivered`. It is a subscriber; it never changes how runs work.

## 5. Tests

- Off by default (no listener).
- Refuses a bind of 0.0.0.0. TLS is required.
- `desktop_pair`: DM-only, sender in allowFrom, the token is single use and expires, only its hash is stored.
- Claim binds the device key. A wrong or used token is refused. The challenge works with the device key and a wrong
  key is refused.
- Scope:
  - a device of person A gets A's DM and A's groups only;
  - it never gets B's DM, crons or sub-agents;
  - a roster change (A removed from a group) stops that group within the cache window.
- Every stream type arrives, tool results are complete, and secrets are redacted.
- `delivered` matches the Signal send result.
- Revoke drops a live connection.
