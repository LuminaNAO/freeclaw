---
summary: "Desktop link: the TLS /desktop listener that streams a paired person's own chats to FreeClaw Desktop"
read_when:
  - Enabling or pairing FreeClaw Desktop
  - Implementing the app side of the /desktop protocol
title: "Desktop link"
---

# Desktop link

The design is `docs/design/desktop-link.md` (operator-owned). This page covers configuration and the
details the app needs.

## Config

```json5
{
  gateway: {
    desktopLink: {
      enabled: true, // default false: nothing listens
      bind: "192.0.2.10", // an explicit IP (for example the WireGuard address); 0.0.0.0 and :: are refused
      port: 18800,
      tls: { certFile: "~/.openclaw/desktop/cert.pem", keyFile: "~/.openclaw/desktop/key.pem" },
    },
  },
}
```

A self-signed pair is fine:

```bash
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -sha256 -days 3650 -nodes \
  -keyout key.pem -out cert.pem -subj "/CN=freeclaw-desktop-link"
chmod 600 key.pem
```

The pairing block pins the certificate's SHA-256 (`fp`, lowercase hex, no separators). A new
certificate means devices pair again. The main gateway port stays where it is; the link is a
separate HTTPS server with only the `/desktop` WebSocket route. Config changes need a restart.

## Pairing

In a Signal DM the person asks the agent to pair their FreeClaw Desktop. The agent calls
`desktop_pair` (Signal DM only, sender must be in `channels.signal.allowFrom` by id; a `*` wildcard
does not count) and replies with one fenced block:

````
```freeclaw-pair
{"v":1,"agent":"<name>","url":"wss://<bind>:<port>/desktop","fp":"<sha256>","token":"<base64url>","exp":<unix s>}
```
````

The token is 32 random bytes, valid 10 minutes, single use; only its SHA-256 is stored
(`<state>/desktop/pair-tokens.json`, 0600). Devices live in `<state>/desktop/devices.json` (0600).

## Protocol (plain JSON text frames)

App to gateway:

| Message                                                     | When                                                                                                            |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `{ type: "pair", token, deviceKey, deviceName }`            | first connection; `deviceKey` = raw ed25519 public key (32 bytes, base64url) or SPKI PEM                        |
| `{ type: "hello", deviceId }`                               | later connections; `deviceId` = hex SHA-256 of the raw public key (returned in `paired`)                        |
| `{ type: "prove", signature }`                              | after `challenge`: ed25519 signature (base64url) over the UTF-8 bytes of `"freeclaw-desktop-link/v1\n" + nonce` |
| `{ type: "subscribe", sessions: [<key>...] \| "all-mine" }` | after `paired` or `ready`; may be sent again to replace the subscription                                        |
| `{ type: "ping" }`                                          | any time; answered with `{ type: "pong" }`                                                                      |

Gateway to app: `paired { agent, signalId, deviceId }`, `challenge { nonce }`,
`ready { agent, signalId, deviceId, v }`, `subscribed { mode, sessions, refused }`, then the
stream: `run`, `assistant`, `tool`, `status`, `delivered` (shapes in the design, section 4; each
stream message also carries `sessionKey`, and `tool` carries `toolCallId`). `revoked` is sent
before a revoked device is closed.

`delivered` is sent once per Signal message of the run's reply. A long reply split into chunks,
or a block-streamed reply, gives several `delivered` for one `runId`, in send order; the last one
is the final reply. Tool summaries never produce `delivered`.

Errors are `{ type: "error", code, message }` followed by a close. Close codes: 4400 bad message,
4401 auth failed / revoked, 4408 not authenticated within 30 s. Pair codes: `invalid-token`,
`used-token`, `expired-token`, `invalid-device-key`; login: `invalid-hello`, `invalid-proof`.
Frames are limited to 64 KiB from the app.

## Bind

`bind` is judged on the address bytes, not its spelling: every form of the wildcard (`0.0.0.0`,
`::`, `::0.0.0.0`, `::ffff:0:0`, ...) is refused, and so is any address with a zone id
(`%iface`). After listening, the gateway checks the address the socket actually bound and
closes the listener if it is a wildcard.

## Scope

A device belongs to one Signal id. It sees that person's Signal DM session
(`agent:<id>:signal[:<account>]:direct:<their id>`) and Signal group sessions whose signal-cli
`listGroups` roster includes them (cached 5 minutes; without a fresh roster no group is visible).
It never sees other DMs, `main`, cron/hook runs (even when they target the person's DM),
heartbeats, sub-agents, ACP, swarms or threads. Subscribing to a key outside scope puts it in
`refused`.

## Tool stream and redaction

`tool` messages carry the complete args, partial results and results as emitted by the agent.
Before sending, every string goes through the gateway's secret redaction patterns
(`logging.redactPatterns`, or the defaults), always on for this link, and values of
secret-named fields (`token`, `apiKey`, `password`, ...) are masked.

## Devices

```bash
openclaw desktop devices list
openclaw desktop devices revoke <deviceId or unique prefix>
```

Gateway methods `desktop.devices.list` and `desktop.devices.revoke` (operator.admin). Revoke
removes the device and drops its live connections at once.
