# msteams socket mode: Teams activities over an outbound connection, no inbound port

Operator-owned design (1 Dec 2026). Builders never edit this file; a gap is reported as BLOCKED with the exact question.

## 1. Why (operator, 1 Dec 14:06)

Teams bots today need an inbound HTTPS endpoint, which means a dev tunnel or a public edge. Microsoft's socket mode
(public preview, Nov 2026) turns this around: the bot opens outbound WebSocket connections to Microsoft's Agent
Communication Service (ACS) and receives each activity over them. There is no inbound port, firewall rule,
certificate, DNS record or tunnel. Sending replies is unchanged (the ACS REST API at the activity's `serviceUrl`, with
the bot's token). The operator chose this instead of the static-IP edge.

Source of the protocol: Microsoft Learn, "Connect an agent to Teams without an SDK" (agents-in-teams/
connect-agent-without-sdk, updated 13 Nov 2026), and "Configure the delivery method for an agent". Socket mode works
only for bot registrations created with socket mode on (`teams app create --messaging-mode socket` or Developer
Portal > Bot management > Delivery method). That registration step is the operator's, not the build's.

## 2. Protocol (as documented, protocolVersion 1)

1. Token: client credentials for the bot's app, scope `https://api.botframework.com/.default` (the plugin already
   mints this for sending).
2. Connect, per geo (`amer`, `emea`, `apac`): `POST https://{geo}.botapi.skype.com/v3/websockets/connect` with the
   bearer token and `Content-Length: 0` -> `{ url, accessToken, expiresIn, protocolVersion }`. One access token per
   socket; call connect again for every socket and every reconnect. 401/403 = stop that geo and log it (fix needed);
   429 = wait Retry-After; 503 and network errors = back off 1, 2, 4, 8 s, then every 15 s, with jitter.
3. Open a SignalR connection (JSON hub protocol only, no MessagePack, no automatic reconnect) to `url` with
   `accessToken`.
4. Wait for the client method `SocketReady` `{ protocolVersion, botKey, connectionId }` within 30 s, else stop and
   connect again.
5. Client method `Activity` with an envelope `{ protocolVersion, type: invoke|activity, envelopeId, botKey, cv,
deadlineMs, ackRequired?, headers, payload }`. `payload` is the activity exactly as the HTTPS endpoint would get
   it. The handler's return value is the reply frame `{ protocolVersion: 1, envelopeId, status, body?, recvAt, ts }`:
   for an invoke, the invoke response status and body; for anything else 200 once handled, 500 if handling failed.
   Activities arrive concurrently; handle them concurrently. No per-activity JWT check (ACS authenticated the socket).
6. Replace each socket about 60 s before `expiresIn`: connect with header `x-ms-socket-replaces-connection-id: <old
connectionId>`, open the new socket, wait for its SocketReady, keep the old one 5 s more and until its in-flight
   activities are answered, then stop it.
7. `SocketClosing { code, reason, reconnect }`: `SocketModeDisabled` = stop that geo; `Replaced` = nothing;
   otherwise follow `reconnect`. Any close without a notice = temporary: reconnect with a new connect call.
8. Each geo runs on its own; one geo failing never stops the others.

## 3. Design

- **Where:** freeclaw `extensions/msteams`. New `channels.msteams.delivery: "http" | "socket"` (default `"http"`, so
  nothing changes for existing bots). With `"socket"` the plugin starts no HTTP listener at all (no express, no port)
  and runs the socket client instead. `channels.msteams.socket.geos` (default all three).
- **SignalR client:** implement the minimal SignalR JSON hub protocol needed here directly on Node's built-in
  `WebSocket` (negotiate as the service requires, handshake `{"protocol":"json","version":1}` + record separator 0x1E,
  invocation type 1, completion type 3 carrying the reply frame, ping type 6 both ways, close type 7). No new npm
  dependency. If a step of the Azure SignalR client handshake is not covered by the Microsoft pages above and cannot
  be settled from the SignalR protocol spec, report BLOCKED with the exact question rather than guessing.
- **Activity path:** each envelope's `payload` goes into the same activity handler the HTTP path uses (same routing,
  allow-lists, session mapping, outbound replies through the existing adapter and `serviceUrl`). Invoke responses
  produced by the handler become the reply frame body. One code path for bot logic; only the transport differs.
- **Status:** log per geo: connecting, ready (connectionId), replaced, closing (code), disconnected (reason),
  stopped (401/403). The channel's status reports `connected` only while at least one geo is ready, and lists each
  geo's state.
- **Secrets:** the bot secret stays where it is today (file path); tokens are never logged.

## 4. Tests (no network, no real tenant)

A fake ACS (HTTP connect endpoint) plus a fake SignalR server (WebSocket, JSON hub protocol) in the test harness:

- delivery "http" unchanged: existing msteams tests pass untouched, the HTTP listener starts as before;
- delivery "socket": no HTTP listener is opened (no port bound);
- connect per geo, handshake, SocketReady, an `activity` envelope reaches the normal handler and a 200 reply frame
  with the same envelopeId comes back; an `invoke` envelope returns the handler's status and body; a handler error
  returns 500;
- concurrent envelopes on one socket are all answered;
- SocketReady missing for 30 s (fake clock) -> stop and reconnect;
- replacement before expiry sends `x-ms-socket-replaces-connection-id` and drains the old socket;
- `SocketClosing` codes: SocketModeDisabled stops the geo, Replaced does nothing, TokenReused reconnects; a bare close
  reconnects with backoff; 401/403 on connect stops that geo, 429 honours Retry-After;
- one geo failing does not stop the others;
- tokens and the secret never appear in logs (asserted).

## 5. Live steps (operator only, after DONE; never run by the swarm)

1. Create a NEW bot registration with socket mode on (Teams CLI >= 3.1.0 or Developer Portal) for the first bot
   (Flux), plus its Teams app package; install it for the operator.
2. Point Flux's msteams config at the new app id and secret with `delivery: "socket"`, restart idle.
3. Real message test in Teams, both ways. Then stop and disable that bot's dev tunnel.
4. Other bots one at a time; a bot on a client box only with the operator's go for that box.
