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

The link is on by default on every install; nothing needs to be set. `enabled: false` is the only
way to turn it off. Every key is optional, and an explicit value is used as written:

```json5
{
  gateway: {
    desktopLink: {
      enabled: true, // default on; false = nothing listens
      bind: "192.0.2.10", // unset: picked at start (see below); 0.0.0.0 and :: are refused
      port: 40850, // unset: picked once from 40850-40899 and kept
      tls: { certFile: "~/.openclaw/desktop/cert.pem", keyFile: "~/.openclaw/desktop/key.pem" },
    },
  },
}
```

- `bind` unset: a WireGuard or Tailscale interface address first, else the first RFC 1918 / ULA
  address. Never 0.0.0.0, loopback-only or a public address. With no private address the link does
  not listen; the gateway log and `openclaw doctor` each say so in one line (set
  `gateway.desktopLink.bind`).
- `port` unset: the first free port in **40850-40899**, kept in `<state>/desktop/link.json` so it
  stays the same across restarts. Every node already lets 40700-40900 in from the WireGuard and LAN
  networks, so no firewall change is needed. A port kept from an earlier start outside the range is
  moved into it once. An explicit `port` is used as written; outside 40700-40900, `openclaw doctor`
  warns and names the firewall rule to add.
- At start the gateway logs the address and port the link listens on and whether the port is inside
  40700-40900; `openclaw doctor` says the same.
- `tls` unset: a self-signed key pair is created at first start in `<state>/desktop/`
  (`link-cert.pem`, `link-key.pem` 0600) and reused.

The pairing block pins the certificate's SHA-256 (`fp`, lowercase hex, no separators). A new
certificate means devices pair again. The main gateway port stays where it is; the link is a
separate HTTPS server (TLS only) with only the `/desktop` WebSocket route. Config changes need a
restart.

## Pairing

The person only asks, in a Signal DM: `/pair` (answered by the gateway, without the model) or
"pair my desktop" in plain words (the agent calls `desktop_pair`, offered in every Signal DM session
while the link is on). Both run the same function. A `/pair <argument>`, and `/pair` on any other
channel, stay with the `device-pair` plugin.

Who may pair: the DM sender whose profile in the agent's trust graph
(`<workspace>/trustgraph.yaml`, `profiles["uuid:<sender uuid>"].trust`, number or numeric string) is
3 or higher. `allowFrom`, `ownerAllowFrom` and wildcards play no part. The trust graph and the config
are read at the moment of the request, so an edit applies to the very next ask. Each refusal is one
line:

- not a Signal DM: "Pairing works in a direct chat with me."
- link off or no listener: "The desktop link is off on this gateway (<reason>)."
- trust below 3 (no uuid, no profile or no graph counts as 0): "Pairing needs trust 3 or higher in
  my trust graph; you are at <n>."
- the asking Signal device already has a paired, unrevoked desktop: "This desktop is already paired."

Every install (and the first start of an upgraded gateway) creates an empty trust graph when it is
missing. While it has no trust-5 profile and no `anchor`, the first Signal DM sender with a uuid that
the channel accepts is written in as trust 5 with `anchor: { uuid, at }`, once; that person can pair
straight away.

Otherwise the gateway sends the pairing message to that DM itself, through the same Signal account:
the body "FreeClaw Desktop pairing" with one attachment, `freeclaw-pair.json`
(`application/vnd.freeclaw-pair+json`), holding exactly:

```json
{"v":1,"agent":"<name>","url":"wss://<bind>:<port>/desktop","fp":"<sha256>","token":"<base64url>","exp":<unix s>}
```

plus `forDevice` when the request came from a linked Signal device (id > 1). `agent` is the
identity name with any parenthesised note stripped. `/pair` posts nothing else; the tool result is
only "Pairing sent." (never the token or the block). If the send fails, the token is burnt and the
answer is "The pairing message could not be sent; try again in a minute."

The token is 32 random bytes, valid 10 minutes, single use; only its SHA-256 is stored
(`<state>/desktop/pair-tokens.json`, 0600). Devices live in `<state>/desktop/devices.json` (0600).
Devices paired before this change stay paired.

## Protocol (plain JSON text frames)

App to gateway:

| Message                                                     | When                                                                                                            |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `{ type: "pair", token, deviceKey, deviceName }`            | first connection; `deviceKey` = raw ed25519 public key (32 bytes, base64url) or SPKI PEM                        |
| `{ type: "hello", deviceId }`                               | later connections; `deviceId` = hex SHA-256 of the raw public key (returned in `paired`)                        |
| `{ type: "prove", signature }`                              | after `challenge`: ed25519 signature (base64url) over the UTF-8 bytes of `"freeclaw-desktop-link/v1\n" + nonce` |
| `{ type: "subscribe", sessions: [<key>...] \| "all-mine" }` | after `paired` or `ready`; may be sent again to replace the subscription                                        |
| `{ type: "ping" }`                                          | any time; answered with `{ type: "pong" }`                                                                      |
| `{ type: "upload", sessionKey, name, mime, size, data }`    | after `paired` or `ready`; a file for a session in scope (see Agent canvas)                                     |
| `{ type: "command", id, sessionKey, command }`              | after `paired` or `ready`; `command` is `"compact"` or `"status"` for a session in scope (see Commands)         |

Gateway to app: `paired { agent, signalId, deviceId, sessionToken }`, `challenge { nonce }`,
`ready { agent, signalId, deviceId, v, sessionToken }`, `subscribed { mode, sessions, refused, scope }`, then the
stream: `run`, `assistant`, `tool`, `status`, `delivered` (shapes in the design, section 4; each
stream message also carries `sessionKey`, and `tool` carries `toolCallId`). `revoked` is sent
before a revoked device is closed.

`assistant` text never carries a silent control token (`NO_REPLY`, `ANNOUNCE_SKIP`, `REPLY_SKIP`,
`HEARTBEAT_OK`; design section 14). A reply that is only a token sends no `assistant` at all, and a
token at the start or end of a real reply is stripped by the same rules as Signal. While streaming,
the start of a token (`NO`, `NO_RE`) is held back until the text shows what it is. When a run whose
text was already streamed ends as a token (or with the `no_reply` tool), the gateway sends
`assistant-retract { runId, sessionKey }` once, before that run's `run` end: drop the text streamed
for that run. The link replays no history; a reconnect gets the state snapshot only.

`status` also carries `collaboration: { on, source, since }` (see [Collaboration mode](/tools/collaboration));
it is sent again when collaboration turns on or off. `status` carries `model` (`provider/model`) and `modelAlias`: the configured alias whose target
equals the session's model (first match in `agents.defaults.models`), else null; show the alias
when it is set.

`delivered` is sent once per Signal message of the run's reply. A long reply split into chunks,
or a block-streamed reply, gives several `delivered` for one `runId`, in send order; the last one
is the final reply. Tool summaries never produce `delivered`.

Errors are `{ type: "error", code, message }` followed by a close. Close codes: 4400 bad message,
4401 auth failed / revoked, 4408 not authenticated within 30 s. Pair codes: `invalid-token`,
`used-token`, `expired-token`, `invalid-device-key`; login: `invalid-hello`, `invalid-proof`.
Frames are limited to 64 KiB from the app; after authentication an `upload` frame may be as large
as one maximum upload (50 MB as base64 plus a little JSON). Larger frames close with 1009.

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

### Every chat in scope at subscribe

`subscribed.scope` lists every chat the human shares with the agent, whether or not the agent has
run there yet: `[{ sessionKey, kind: "dm" | "group", groupId?, status? }]`.

- Their DM with this agent, under the session key Signal routing gives it
  (`agent:<id>:signal:direct:<their id>`).
- One entry per Signal group whose roster (the same `listGroups` data, cached 5 minutes) holds both
  the human and the agent's own Signal account, keyed `agent:<id>:signal:group:<group id,
lowercased>`. `groupId` is the id as signal-cli lists it. The agent's account counts as in a group
  when signal-cli lists it as a member (`isMember: true`) or the roster contains the account's
  `accountUuid` or `account` number.
- `status` (the `status` message body) is present only when the session already exists.
- `sessions` keeps its earlier meaning (the accepted keys of a list subscription).

When a roster load moves a group into or out of a connection's scope (or the roster goes stale,
which drops all groups), the gateway sends a fresh `subscribed` with the new `scope`, at most once a
minute per connection; a change inside the minute goes out when the minute ends.

## Tool stream and redaction

`tool` messages carry the complete args, partial results and results as emitted by the agent.
Before sending, every string goes through the gateway's secret redaction patterns
(`logging.redactPatterns`, or the defaults), always on for this link, and values of
secret-named fields (`token`, `apiKey`, `password`, ...) are masked.

## Agent canvas

The `desktop_canvas` tool (offered in Signal DM and group sessions while the link is enabled)
shows a file, markdown or a table next to the chat:
`{ action: "show" | "clear", title?, path? | markdown? | table? }`.

- `path` is read only from the agent's workspace or the media directory; relative paths are
  taken from the workspace. In a sandboxed session the sandbox workspace is the only root (its
  staged media is `media/inbound/` inside it); the host media directory is never readable.
  `..`, `~`, symlinks and hard links are refused. Max 50 MB. The kind follows the detected mime type: `image`, `pdf`, `text`,
  `markdown`, `table` (CSV) or `file`. Text, markdown and CSV files up to 200 kB also carry
  `text` or `table` inline.
- `markdown` up to 200 kB; `table` is `{ columns, rows }` with at most 5,000 rows.
- Without a subscribed device for that chat the tool returns "no FreeClaw Desktop is connected
  for this chat" and reads nothing.

Event: `canvas { sessionKey, op: "show" | "clear", item? }` with
`item { id, kind, title, name, mime, size, sha256, text?, table? }` (no `item` for `clear`), sent
only to the subscribed devices that may see that session.

### Blobs

`GET /desktop/blob/<sha256>` on the same listener returns the item's bytes, only to a device the
blob was announced to (with the `canvas` event), and only for 24 h after its last announcement.
Unknown, expired and not-yours all answer 404. Authorise with either:

- `Authorization: Bearer <sessionToken>` from `paired` / `ready`; the token is valid while that
  WebSocket connection is open, or
- a signed challenge: a request without auth gets `401` with
  `WWW-Authenticate: FreeClawDesktop nonce="<nonce>"` (single use, 60 s). Send the headers
  `X-Desktop-Device: <deviceId>`, `X-Desktop-Nonce: <nonce>` and
  `X-Desktop-Signature: <base64url ed25519 signature>` over the UTF-8 bytes of
  `"freeclaw-desktop-link/v1\nblob\n" + sha256 + "\n" + nonce`.

Blobs live in `<state>/desktop/blobs/` (0600) and are swept hourly. Revoking a device removes
its grants.

### Uploads

`{ type: "upload", sessionKey, name, mime, size, data: <base64> }`, at most 50 MB, only for a
session in the device's scope that already has a transcript. The file is saved under
`<state>/media/inbound/desktop/`, recorded in the session transcript (a
`freeclaw-desktop-upload` custom entry), and attached to that session's next turn as a normal
inbound attachment with the note `[from FreeClaw Desktop: ...]`. Heartbeat turns leave it for
the next message. Answers: `uploaded { sessionKey, name, mime, size, sha256 }` or
`upload-refused { sessionKey, code, message }` with `out-of-scope`, `too-large`,
`invalid-upload` or `no-session`.

## Agent desk

The `desktop_desk` tool (offered where `desktop_canvas` is) shows the agent's
agentdesk web viewer next to the chat:
`{ action: "show" | "close", url?, reason?, certSha256? }`. The agent calls `show` with the https
link `agentdesk open` printed, and `close` after `agentdesk close`.

- agentdesk serves its web viewer over https with a self-signed certificate per user. FreeClaw
  Desktop pins that certificate, so an https link is sent only together with its SHA-256
  fingerprint. `certSha256` (hex, colons allowed) is optional: when it is left out the tool reads
  it from `agentdesk status --json` (the desk whose `web` equals the link). An https link with no
  fingerprint found, or a malformed one, is refused with reason `cert` and nothing is sent.

- The link must be `http` or `https`, its host an IP literal equal to `desktopLink.bind` or an
  entry of `desktopLink.deskHosts`, and its port an agentdesk web port: in the block
  `desktopLink.deskPorts` (default `[40830, 40839]`, agentdesk's `portRange`), desk k uses
  `low + 2k` for VNC and `low + 2k + 1` for the web viewer, so only the odd offsets are accepted.
  Host names, credentials in the link, other schemes, default ports and VNC ports are refused.
  A `close` may name its link; the same rules apply.
- Without a subscribed device for that chat the tool returns "no FreeClaw Desktop is connected
  for this chat" and sends nothing.

```json5
{
  gateway: {
    desktopLink: {
      // ...
      deskHosts: ["192.0.2.11"], // optional: other addresses of this host agentdesk binds to
      deskPorts: [40830, 40839], // optional: the agentdesk port block (VNC + web pairs)
    },
  },
}
```

Event: `desk { sessionKey, op: "open" | "close", url, reason, certSha256, at }` (`url` is the
normalized link, or null on a close without one; `reason` null when not given; `certSha256` the
desk certificate's SHA-256 in lowercase hex without colons for an https link, null for http; `at`
in Unix milliseconds), sent only to the subscribed devices that may see that session.

## Commands

FreeClaw Desktop's Compact and Status buttons send `{ type: "command", id, sessionKey, command }`.
The gateway answers `{ type: "command-result", id, sessionKey, ok, text, status? }` to that device
only, and posts nothing to the Signal chat.

- The session must be in the device's scope (its person's DM, or a group whose roster includes
  them). Anything else answers `ok: false` and runs nothing.
- `compact` runs the `/compact` path for that session as if the paired person sent it: the model
  summarises and the session continues. `text` is the line `/compact` replies with. While a run of
  that session is in progress it answers `ok: false`, `"busy, try again when it finishes"`.
- `status` returns the `/status` card as `text` (plus "Run in progress" and "Collaboration" lines),
  and `status`: `{ sessionKey, model, modelAlias, thinking, contextUsed, contextLimit, compactions,
queueDepth, lastRunAt, runInProgress, collaboration }` (`lastRunAt` is the session's last activity
  in Unix milliseconds, or null).
- A message without an `id` closes with `invalid-command`. Each command writes one log line:
  `desktop link: command device=<id prefix> session=<key> command=<name> ok=<bool>`.

## Devices

```bash
openclaw desktop devices list
openclaw desktop devices revoke <deviceId or unique prefix>
```

Gateway methods `desktop.devices.list` and `desktop.devices.revoke` (operator.admin). Revoke
removes the device and drops its live connections at once.
